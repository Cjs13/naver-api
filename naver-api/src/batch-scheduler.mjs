// V10 批量查询定时任务：每天指定时刻（HH:mm）按导入的 xlsx 账号批量登录查询统计，
// 并导出 xlsx 到运行本服务的那台机器的本地目录。每组账号只由 runner 实例执行一次，
// 避免多实例同步配置后重复导出。配置随共享配置同步，运行状态只在进程内存。
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join, extname} from 'node:path';
import {
  getState, save, addLog, instanceName,
  getEffectiveBatchSchedule, getSharedConfig, setSharedConfig,
} from './store.mjs';
import {batchAccountQuery} from './task-platform.mjs';
import {buildResultXlsx, buildExportFilename} from './account-xlsx.mjs';

const TICK_MS = 10_000;
const MAX_LOGS = 100;
const RANGE_MODES = ['today', 'yesterday', 'month', 'last7', 'custom'];

let timer = null;
let logs = [];
let lastRun = null;
let firedKey = null;

function pad(n) { return String(n).padStart(2, '0'); }
function dateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function hhmm(d) { return `${pad(d.getHours())}:${pad(d.getMinutes())}`; }
function fmt19(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
// custom 模式未填时间时的默认值：当天 00:00:00 ~ 23:59:59。
function todayRange() {
  const d = new Date();
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return {st: `${day} 00:00:00`, et: `${day} 23:59:59`};
}
function schedLog(msg, type = '') {
  logs.unshift({time: new Date().toLocaleTimeString('zh-CN', {hour12: false}), msg, type});
  if (logs.length > MAX_LOGS) logs.pop();
}

// ===== 配置校验与写入 =====
function normalizeAccounts(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 500) throw new Error('BATCH_SCHED_INVALID_ACCOUNTS');
  const out = [];
  for (const a of value) {
    if (!a || typeof a !== 'object') continue;
    const user = String(a.user ?? '').trim();
    const pwd = String(a.pwd ?? '');
    if (!user || !pwd) continue;
    const owner = String(a.owner ?? '').trim();
    out.push(owner ? {user, pwd, owner} : {user, pwd});
  }
  return out;
}

function validate(next) {
  if (typeof next.enabled !== 'boolean') throw new Error('BATCH_SCHED_INVALID_ENABLED');
  if (typeof next.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(next.time)) throw new Error('BATCH_SCHED_INVALID_TIME');
  if (!RANGE_MODES.includes(next.rangeMode)) throw new Error('BATCH_SCHED_INVALID_RANGE');
  if (next.rangeMode === 'custom') {
    // 未填自定义固定时间时给默认值（当天全天），避免空时间导致定时任务无法执行。
    const def = todayRange();
    if (!next.st) next.st = def.st;
    if (!next.et) next.et = def.et;
    if (typeof next.st !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(next.st)) throw new Error('BATCH_SCHED_INVALID_ST');
    if (typeof next.et !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(next.et)) throw new Error('BATCH_SCHED_INVALID_ET');
    if (next.st > next.et) throw new Error('BATCH_SCHED_INVALID_RANGE_ORDER');
  }
  if (typeof next.exportPath !== 'string' || next.exportPath.length > 500) throw new Error('BATCH_SCHED_INVALID_PATH');
  if (!Array.isArray(next.accounts)) throw new Error('BATCH_SCHED_INVALID_ACCOUNTS');
  return next;
}

export function setBatchScheduleConfig(patch = {}) {
  const cur = getEffectiveBatchSchedule();
  const accounts = normalizeAccounts(patch.accounts);
  const next = validate({
    enabled: patch.enabled !== undefined ? patch.enabled : cur.enabled,
    time: patch.time !== undefined ? patch.time : cur.time,
    rangeMode: patch.rangeMode !== undefined ? patch.rangeMode : cur.rangeMode,
    st: patch.st !== undefined ? patch.st : cur.st,
    et: patch.et !== undefined ? patch.et : cur.et,
    exportPath: patch.exportPath !== undefined ? patch.exportPath : cur.exportPath,
    accounts: accounts !== undefined ? accounts : cur.accounts,
    // 谁配置谁执行，保证多实例同步后只导出一次。
    runner: instanceName,
  });
  // 共享配置生效时写共享文件（所有实例立刻看到），同时也写入本地留档。
  getState().settings.batchSchedule = next;
  save();
  if (getSharedConfig()) setSharedConfig({batchSchedule: next});
  schedLog(`配置已更新：${next.enabled ? '已启用' : '已禁用'}，每天 ${next.time}，${next.rangeMode}，账号 ${next.accounts.length} 个，执行实例 ${next.runner}`, 'info');
  return next;
}

