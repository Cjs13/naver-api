import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const submitted = [];
let nextTaskMode = 'normal'; // normal | firstDone | unknown
let takeFailDesc = null; // 非空时模拟平台拒绝，验证原始 desc 透传
const mock = Fastify({logger: false});
mock.post('/api/ve/7a3d1f597baf', async (req) => {
  if (req.body?.pwd === 'wrong') return {res: {code: '401', desc: 'user or pwd error'}, output: null};
  return {res: {code: '200', desc: null}, output: {tk: 'tk-test', ul: 2}};
});
// 官方任务列表：output 为数组，字段为 task.* / time.*（前端再映射成 taskId/taskUrl 等）。
let lastListHeaders = null;
let listCallCount = 0;
mock.get('/api/ve/0660eeaca518', async (req) => {
  listCallCount++;
  lastListHeaders = req.headers;
  if (req.headers.authorization !== 'Bearer tk-test') return {res: {code: '401', desc: 'bad token'}, output: null};
  const link = (q) => `http://127.0.0.1:${port}/naver?query=${q}&pagingIndex=1`;
  return {res: {code: '200', desc: null}, output: [
    {task: {id: 'TASK1', link: link('x'), pageList: [1, 2]}, time: {take: '2026-12-09 03:00:00', dead: '2099-01-01 00:00:00'}},
    {task: {id: 'TASK2', link: link('y'), pageList: [1, 2]}, time: {take: '2026-12-09 03:05:00', dead: '2099-01-01 00:00:00'}},
  ]};
});
mock.get('/api/ve/362b39b733dd', async (req) => {
  if (req.headers.authorization !== 'Bearer tk-test') return {res: {code: '401', desc: 'bad token'}, output: null};
  if (takeFailDesc) return {res: {code: '500', desc: takeFailDesc}, output: null};
  return {res: {code: '200', desc: null}, output: {
    task: {id: 'TASK1', link: `http://127.0.0.1:${port}/naver?query=x&pagingIndex=1`, pageList: [1, 2, 3]},
    time: {take: '2026-12-09 03:00:00', dead: '2099-01-01 00:00:00', begin: null},
  }};
});
mock.post('/api/ve/dd56a31a7b86', async (req) => {
  const page = req.body?.res?.page;
  submitted.push({page, taskId: req.body?.res?.taskId, link: req.body?.res?.link, source: req.body?.res?.source, dataType: typeof req.body?.res?.data});
  if (nextTaskMode === 'unknown') return {res: {code: '200'}, output: {}};
  const taskComplete = nextTaskMode === 'firstDone' ? page === 1 : page >= 2;
  return {res: {code: '200', desc: null}, output: {id: req.body?.res?.taskId ?? 'TASK1', result: 'SUCCESS', desc: taskComplete ? 'task complete' : 'page complete'}};
});
let queryMode = 'normal'; // normal | rateLimited | rejected
let lastQueryRawUrl = '';
mock.get('/api/ve/90e72d64ee30', async (req) => {
  lastQueryRawUrl = req.raw.url;
  if (req.headers.authorization !== 'Bearer tk-test') return {res: {code: '401', desc: 'bad token'}, output: null};
  if (queryMode === 'rateLimited') return {res: {code: '300', desc: '請不要頻繁請求'}, output: null};
  if (queryMode === 'rejected') return {res: {code: '500', desc: 'server error'}, output: null};
  return {res: {code: '200', desc: null}, output: {cc: 3, cr: '75.00%', tc: 4, un: 'tester'}};
});
mock.get('/naver', async () => ({products: [{id: 1}]}));

const port = 19092;
const testDataRoot = mkdtempSync(join(tmpdir(), 'naver-task-test-'));
process.env.NAVER_DATA_ROOT = testDataRoot;
process.env.NAVER_INSTANCE = 'test';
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

// 注入分页抓取器：模拟从任务 link 的 query 关键词走新接口抓到的原始 JSON。
const fetcherCalls = [];
const injectedFetcher = ({query, page}) => {
  fetcherCalls.push({query, page});
  return JSON.stringify({data: {hasMore: page < 3, cursor: String(page + 30), data: [
    {card: {product: {nvMid: String(page * 100), productName: query + ' item ' + page}}},
  ]}});
};
task.__setPageFetcher(injectedFetcher);

