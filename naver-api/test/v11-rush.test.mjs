import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// 狂抢任务：领取循环 + 多线程提交循环并行，在途任务上限 5，满了等提交释放再继续抢。
const port = 19093;
process.env.TASK_PLATFORM_BASE = `http://127.0.0.1:${port}`;

const {getState} = await import(pathToFileURL(join(import.meta.dirname, '../src/store.mjs')).href);
getState().settings = {
  sessionHeaders: {
    cookie: 'NID=test', 'user-agent': 'Mozilla/5.0',
    'x-nstore-pagesession-id': 'PS_TEST', 'x-nstore-page-code': 'PC_TEST',
  },
  proxy: '',
};
const task = await import(pathToFileURL(join(import.meta.dirname, '../src/task-platform.mjs')).href);

let takeCount = 0;
let submitDelayMs = 80;
let activeSubmits = 0;
let maxConcurrentSubmits = 0;
const submitLog = [];

const mock = Fastify({logger: false});
mock.post('/api/ve/7a3d1f597baf', async () => ({res: {code: '200', desc: null}, output: {tk: 'tk-test', ul: 2}}));
mock.get('/api/ve/0660eeaca518', async () => ({res: {code: '200', desc: null}, output: []}));
mock.get('/api/ve/362b39b733dd', async () => {
  const id = 'RUSH' + (++takeCount);
  return {res: {code: '200', desc: null}, output: {
    task: {id, link: `http://127.0.0.1:${port}/naver?query=q${takeCount}&pagingIndex=1`, pageList: [1, 2]},
    time: {take: '2026-12-15 00:00:00', dead: '2099-01-01 00:00:00', begin: null},
  }};
});
mock.post('/api/ve/dd56a31a7b86', async (req) => {
  activeSubmits++;
  maxConcurrentSubmits = Math.max(maxConcurrentSubmits, activeSubmits);
  const page = req.body?.res?.page;
  const taskId = req.body?.res?.taskId;
  submitLog.push({taskId, page});
  try {
    await new Promise((r) => setTimeout(r, submitDelayMs));
  } finally {
    activeSubmits--;
  }
  return {res: {code: '200', desc: null}, output: {id: taskId, result: 'SUCCESS', desc: page >= 2 ? 'task complete' : 'page complete'}};
});
mock.get('/naver', async () => ({products: []}));
task.__setPageFetcher(({query, page}) => JSON.stringify({q: query, page}));

