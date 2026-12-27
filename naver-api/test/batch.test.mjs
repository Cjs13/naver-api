import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import * as XLSX from 'xlsx';

const here = import.meta.dirname;
const url = (rel) => pathToFileURL(join(here, rel)).href;
const accountXlsx = await import(url('../src/account-xlsx.mjs'));

// ---- xlsx 解析 / 导出纯函数测试 ----
function makeXlsx(rows, sheetName = 'Sheet1') {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, {type: 'base64', bookType: 'xlsx'});
}

test('parseAccountsXlsx reads 账号/密码 columns and preserves special-character passwords', () => {
  const {parseAccountsXlsx} = accountXlsx;
  const b64 = makeXlsx([
    ['账号', '密码'],
    ['uJSweteBWFe1QBrv', 'Ma8!$7WtD!'],
    ['xNyBQVKyET6ESfkR', '+bw8$pEb15'],
    ['', 'nopwd'],          // 空账号跳过
    ['onlyUser', ''],       // 空密码跳过
  ]);
  const r = parseAccountsXlsx(b64);
  assert.equal(r.total, 2);
  assert.equal(r.sheet, 'Sheet1');
  assert.deepEqual(r.accounts, [
    {user: 'uJSweteBWFe1QBrv', pwd: 'Ma8!$7WtD!'},
    {user: 'xNyBQVKyET6ESfkR', pwd: '+bw8$pEb15'},
  ]);
  assert.equal(r.hasOwnerColumn, false);
});

test('parseAccountsXlsx reads optional 使用人员 column', () => {
  const {parseAccountsXlsx} = accountXlsx;
  const b64 = makeXlsx([
    ['账号', '密码', '使用人员'],
    ['userA', 'p@1', '扬'],
    ['userB', 'p@2', 'MAN'],
    ['userC', 'p@3', ''],   // 使用人员为空则不写入 owner 字段
  ]);
  const r = parseAccountsXlsx(b64);
  assert.equal(r.total, 3);
  assert.equal(r.hasOwnerColumn, true);
  assert.deepEqual(r.accounts, [
    {user: 'userA', pwd: 'p@1', owner: '扬'},
    {user: 'userB', pwd: 'p@2', owner: 'MAN'},
    {user: 'userC', pwd: 'p@3'},
  ]);
});

test('parseAccountsXlsx supports header aliases and skips empty sheets', () => {
  const {parseAccountsXlsx} = accountXlsx;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['x']]), 'Empty');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['username', 'password'],
    ['alice', 'p@ss#1'],
  ]), 'Accounts');
  const b64 = XLSX.write(wb, {type: 'base64', bookType: 'xlsx'});
  const r = parseAccountsXlsx(b64);
  assert.equal(r.sheet, 'Accounts');
  assert.deepEqual(r.accounts, [{user: 'alice', pwd: 'p@ss#1'}]);
  assert.throws(() => parseAccountsXlsx('not-a-real-xlsx'), /INVALID_XLSX|NO_ACCOUNTS_FOUND/);
});

test('buildResultXlsx emits required columns in order', () => {
  const {buildResultXlsx} = accountXlsx;
  const b64 = buildResultXlsx([
    {user: 'acc1', pwd: 'p@1', owner: '扬', st: '2026-12-01 00:00:00', et: '2026-12-10 23:59:59', total: 4, completed: 3, rate: '75.00%'},
  ], '2026-12-01 00:00:00', '2026-12-10 23:59:59');
  const wb = XLSX.read(b64, {type: 'base64'});
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header: 1});
  assert.deepEqual(rows[0], ['时间范围', '已完成数', '总完成数', '完成率', '账号', '密码', '使用人员']);
  assert.equal(rows[1][0], '2026-12-01 00:00:00 ~ 2026-12-10 23:59:59');
  assert.equal(rows[1][1], 3);
  assert.equal(rows[1][2], 4);
  assert.equal(rows[1][3], '75.00%');
  assert.equal(rows[1][4], 'acc1');
  assert.equal(rows[1][5], 'p@1');
  assert.equal(rows[1][6], '扬');
});

test('buildExportFilename uses query range and total completed, sanitizing Windows-illegal chars', () => {
  const {buildExportFilename} = accountXlsx;
  const rows = [
    {completed: 8, st: '2026-12-01 00:00:00', et: '2026-12-10 23:59:59'},
    {completed: 6, st: '2026-12-01 00:00:00', et: '2026-12-10 23:59:59'},
    {error: 'LOGIN_FAILED', completed: 99}, // 失败行不计入
  ];
  assert.equal(
    buildExportFilename(rows, '2026-12-01 00:00:00', '2026-12-10 23:59:59'),
    '2026-12-01_00-00-00_至_2026-12-10_23-59-59_总已完成14.xlsx'
  );
  // 空行时总已完成数为 0，时间缺省走占位符
  assert.equal(buildExportFilename([], '', ''), '未知_至_未知_总已完成0.xlsx');
});

// ---- batchAccountQuery：局部 tk，不污染全局 session ----
const mock = Fastify({logger: false});
let rateLimitedLoginCalls = 0;
mock.post('/api/ve/7a3d1f597baf', async (req) => {
  if (req.body?.pwd === 'wrong') return {res: {code: '401', desc: 'user or pwd error'}, output: null};
  if (req.body?.pwd === 'limited' && ++rateLimitedLoginCalls < 3) return {res: {code: '300', desc: '請不要頻繁請求'}, output: null};
  if (req.body?.pwd === 'limited-empty' && ++rateLimitedLoginCalls < 3) return {res: {code: '300', desc: null}, output: null};
  return {res: {code: '200', desc: null}, output: {tk: 'tk-' + req.body?.user, ul: 1}};
});
mock.get('/api/ve/90e72d64ee30', async (req) => {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer tk-')) return {res: {code: '401', desc: 'bad token'}, output: null};
  return {res: {code: '200', desc: null}, output: {cc: 7, tc: 10, cr: '70.00%', un: 'platformName'}};
});
const PORT = 19095;
process.env.TASK_PLATFORM_BASE = `http://127.0.0.1:${PORT}`;
await mock.listen({port: PORT, host: '127.0.0.1'});

