// 定时任务调度器：在设定的日期时间（精确到年月日时分）自动启动/停止「任务平台」的自动循环。
// 每个实例各自持有一份配置与运行状态（配置存各自 store.json 的 settings.scheduler，
// 运行状态只在进程内存，重启清零）。调度器随服务进程运行，控制台页面关闭也照常生效。
// 触发一次后按「配置签名」去重：同一组配置只触发一次；修改时间/参数后可再次触发。
// V11.9：定时任务可选择控制「启动自动循环」或「狂抢任务」（mode: auto|rush），
// 到停止时间时只发停止指令（不再领取，已领取任务提交完才真正退出）。
import {getState, save, addLog, getSharedConfig} from './store.mjs';
import {autoStart, autoStop, autoStatus, rushStart, rushStop, rushStatus} from './task-platform.mjs';

const TICK_MS = 1000;
const MAX_LOGS = 100;

let timer = null;
let logs = [];
let lastAction = null;   // {type:'start'|'stop'|'skip', at, detail}
let firedSig = {start: null, stop: null}; // 已触发过的配置签名，防止重复触发

// 测试钩子：注入时钟与自动循环动作，避免测试等待真实时间/真实登录。
// 生产环境这些为 null，tick 走真实 autoStart/autoStop/autoStatus。
let testHooks = null;
export function __setSchedulerTestHooks(hooks) { testHooks = hooks; }
export function __resetSchedulerTestHooks() { testHooks = null; }

function nowDate() { return testHooks?.now ? testHooks.now() : new Date(); }
function modeName(mode) { return mode === 'rush' ? '狂抢任务' : '自动循环'; }
function isRunning(mode = 'auto') {
  if (testHooks?.isRunning) return testHooks.isRunning(mode);
  return mode === 'rush' ? rushStatus().running : autoStatus().running;
}
function callStart(cfg) {
  const mode = cfg.mode === 'rush' ? 'rush' : 'auto';
  if (testHooks?.onStart) { testHooks.onStart(cfg); return; }
  const params = {target: cfg.target, intervalMs: cfg.intervalMs};
  if (mode === 'rush') {
    // V11.14：定时任务选择「狂抢任务」时可配置在途上限 / 领取线程 / 提交并发。
    // V11.20：多页并发加速由定时任务勾选决定，默认关闭（不再强制开启）。
    rushStart({...params,
      maxPending: cfg.maxPending, takeConcurrency: cfg.takeConcurrency,
      submitConcurrency: cfg.submitConcurrency, pageParallel: cfg.pageParallel === true});
  } else autoStart(params);
}
function callStop(mode = 'auto') {
  if (testHooks?.onStop) { testHooks.onStop(mode); return; }
  if (mode === 'rush') rushStop();
  else autoStop();
}

function schedLog(msg, type = '') {
  logs.unshift({time: nowDate().toLocaleTimeString('zh-CN', {hour12: false}), msg, type});
  if (logs.length > MAX_LOGS) logs.pop();
}