// ===== 时间范围计算 =====
export function computeRange(mode, st, et, now = new Date()) {
  const y = now.getFullYear(), mo = now.getMonth(), d = now.getDate();
  let s, e;
  switch (mode) {
    case 'yesterday': s = new Date(y, mo, d - 1, 0, 0, 0); e = new Date(y, mo, d - 1, 23, 59, 59); break;
    case 'month': s = new Date(y, mo, 1, 0, 0, 0); e = new Date(y, mo + 1, 0, 23, 59, 59); break;
    case 'last7': s = new Date(y, mo, d - 6, 0, 0, 0); e = new Date(y, mo, d, 23, 59, 59); break;
    case 'custom': s = new Date(String(st).replace(' ', 'T')); e = new Date(String(et).replace(' ', 'T')); break;
    default: s = new Date(y, mo, d, 0, 0, 0); e = new Date(y, mo, d, 23, 59, 59);
  }
  return {st: fmt19(s), et: fmt19(e)};
}

function outputPath(exportPath, rows, st, et) {
  const raw = String(exportPath || '').trim();
  if (!raw) throw new Error('BATCH_SCHED_NO_PATH');
  const isFile = extname(raw).toLowerCase() === '.xlsx';
  // 填目录则用该目录；填 .xlsx 文件则取其所在目录。文件名统一由查询时间 + 总已完成数生成。
  const dir = isFile ? dirname(raw) : raw;
  return join(dir, buildExportFilename(rows, st, et));
}

// ===== 执行一次批量查询并导出 =====
// deps 可注入 query / write，便于测试时不访问真实网络或磁盘。
export async function runBatchOnce(cfg, deps = {}) {
  const query = deps.query || batchAccountQuery;
  const write = deps.write || ((file, buf) => {
    mkdirSync(dirname(file), {recursive: true});
    writeFileSync(file, buf);
  });
  const now = deps.now ? deps.now() : new Date();
  if (!cfg.accounts || !cfg.accounts.length) throw new Error('BATCH_SCHED_NO_ACCOUNTS');
  const {st, et} = computeRange(cfg.rangeMode, cfg.st, cfg.et, now);
  const rows = [];
  for (const acc of cfg.accounts) {
    try {
      rows.push({...(await query(acc.user, acc.pwd, st, et)), owner: acc.owner ?? ''});
    } catch (e) {
      rows.push({user: acc.user, pwd: acc.pwd, owner: acc.owner ?? '', st, et, error: e?.detail || e?.code || e?.message || String(e)});
    }
  }
  // 文件名由查询时间与总已完成数生成，需在 rows 就绪后计算。
  const file = outputPath(cfg.exportPath, rows, st, et);
  const b64 = buildResultXlsx(rows, st, et);
  write(file, Buffer.from(b64, 'base64'));
  const success = rows.filter((r) => !r.error).length;
  lastRun = {at: now.toISOString(), file, st, et, total: rows.length, success, failed: rows.length - success, trigger: deps.trigger || 'manual'};
  addLog({method: 'BATCH_SCHED', path: '/batch-scheduler/run', keyName: '批量查询定时任务', status: 200, durationMs: 0, detail: `${success}/${rows.length} -> ${file}`});
  save();
  schedLog(`已导出 ${success}/${rows.length} 条到 ${file}（${st} ~ ${et}）`, 'ok');
  return lastRun;
}

function tick(deps = {}) {
  const cfg = getEffectiveBatchSchedule();
  if (!cfg.enabled) return;
  if (cfg.runner && cfg.runner !== instanceName) return;
  const now = deps.now ? deps.now() : new Date();
  const key = `${dateKey(now)}|${cfg.time}`;
  if (firedKey === key) return;
  if (hhmm(now) < cfg.time) return;
  firedKey = key;
  schedLog(`到达每日定时 ${cfg.time}，开始批量查询（${cfg.accounts.length} 个账号）`, 'info');
  void runBatchOnce(cfg, {...deps, trigger: 'scheduled'}).catch((e) => {
    schedLog(`定时批量查询失败：${e?.code || e?.message || String(e)}`, 'err');
  });
}

export function startBatchScheduler() {
  if (timer) return;
  schedLog('批量查询调度器已启动，每 10 秒检查一次时间点', 'info');
  timer = setInterval(() => {
    try { tick(); } catch (e) { schedLog('定时检查异常：' + (e?.message || String(e)), 'err'); }
  }, TICK_MS);
  timer.unref?.();
}

export function stopBatchScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  schedLog('批量查询调度器已停止', 'warn');
}

export function batchSchedulerStatus() {
  const cfg = getEffectiveBatchSchedule();
  const now = new Date();
  return {
    enabled: cfg.enabled,
    config: cfg,
    now: hhmm(now),
    isRunner: !cfg.runner || cfg.runner === instanceName,
    runner: cfg.runner || '',
    instance: instanceName,
    lastRun,
    logs: logs.slice(0, 100),
  };
}

// 测试钩子：直接推进一次检查 / 清空运行状态
export function __tick(deps) { tick(deps); }
export function __resetBatchSchedulerState() { logs = []; lastRun = null; firedKey = null; }
