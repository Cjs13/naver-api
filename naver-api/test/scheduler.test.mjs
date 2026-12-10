import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

// 每个测试进程隔离 dataRoot，避免污染真实 store。
process.env.NAVER_DATA_ROOT = mkdtempSync(join(tmpdir(), 'naver-sched-'));
process.env.NAVER_INSTANCE = 'schedui';

const sched = await import('../src/scheduler.mjs');

function at(hhmm, date = '2026-12-10') {
  const [h, m] = hhmm.split(':').map(Number);
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(y, mo - 1, d, h, m, 0);
}

test('setSchedulerConfig validates times and rejects identical start/stop', () => {
  sched.__resetSchedulerState();
  assert.throws(() => sched.setSchedulerConfig({startTime: '25:00'}), /SCHED_INVALID_TIME/);
  assert.throws(() => sched.setSchedulerConfig({startTime: '09:00', stopTime: '09:00'}), /SCHED_SAME_TIME/);
  assert.throws(() => sched.setSchedulerConfig({target: -1}), /SCHED_INVALID_TARGET/);
  assert.throws(() => sched.setSchedulerConfig({intervalMs: -1}), /SCHED_INVALID_INTERVAL/);
  const cfg = sched.setSchedulerConfig({enabled: true, startTime: '09:00', stopTime: '18:00', target: 5, intervalMs: 1000});
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.startTime, '09:00');
  assert.equal(cfg.target, 5);
  assert.equal(sched.getSchedulerConfig().target, 5, '配置应持久化到 store');
});

test('scheduler fires start once at start time, stop once at stop time', () => {
  sched.__resetSchedulerState();
  const starts = [], stops = [];
  let running = false;
  let now = at('09:00', '2026-12-11');
  sched.setSchedulerConfig({enabled: true, startTime: '09:00', stopTime: '18:00', target: 5, intervalMs: 1000});
  sched.__setSchedulerTestHooks({
    now: () => now,
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { stops.push(1); running = false; },
  });
  sched.__tick();
  sched.__tick(); // 同一分钟第二次不应重复
  assert.equal(starts.length, 1, '启动只触发一次');
  assert.equal(starts[0].target, 5);
  assert.equal(starts[0].intervalMs, 1000);

  now = at('18:00', '2026-12-11');
  sched.__tick();
  sched.__tick();
  assert.equal(stops.length, 1, '停止只触发一次');
  sched.__resetSchedulerTestHooks();
});

test('scheduler skips start with skip log when autoStart throws', () => {
  sched.__resetSchedulerState();
  let now = at('09:00', '2026-12-12');
  sched.setSchedulerConfig({enabled: true, startTime: '09:00', stopTime: '18:00'});
  sched.__setSchedulerTestHooks({
    now: () => now,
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

test('scheduler handles cross-midnight window (22:00 start, 06:00 stop)', () => {
  sched.__resetSchedulerState();
  const starts = [], stops = [];
  let running = false;
  let now = at('22:00', '2026-12-13');
  sched.setSchedulerConfig({enabled: true, startTime: '22:00', stopTime: '06:00', target: 0, intervalMs: 0});
  sched.__setSchedulerTestHooks({
    now: () => now,
    isRunning: () => running,
    onStart: (cfg) => { starts.push(cfg); running = true; },
    onStop: () => { stops.push(1); running = false; },
  });
  sched.__tick(); // 22:00 启动
  assert.equal(starts.length, 1);
  now = at('06:00', '2026-12-14'); // 次日凌晨停止
  sched.__tick();
  assert.equal(stops.length, 1, '跨午夜次日凌晨应触发停止');
  sched.__tick();
  assert.equal(stops.length, 1, '同一停止点不重复');
  sched.__resetSchedulerTestHooks();
});

test('scheduler disabled config does not fire', () => {
  sched.__resetSchedulerState();
  const starts = [];
  sched.setSchedulerConfig({enabled: false, startTime: '09:00', stopTime: '18:00'});
  sched.__setSchedulerTestHooks({
    now: () => at('09:00', '2026-12-15'),
    isRunning: () => false,
    onStart: (cfg) => starts.push(cfg),
    onStop: () => {},
  });
  sched.__tick();
  assert.equal(starts.length, 0, '未启用时不应触发');
  sched.__resetSchedulerTestHooks();
});