const waitFor = async (pred, timeout = 8000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeout) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('rush mode runs taking and multi-threaded submitting in parallel with a 5-task cap', async (t) => {
  await mock.listen({host: '127.0.0.1', port});
  try {
    await t.test('parallel taking + concurrent submitting, cap 5 then wait for release', async () => {
      await task.taskLogin('tester', 'right');
      const samples = {maxPending: 0, maxSubmitting: 0, sawWaiting: false, sawTakeWhileSubmitting: false};
      const sampler = setInterval(() => {
        const s = task.rushStatus();
        samples.maxPending = Math.max(samples.maxPending, s.pending);
        samples.maxSubmitting = Math.max(samples.maxSubmitting, s.submitting.length);
        if (s.waiting) samples.sawWaiting = true;
        if (s.submitting.length && s.taken > 1) samples.sawTakeWhileSubmitting = true;
      }, 10);
      try {
        const s0 = await task.rushStart({target: 0, intervalMs: 0});
        assert.equal(s0.running, true);
        assert.equal(s0.maxPending, 5, 'default in-flight cap must be 5');
        await new Promise((r) => setTimeout(r, 650));
        assert.throws(() => task.autoStart({target: 1}), (e) => e.code === 'TASK_RUSH_RUNNING', 'auto and rush are mutually exclusive');
        const mid = task.rushStatus();
        assert.ok(mid.pending <= 5, 'in-flight tasks never exceed 5, got ' + mid.pending);
        assert.ok(samples.maxPending <= 5, 'sampled pending never exceeded 5');
        assert.ok(samples.maxSubmitting > 1, 'submission must be multi-threaded, max=' + samples.maxSubmitting);
        assert.ok(samples.maxSubmitting <= 5, 'concurrent submissions must not exceed cap');
        assert.ok(maxConcurrentSubmits > 1, 'real submit requests must overlap');
        assert.ok(samples.sawWaiting, 'must wait for submissions to release a slot when cap reached');
        assert.ok(samples.sawTakeWhileSubmitting, 'taking must proceed while submissions are in flight');
        assert.ok(takeCount > 5, 'after submissions free slots, taking must continue, taken=' + takeCount);
        assert.ok(mid.completed > 0, 'tasks are actually completed');
        // 领取与提交是同一段时间内同时发生的（不是先抢够再提交）
        assert.ok(mid.taken > mid.completed || mid.submitting.length > 0 || takeCount > 5);
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        clearInterval(sampler);
      }
      const end = task.rushStatus();
      assert.equal(end.running, false);
      assert.equal(end.submitting.length, 0);
      assert.ok(end.completed > 0);
      assert.ok(end.failed === 0, 'no failures in the happy path');
      assert.ok(end.logs.some((l) => l.msg.includes('暂停抢任务')), 'log records waiting for slot release');
      // 每个完成任务都是 page1 -> page2(task complete)，没有串任务
      const byTask = new Map();
      for (const s of submitLog) {
        if (!byTask.has(s.taskId)) byTask.set(s.taskId, []);
        byTask.get(s.taskId).push(s.page);
      }
      assert.ok(byTask.size >= 5, 'multiple distinct tasks were submitted');
      for (const [id, pages] of byTask) assert.deepEqual(pages, [1, 2], 'task ' + id + ' submitted page 1 then 2');
    });

    await t.test('rush stop finishes in-flight tasks before exiting', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      submitDelayMs = 60;
      await task.rushStart({target: 0, intervalMs: 0});
      await waitFor(() => task.rushStatus().taken >= 3);
      const before = task.rushStatus();
      task.rushStop();
      await waitFor(() => !task.rushStatus().running);
      const after = task.rushStatus();
      assert.equal(after.running, false);
      assert.equal(after.submitting.length, 0);
      assert.ok(after.completed >= before.completed, 'already-started submissions are drained');
      assert.ok(after.logs.some((l) => l.msg.includes('已停止')));
    });

    await t.test('rush target stops taking and drains in-flight tasks', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitDelayMs = 30;
      await task.rushStart({target: 2, intervalMs: 0});
      await waitFor(() => !task.rushStatus().running, 10000);
      const s = task.rushStatus();
      assert.equal(s.running, false);
      assert.ok(s.completed >= 2, 'target reached, completed=' + s.completed);
      assert.equal(s.submitting.length, 0);
    });

    await t.test('rush and auto are mutually exclusive in both directions', async () => {
      await task.taskLogin('tester', 'right');
      submitDelayMs = 30;
      const a = task.autoStart({target: 1, intervalMs: 0});
      assert.equal(a.running, true);
      assert.throws(() => task.rushStart({target: 1}), (e) => e.code === 'TASK_AUTO_RUNNING');
      task.autoStop();
      await waitFor(() => !task.autoStatus().running);
      assert.doesNotThrow(() => task.rushStart({target: 1, intervalMs: 0}));
      task.rushStop();
      await waitFor(() => !task.rushStatus().running);
    });

    await t.test('rush requires login and validates maxPending', async () => {
      task.taskLogout();
      assert.throws(() => task.rushStart({target: 1}), (e) => e.code === 'TASK_NOT_LOGGED_IN');
      await task.taskLogin('tester', 'right');
      assert.throws(() => task.rushStart({maxPending: 0}), (e) => e.code === 'TASK_RUSH_INVALID_MAX_PENDING');
      assert.throws(() => task.rushStart({maxPending: 21}), (e) => e.code === 'TASK_RUSH_INVALID_MAX_PENDING');
    });
  } finally {
    await mock.close();
  }
});
