import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// 狂抢任务：领取循环 + 多线程提交循环并行，在途任务上限 10，满了等提交释放再继续抢。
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

let badReply = false;
let deadlineOffset = null;
let takeCount = 0;
let takeDelayMs = 0;
let activeTakes = 0;
let maxConcurrentTakes = 0;
let submitDelayMs = 80;
let submitFailFirst = 0; // V11.16：前 N 次提交只给 page complete，用于验证失败重试
let takeInvalidFirst = 0; // V11.19：前 N 次领取返回空任务（TASK_INVALID），验证失败立刻重试而非退避
let delayJitter = false;  // V11.19：给 mock 延迟加确定性错峰，模拟真实官方 RTT 抖动，避免等延迟造成的假同步波峰
let slowPageMs = 0;      // V11.16：page 1 额外延迟，用于验证慢页不拖住整个任务
let activeSubmits = 0;
let maxConcurrentSubmits = 0;
const submitLog = [];

let listRows = [], rejectNext = false;
const mock = Fastify({logger: false});
mock.post('/api/ve/7a3d1f597baf', async () => ({res: {code: '200', desc: null}, output: {tk: 'tk-test', ul: 2}}));
mock.get('/api/ve/0660eeaca518', async () => ({res: {code: '200', desc: null}, output: listRows}));
mock.get('/api/ve/362b39b733dd', async () => {
  if (badReply) return 'invalid-json';
  activeTakes++;
  maxConcurrentTakes = Math.max(maxConcurrentTakes, activeTakes);
  try {
    if (takeDelayMs > 0) await new Promise((r) => setTimeout(r, takeDelayMs + (delayJitter ? (takeCount % 4) * 12 : 0)));
  } finally {
    activeTakes--;
  }
  if (takeInvalidFirst > 0) {
    takeInvalidFirst--;
    return {res: {code: '200', desc: null}, output: {}};
  }
  const id = 'RUSH' + (++takeCount);
  return {res: {code: '200', desc: null}, output: {
    task: {id, link: `http://127.0.0.1:${port}/naver?query=q${takeCount}&pagingIndex=1`, pageList: [1, 2]},
    time: {take: '2026-12-15 00:00:00', dead: deadlineOffset === null ? '2099-01-01 00:00:00' : new Date(Date.now() + deadlineOffset).toISOString(), begin: null},
  }};
});
mock.post('/api/ve/dd56a31a7b86', async (req) => {
  activeSubmits++;
  maxConcurrentSubmits = Math.max(maxConcurrentSubmits, activeSubmits);
  const page = req.body?.res?.page;
  const taskId = req.body?.res?.taskId;
  // V11.17：记录首个提交请求发起时已领取的任务数，用于验证"不用等领满上限才开始提交"。
  const statusAt = task.rushStatus();
  const rec = {taskId, page, start: Date.now(), end: 0, takenAt: takeCount,
    pendingAt: statusAt.pending, takingAt: statusAt.taking};
  submitLog.push(rec);
  if (rejectNext) {
    rejectNext = false;
    activeSubmits--;
    return {res: {code:'300', desc:'任務不處於可提交態'}};
  }
  try {
    const jitter = delayJitter ? ((Number(String(taskId).replace(/\D+/g, '')) || 0) % 3) * 25 : 0;
    await new Promise((r) => setTimeout(r, submitDelayMs + jitter + (slowPageMs && page === 1 ? slowPageMs : 0)));
  } finally {
    activeSubmits--;
    rec.end = Date.now();
  }
  if (submitFailFirst > 0) {
    submitFailFirst--;
    return {res: {code: '200', desc: null}, output: {id: taskId, result: 'SUCCESS', desc: 'page complete'}};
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

test('rush mode runs taking and multi-threaded submitting in parallel with a 10-task cap', async (t) => {
  await mock.listen({host: '127.0.0.1', port});
  try {
    await t.test('parallel taking + concurrent submitting, cap 10 then wait for release', async () => {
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
        assert.equal(s0.maxPending, 10, 'default in-flight cap must be 10');
        await new Promise((r) => setTimeout(r, 650));
        assert.throws(() => task.autoStart({target: 1}), (e) => e.code === 'TASK_RUSH_RUNNING', 'auto and rush are mutually exclusive');
        const mid = task.rushStatus();
        assert.ok(mid.pending <= 10, 'in-flight tasks never exceed 10, got ' + mid.pending);
        assert.ok(samples.maxPending <= 10, 'sampled pending never exceeded 10');
        assert.ok(samples.maxSubmitting > 1, 'submission must be multi-threaded, max=' + samples.maxSubmitting);
        assert.ok(samples.maxSubmitting <= 10, 'concurrent submissions must not exceed cap');
        assert.ok(maxConcurrentSubmits > 1, 'real submit requests must overlap');
        assert.ok(samples.sawWaiting, 'must wait for submissions to release a slot when cap reached');
        assert.ok(samples.sawTakeWhileSubmitting, 'taking must proceed while submissions are in flight');
        assert.ok(takeCount > 10, 'after submissions free slots, taking must continue, taken=' + takeCount);
        assert.ok(mid.completed > 0, 'tasks are actually completed');
        // 领取与提交是同一段时间内同时发生的（不是先抢够再提交）
        assert.ok(mid.taken > mid.completed || mid.submitting.length > 0 || takeCount > 10);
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
      // 每个完成任务都提交了 page1 与 page2（V11.7 多页并发，到达顺序不保证，按页号排序比较）
      const byTask = new Map();
      for (const s of submitLog) {
        if (!byTask.has(s.taskId)) byTask.set(s.taskId, []);
        byTask.get(s.taskId).push(s.page);
      }
      assert.ok(byTask.size >= 5, 'multiple distinct tasks were submitted');
      for (const [id, pages] of byTask) assert.deepEqual([...pages].sort(), [1, 2], 'task ' + id + ' submitted page 1 and 2');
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
      await task.rushStart({target: 2, intervalMs: 0, takeConcurrency: 5});
      await waitFor(() => !task.rushStatus().running, 10000);
      const s = task.rushStatus();
      assert.equal(s.running, false);
      assert.equal(s.completed, 2);
      assert.equal(s.taken, 2);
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

    await t.test('V11.7 FIFO: earliest taken tasks are submitted first, pages of one task overlap', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      submitDelayMs = 80;
      maxConcurrentSubmits = 0;
      const s0 = await task.rushStart({target: 0, intervalMs: 0, maxPending: 5, submitConcurrency: 2});
      assert.equal(s0.maxPending, 2);
      assert.equal(s0.submitConcurrency, 2);
      assert.equal(s0.pageParallel, true, 'multi-page parallel acceleration is on by default');
      try {
        await waitFor(() => task.rushStatus().completed >= 4, 10000);
        const mid = task.rushStatus();
        assert.ok(mid.submitting.length <= 2, 'submitConcurrency caps concurrent submissions, got ' + mid.submitting.length);
        assert.ok(Array.isArray(mid.queue), 'status exposes the FIFO submission queue');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
      }
      // 按首次提交请求记录任务顺序：必须是领取顺序 RUSH1, RUSH2, ...
      const firstSeen = [];
      for (const s of submitLog) if (!firstSeen.includes(s.taskId)) firstSeen.push(s.taskId);
      const nums = firstSeen.map((id) => Number(String(id).replace('RUSH', '')));
      assert.ok(nums.length >= 4, 'enough tasks to observe ordering, got ' + nums.length);
      for (let i = 1; i < nums.length; i++) {
        assert.ok(nums[i] >= nums[i - 1], 'FIFO violated: ' + firstSeen.join(' -> '));
      }
      // 同一任务的 page1 与 page2 请求时间区间重叠 = 多页并发加速生效
      const byTask = new Map();
      for (const s of submitLog) {
        if (!byTask.has(s.taskId)) byTask.set(s.taskId, []);
        byTask.get(s.taskId).push(s);
      }
      let overlapping = 0;
      for (const recs of byTask.values()) {
        const p1 = recs.find((r) => r.page === 1), p2 = recs.find((r) => r.page === 2);
        if (p1 && p2 && p1.start < p2.end && p2.start < p1.end) overlapping++;
      }
      assert.ok(overlapping >= 3, 'pages of a task must be submitted concurrently, overlapping=' + overlapping);
      assert.ok(maxConcurrentSubmits > 2, 'page-level concurrency increases real overlapping submits, max=' + maxConcurrentSubmits);
      assert.ok(task.rushStatus().failed === 0, 'happy path has no failures');
    });

    await t.test('V11.7 submitConcurrency is validated and pageParallel can be turned off', async () => {
      await task.taskLogin('tester', 'right');
      assert.throws(() => task.rushStart({submitConcurrency: 21}), (e) => e.code === 'TASK_RUSH_INVALID_SUBMIT_CONCURRENCY');
      takeCount = 0;
      submitLog.length = 0;
      submitDelayMs = 50;
      maxConcurrentSubmits = 0;
      const s0 = await task.rushStart({submitConcurrency: 1, pageParallel: false});
      assert.equal(s0.submitConcurrency, 1);
      assert.equal(s0.pageParallel, false);
      try {
        await waitFor(() => task.rushStatus().completed >= 2, 10000);
        assert.ok(task.rushStatus().submitting.length <= 1, 'only one task submitted at a time');
        assert.equal(maxConcurrentSubmits, 1, 'serial mode never overlaps submit requests');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
      }
      const byTask = new Map();
      for (const s of submitLog) {
        if (!byTask.has(s.taskId)) byTask.set(s.taskId, []);
        byTask.get(s.taskId).push(s);
      }
      let overlapping = 0;
      for (const recs of byTask.values()) {
        const p1 = recs.find((r) => r.page === 1), p2 = recs.find((r) => r.page === 2);
        if (p1 && p2 && p1.start < p2.end && p2.start < p1.end) overlapping++;
      }
      assert.equal(overlapping, 0, 'serial mode submits pages one after another');
    });

    await t.test('V11.8 takeConcurrency runs N parallel taking threads without breaking the in-flight cap', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      takeDelayMs = 60;
      submitDelayMs = 20;
      activeTakes = 0;
      maxConcurrentTakes = 0;
      const samples = {maxPending: 0, maxTaking: 0};
      const sampler = setInterval(() => {
        const s = task.rushStatus();
        samples.maxPending = Math.max(samples.maxPending, s.pending);
        samples.maxTaking = Math.max(samples.maxTaking, s.taking);
      }, 10);
      try {
        const s0 = await task.rushStart({target: 0, intervalMs: 0, maxPending: 5, takeConcurrency: 3, submitConcurrency: 5});
        assert.equal(s0.takeConcurrency, 3, 'status exposes configured taking threads');
        assert.ok(s0.taking >= 0 && s0.taking <= 3, 'status exposes reserved taking requests within thread count');
        await waitFor(() => task.rushStatus().completed >= 3, 10000);
        assert.ok(maxConcurrentTakes > 1, 'real take requests must overlap, max=' + maxConcurrentTakes);
        assert.ok(maxConcurrentTakes <= 3, 'taking threads must not exceed takeConcurrency');
        assert.ok(samples.maxTaking > 0, 'status reports in-flight taking requests');
        assert.ok(samples.maxPending <= 5, 'in-flight cap is never broken by parallel taking, got ' + samples.maxPending);
        assert.ok(task.rushStatus().pending <= 5);
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        clearInterval(sampler);
        takeDelayMs = 0;
      }
      assert.ok(task.rushStatus().logs.some((l) => l.msg.includes('领取 3 线程')), 'startup log records taking thread count');
    });

    await t.test('V11.8 default taking is single-threaded and takeConcurrency is validated', async () => {
      await task.taskLogin('tester', 'right');
      assert.throws(() => task.rushStart({takeConcurrency: 21}), (e) => e.code === 'TASK_RUSH_INVALID_TAKE_CONCURRENCY');
      takeCount = 0;
      takeDelayMs = 40;
      submitDelayMs = 20;
      activeTakes = 0;
      maxConcurrentTakes = 0;
      try {
        const s0 = await task.rushStart({submitConcurrency: 5});
        assert.equal(s0.takeConcurrency, 1, 'default taking stays single-threaded for backward compatibility');
        await waitFor(() => task.rushStatus().completed >= 2, 10000);
        assert.equal(maxConcurrentTakes, 1, 'default mode never overlaps take requests');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        takeDelayMs = 0;
      }
    });

    await t.test('V11.14 stopping mid-take reports 0 pending / 0 taking, never -1', async () => {
      await task.taskLogin('tester', 'right');
      takeDelayMs = 120; // 让领取请求处于飞行中时再停止，触发预约名额清零竞态
      submitDelayMs = 20;
      const samples = {minPending: 999, minTaking: 999};
      const sampler = setInterval(() => {
        const s = task.rushStatus();
        samples.minPending = Math.min(samples.minPending, s.pending);
        samples.minTaking = Math.min(samples.minTaking, s.taking);
      }, 5);
      try {
        await task.rushStart({maxPending: 5, takeConcurrency: 3, submitConcurrency: 5});
        await new Promise((r) => setTimeout(r, 60));
        task.rushStop();
        await waitFor(() => !task.rushStatus().running, 15000);
        const s = task.rushStatus();
        assert.equal(s.pending, 0, 'stopped rush reports 0 in-flight tasks');
        assert.equal(s.taking, 0, 'stopped rush reports 0 taking requests');
        assert.ok(samples.minPending >= 0, 'pending never goes negative, got ' + samples.minPending);
        assert.ok(samples.minTaking >= 0, 'taking never goes negative, got ' + samples.minTaking);
      } finally {
        clearInterval(sampler);
        takeDelayMs = 0;
      }
    });

    await t.test('V11.16 failed submissions are retried instead of being discarded forever', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      takeDelayMs = 0;
      submitDelayMs = 20;
      submitFailFirst = 2; // 首个任务的两页都只返回 page complete
      try {
        await task.rushStart({target: 0, maxPending: 5, takeConcurrency: 1, submitConcurrency: 1});
        await waitFor(() => task.rushStatus().completed >= 2, 10000);
        const s = task.rushStatus();
        assert.ok(s.submit.retried >= 1, 'submit metrics record retries, got ' + s.submit.retried);
        assert.ok(s.logs.some((l) => l.msg.includes('次重试排队')), 'retry is visible in rush logs');
        assert.ok(s.submit.discarded === 0, 'a transient failure does not permanently discard a task');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        submitFailFirst = 0;
      }
    });

    await t.test('V11.16 a slow page no longer holds the whole task until timeout', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      takeDelayMs = 0;
      submitDelayMs = 20;
      slowPageMs = 1500; // page 1 远慢于 page 2
      const started = Date.now();
      try {
        await task.rushStart({target: 0, maxPending: 5, takeConcurrency: 1, submitConcurrency: 1});
        await waitFor(() => task.rushStatus().completed >= 1, 6000);
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 1000, 'task completes as soon as one page reports task complete, elapsed=' + elapsed + 'ms');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        slowPageMs = 0;
        submitDelayMs = 80;
      }
    });

    await t.test('V11.17 taking stays a reservation; submissions start with the first taken task and overlap taking throughout', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      takeDelayMs = 60;    // 领取请求慢，模拟官方领取通道
      submitDelayMs = 150; // 提交更慢，模拟官方提交拥塞
      delayJitter = true;  // V11.19：真实 RTT 有抖动，避免等延迟让 10 线程齐射/齐完成变成假同步波峰
      activeTakes = 0; maxConcurrentTakes = 0;
      activeSubmits = 0; maxConcurrentSubmits = 0;
      const samples = {maxTaking: 0, maxTotal: 0, maxSubmitting: 0, submitWhileTaking: false};
      const sampler = setInterval(() => {
        const s = task.rushStatus();
        samples.maxTaking = Math.max(samples.maxTaking, s.taking);
        samples.maxTotal = Math.max(samples.maxTotal, s.pending + s.taking);
        samples.maxSubmitting = Math.max(samples.maxSubmitting, s.submitting.length);
        if (s.submitting.length && s.taking > 0) samples.submitWhileTaking = true;
      }, 5);
      try {
        const startedAt = Date.now();
        const s0 = await task.rushStart({maxPending: 10, takeConcurrency: 10, submitConcurrency: 10});
        assert.equal(s0.takeLimit, 10, 'V11.19: all configured taking threads may be in flight at once within the cap');
        await waitFor(() => task.rushStatus().completed >= 4, 15000);
        const s = task.rushStatus();
        assert.ok(samples.maxTaking <= 10, 'taking requests never exceed the configured threads/cap, got ' + samples.maxTaking);
        assert.ok(s.takeCalls > 0 && s.takeFails === 0, 'take request counters track the firehose without failures');
        assert.ok(samples.maxTotal <= 10, 'pending + taking never exceeds cap, got ' + samples.maxTotal);
        assert.ok(s.pending + s.taking <= 10, 'current status respects the shared cap');
        assert.ok(submitLog.length, 'tasks grabbed by taking are dispatched to the submit pool');
        const firstSubmitMs = submitLog[0].start - startedAt;
        assert.ok(firstSubmitMs < 400, 'first submission fires right after the first take returns (take RTT 60ms), no batch wait: ' + firstSubmitMs + 'ms');
        assert.ok(samples.submitWhileTaking, 'submission runs while taking requests are in flight');
        assert.ok(samples.maxSubmitting > 1, 'submissions are parallel throughout, max=' + samples.maxSubmitting);
        assert.ok(maxConcurrentSubmits > 1, 'real submit requests overlap');
        assert.ok(maxConcurrentTakes > 1, 'taking also stays parallel, max=' + maxConcurrentTakes);
        assert.ok(maxConcurrentTakes > 5, 'V11.19: no half-reservation gate — more than half the threads fire at once, max=' + maxConcurrentTakes);
        assert.ok(maxConcurrentTakes <= 10, 'taking stays bounded by configured threads');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        clearInterval(sampler);
        delayJitter = false;
        takeDelayMs = 0;
        submitDelayMs = 80;
      }
    });

    await t.test('rush checks missing, completed, pending and expired by ID before resuming', async () => {
      for (const status of ['completed', 'pending', 'expired']) {
        await task.taskLogin('tester', 'right');
        takeCount = 0;
        rejectNext = true;
        submitLog.length = 0;
        listRows = [];
        try {
          task.rushStart({target:2, maxPending:1, pageParallel:false});
          await waitFor(() => task.rushStatus().discarded === 1);
          assert.equal(task.rushStatus().completed, 0);
          assert.equal(takeCount, 1);
          listRows = [{task:{id:'RUSH1', link:'http://127.0.0.1:' + port + '/naver?query=q1&pagingIndex=1',pageList:[2]}, status}];
          await waitFor(() => !task.rushStatus().running, 9000);
          const s = task.rushStatus();
          assert.equal(s.completed, 2);
          assert.equal(s.taken, status === 'expired' ? 3 : 2);
          assert.equal(s.discarded, 0);
          assert.equal(s.closed, status === 'expired' ? 1 : 0);
          assert.deepEqual(submitLog.filter(x=>x.taskId==='RUSH1').map(x=>x.page),status==='pending' ? [1,2] : [1]);
        } finally {
          listRows = [];
          if (task.rushStatus().running) { task.rushStop(); await waitFor(() => !task.rushStatus().running); }
        }
      }
    });

    await t.test('legacy pending row may requeue again after a failed reconciliation submission', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      submitFailFirst = 9;
      listRows = [{task:{id:'RUSH1', link:'http://127.0.0.1:' + port + '/naver?query=q1&pagingIndex=1',pageList:[2]}}];
      try {
        task.rushStart({target:1, maxPending:1, pageParallel:false});
        await waitFor(() => !task.rushStatus().running, 14000);
        assert.equal(task.rushStatus().completed, 1);
        assert.equal(takeCount, 1);
        assert.deepEqual(submitLog.map(r=>r.page),[1,2,1,2,1,2,1,2,2,2]);
      } finally {
        listRows = [];
        submitFailFirst = 0;
        if (task.rushStatus().running) { task.rushStop(); await waitFor(() => !task.rushStatus().running); }
      }
    });

    await t.test('deadline blocks late completion and replacement takes', async () => {
      for (const offset of [-1000, 400]) {
        await task.taskLogin('tester', 'right');
        deadlineOffset = offset;
        submitDelayMs = 1200;
        submitLog.length = 0;
        try {
          task.rushStart({maxPending: 1});
          await waitFor(() => task.rushStatus().discarded === 1, 2500);
          const s = task.rushStatus();
          assert.match(s.pauseReason, /截止/);
          assert.equal(s.completed, 0);
          assert.equal(s.takeCalls, 1);
          assert.equal(submitLog.length, offset < 0 ? 0 : 2);
        } finally {
          deadlineOffset = null;
          submitDelayMs = 80;
          task.rushStop();
          await waitFor(() => !task.rushStatus().running);
        }
      }
    });

    await t.test('ambiguous take stays paused even with no local tasks', async () => {
      await task.taskLogin('tester', 'right');
      badReply = true;
      try {
        task.rushStart({takeConcurrency: 1});
        await waitFor(() => task.rushStatus().unknownTakes === 1);
        await new Promise(r => setTimeout(r, 650));
        assert.equal(task.rushStatus().takeCalls, 1);
        assert.match(task.rushStatus().pauseReason, /领取结果不明/);
      } finally {
        badReply = false;
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
      }
    });

    await t.test('V11.19 take failures retry immediately without exponential backoff', async () => {
      await task.taskLogin('tester', 'right');
      takeCount = 0;
      submitLog.length = 0;
      takeDelayMs = 0;
      submitDelayMs = 20;
      takeInvalidFirst = 3; // 前 3 次领取返回空任务（TASK_INVALID），旧退避会等 300+600+1200ms
      const started = Date.now();
      try {
        await task.rushStart({maxPending: 5, takeConcurrency: 1, submitConcurrency: 3});
        await waitFor(() => submitLog.length > 0, 4000);
        const firstSubmitMs = Date.now() - started;
        const s = task.rushStatus();
        assert.equal(s.takeFails >= 3, true, 'invalid takes are counted as failures, got ' + s.takeFails);
        assert.ok(s.takeCalls >= 4, 'take loop keeps firing: 3 failures + at least 1 success, got ' + s.takeCalls);
        assert.ok(firstSubmitMs < 1000, 'first submit starts right after immediate retries, took ' + firstSubmitMs + 'ms');
      } finally {
        task.rushStop();
        await waitFor(() => !task.rushStatus().running);
        takeInvalidFirst = 0;
        submitDelayMs = 80;
      }
    });

    await t.test('rush requires login and validates maxPending', async () => {
      task.taskLogout();
      assert.throws(() => task.rushStart({target: 1}), (e) => e.code === 'TASK_NOT_LOGGED_IN');
      await task.taskLogin('tester', 'right');
      assert.throws(() => task.rushStart({maxPending: 0}), (e) => e.code === 'TASK_RUSH_INVALID_MAX_PENDING');
      assert.throws(() => task.rushStart({maxPending: 21}), (e) => e.code === 'TASK_RUSH_INVALID_MAX_PENDING');
    });
  } finally {
    // V11.16：提前完成会留下后台页请求/keep-alive 连接，先主动断开再关闭 mock，避免 close 长等。
    mock.server.closeAllConnections?.();
    await mock.close();
  }
});
