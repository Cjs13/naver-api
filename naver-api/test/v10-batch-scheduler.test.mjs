import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

process.env.NAVER_DATA_ROOT = mkdtempSync(join(tmpdir(), 'naver-v10-batch-'));
process.env.NAVER_INSTANCE = 'batchrun';

const store = await import('../src/store.mjs');
const sched = await import('../src/batch-scheduler.mjs');

function at(ymdHms) {
  const [y, mo, d, h, mi, s] = ymdHms.split(/[- :]/).map(Number);
  return new Date(y, mo - 1, d, h, mi, s || 0);
}

test('computeRange handles today / yesterday / month / last7 / custom', () => {
  const now = at('2026-12-15 14:03:40');
  assert.deepEqual(sched.computeRange('today', '', '', now), {st: '2026-12-15 00:00:00', et: '2026-12-15 23:59:59'});
  assert.deepEqual(sched.computeRange('yesterday', '', '', now), {st: '2026-12-14 00:00:00', et: '2026-12-14 23:59:59'});
  assert.deepEqual(sched.computeRange('month', '', '', now), {st: '2026-12-01 00:00:00', et: '2026-12-31 23:59:59'});
  assert.deepEqual(sched.computeRange('last7', '', '', now), {st: '2026-12-09 00:00:00', et: '2026-12-15 23:59:59'});
  assert.deepEqual(sched.computeRange('custom', '2026-01-01 08:00:00', '2026-01-31 20:00:00', now),
    {st: '2026-01-01 08:00:00', et: '2026-01-31 20:00:00'});
});

test('setBatchScheduleConfig validates and records runner', () => {
  sched.__resetBatchSchedulerState();
  assert.throws(() => sched.setBatchScheduleConfig({time: '9:00'}), /BATCH_SCHED_INVALID_TIME/);
  assert.throws(() => sched.setBatchScheduleConfig({time: '25:00'}), /BATCH_SCHED_INVALID_TIME/);
  assert.throws(() => sched.setBatchScheduleConfig({rangeMode: 'nope'}), /BATCH_SCHED_INVALID_RANGE/);
  const cfg = sched.setBatchScheduleConfig({
    enabled: true, time: '08:30', rangeMode: 'last7', exportPath: 'C:\\out',
    accounts: [{user: 'a', pwd: '1'}, {user: '', pwd: 'x'}, {user: 'b', pwd: '2'}],
  });
  assert.equal(cfg.time, '08:30');
  assert.equal(cfg.runner, 'batchrun');
  assert.equal(cfg.accounts.length, 2, '空账号应被过滤');
  assert.equal(store.getState().settings.batchSchedule.enabled, true);
});

test('setBatchScheduleConfig gives custom range a default value (today full day)', () => {
  sched.__resetBatchSchedulerState();
  const cfg = sched.setBatchScheduleConfig({rangeMode: 'custom', exportPath: 'C:\\out'});
  assert.match(cfg.st, /^\d{4}-\d{2}-\d{2} 00:00:00$/);
  assert.match(cfg.et, /^\d{4}-\d{2}-\d{2} 23:59:59$/);
  assert.equal(cfg.st.slice(0, 10), cfg.et.slice(0, 10));
  // 显式填写的自定义时间不会被默认值覆盖
  const c2 = sched.setBatchScheduleConfig({rangeMode: 'custom', st: '2026-01-01 08:00:00', et: '2026-01-31 20:00:00'});
  assert.equal(c2.st, '2026-01-01 08:00:00');
  assert.equal(c2.et, '2026-01-31 20:00:00');
  sched.setBatchScheduleConfig({rangeMode: 'today'});
});

test('setBatchScheduleConfig writes shared config when sharing is active', () => {
  store.setSharedConfig({settings: {demo: false}, sourceInstance: 'batchrun'});
  const cfg = sched.setBatchScheduleConfig({time: '07:45'});
  assert.equal(store.getSharedConfig().batchSchedule.time, '07:45');
  assert.equal(store.getEffectiveBatchSchedule().time, '07:45');
  store.clearSharedConfig();
});

