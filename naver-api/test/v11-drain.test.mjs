import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// V11.11 停止收尾 drain：不再领取、按领取时间早优先提交、单任务重试 3 次、
// 3 次失败转下一个、一轮结束后轮循重试，任务表清零才真正停止。
const port = 19095;
process.env.TASK_PLATFORM_BASE = `http://127.0.0.1:${port}`;
const {getState} = await import(pathToFileURL(join(import.meta.dirname, '../src/store.mjs')).href);
getState().settings = {
  sessionHeaders: {cookie: 'NID=test', 'user-agent': 'Mozilla/5.0', 'x-nstore-pagesession-id': 'PS_TEST'},
  proxy: '',
};
const task = await import(pathToFileURL(join(import.meta.dirname, '../src/task-platform.mjs')).href);

let table = [];
let failFirstN = new Map();
const submitLog = [];
let takeSeq = 0;
const link = (id) => `http://127.0.0.1:${port}/naver?query=q${id}&pagingIndex=1`;
const row = (id, take) => ({id, link: link(id), pageList: [1], take, dead: '2099-01-01 00:00:00', begin: null});
const listOutput = () => table.map((t) => ({task: {id: t.id, link: t.link, pageList: t.pageList}, time: {take: t.take, dead: t.dead, begin: t.begin}}));

const mock = Fastify({logger: false});
mock.post('/api/ve/7a3d1f597baf', async () => ({res: {code: '200', desc: null}, output: {tk: 'tk-test', ul: 2}}));
mock.get('/api/ve/0660eeaca518', async () => ({res: {code: '200', desc: null}, output: listOutput()}));
mock.get('/api/ve/362b39b733dd', async () => {
  const id = 'TAKE' + (++takeSeq);
  table.push(row(id, '2026-12-15 12:00:00'));
  return {res: {code: '200', desc: null}, output: {task: {id, link: link(id), pageList: [1]}, time: {take: '2026-12-15 12:00:00', dead: '2099-01-01 00:00:00', begin: null}}};
});
mock.post('/api/ve/dd56a31a7b86', async (req) => {
  const id = req.body?.res?.taskId;
  const page = req.body?.res?.page;
  submitLog.push({id, page});
  await new Promise((r) => setTimeout(r, 20));
  const fails = failFirstN.get(id) || 0;
  if (fails > 0) {
    failFirstN.set(id, fails - 1);
    return {res: {code: '200', desc: null}, output: {id, result: 'SUCCESS', desc: 'page complete'}};
  }
  table = table.filter((t) => t.id !== id);
  return {res: {code: '200', desc: null}, output: {id, result: 'SUCCESS', desc: 'task complete'}};
});
task.__setPageFetcher(({query, page}) => JSON.stringify({q: query, page}));

const waitFor = async (pred, timeout = 12000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeout) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('V11.11 stop drain engine', async (t) => {
  await mock.listen({host: '127.0.0.1', port});
  try {
    await task.taskLogin('tester', 'right');

    await t.test('FIFO by take time, 3 attempts then next task, round-robin retry', async () => {
      // 故意乱序放入，期望按 take 时间 A(09:00) → B(10:00) → C(11:00) 提交。
      table = [row('B', '2026-12-15 10:00:00'), row('A', '2026-12-15 09:00:00'), row('C', '2026-12-15 11:00:00')];
      failFirstN = new Map([['A', 3]]);
      submitLog.length = 0;
      await task.taskList();
      const s0 = task.autoStop({roundRobinRetry: true});
      assert.equal(s0.drain.active, true, 'stop immediately starts drain');
      assert.equal(s0.drain.remaining, 3, 'stop status reports pending task count');
      assert.equal(s0.drain.roundRobinRetry, true);
      assert.ok(task.rushStatus().drain, 'rush status also exposes drain state');
      await waitFor(() => !task.autoStatus().drain.active);
      const ids = submitLog.map((x) => x.id);
      assert.deepEqual(ids.slice(0, 5), ['A', 'A', 'A', 'B', 'C'], 'FIFO + 3 attempts per task then move to next');
      assert.equal(ids[5], 'A', 'round-robin comes back after no other tasks left');
      const d = task.autoStatus().drain;
      assert.equal(d.remaining, 0, 'task table is empty before stopping');
      assert.ok(d.round >= 2, 'restarted a second round');
      assert.equal(d.completed, 3);
      assert.equal(table.length, 0);
      assert.equal(task.autoStatus().running, false, 'engine stopped after drain');
    });

    await t.test('cancelling round-robin retry stops after one round', async () => {
      submitLog.length = 0;
      table = [row('X', '2026-12-15 09:00:00'), row('Y', '2026-12-15 10:00:00')];
      failFirstN = new Map([['X', 99]]); // X 一直失败
      await task.taskList();
      const s = task.autoStop({roundRobinRetry: false});
      assert.equal(s.drain.roundRobinRetry, false);
      await waitFor(() => !task.autoStatus().drain.active);
      const d = task.autoStatus().drain;
      assert.equal(d.round, 1, 'only one round, no round-robin');
      assert.equal(submitLog.filter((x) => x.id === 'X').length, 3, 'failing task tried exactly 3 times');
      assert.equal(submitLog.filter((x) => x.id === 'Y').length, 1, 'next task still submitted');
      assert.equal(d.remaining, 1, 'abandoned task reported as remaining (notice closes on drain end)');
      // 运行中动态关闭轮循重试也能生效
      assert.equal(task.setDrainRoundRobin(true).roundRobinRetry, true);
      assert.equal(task.setDrainRoundRobin(false).roundRobinRetry, false);
    });

    await t.test('rush stop keeps engine running until drain empties the task table', async () => {
      submitLog.length = 0;
      failFirstN = new Map();
      table = [row('STUCK', '2026-12-15 08:00:00')]; // 积压任务，只能由 drain 捡起提交
      await task.taskList();
      await task.rushStart({target: 0, takeConcurrency: 1, submitConcurrency: 2});
      await new Promise((r) => setTimeout(r, 120));
      const st = task.rushStop({roundRobinRetry: true});
      assert.equal(st.drain.active, true, 'drain starts on rush stop');
      assert.equal(task.rushStatus().running, true, 'engine stays running while drain is active');
      await new Promise((r) => setTimeout(r, 3000));
      const rs = task.rushStatus(), as = task.autoStatus();
      if (rs.running) {
        console.log('DIAG', JSON.stringify({running: rs.running, drain: rs.drain, table: table.length, submits: submitLog.length, takeSeq, autoDrain: as.drain, takeDoneLog: rs.logs.slice(0, 6)}));
        assert.fail('rush engine still running after 3s');
      }
      assert.equal(task.rushStatus().drain.active, false);
      assert.equal(table.length, 0, 'task table emptied before overall stop');
      assert.ok(task.rushStatus().drain.round >= 1);
      assert.ok(task.rushStatus().logs.some((l) => l.msg.includes('停止收尾')), 'drain logged in rush logs');
    });
  } finally {
    task.taskLogout();
    await mock.close();
  }
});
