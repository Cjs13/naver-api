import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// 每个测试进程隔离 dataRoot，避免污染真实 store。
process.env.NAVER_DATA_ROOT = mkdtempSync(join(tmpdir(), 'naver-sched-'));
process.env.NAVER_INSTANCE = 'schedui';

const sched = await import('../src/scheduler.mjs');

function at(ymdHm, sec = 0) {
  const [y, mo, d, h, mi] = ymdHm.split(/[-T:]/).map(Number);
  return new Date(y, mo - 1, d, h, mi, sec);
}

test('setSchedulerConfig validates full datetime and rejects invalid ranges', () => {
  sched.__resetSchedulerState();
  assert.throws(() => sched.setSchedulerConfig({startTime: '2026-13-99T09:00'}), /SCHED_INVALID_TIME/);
  assert.throws(() => sched.setSchedulerConfig({startTime: '09:00'}), /SCHED_INVALID_TIME/);
  assert.throws(() => sched.setSchedulerConfig({startTime: '2026-12-11T09:00', stopTime: '2026-12-11T09:00'}), /SCHED_SAME_TIME/);
  assert.throws(() => sched.setSchedulerConfig({startTime: '2026-12-11T18:00', stopTime: '2026-12-11T09:00'}), /SCHED_INVALID_RANGE/);
  assert.throws(() => sched.setSchedulerConfig({target: -1}), /SCHED_INVALID_TARGET/);
  assert.throws(() => sched.setSchedulerConfig({intervalMs: -1}), /SCHED_INVALID_INTERVAL/);
  const cfg = sched.setSchedulerConfig({enabled: true, startTime: '2026-12-11T09:00', stopTime: '2026-12-11T18:00', target: 5, intervalMs: 1000});
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.startTime, '2026-12-11T09:00');
  assert.equal(cfg.target, 5);
  assert.equal(sched.getSchedulerConfig().target, 5, '配置应持久化到 store');
});