test('runBatchOnce queries all accounts and writes xlsx to configured path', async () => {
  sched.__resetBatchSchedulerState();
  const dir = mkdtempSync(join(tmpdir(), 'naver-v10-export-'));
  const cfg = {
    enabled: true, time: '08:30', rangeMode: 'today', st: '', et: '',
    exportPath: join(dir, 'report.xlsx'), runner: 'batchrun',
    accounts: [{user: 'u1', pwd: 'p1', owner: '张三'}, {user: 'u2', pwd: 'p2', owner: '李四'}],
  };
  const queries = [];
  const writes = [];
  const result = await sched.runBatchOnce(cfg, {
    now: () => at('2026-12-15 10:00:00'), trigger: 'test',
    query: async (user, pwd, st, et) => { queries.push({user, pwd, st, et}); return {user, pwd, st, et, total: 10, completed: 8, rate: '80.00%'}; },
    write: (file, buf) => { writes.push({file, buf}); },
  });
  assert.equal(queries.length, 2);
  assert.equal(queries[0].st, '2026-12-15 00:00:00');
  assert.equal(writes.length, 1);
  assert.match(writes[0].file, /2026-12-15_00-00-00_至_2026-12-15_23-59-59_总已完成16\.xlsx$/);
  assert.ok(writes[0].buf.length > 1000, '应生成有效 xlsx 二进制');
  assert.equal(result.success, 2);
  assert.equal(result.failed, 0);
  assert.equal(sched.batchSchedulerStatus().lastRun.file, writes[0].file);
  // 导出的 xlsx 应含「使用人员」列，并保留每个账号的归属
  const XLSX = await import('xlsx');
  const wb = XLSX.default.read(writes[0].buf, {type: 'buffer'});
  const out = XLSX.default.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header: 1});
  assert.deepEqual(out[0], ['时间范围', '已完成数', '总完成数', '完成率', '账号', '密码', '使用人员']);
  assert.equal(out[1][6], '张三');
  assert.equal(out[2][6], '李四');
});

test('runBatchOnce isolates failing accounts', async () => {
  sched.__resetBatchSchedulerState();
  const dir = mkdtempSync(join(tmpdir(), 'naver-v10-export-'));
  const cfg = {
    enabled: true, time: '08:30', rangeMode: 'today', st: '', et: '',
    exportPath: dir, runner: 'batchrun',
    accounts: [{user: 'ok', pwd: 'p'}, {user: 'bad', pwd: 'p'}],
  };
  let badAttempts = 0;
  const result = await sched.runBatchOnce(cfg, {
    query: async (user) => { if (user === 'bad') { badAttempts++; throw new Error('TASK_QUERY_TOO_FAST'); } return {user, pwd: 'p', total: 1, completed: 1, rate: '100.00%'}; },
    wait: async () => {},
    write: () => {},
  });
  assert.equal(result.total, 2);
  assert.equal(result.success, 1);
  assert.equal(result.failed, 1);
  assert.equal(badAttempts, 3);
});

test('V11.9 multiple batch schedules are configurable, readable and each fired once', async () => {
  sched.__resetBatchSchedulerState();
  const dir = mkdtempSync(join(tmpdir(), 'naver-v11-export-'));
  const writes = [];
  const list = sched.setBatchSchedulesConfig([
    {id: 's1', enabled: true, time: '08:00', rangeMode: 'today', exportPath: dir, accounts: [{user: 'a', pwd: 'p'}], runner: 'batchrun'},
    {id: 's2', enabled: true, time: '09:00', rangeMode: 'today', exportPath: dir, accounts: [{user: 'b', pwd: 'p'}], runner: 'batchrun'},
  ]);
  assert.equal(list.length, 2);
  assert.equal(store.getSharedConfig().batchSchedules.length, 2);
  assert.equal(sched.getEffectiveBatchSchedules().length, 2);
  assert.equal(sched.batchSchedulerStatus().schedules.length, 2);
  const deps = {
    now: () => at('2026-12-15 09:30:00'),
    query: async (user) => ({user, total: 1, completed: 1, rate: '100.00%'}),
    write: (file) => { writes.push(file); },
  };
  sched.__tick(deps);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(writes.length, 2, 'both scheduled tasks export');
  sched.__tick(deps);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(writes.length, 2, 'each task fires only once per day');
  const manual = await sched.runBatchScheduleById('s2', {...deps, trigger: 'manual'});
  assert.equal(manual.trigger, 'manual');
  assert.throws(() => sched.setBatchSchedulesConfig(new Array(51).fill({})), /BATCH_SCHED_INVALID_SCHEDULES/);
  store.clearSharedConfig();
});