const task = await import(url('../src/task-platform.mjs'));

test('batchAccountQuery logs in per account with isolated tk and returns stats', async () => {
  const r = await task.batchAccountQuery('alice', 'p@1', '2026-12-01 00:00', '2026-12-10 23:59:59');
  assert.deepEqual(
    {user: r.user, pwd: r.pwd, total: r.total, completed: r.completed, rate: r.rate, st: r.st, et: r.et},
    {user: 'alice', pwd: 'p@1', total: 10, completed: 7, rate: '70.00%', st: '2026-12-01 00:00:00', et: '2026-12-10 23:59:59'}
  );
  assert.equal(r.platformUser, 'platformName');
});

test('batchAccountQuery does not modify the shared task-platform session', async () => {
  assert.equal(task.taskStatus().loggedIn, false, 'batch query must not log in the global session');
  await task.batchAccountQuery('bob', 'p@2', '2026-12-01 00:00:00', '2026-12-10 23:59:59');
  assert.equal(task.taskStatus().loggedIn, false, 'global session stays logged out after batch query');
});

test('batchAccountQuery rejects login failure without poisoning session', async () => {
  await assert.rejects(
    () => task.batchAccountQuery('bad', 'wrong', '2026-12-01 00:00:00', '2026-12-10 23:59:59'),
    (e) => /USER_OR_PWD_ERROR|401/.test(e?.code || e?.message || '')
  );
  assert.equal(task.taskStatus().loggedIn, false);
});

test('batchAccountQueryMany limits concurrency and preserves input order', async () => {
  const accounts = Array.from({length: 8}, (_, i) => ({user: String(i), pwd: 'p', owner: 'o' + i}));
  let active = 0;
  let maxActive = 0;
  const result = await task.batchAccountQueryMany(accounts, '2026-12-01 00:00:00', '2026-12-10 23:59:59', {
    concurrency: 3,
    query: async (user, pwd, st, et) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, (8 - Number(user)) * 2));
      active--;
      return {user, pwd, st, et, total: 1, completed: 1, rate: '100.00%'};
    },
  });
  assert.equal(maxActive, 3);
  assert.deepEqual(result.rows.map((row) => row.user), accounts.map((account) => account.user));
  assert.deepEqual(result.rows.map((row) => row.owner), accounts.map((account) => account.owner));
  assert.equal(result.success, 8);
});

test('batchAccountQueryMany retries rate limits with platform-safe backoff', async () => {
  let calls = 0;
  const waits = [];
  const result = await task.batchAccountQueryMany([{user: 'retry', pwd: 'p'}], '2026-12-01 00:00:00', '2026-12-10 23:59:59', {
    query: async (user, pwd, st, et) => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('TASK_QUERY_TOO_FAST'), {code: 'TASK_QUERY_TOO_FAST'});
      return {user, pwd, st, et, total: 2, completed: 2, rate: '100.00%'};
    },
    wait: async (ms) => { waits.push(ms); },
  });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [3000, 6000]);
  assert.equal(result.rows[0].attempts, 3);
  assert.equal(result.success, 1);
});

test('batchAccountQueryMany retries traditional-Chinese login rate limits', async () => {
  rateLimitedLoginCalls = 0;
  const waits = [];
  const result = await task.batchAccountQueryMany([{user: 'limited', pwd: 'limited'}], '2026-12-01 00:00:00', '2026-12-10 23:59:59', {
    wait: async (ms) => { waits.push(ms); },
  });
  assert.equal(rateLimitedLoginCalls, 3);
  assert.deepEqual(waits, [3000, 6000]);
  assert.equal(result.success, 1);
  assert.equal(result.rows[0].attempts, 3);
});

test('batchAccountQueryMany retries code 300 even when the platform omits its description', async () => {
  rateLimitedLoginCalls = 0;
  const waits = [];
  const result = await task.batchAccountQueryMany([{user: 'limited-empty', pwd: 'limited-empty'}], '2026-12-01 00:00:00', '2026-12-10 23:59:59', {
    wait: async (ms) => { waits.push(ms); },
  });
  assert.equal(rateLimitedLoginCalls, 3);
  assert.deepEqual(waits, [3000, 6000]);
  assert.equal(result.success, 1);
  assert.equal(result.rows[0].attempts, 3);
});

test('batchAccountQueryMany does not retry deterministic login failures', async () => {
  let calls = 0;
  let waits = 0;
  const result = await task.batchAccountQueryMany([{user: 'bad', pwd: 'wrong'}], '2026-12-01 00:00:00', '2026-12-10 23:59:59', {
    query: async () => {
      calls++;
      throw Object.assign(new Error('USER_OR_PWD_ERROR'), {code: 'USER_OR_PWD_ERROR'});
    },
    wait: async () => { waits++; },
  });
  assert.equal(calls, 1);
  assert.equal(waits, 0);
  assert.equal(result.rows[0].errorCode, 'USER_OR_PWD_ERROR');
  assert.equal(result.rows[0].attempts, 1);
});

test.after(async () => { await mock.close(); });