test('default config uses full datetime for tomorrow', () => {
  const def = sched.defaultSchedulerConfig();
  assert.match(def.startTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.match(def.stopTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.ok(def.stopTime > def.startTime);
  assert.equal(def.enabled, false);
});

test('scheduler fires start once and stop once at exact datetime', () => {
  sched.__resetSchedulerState();
  const starts = [], stops = [];
  let running = false;
  let now = at('2026-12-11T08:59');
  sched.setSchedulerConfig({enabled: true, startTime: '2026-12-11T09:00', stopTime: '2026-12-11T18:00', target: 5, intervalMs: 1000});
  sched.__setSchedulerTestHooks({
    now: () => now,
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { stops.push(1); running = false; },
  });
  sched.__tick(); // 未到点
  assert.equal(starts.length, 0);
  now = at('2026-12-11T09:00');
  sched.__tick();
  sched.__tick(); // 同一分钟第二次不应重复
  assert.equal(starts.length, 1, '启动只触发一次');
  assert.equal(starts[0].target, 5);
  assert.equal(starts[0].intervalMs, 1000);

  now = at('2026-12-11T18:00');
  sched.__tick();
  sched.__tick();
  assert.equal(stops.length, 1, '停止只触发一次');
  const status = sched.schedulerStatus();
  assert.equal(status.fired.start, true);
  assert.equal(status.fired.stop, true);
  sched.__resetSchedulerTestHooks();
});

test('scheduler catches up after service restart (now past start time)', () => {
  sched.__resetSchedulerState();
  const starts = [];
  let running = false;
  sched.setSchedulerConfig({enabled: true, startTime: '2026-12-12T09:00', stopTime: '2026-12-12T18:00'});
  sched.__setSchedulerTestHooks({
    now: () => at('2026-12-12T11:30'), // 服务 11:30 才启动，已过 09:00
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { running = false; },
  });
  sched.__tick();
  assert.equal(starts.length, 1, '重启后应补触发一次启动');
  sched.__tick();
  assert.equal(starts.length, 1, '补触发后不重复');
  sched.__resetSchedulerTestHooks();
});

test('changing config re-arms the trigger', () => {
  sched.__resetSchedulerState();
  const starts = [];
  let running = false;
  sched.setSchedulerConfig({enabled: true, startTime: '2026-12-13T09:00', stopTime: '2026-12-13T18:00', target: 1});
  sched.__setSchedulerTestHooks({
    now: () => at('2026-12-13T09:30'),
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { running = false; },
  });
  sched.__tick();
  assert.equal(starts.length, 1);
  // 模拟上一轮循环已结束，再改目标数量（签名变化）→ 允许再次触发
  running = false;
  sched.setSchedulerConfig({target: 2});
  sched.__tick();
  assert.equal(starts.length, 2, '修改配置后应可再次触发');
  sched.__resetSchedulerTestHooks();
});

test('scheduler skips start with skip log when autoStart throws', () => {
  sched.__resetSchedulerState();
  sched.setSchedulerConfig({enabled: true, startTime: '2026-12-14T09:00', stopTime: '2026-12-14T18:00'});
  sched.__setSchedulerTestHooks({
    now: () => at('2026-12-14T09:00'),
    isRunning: () => false,
    onStart: () => { throw new Error('TASK_NOT_LOGGED_IN'); },
    onStop: () => {},
  });
  sched.__tick();
  const status = sched.schedulerStatus();
  assert.equal(status.lastAction.type, 'skip');
  assert.ok(status.logs.some((l) => l.msg.includes('TASK_NOT_LOGGED_IN')), '应记录未登录跳过日志');
  sched.__resetSchedulerTestHooks();
});

test('scheduler handles cross-midnight (start 22:00, stop next day 06:00)', () => {
  sched.__resetSchedulerState();
  const starts = [], stops = [];
  let running = false;
  sched.setSchedulerConfig({enabled: true, startTime: '2026-12-15T22:00', stopTime: '2026-12-16T06:00', target: 0, intervalMs: 0});
  sched.__setSchedulerTestHooks({
    now: () => at('2026-12-15T22:00'),
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { stops.push(1); running = false; },
  });
  sched.__tick(); // 22:00 启动
  assert.equal(starts.length, 1);
  sched.__setSchedulerTestHooks({
    now: () => at('2026-12-16T06:00'),
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { stops.push(1); running = false; },
  });
  sched.__tick(); // 次日凌晨停止
  assert.equal(stops.length, 1, '跨天应触发停止');
  sched.__tick();
  assert.equal(stops.length, 1, '同一停止点不重复');
  sched.__resetSchedulerTestHooks();
});

test('scheduler disabled config does not fire', () => {
  sched.__resetSchedulerState();
  const starts = [];
  sched.setSchedulerConfig({enabled: false, startTime: '2026-12-17T09:00', stopTime: '2026-12-17T18:00'});
  sched.__setSchedulerTestHooks({
    now: () => at('2026-12-17T09:00'),
    isRunning: () => false,
    onStart: (cfg) => starts.push(cfg),
    onStop: () => {},
  });
  sched.__tick();
  assert.equal(starts.length, 0, '未启用时不应触发');
  sched.__resetSchedulerTestHooks();
});

test('V11.9 scheduler mode (auto/rush) is validated and drives the selected engine', () => {
  sched.__resetSchedulerState();
  assert.throws(() => sched.setSchedulerConfig({mode: 'nope'}), /SCHED_INVALID_MODE/);
  const starts = [], stops = [];
  let running = false, now = at('2026-12-21T08:59');
  sched.setSchedulerConfig({enabled: true, startTime: '2026-12-21T09:00', stopTime: '2026-12-21T18:00', mode: 'rush'});
  assert.equal(sched.getSchedulerConfig().mode, 'rush');
  sched.__setSchedulerTestHooks({
    now: () => now, isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: (mode) => { stops.push(mode); running = false; },
  });
  sched.__tick();
  assert.equal(starts.length, 0);
  now = at('2026-12-21T09:00');
  sched.__tick(); sched.__tick();
  assert.equal(starts.length, 1, 'rush start fires once');
  assert.equal(starts[0].mode, 'rush');
  assert.ok(sched.schedulerStatus().logs.some((l) => l.msg.includes('狂抢任务')));
  now = at('2026-12-21T18:00');
  sched.__tick();
  assert.equal(stops.length, 1);
  assert.equal(stops[0], 'rush', 'stop targets the rush engine');
  assert.equal(sched.schedulerStatus().mode, 'rush');
  assert.ok(sched.schedulerStatus().logs.some((l) => l.msg.includes('不再领取新任务')));
  // 切换模式会改变配置签名，允许重新触发（且只走新的引擎）。
  running = false;
  sched.setSchedulerConfig({mode: 'auto'});
  sched.__tick();
  assert.equal(starts.length, 2);
  assert.equal(starts[1].mode, 'auto');
  sched.__resetSchedulerTestHooks();
});

test('V11.14 scheduler rush params are validated, persisted and drive the rush engine', () => {
  sched.__resetSchedulerState();
  assert.throws(() => sched.setSchedulerConfig({maxPending: 0}), /SCHED_INVALID_RUSH_PARAM/);
  assert.throws(() => sched.setSchedulerConfig({takeConcurrency: 21}), /SCHED_INVALID_RUSH_PARAM/);
  assert.throws(() => sched.setSchedulerConfig({submitConcurrency: 'x'}), /SCHED_INVALID_RUSH_PARAM/);
  const def = sched.defaultSchedulerConfig();
  assert.deepEqual([def.maxPending, def.takeConcurrency, def.submitConcurrency], [10, 1, 10]);
  const cfg = sched.setSchedulerConfig({enabled: true, startTime: '2026-12-22T09:00', stopTime: '2026-12-22T18:00',
    mode: 'rush', maxPending: 12, takeConcurrency: 4, submitConcurrency: 8});
  assert.deepEqual([cfg.maxPending, cfg.takeConcurrency, cfg.submitConcurrency], [12, 4, 8]);
  assert.deepEqual([sched.getSchedulerConfig().maxPending, sched.getSchedulerConfig().takeConcurrency], [12, 4]);
  const starts = [];
  let now = at('2026-12-22T08:59');
  sched.__setSchedulerTestHooks({now: () => now, isRunning: () => false, onStart: (c) => starts.push(c), onStop: () => {}});
  sched.__tick();
  now = at('2026-12-22T09:00');
  sched.__tick(); sched.__tick();
  assert.equal(starts.length, 1);
  assert.deepEqual([starts[0].maxPending, starts[0].takeConcurrency, starts[0].submitConcurrency], [12, 4, 8]);
  assert.ok(sched.schedulerStatus().logs.some((l) => l.msg.includes('在途上限 12')), 'startup log records rush params');
  // 参数变化即视为新配置，可再次触发。
  sched.setSchedulerConfig({maxPending: 13});
  sched.__tick();
  assert.equal(starts.length, 2);
  assert.equal(starts[1].maxPending, 13);
  sched.__resetSchedulerTestHooks();
});

test('V11.20 timed rush start respects the multi-page acceleration checkbox (default off)', () => {
  sched.__resetSchedulerState();
  assert.equal(sched.defaultSchedulerConfig().pageParallel, false, 'default config leaves acceleration off');
  assert.equal(sched.getSchedulerConfig().pageParallel, false, 'legacy config without the field reads as off');
  assert.throws(() => sched.setSchedulerConfig({pageParallel: 'true'}), /SCHED_INVALID_PAGE_PARALLEL/);
  const cfg = sched.setSchedulerConfig({enabled: true, startTime: '2026-12-23T09:00', stopTime: '2026-12-23T18:00',
    mode: 'rush', pageParallel: true});
  assert.equal(cfg.pageParallel, true);
  assert.equal(sched.getSchedulerConfig().pageParallel, true, 'checkbox value persists');
  const starts = [];
  let now = at('2026-12-23T08:59');
  sched.__setSchedulerTestHooks({now: () => now, isRunning: () => false, onStart: (c) => starts.push(c), onStop: () => {}});
  sched.__tick();
  now = at('2026-12-23T09:00');
  sched.__tick(); sched.__tick();
  assert.equal(starts.length, 1);
  assert.equal(starts[0].pageParallel, true, 'timed start carries the enabled checkbox');
  assert.ok(sched.schedulerStatus().logs.some((l) => l.msg.includes('多页并发加速开启')), 'startup log records acceleration state');
  // 关掉勾选也算新配置，可再次触发，且这次按关闭状态启动。
  sched.setSchedulerConfig({pageParallel: false});
  sched.__tick();
  assert.equal(starts.length, 2);
  assert.equal(starts[1].pageParallel, false);
  assert.ok(sched.schedulerStatus().logs.some((l) => l.msg.includes('多页并发加速关闭')), 'startup log records disabled state');
  sched.__resetSchedulerTestHooks();
});