test('task platform full flow', async (t) => {
  await mock.listen({host: '127.0.0.1', port});
  try {
    await t.test('login checks res.code even when HTTP status is 200', async () => {
      assert.equal((await task.taskStatus()).loggedIn, false);
      await assert.rejects(() => task.taskLogin('u', 'wrong'), (e) => e.code === 'USER_OR_PWD_ERROR');
      const login = await task.taskLogin('tester', 'right');
      assert.equal(login.ok, true);
      assert.equal(login.user, 'tester');
      assert.equal((await task.taskStatus()).loggedIn, true);
    });


    await t.test('task list uses official endpoint and maps nested fields', async () => {
      const r = await task.taskList();
      assert.equal(r.total, 2);
      assert.deepEqual(r.tasks.map((x) => x.taskId), ['TASK1', 'TASK2']);
      assert.equal(r.tasks[0].link.includes('query=x'), true);
      assert.equal(r.tasks[0].take, '2026-12-09 03:00:00');
      assert.equal(r.tasks[0].dead, '2099-01-01 00:00:00');
      assert.deepEqual(r.tasks[0].pageList, [1, 2]);
      assert.equal(lastListHeaders.authorization, 'Bearer tk-test');
      assert.equal(lastListHeaders.referer, `http://127.0.0.1:${port}/task_list`);
      assert.equal(lastListHeaders.accept, 'application/json, text/plain, */*');
    });

    await t.test('query account stats returns normalized totals/rate', async () => {
      // 模拟 datetime-local 在秒为 00 时读回的 16 位值，后端必须补成 19 位再转发官方。
      const r = await task.taskQueryStats('2026-12-09 00:00', '2026-12-09 23:59:59');
      assert.equal(r.total, 4);
      assert.equal(r.completed, 3);
      assert.equal(r.rate, '75.00%');
      assert.equal(r.user, 'tester');
      assert.equal(r.st, '2026-12-09 00:00:00');
      // 必须与官方 cURL 完全一致：et 在前、st 在后、空格用 +、值无引号、秒必须补齐。
      assert.equal(lastQueryRawUrl, '/api/ve/90e72d64ee30?et=2026-12-09+23:59:59&st=2026-12-09+00:00:00');
    });

    await t.test('query rejects bad time format and wrong order', async () => {
      await assert.rejects(() => task.taskQueryStats('12-09', '2026-12-09 23:59:59'), (e) => e.code === 'TASK_QUERY_INVALID_TIME');
      await assert.rejects(() => task.taskQueryStats('2026-12-10 00:00:00', '2026-12-09 23:59:59'), (e) => e.code === 'TASK_QUERY_TIME_ORDER');
    });

    await t.test('query surfaces rate limit (300) as TASK_QUERY_TOO_FAST', async () => {
      const prev = queryMode;
      queryMode = 'rateLimited';
      try {
        await assert.rejects(() => task.taskQueryStats('2026-12-09 00:00:00', '2026-12-09 23:59:59'), (e) => e.code === 'TASK_QUERY_TOO_FAST');
      } finally { queryMode = prev; }
    });

    await t.test('take task returns id, link, pageList and refreshed task list', async () => {
      const r = await task.taskTake();
      assert.equal(r.task.taskId, 'TASK1');
      assert.deepEqual(r.task.pageList, [1, 2, 3]);
      assert.match(r.task.link, /pagingIndex=1/);
      assert.equal(r.task.remainingSeconds > 0, true);
      assert.equal(r.total, 2);
      assert.deepEqual(r.tasks.map((x) => x.taskId), ['TASK1', 'TASK2']);
      assert.equal(r.listError, null);
    });

    await t.test('platform rejection surfaces original desc as detail (Chinese not swallowed)', async () => {
      const prev = takeFailDesc;
      takeFailDesc = '今日領取次數已達上限';
      try {
        await assert.rejects(() => task.taskTake(), (e) => {
          assert.equal(e.detail, '今日領取次數已達上限');
          assert.equal(e.message, '今日領取次數已達上限'); // PublicError extends Error
          return true;
        });
      } finally { takeFailDesc = prev; }
    });

    await t.test('page link uses identity pagingIndex mapping and fetch uses link query', async () => {
      fetcherCalls.length = 0;
      const f = await task.taskFetchPage(2);
      assert.equal(new URL(f.url).searchParams.get('pagingIndex'), '2');
      const parsed = JSON.parse(f.data);
      assert.equal(parsed.data.data[0].card.product.productName, 'x item 2');
      assert.equal(fetcherCalls.length > 0, true);
      assert.equal(fetcherCalls.every((c) => c.query === 'x'), true);
    });

    await t.test('submit uses page-matched link, string data, and task complete stops the loop', async () => {
      submitted.length = 0;
      const r1 = await task.taskSubmitPage(1);
      assert.equal(r1.pageComplete, true);
      assert.equal(r1.taskComplete, false);
      await assert.rejects(() => task.taskSubmitPage(1), (e) => e.code === 'TASK_PAGE_ALREADY_SUBMITTED');
      const r2 = await task.taskSubmitPage(2);
      await assert.rejects(() => task.taskSubmitPage(3), (e) => e.code === 'TASK_ALREADY_SUBMITTED');
      assert.equal(r2.taskComplete, true);

      const done = [];
      for (const page of [1, 2, 3]) {
        const r = page === 1 ? r1 : r2;
        done.push(r);
        if (r.taskComplete) break;
      }
      assert.equal(done.length, 2);
      assert.equal(submitted.length, 2);
      assert.deepEqual(submitted.map((x) => x.page), [1, 2]);
      assert.equal(submitted.every((x) => x.taskId === 'TASK1' && x.source === 'api' && x.dataType === 'string'), true);
      // 提交的 link 的 pagingIndex 必须跟随 page（page=2 时用 pagingIndex=2）
      assert.equal(submitted.every((x) => new URL(x.link).searchParams.get('pagingIndex') === String(x.page)), true);
    });

    await t.test('submit all iterates every task in the list', async () => {
      await task.taskLogin('batch-tester', 'right');
      await task.taskList();
      submitted.length = 0;
      const r = await task.taskSubmitAll();
      assert.equal(r.total, 2);
      assert.equal(r.completed, 2);
      assert.deepEqual(r.results.map((x) => x.taskId), ['TASK1', 'TASK2']);
      assert.deepEqual(submitted.map((x) => x.taskId), ['TASK1', 'TASK1', 'TASK2', 'TASK2']);
      assert.deepEqual(submitted.map((x) => x.page), [1, 2, 1, 2]);
      assert.equal(submitted.every((x) => x.source === 'api' && x.dataType === 'string'), true);
      assert.equal(submitted.every((x) => new URL(x.link).searchParams.get('pagingIndex') === String(x.page)), true);
    });

    const waitFor = async (pred, timeout = 5000) => {
      const start = Date.now();
      while (!pred()) {
        if (Date.now() - start > timeout) throw new Error('timeout waiting for condition');
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    await t.test('auto loop completes target tasks and stops at task complete', async () => {
      await task.taskLogin('auto-tester', 'right');
      nextTaskMode = 'normal';
      submitted.length = 0;
      const s0 = await task.autoStart({target: 2, intervalMs: 0});
      assert.equal(s0.running, true);
      await waitFor(() => !task.autoStatus().running);
      const s = task.autoStatus();
      assert.equal(s.completed, 2);
      assert.equal(s.failed, 0);
      assert.equal(s.running, false);
      // pageList=[1,2,3]，但 page2 就 task complete，page3 不该被提交
      assert.deepEqual(submitted.map((x) => x.page), [1, 2, 1, 2]);
      assert.equal(s.logs.some((l) => l.msg.includes('task complete')), true);
    });

    await t.test('auto loop skips later pages when first page returns task complete', async () => {
      await task.taskLogin('first-page-tester', 'right');
      nextTaskMode = 'firstDone';
      submitted.length = 0;
      await task.autoStart({target: 1, intervalMs: 0});
      await waitFor(() => !task.autoStatus().running);
      assert.deepEqual(submitted.map((x) => x.page), [1]);
      assert.equal(task.autoStatus().completed, 1);
      nextTaskMode = 'normal';
    });

    await t.test('auto stop interrupts an infinite loop', async () => {
      await task.taskLogin('tester', 'right');
      await task.autoStart({target: 0, intervalMs: 30000});
      await task.autoStop();
      await waitFor(() => !task.autoStatus().running);
      assert.equal(task.autoStatus().running, false);
    });

    await t.test('V7 reuses a single HTTP dispatcher across requests', async () => {
      await task.taskLogin('tester', 'right');
      const d1 = task.__dispatcherIdentity();
      await task.taskList();
      const d2 = task.__dispatcherIdentity();
      assert.equal(d1, d2, 'dispatcher must be cached, not recreated per request');
    });

    await t.test('V7 take with refreshList:false does not call the list endpoint', async () => {
      await task.taskLogin('tester', 'right');
      const c0 = listCallCount;
      const r = await task.taskTake({refreshList: false});
      assert.equal(listCallCount, c0, 'no extra list request when refreshList:false');
      assert.equal(r.task.taskId, 'TASK1');
    });

    await t.test('V7 take with refreshList:true still refreshes the list', async () => {
      await task.taskLogin('tester', 'right');
      const c0 = listCallCount;
      await task.taskTake();
      assert.equal(listCallCount, c0 + 1, 'manual take still refreshes and displays list');
    });

    await t.test('V7 template skeleton substitution leaves no placeholders', async () => {
      await task.taskLogin('tester', 'right');
      await task.taskTake({refreshList: false});
      task.__setPageFetcher(null);
      try {
        const f = await task.taskFetchPage(2);
        assert.equal(f.data.includes('@@NAVER_TPL'), false, 'no placeholder tokens may remain');
        const parsed = JSON.parse(f.data);
        assert.equal(parsed.searchParam.query, 'x');
        assert.equal(parsed.searchParam.pagingIndex, 2);
        assert.equal(parsed.shoppingResult.query, 'x');
      } finally { task.__setPageFetcher(injectedFetcher); }
    });

    await t.test('V7 submit all skips already completed tasks', async () => {
      await task.taskLogin('dedupe-tester', 'right');
      await task.taskList();
      submitted.length = 0;
      nextTaskMode = 'normal';
      const first = await task.taskSubmitAll();
      assert.equal(first.completed, 2);
      assert.equal(submitted.length, 4);
      submitted.length = 0;
      const second = await task.taskSubmitAll();
      assert.equal(second.completed, 0);
      assert.equal(second.results.every((x) => x.skipped), true);
      assert.equal(submitted.length, 0, 'completed tasks must not be submitted again');
    });

    await t.test('unknown acknowledgement blocks resubmission from another session for the same account', async () => {
      await task.taskLogin('uncertain-tester', 'right');
      await task.taskTake();
      const second = task.createTaskPlatform();
      await second.taskLogin('uncertain-tester', 'right');
      await second.taskTake();
      const before = submitted.length;
      nextTaskMode = 'unknown';
      try {
        const outcomes = await Promise.allSettled([task.taskSubmitPage(1), second.taskSubmitPage(1)]);
        assert(outcomes.every(r => r.status === 'rejected' && r.reason.code === 'TASK_SUBMISSION_UNCERTAIN'));
        await assert.rejects(() => second.taskSubmitPage(2), (e) => e.code === 'TASK_SUBMISSION_UNCERTAIN');
        assert.equal(submitted.length, before + 1);
      } finally { nextTaskMode = 'normal'; }
    });

    await t.test('V11.15 submit pool is separate from the general pool and both are reused', async () => {
      await task.taskLogin('pool-tester', 'right');
      await task.taskTake({refreshList: false});
      const g1 = task.__dispatcherIdentity(), s1 = task.__submitDispatcherIdentity();
      assert.notEqual(g1, s1, 'large submit bodies must not share the general connection pool');
      await task.taskSubmitPage(1);
      assert.equal(task.__dispatcherIdentity(), g1, 'general pool stays cached');
      assert.equal(task.__submitDispatcherIdentity(), s1, 'submit pool stays cached');
    });

    await t.test('V11.15 submit stats expose bytes, build time and round-trip timing', async () => {
      await task.taskLogin('stats-tester', 'right');
      const before = task.taskSubmitStats();
      assert.equal(before.timeoutMs, 8000);
      await task.taskTake({refreshList: false});
      await task.taskSubmitPage(1);
      const after = task.taskSubmitStats();
      assert.equal(after.count, before.count + 1);
      assert.ok(after.avgBytes > 0, 'uploaded bytes are recorded');
      assert.ok(after.avgBuildMs >= 0 && after.maxRequestMs >= 0);
      assert.ok(after.requestMs >= before.requestMs);
    });

    await t.test('V11.15 engine status exposes submit stats', async () => {
      const s = task.rushStatus(), a = task.autoStatus();
      assert.equal(s.submit.timeoutMs, 8000);
      assert.equal(a.submit.timeoutMs, 8000);
      assert.equal(s.submit.count, a.submit.count);
    });

    await t.test('auto start requires login', async () => {
      task.taskLogout();
      assert.throws(() => task.autoStart({target: 1}), (e) => e.code === 'TASK_NOT_LOGGED_IN');
    });

    await t.test('logout clears in-memory credentials', async () => {
      task.taskLogout();
      assert.equal((await task.taskStatus()).loggedIn, false);
      await assert.rejects(() => task.taskTake(), (e) => e.code === 'TASK_NOT_LOGGED_IN');
    });
  } finally {
    await mock.close();
    rmSync(testDataRoot, {recursive: true, force: true});
  }
});