function pad(n) { return String(n).padStart(2, '0'); }
function localDateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function localHHMM(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
// datetime-local 的值格式：YYYY-MM-DDTHH:mm（字典序即时间序，可直接比较）
function localDateTimeKey(d) { return `${localDateKey(d)}T${localHHMM(d)}`; }

// 默认时间取「明天」的 09:00 / 18:00，避免默认日期是过去、一启用就立刻触发。
function defaultDateAt(hhmm) {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${localDateKey(d)}T${hhmm}`;
}
export function defaultSchedulerConfig() {
  return {enabled: false, startTime: defaultDateAt('09:00'), stopTime: defaultDateAt('18:00'), target: 0, intervalMs: 0, mode: 'auto',
    maxPending: 10, takeConcurrency: 1, submitConcurrency: 10, pageParallel: false};
}

// 旧版配置是 HH:mm（每天重复）；升级后迁移为「今天/明天」的该时刻，避免突然失效。
function normalizeDateTime(v) {
  if (typeof v !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(v)) return v;
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) {
    const [h, m] = v.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return `${localDateKey(d)}T${localHHMM(d)}`;
  }
  return null;
}

export function getSchedulerConfig() {
  // V10：共享配置存在时优先用它，实现「配置一个实例，全部实例同步」；否则回退本实例本地配置。
  const shared = getSharedConfig();
  const s = (shared && shared.scheduler && typeof shared.scheduler === 'object')
    ? shared.scheduler
    : (getState().settings.scheduler || {});
  const base = defaultSchedulerConfig();
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : base.enabled,
    startTime: normalizeDateTime(s.startTime) || base.startTime,
    stopTime: normalizeDateTime(s.stopTime) || base.stopTime,
    target: Number.isInteger(s.target) ? s.target : base.target,
    intervalMs: Number.isInteger(s.intervalMs) ? s.intervalMs : base.intervalMs,
    mode: s.mode === 'rush' ? 'rush' : 'auto',
    maxPending: rushInt(s.maxPending, base.maxPending),
    takeConcurrency: rushInt(s.takeConcurrency, base.takeConcurrency),
    submitConcurrency: rushInt(s.submitConcurrency, base.submitConcurrency),
    // V11.20：旧配置缺省/非法一律视为关闭，保证定时任务默认不启用多页并发加速。
    pageParallel: s.pageParallel === true,
  };
}

// V11.14：狂抢参数限定 1~20，非法/缺失回退默认值，避免旧配置启动失败。
function rushInt(v, def) {
  return Number.isInteger(v) && v >= 1 && v <= 20 ? v : def;
}

// 配置签名：时间或参数变化即视为新任务，允许重新触发。
function configSig(cfg) {
  return `${cfg.startTime}|${cfg.stopTime}|${cfg.target}|${cfg.intervalMs}|${cfg.mode}`
    + `|${cfg.maxPending}|${cfg.takeConcurrency}|${cfg.submitConcurrency}|${cfg.pageParallel}`;
}

function validateDateTime(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi] = m.map(Number);
  const dt = new Date(y, mo - 1, d, h, mi, 0, 0);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

export function setSchedulerConfig(patch = {}) {
  const cur = getSchedulerConfig();
  const next = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    startTime: patch.startTime !== undefined ? patch.startTime : cur.startTime,
    stopTime: patch.stopTime !== undefined ? patch.stopTime : cur.stopTime,
    target: patch.target !== undefined ? patch.target : cur.target,
    intervalMs: patch.intervalMs !== undefined ? patch.intervalMs : cur.intervalMs,
    mode: patch.mode !== undefined ? patch.mode : cur.mode,
    maxPending: patch.maxPending !== undefined ? patch.maxPending : cur.maxPending,
    takeConcurrency: patch.takeConcurrency !== undefined ? patch.takeConcurrency : cur.takeConcurrency,
    submitConcurrency: patch.submitConcurrency !== undefined ? patch.submitConcurrency : cur.submitConcurrency,
    pageParallel: patch.pageParallel !== undefined ? patch.pageParallel : cur.pageParallel,
  };
  for (const key of ['maxPending', 'takeConcurrency', 'submitConcurrency']) {
    if (!Number.isInteger(next[key]) || next[key] < 1 || next[key] > 20) throw new Error('SCHED_INVALID_RUSH_PARAM');
  }
  if (typeof next.pageParallel !== 'boolean') throw new Error('SCHED_INVALID_PAGE_PARALLEL');
  if (!validateDateTime(next.startTime) || !validateDateTime(next.stopTime)) throw new Error('SCHED_INVALID_TIME');
  if (next.startTime === next.stopTime) throw new Error('SCHED_SAME_TIME');
  if (next.stopTime < next.startTime) throw new Error('SCHED_INVALID_RANGE');
  if (!Number.isInteger(next.target) || next.target < 0 || next.target > 100000) throw new Error('SCHED_INVALID_TARGET');
  if (!Number.isInteger(next.intervalMs) || next.intervalMs < 0 || next.intervalMs > 600000) throw new Error('SCHED_INVALID_INTERVAL');
  if (next.mode !== 'auto' && next.mode !== 'rush') throw new Error('SCHED_INVALID_MODE');
  getState().settings.scheduler = next;
  save();
  schedLog(`配置已更新：${next.enabled ? '已开启' : '已关闭'}，${next.startTime} 启动 / ${next.stopTime} 停止，目标 ${next.target}，间隔 ${next.intervalMs}ms`, 'info');
  return next;
}

function fire(type, detail) {
  lastAction = {type, at: new Date().toISOString(), detail};
  addLog({method: 'SCHED', path: `/scheduler/${type}`, keyName: '定时任务', status: 200, durationMs: 0, detail});
  save();
}

function doStart(cfg) {
  const label = modeName(cfg.mode);
  try {
    if (isRunning(cfg.mode)) { schedLog(`到启动时间，但${label}已在运行，跳过`, 'warn'); fire('skip', `${label}已在运行`); return; }
    callStart(cfg);
    const extra = cfg.mode === 'rush'
      ? `，在途上限 ${cfg.maxPending}，领取 ${cfg.takeConcurrency} 线程，提交并发 ${cfg.submitConcurrency}，多页并发加速${cfg.pageParallel ? '开启' : '关闭'}` : '';
    schedLog(`已到启动时间 ${cfg.startTime}，${label}已启动（目标 ${cfg.target}，间隔 ${cfg.intervalMs}ms${extra}）`, 'ok');
    fire('start', `mode=${cfg.mode} target=${cfg.target} intervalMs=${cfg.intervalMs}${extra}`);
  } catch (e) {
    const code = e?.code || e?.message || String(e);
    // 最常见是未登录：记一条明确的跳过日志，等用户处理后修改配置再触发。
    schedLog(`到启动时间，但${label}启动失败：${code}（请先在「任务平台」登录）`, 'err');
    fire('skip', code);
  }
}

function doStop(cfg) {
  const label = modeName(cfg.mode);
  try {
    if (!isRunning(cfg.mode)) { schedLog(`到停止时间，但${label}未在运行，跳过`, 'warn'); fire('skip', `${label}未运行`); return; }
    callStop(cfg.mode);
    // V11.9：停止指令只阻止继续领取，已领取任务由引擎提交完成后才真正退出。
    schedLog(`已到停止时间，已对${label}发出停止指令（不再领取新任务，已领取任务提交完成后退出）`, 'ok');
    fire('stop', `${cfg.mode}Stop`);
  } catch (e) {
    const code = e?.code || e?.message || String(e);
    schedLog(`到停止时间，${label}停止失败：${code}`, 'err');
    fire('skip', code);
  }
}

function tick() {
  const cfg = getSchedulerConfig();
  if (!cfg.enabled) return;
  const key = localDateTimeKey(nowDate());
  const sig = configSig(cfg);

  // 启动：到达指定时间点（含服务重启后的补触发），且该配置未触发过。
  if (key >= cfg.startTime && firedSig.start !== sig) {
    firedSig.start = sig;
    doStart(cfg);
  }
  // 停止：到达指定时间点，且该配置未触发过。
  if (key >= cfg.stopTime && firedSig.stop !== sig) {
    firedSig.stop = sig;
    doStop(cfg);
  }
}

// 供测试直接推进一次调度检查（无需等待定时器）。
export function __tick() { tick(); }
export function __resetSchedulerState() {
  logs = []; lastAction = null; firedSig = {start: null, stop: null};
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
  const key = localDateTimeKey(nowDate());
  const sig = configSig(cfg);
  return {
    enabled: cfg.enabled,
    config: cfg,
    running: isRunning(),
    inWindow: cfg.enabled ? (key >= cfg.startTime && key < cfg.stopTime) : false,
    now: key,
    mode: cfg.mode,
    lastAction,
    fired: {start: firedSig.start === sig, stop: firedSig.stop === sig},
    logs: logs.slice(0, 100),
  };
}
