// 定时任务调度器：在设定的每日时间点自动启动/停止「任务平台」的自动循环。
// 每个实例各自持有一份配置与运行状态（配置存各自 store.json 的 settings.scheduler，
// 运行状态只在进程内存，重启清零）。调度器随服务进程运行，控制台页面关闭也照常生效。
import {getState, save, addLog} from './store.mjs';
import {autoStart, autoStop, autoStatus} from './task-platform.mjs';

const TICK_MS = 1000;
const MAX_LOGS = 100;

let timer = null;
let logs = [];
let lastAction = null;   // {type:'start'|'stop'|'skip', at, detail}
let lastFiredDate = {start: null, stop: null}; // 'YYYY-MM-DD'，防止同一天重复触发

// 测试钩子：注入时钟与自动循环动作，避免测试等待真实时间/真实登录。
// 生产环境这些为 null，tick 走真实 autoStart/autoStop/autoStatus。
let testHooks = null;
export function __setSchedulerTestHooks(hooks) { testHooks = hooks; }
export function __resetSchedulerTestHooks() { testHooks = null; }

function nowDate() { return testHooks?.now ? testHooks.now() : new Date(); }
function isRunning() { return testHooks?.isRunning ? testHooks.isRunning() : autoStatus().running; }
function callStart(cfg) {
  if (testHooks?.onStart) { testHooks.onStart(cfg); return; }
  autoStart({target: cfg.target, intervalMs: cfg.intervalMs});
}
function callStop() {
  if (testHooks?.onStop) { testHooks.onStop(); return; }
  autoStop();
}

function schedLog(msg, type = '') {
  logs.unshift({time: nowDate().toLocaleTimeString('zh-CN', {hour12: false}), msg, type});
  if (logs.length > MAX_LOGS) logs.pop();
}

function pad(n) { return String(n).padStart(2, '0'); }
function localDateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function localHHMM(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }

export function defaultSchedulerConfig() {
  return {enabled: false, startTime: '09:00', stopTime: '18:00', target: 0, intervalMs: 0};
}

export function getSchedulerConfig() {
  const s = getState().settings.scheduler || {};
  return {...defaultSchedulerConfig(), ...s};
}

function validateTime(v) {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

export function setSchedulerConfig(patch = {}) {
  const cur = getSchedulerConfig();
  const next = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    startTime: patch.startTime !== undefined ? patch.startTime : cur.startTime,
    stopTime: patch.stopTime !== undefined ? patch.stopTime : cur.stopTime,
    target: patch.target !== undefined ? patch.target : cur.target,
    intervalMs: patch.intervalMs !== undefined ? patch.intervalMs : cur.intervalMs,
  };
  if (!validateTime(next.startTime) || !validateTime(next.stopTime)) throw new Error('SCHED_INVALID_TIME');
  if (next.startTime === next.stopTime) throw new Error('SCHED_SAME_TIME');
  if (!Number.isInteger(next.target) || next.target < 0 || next.target > 100000) throw new Error('SCHED_INVALID_TARGET');
  if (!Number.isInteger(next.intervalMs) || next.intervalMs < 0 || next.intervalMs > 600000) throw new Error('SCHED_INVALID_INTERVAL');
  getState().settings.scheduler = next;
  save();
  schedLog(`配置已更新：${next.enabled ? '已开启' : '已关闭'}，启动 ${next.startTime} / 停止 ${next.stopTime}，目标 ${next.target}，间隔 ${next.intervalMs}ms`, 'info');
  return next;
}

// 判断给定 HH:mm 是否处于「运行窗口」。跨午夜时窗口 = [start,24:00) ∪ [00:00,stop)。
function inWindow(hhmm, start, stop) {
  if (start < stop) return hhmm >= start && hhmm < stop;
  // 跨午夜：start > stop（start===stop 已在配置校验时拒绝）
  return hhmm >= start || hhmm < stop;
}

function fire(type, detail) {
  lastAction = {type, at: new Date().toISOString(), detail};
  addLog({method: 'SCHED', path: `/scheduler/${type}`, keyName: '定时任务', status: 200, durationMs: 0, detail});
  save();
}

function doStart(cfg) {
  try {
    if (isRunning()) { schedLog('到启动时间，但自动循环已在运行，跳过', 'warn'); fire('skip', '自动循环已在运行'); return; }
    callStart(cfg);
    schedLog(`已到启动时间 ${cfg.startTime}，自动循环已启动（目标 ${cfg.target}，间隔 ${cfg.intervalMs}ms）`, 'ok');
    fire('start', `target=${cfg.target} intervalMs=${cfg.intervalMs}`);
  } catch (e) {
    const code = e?.code || e?.message || String(e);
    // 最常见是未登录：记一条明确的跳过日志，等下一个窗口或用户登录后再手动处理。
    schedLog(`到启动时间，但启动失败：${code}（请先在「任务平台」登录）`, 'err');
    fire('skip', code);
  }
}

function doStop() {
  try {
    if (!isRunning()) { schedLog('到停止时间，但自动循环未在运行，跳过', 'warn'); fire('skip', '自动循环未运行'); return; }
    callStop();
    schedLog('已到停止时间，已发出停止指令（当前任务结束后退出）', 'ok');
    fire('stop', 'autoStop');
  } catch (e) {
    const code = e?.code || e?.message || String(e);
    schedLog(`到停止时间，停止失败：${code}`, 'err');
    fire('skip', code);
  }
}

function tick() {
  const cfg = getSchedulerConfig();
  if (!cfg.enabled) return;
  const now = nowDate();
  const hhmm = localHHMM(now);
  const day = localDateKey(now);

  // 启动触发：到达 startTime 这一分钟（每天一次）。
  if (hhmm === cfg.startTime && lastFiredDate.start !== day) {
    lastFiredDate.start = day;
    doStart(cfg);
  }
  // 停止触发：到达 stopTime 这一分钟。跨午夜时 stopTime 属于「次日凌晨」，
  // 其归属日应是触发启动那一天，用前一天日期做 key，避免与当天混淆。
  if (hhmm === cfg.stopTime) {
    let stopDay = day;
    if (cfg.startTime > cfg.stopTime) {
      stopDay = localDateKey(new Date(now.getTime() - 24 * 3600 * 1000));
    }
    if (lastFiredDate.stop !== stopDay) {
      lastFiredDate.stop = stopDay;
      doStop();
    }
  }
}

// 供测试直接推进一次调度检查（无需等待定时器）。
export function __tick() { tick(); }
export function __resetSchedulerState() {
  logs = []; lastAction = null; lastFiredDate = {start: null, stop: null};
  if (timer) { clearInterval(timer); timer = null; }
}

export function startScheduler() {
  if (timer) return;
  schedLog('调度器已启动，每秒检查一次时间点', 'info');
  timer = setInterval(() => {
    try { tick(); } catch (e) { schedLog('调度检查异常：' + (e?.message || String(e)), 'err'); }
  }, TICK_MS);
  timer.unref?.();
}

export function stopScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  schedLog('调度器已停止', 'warn');
}

export function schedulerStatus() {
  const cfg = getSchedulerConfig();
  const now = nowDate();
  const hhmm = localHHMM(now);
  return {
    enabled: cfg.enabled,
    config: cfg,
    running: isRunning(),
    inWindow: cfg.enabled ? inWindow(hhmm, cfg.startTime, cfg.stopTime) : false,
    now: hhmm,
    lastAction,
    firedToday: {start: lastFiredDate.start === localDateKey(now), stop: lastFiredDate.stop === localDateKey(now)},
    logs: logs.slice(0, 100),
  };
}
