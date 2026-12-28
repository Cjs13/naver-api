// GUI 总控台本地服务：只监听 127.0.0.1，提供静态管理页面 + 实例管理 API。
// 所有实例操作都复用 windows/manage.mjs 的导出函数，与命令行总控台行为完全一致。
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, chmodSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {randomBytes as cryptoRandomBytes} from 'node:crypto';

import {
  root, DEFAULT_PORT, normalizeInstance, normalizePort, parseInstanceArgs, buildCfg,
  collectHistory, health, readPid, alive, describe,
  startOne, stopInstance, cleanInstance,
  startManyInstances, stopAllInstances, cleanAllInstances, startAllInstances,
} from './manage.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const htmlFile = join(here, 'gui', 'index.html');
const shellFile = join(here, 'gui', 'shell.html');
const logoFile = join(here, 'gui', 'logo.b64');
const stateDir = join(root, '.windows');
const tokenFile = join(stateDir, 'gui-token.txt');
const logFile = join(stateDir, 'gui-server.log');
const VERSION = 'V11.21 内置浏览器版';

export const DEFAULT_GUI_PORT = 18090;

function guiLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { mkdirSync(stateDir, {recursive: true}); writeFileSync(logFile, line, {flag: 'a'}); } catch {}
}

function makeToken() {
  return cryptoRandomBytes(24).toString('hex');
}

// 网页使用的 logo（base64 data URI，随 HTML 内嵌，无需额外静态资源路由）。
// 文件缺失时退回为空字符串，页面会显示 alt 文本而不至于报错。
function readLogo() {
  try { return readFileSync(logoFile, 'utf8').trim(); } catch { return ''; }
}

// 用系统默认浏览器打开 URL：普通标签页，就是用户日常用的浏览器，带地址栏、可收藏/多标签。
// 供「打开控制台 / 打开全部控制台」使用——用户点的就是实例的单页控制台，理应在浏览器里看。
function openInBrowser(url) {
  if (process.platform === 'win32') {
    // start 的第一个引号参数是窗口标题，必须给空字符串占位，否则带参数的 URL 会被当标题。
    spawn('cmd', ['/c', 'start', '', url], {detached: true, windowsHide: true, stdio: 'ignore'}).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], {detached: true, stdio: 'ignore'}).unref();
  } else {
    spawn('xdg-open', [url], {detached: true, stdio: 'ignore'}).unref();
  }
  return 'default';
}

// 构造「控制台软件窗口」的浏览器启动参数（纯函数，便于测试）。
// 关键：固定独立 profile + 不加 --new-window。
// 首次启动会用这个 profile 开一个独立窗口，多个 URL 就是多个标签页；
// 后续再用同一 profile 打开 URL 时，Chromium 会复用已存在的窗口，在新标签页打开（已存在则聚焦），
// 因此始终只有一个窗口，所有实例都是这个窗口里的标签页——就像软件的标签界面。
export function buildConsoleLaunchArgs(urls) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(String);
  const profile = join(stateDir, 'gui-consoles-profile');
  return [
    `--user-data-dir=${profile}`,
    '--window-size=1360,900',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=TranslateUI',
    ...list,
  ];
}

// 以「软件窗口」形态打开控制台：始终一个独立窗口，所有实例作为标签页（有地址栏，不混入日常浏览器）。
function openConsoleWindows(urls) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(String);
  if (!list.length) return 'none';
  const candidates = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ];
  try { mkdirSync(join(stateDir, 'gui-consoles-profile'), {recursive: true}); } catch {}
  const args = buildConsoleLaunchArgs(list);
  for (const exe of candidates) {
    if (existsSync(exe)) {
      try { spawn(exe, args, {detached: true, stdio: 'ignore'}).unref(); return exe; } catch {}
    }
  }
  // 没找到 Edge/Chrome 时退回默认浏览器逐个打开（仍是普通标签页，有地址栏）。
  for (const u of list) openInBrowser(u);
  return 'default';
}

// 打开总控台主窗口：独立配置目录 + --app 无地址栏窗口，避免混进已有浏览器的标签页。
function openAppWindow(url) {
  const candidates = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ];
  let profile;
  try { profile = join(stateDir, 'gui-browser-profile'); mkdirSync(profile, {recursive: true}); } catch { profile = join(stateDir, 'gui-browser-profile'); }
  const args = [`--app=${url}`, `--user-data-dir=${profile}`, '--window-size=1280,880',
    '--no-first-run', '--no-default-browser-check', '--disable-features=TranslateUI'];
  for (const exe of candidates) {
    if (existsSync(exe)) {
      try { spawn(exe, args, {detached: true, stdio: 'ignore'}).unref(); return exe; } catch {}
    }
  }
  return openInBrowser(url);
}

// 实例列表：合并历史档案 + 运行态 + PID + Token 可读性，供 GUI 表格展示。
async function stateInstances() {
  // 全新安装时 .windows/instances 尚未创建，collectHistory 的 scandir 会 ENOENT，
  // 导致「接口设置 / 定时任务」等弹窗首次打开失败；先确保目录存在。
  try { mkdirSync(join(stateDir, 'instances'), {recursive: true}); } catch {}
  const all = await collectHistory();
  const rows = [];
  for (const cfg of all) {
    const c = parseInstanceArgs([cfg.instance, String(cfg.port)], {
      NAVER_DATA_ROOT: cfg.dataRoot,
      PORT: String(cfg.port),
    });
    const pid = readPid(c.pidFile);
    const pidAlive = Boolean(pid && alive(pid));
    rows.push({
      instance: cfg.instance,
      port: cfg.port,
      dataRoot: cfg.dataRoot,
      dataDir: c.dataRelativeDir,
      running: Boolean(cfg.running),
      pid: pidAlive ? pid : null,
      hasToken: existsSync(join(cfg.dataRoot, cfg.instance, 'admin-token.txt')),
      log: c.logFile,
      consoleUrl: `http://127.0.0.1:${cfg.port}/`,
    });
  }
  return rows;
}

// V11.21：性能监控聚合——并发拉取各运行实例的任务统计，汇总 + 每实例明细。
async function monitoringSnapshot() {
  const rows = await stateInstances();
  const instances = await Promise.all(rows.map(async (x) => {
    const base = {
      instance: x.instance, port: x.port, running: x.running, pid: x.pid,
      hasToken: x.hasToken, dataRoot: x.dataRoot, online: false,
    };
    if (!x.running || !x.hasToken) return base;
    let token = '';
    try { token = readFileSync(join(x.dataRoot, x.instance, 'admin-token.txt'), 'utf8').trim(); } catch {}
    if (!token) return base;
    try {
      const r = await fetch(`http://127.0.0.1:${x.port}/api/task/status`, {
        headers: {'Authorization': 'Bearer ' + token},
        signal: AbortSignal.timeout(2000),
      });
      const data = await r.json().catch(() => ({}));
      const st = data?.stats || null;
      return {
        ...base,
        online: r.ok,
        loggedIn: data?.loggedIn === true,
        pending: Number(data?.pending) || 0,
        stats: st ? {
          startedAt: st.startedAt || 0,
          total: Number(st.total) || 0,
          completed: Number(st.completed) || 0,
          failed: Number(st.failed) || 0,
          lastActivity: st.lastActivity || 0,
          mode: st.mode || 'unknown',
          memMB: Number(st.memMB) || 0,
          heapMB: Number(st.heapMB) || 0,
          uptimeSec: Number(st.uptimeSec) || 0,
        } : null,
      };
    } catch (e) {
      return {...base, online: false, error: e?.message || String(e)};
    }
  }));
  const aggregate = {instances: instances.length, running: 0, online: 0, total: 0, completed: 0, failed: 0, pending: 0, memMB: 0};
  for (const x of instances) {
    if (x.running) aggregate.running++;
    if (x.online) aggregate.online++;
    if (x.stats) {
      aggregate.total += x.stats.total;
      aggregate.completed += x.stats.completed;
      aggregate.failed += x.stats.failed;
      aggregate.memMB += x.stats.memMB;
    }
    aggregate.pending += x.pending || 0;
  }
  aggregate.inProgress = Math.max(0, aggregate.total - aggregate.completed - aggregate.failed);
  return {at: Date.now(), aggregate, instances};
}

// 跨实例编排：用各实例自己的管理员 Token 调用其任务平台引擎（auto=自动循环 / rush=狂抢任务）的启停。
// 只作用于「运行中且 Token 可读」的实例，逐台返回结果，便于总控台一键开启/停止运行。
async function taskEngineAll(engine, action, params = {}) {
  const rows = await stateInstances();
  const targets = rows.filter((x) => x.running && x.hasToken);
  const results = [];
  for (const it of targets) {
    let token = '';
    try { token = readFileSync(join(it.dataRoot, it.instance, 'admin-token.txt'), 'utf8').trim(); } catch {}
    if (!token) {
      results.push({instance: it.instance, port: it.port, ok: false, message: '无法读取管理员 Token'});
      continue;
    }
    try {
      // 狂抢任务启动参数与实例控制台默认值一致，可在总控台按需传入。
      const reqBody = action === 'start'
        ? (engine === 'rush'
          ? {
            target: Number(params.target) || 0,
            intervalMs: Number(params.intervalMs) || 0,
            maxPending: Number(params.maxPending) || 10,
            takeConcurrency: Number(params.takeConcurrency) || 1,
            submitConcurrency: Number(params.submitConcurrency) || 10,
            pageParallel: params.pageParallel !== false,
          }
          : {target: Number(params.target) || 0, intervalMs: Number(params.intervalMs) || 0})
        : (params.roundRobinRetry === undefined ? {} : {roundRobinRetry: Boolean(params.roundRobinRetry)});
      const res = await fetch(`http://127.0.0.1:${it.port}/api/task/${engine}/${action}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token},
        body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(15000),
      });
      let j = {};
      try { j = await res.json(); } catch {}
      const errMsg = typeof j?.error === 'string' ? j.error : (j?.error?.message || '');
      results.push({
        instance: it.instance, port: it.port,
        ok: Boolean(res.ok && j.ok !== false),
        message: j?.message || errMsg || (res.ok ? '已执行' : `HTTP ${res.status}`),
      });
    } catch (e) {
      results.push({instance: it.instance, port: it.port, ok: false, message: e?.message || String(e)});
    }
  }
  const success = results.filter((r) => r.ok).length;
  return {engine, action, total: targets.length, success, failed: results.length - success, results};
}

// ===== V11.11 停止收尾：汇总所有实例的 drain 状态，供总控台非阻塞提示轮询 =====
async function taskDrainAll(action, params = {}) {
  // 全新安装时 .windows/instances 尚未创建，视为「没有实例」，避免提示轮询报错。
  let rows;
  try { rows = await stateInstances(); }
  catch { return {total: 0, active: 0, remaining: 0, results: []}; }
  const targets = rows.filter((x) => x.running && x.hasToken);
  const results = [];
  for (const it of targets) {
    let token = '';
    try { token = readFileSync(join(it.dataRoot, it.instance, 'admin-token.txt'), 'utf8').trim(); } catch {}
    if (!token) { results.push({instance: it.instance, ok: false, message: '无法读取管理员 Token'}); continue; }
    try {
      const sub = action === 'config' ? '/api/task/drain/config' : '/api/task/drain/status';
      const res = await fetch(`http://127.0.0.1:${it.port}${sub}`, {
        method: action === 'config' ? 'POST' : 'GET',
        headers: {'Authorization': 'Bearer ' + token, ...(action === 'config' ? {'Content-Type': 'application/json'} : {})},
        ...(action === 'config' ? {body: JSON.stringify({roundRobinRetry: Boolean(params.roundRobinRetry)})} : {}),
        signal: AbortSignal.timeout(8000),
      });
      let j = {}; try { j = await res.json(); } catch {}
      results.push({instance: it.instance, ok: Boolean(res.ok), drain: j.drain || j});
    } catch (e) {
      results.push({instance: it.instance, ok: false, message: e?.message || String(e)});
    }
  }
  return {
    total: targets.length,
    active: results.filter((x) => x.drain && x.drain.active).length,
    remaining: results.reduce((n, x) => n + (Number(x.drain?.remaining) || 0), 0),
    results,
  };
}

// ===== V11.9 总控台弹窗：直接读写全局共享配置（不依赖任何实例在运行）=====
// 共享文件位于所有实例共同的 dataRoot，实例端每次读取即时生效，因此总控台写入即对所有实例生效。
function readJsonSafe(file) {
  try {
    const obj = JSON.parse(readFileSync(file, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch { return null; }
}
function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), {recursive: true});
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch {}
}
function defaultDataRoot() { return join(root, 'naver-api', 'data'); }
function consoleDataRoot(rows) {
  // 启动器（含自定义安装路径）会把 NAVER_DATA_ROOT 注入本进程，优先使用它。
  if (process.env.NAVER_DATA_ROOT) return process.env.NAVER_DATA_ROOT;
  const pick = rows.find((x) => x.running && x.dataRoot) || rows.find((x) => x.dataRoot);
  return pick?.dataRoot || defaultDataRoot();
}
function sharedPaths(dataRoot) {
  return {
    headers: join(dataRoot, '_shared-session-headers.json'),
    config: join(dataRoot, '_shared-config.json'),
  };
}
function patchSharedConfig(dataRoot, patch = {}) {
  const file = sharedPaths(dataRoot).config;
  const cur = readJsonSafe(file) || {};
  const next = {
    version: 1,
    sourceInstance: '总控台',
    updatedAt: new Date().toISOString(),
    settings: patch.settings !== undefined ? {...patch.settings} : (cur.settings ?? null),
    scheduler: patch.scheduler !== undefined ? {...patch.scheduler} : (cur.scheduler ?? null),
    batchSchedule: patch.batchSchedule !== undefined ? {...patch.batchSchedule} : (cur.batchSchedule ?? null),
    ...(patch.batchSchedules !== undefined
      ? {batchSchedules: [...patch.batchSchedules]}
      : (cur.batchSchedules !== undefined ? {batchSchedules: cur.batchSchedules} : {})),
  };
  writeJsonAtomic(file, next);
  return next;
}
function tomorrowAt(hhmm) {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${hhmm}`;
}
function clampInt(v, min, max, def) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
function cleanSettings(raw = {}) {
  return {
    proxy: String(raw.proxy ?? '').slice(0, 500),
    cacheMinutes: clampInt(raw.cacheMinutes, 0, 10080, 60),
    rateLimit: clampInt(raw.rateLimit, 1, 10000, 60),
    maxPages: clampInt(raw.maxPages, 1, 100, 20),
    demo: Boolean(raw.demo),
  };
}
function cleanScheduler(raw = {}) {
  const def = {enabled: false, startTime: tomorrowAt('09:00'), stopTime: tomorrowAt('18:00'), target: 0, intervalMs: 0, mode: 'auto',
    maxPending: 10, takeConcurrency: 1, submitConcurrency: 10, pageParallel: false};
  const startTime = DATETIME_RE.test(raw.startTime) ? raw.startTime : def.startTime;
  const stopTime = DATETIME_RE.test(raw.stopTime) ? raw.stopTime : def.stopTime;
  if (startTime === stopTime || stopTime < startTime) throw new Error('SCHED_INVALID_RANGE');
  return {
    enabled: Boolean(raw.enabled), startTime, stopTime,
    target: clampInt(raw.target, 0, 100000, 0),
    intervalMs: clampInt(raw.intervalMs, 0, 600000, 0),
    mode: raw.mode === 'rush' ? 'rush' : 'auto',
    // V11.14：狂抢模式参数，缺省沿用默认值。
    maxPending: clampInt(raw.maxPending, 1, 20, 10),
    takeConcurrency: clampInt(raw.takeConcurrency, 1, 20, 1),
    submitConcurrency: clampInt(raw.submitConcurrency, 1, 20, 10),
    // V11.20：定时任务「多页并发加速」勾选，默认关闭，只接受布尔值。
    pageParallel: raw.pageParallel === true,
  };
}
const RANGE_MODES = new Set(['today', 'yesterday', 'month', 'last7', 'custom']);
function cleanHeaders(raw = {}) {
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) if (typeof v === 'string') out[String(k).toLowerCase()] = v;
  return out;
}
function cleanAccounts(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((a) => a && typeof a.user === 'string' && a.user.trim() && typeof a.pwd === 'string' && a.pwd)
    .map((a) => (a.owner ? {user: a.user.trim(), pwd: a.pwd, owner: String(a.owner).slice(0, 200)} : {user: a.user.trim(), pwd: a.pwd}));
}
function cleanSchedules(list) {
  if (!Array.isArray(list) || list.length > 50) throw new Error('BATCH_SCHED_INVALID_SCHEDULES');
  return list.map((s, i) => {
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(s?.time) ? s.time : '09:00';
    const rangeMode = RANGE_MODES.has(s?.rangeMode) ? s.rangeMode : 'today';
    const id = typeof s?.id === 'string' && s.id ? s.id : `bs-${Date.now().toString(36)}-${i}`;
    let st = typeof s?.st === 'string' ? s.st : '', et = typeof s?.et === 'string' ? s.et : '';
    if (rangeMode === 'custom') {
      const day = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const d = `${day.getFullYear()}-${p(day.getMonth() + 1)}-${p(day.getDate())}`;
      if (!st) st = `${d} 00:00:00`;
      if (!et) et = `${d} 23:59:59`;
      if (st > et) throw new Error('BATCH_SCHED_INVALID_RANGE_ORDER');
    }
    return {
      id,
      enabled: Boolean(s?.enabled),
      time, rangeMode, st, et,
      exportPath: String(s?.exportPath ?? '').slice(0, 500),
      accounts: cleanAccounts(s?.accounts),
      runner: typeof s?.runner === 'string' ? s.runner : '',
    };
  });
}
// 通用代理：转发到某个运行中实例的 /api/*，用于 xlsx 解析、一键登录、立即执行、状态日志等。
async function consoleProxy(rows, {method = 'GET', path: subPath = '', body, instance} = {}) {
  if (!/^\/api\/[A-Za-z0-9_\-/]+$/.test(subPath)) return {ok: false, error: 'INVALID_PATH'};
  const targets = rows.filter((x) => x.running && x.hasToken);
  const it = instance ? targets.find((x) => x.instance === instance) : targets[0];
  if (!it) return {ok: false, error: 'NO_RUNNING_INSTANCE'};
  let token = '';
  try { token = readFileSync(join(it.dataRoot, it.instance, 'admin-token.txt'), 'utf8').trim(); } catch {}
  if (!token) return {ok: false, error: 'NO_RUNNING_INSTANCE'};
  const m = method === 'GET' ? 'GET' : (method === 'POST' || method === 'PUT' || method === 'DELETE' ? method : 'POST');
  try {
    const res = await fetch(`http://127.0.0.1:${it.port}${subPath}`, {
      method: m,
      headers: {'Authorization': 'Bearer ' + token, ...(body !== undefined ? {'Content-Type': 'application/json'} : {})},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(90000),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    return {ok: res.ok, status: res.status, data, instance: it.instance};
  } catch (e) {
    return {ok: false, error: e?.message || String(e)};
  }
}

// V11.18：xlsx 账号表格解析是纯本地操作，不需要任何实例在运行。
// 原先统一走 consoleProxy 转发到运行中实例，重启 exe 后实例尚未启动时导入会报 NO_RUNNING_INSTANCE。
// 复用实例端同一个解析函数，返回结构与错误码保持一致，前端无感。
async function localBatchParse(file) {
  if (typeof file !== 'string' || !file || file.length > 6 * 1024 * 1024) return {ok: false, error: 'EMPTY_FILE'};
  try {
    const mod = await import(pathToFileURL(join(here, '..', 'naver-api', 'src', 'account-xlsx.mjs')).href);
    return {ok: true, status: 200, data: {ok: true, ...mod.parseAccountsXlsx(file)}, local: true};
  } catch (e) {
    const code = e?.message || 'PARSE_FAILED';
    return {ok: false, error: ['EMPTY_FILE', 'INVALID_XLSX', 'NO_ACCOUNTS_FOUND'].includes(code) ? code : 'PARSE_FAILED'};
  }
}

// 串行化所有写操作，避免 GUI 连点导致状态竞争。
let queue = Promise.resolve();
function serialize(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('INVALID_JSON')); }
    });
    req.on('error', reject);
  });
}

// 嵌入式模式（exe 内置 WebView2）：由 Go 启动器负责开窗口，这里不再 spawn 任何外部浏览器。
const EMBEDDED = process.env.NAVER_EMBEDDED === '1';

export function createGuiServer({
  port = DEFAULT_GUI_PORT,
  host = '127.0.0.1',
  token = makeToken(),
  autoOpen = false,
  persistToken = true,
  embedded = EMBEDDED,
} = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${host}:${port}`);
      const path = url.pathname;

      if (path === '/' || path === '/index.html') {
        let html = readFileSync(htmlFile, 'utf8');
        html = html.replace('__GUI_TOKEN__', token).replace('__GUI_PORT__', String(port)).replaceAll('__LOGO__', readLogo());
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
        res.end(html);
        return;
      }

      // 内置浏览器（WebView2）加载的壳页面：标签栏 + 地址栏 + iframe 承载各实例控制台。
      if (path === '/shell' || path === '/shell.html') {
        let html = readFileSync(shellFile, 'utf8');
        html = html.replace('__GUI_TOKEN__', token).replace('__GUI_PORT__', String(port)).replaceAll('__LOGO__', readLogo());
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'});
        res.end(html);
        return;
      }

      if (path === '/api/health') return json(res, 200, {ok: true, app: 'naver-gui', version: VERSION});



      // 所有 /api/* 写操作与状态读取都需要 token（页面自动注入，用户无感）。
      if (path.startsWith('/api/')) {
        const supplied = req.headers['x-gui-token'] || url.searchParams.get('token');
        if (supplied !== token) return json(res, 403, {ok: false, error: 'FORBIDDEN'});
      }

      if (path === '/api/state' && req.method === 'GET') {
        return json(res, 200, {ok: true, instances: await stateInstances(), version: VERSION});
      }

      // V11.21：性能监控——聚合所有实例的任务统计（总任务/已完成/失败/内存等）。
      if (path === '/api/monitoring' && req.method === 'GET') {
        return json(res, 200, {ok: true, ...(await monitoringSnapshot())});
      }

      // V11.9：四个弹窗共用的一次性配置读取（共享配置 / 实例列表 / 默认参数）。
      if (path === '/api/console/config' && req.method === 'GET') {
        const rows = await stateInstances();
        const dataRoot = consoleDataRoot(rows);
        const files = sharedPaths(dataRoot);
        const headers = readJsonSafe(files.headers);
        const cfg = readJsonSafe(files.config);
        const settings = {...cleanSettings(), ...cleanSettings(cfg?.settings || {})};
        const scheduler = {...cleanScheduler(), ...cleanScheduler(cfg?.scheduler || {})};
        const schedules = Array.isArray(cfg?.batchSchedules)
          ? cfg.batchSchedules
          : (cfg?.batchSchedule ? [{...cfg.batchSchedule, id: cfg.batchSchedule.id || 'bs-legacy'}] : []);
        try { if (schedules.length) cleanSchedules(schedules); } catch {}
        return json(res, 200, {
          ok: true, dataRoot,
          sharedHeaders: {enabled: headers !== null, headers: headers || {}, fallback: settings.sessionHeaders || {}},
          sharedEnabled: cfg !== null,
          sharedConfig: cfg,
          settings, scheduler, schedules,
          instances: rows,
        });
      }

      // 无 body 的动作端点（启动/停止/清除全部）也接受 GET：前端空 body 会走 GET，兼容之。
      const noBodyActions = new Set(['/api/start-all', '/api/stop-all', '/api/clean-all',
        '/api/task-auto/start', '/api/task-auto/stop', '/api/task-rush/start', '/api/task-rush/stop',
        '/api/task-drain/status']);
      if (req.method !== 'POST' && !(req.method === 'GET' && noBodyActions.has(path))) {
        return json(res, 405, {ok: false, error: 'METHOD_NOT_ALLOWED'});
      }
      const body = req.method === 'GET' ? {} : await readBody(req);

      if (path === '/api/start') {
        const instance = normalizeInstance(body.instance);
        const portNum = normalizePort(body.port ?? DEFAULT_PORT);
        const env = body.dataRoot ? {...process.env, NAVER_DATA_ROOT: body.dataRoot} : process.env;
        const cfg = buildCfg([instance, String(portNum)], env);
        const r = await serialize(() => startOne(cfg, 15000));
        return json(res, 200, {ok: true, result: r});
      }
      if (path === '/api/stop') {
        const instance = normalizeInstance(body.instance);
        const env = {...process.env};
        if (body.port) env.PORT = String(normalizePort(body.port));
        const cfg = buildCfg([instance], env);
        const r = await serialize(() => stopInstance(cfg));
        return json(res, 200, {ok: true, result: r});
      }
      if (path === '/api/clean') {
        const instance = normalizeInstance(body.instance);
        const env = {...process.env};
        if (body.port) env.PORT = String(normalizePort(body.port));
        if (body.dataRoot) env.NAVER_DATA_ROOT = body.dataRoot;
        const cfg = buildCfg([instance], env);
        const r = await serialize(() => cleanInstance(cfg));
        return json(res, 200, {ok: true, result: {instance: r, status: 'cleaned'}});
      }
      if (path === '/api/start-many') {
        const count = body.count;
        const startPort = body.startPort ?? 18081;
        const prefix = body.prefix ?? 'app';
        const lines = [];
        const r = await serialize(() => startManyInstances(count, startPort, prefix, (m) => lines.push(m)));
        return json(res, 200, {ok: true, result: r, log: lines.join('\n')});
      }
      if (path === '/api/start-all') {
        const r = await serialize(() => startAllInstances());
        return json(res, 200, {ok: true, result: r});
      }
      if (path === '/api/stop-all') {
        const r = await serialize(() => stopAllInstances());
        return json(res, 200, {ok: true, result: r});
      }
      if (path === '/api/clean-all') {
        const r = await serialize(() => cleanAllInstances());
        return json(res, 200, {ok: true, result: r});
      }
      // 总控台一键开启 / 停止所有实例的「自动循环」或「狂抢任务」。
      if (path === '/api/task-auto/start' || path === '/api/task-auto/stop') {
        const action = path.endsWith('/start') ? 'start' : 'stop';
        const r = await serialize(() => taskEngineAll('auto', action, body));
        return json(res, 200, {ok: true, result: r});
      }
      if (path === '/api/task-rush/start' || path === '/api/task-rush/stop') {
        const action = path.endsWith('/start') ? 'start' : 'stop';
        const r = await serialize(() => taskEngineAll('rush', action, body));
        return json(res, 200, {ok: true, result: r});
      }
      // V11.11 停止收尾提示：汇总各实例 drain 状态 / 动态切换「轮循重试」。
      if (path === '/api/task-drain/status' || path === '/api/task-drain/config') {
        const r = await serialize(() => taskDrainAll(path.endsWith('/config') ? 'config' : 'status', body));
        return json(res, 200, {ok: true, result: r});
      }

      // ===== V11.9 总控台弹窗端点 =====
      if (path.startsWith('/api/console/')) {
        const rows = await stateInstances();
        const dataRoot = consoleDataRoot(rows);
        const files = sharedPaths(dataRoot);
        if (path === '/api/console/settings') {
          const settings = cleanSettings(body.settings || body);
          const cfg = patchSharedConfig(dataRoot, {settings});
          return json(res, 200, {ok: true, config: cfg});
        }
        if (path === '/api/console/shared-headers') {
          const headers = cleanHeaders(body.headers);
          writeJsonAtomic(files.headers, headers);
          return json(res, 200, {ok: true, headers});
        }
        if (path === '/api/console/shared-headers/clear') {
          try { unlinkSync(files.headers); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          return json(res, 200, {ok: true});
        }
        if (path === '/api/console/shared-config/clear') {
          try { unlinkSync(files.config); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          return json(res, 200, {ok: true});
        }
        if (path === '/api/console/scheduler') {
          const scheduler = cleanScheduler(body.scheduler || body);
          const cfg = patchSharedConfig(dataRoot, {scheduler});
          return json(res, 200, {ok: true, config: cfg});
        }
        if (path === '/api/console/schedules') {
          const schedules = cleanSchedules(body.schedules);
          // 兼容实例控制台旧版单任务读取：第一个任务同时写入 batchSchedule。
          const cfg = patchSharedConfig(dataRoot, {batchSchedules: schedules, batchSchedule: schedules[0] || null});
          return json(res, 200, {ok: true, config: cfg, schedules});
        }
        if (path === '/api/console/sync-now') {
          // 有运行实例时走实例端 sync-now（把该实例配置 + 请求头写入共享）；否则直接重建共享配置。
          const proxied = await consoleProxy(rows, {method: 'POST', path: '/api/sync-now', body: {}});
          if (!proxied.ok) patchSharedConfig(dataRoot, {});
          return json(res, 200, {ok: true, proxied: proxied.ok, instance: proxied.instance || null});
        }
        if (path === '/api/console/proxy') {
          // V11.18：导入账号表格不需要实例；其余代理操作仍要求有可用的运行中实例。
          const sub = typeof body?.path === 'string' ? body.path : '';
          if (sub === '/api/batch/parse' && String(body?.method || 'POST').toUpperCase() === 'POST') {
            return json(res, 200, {ok: true, result: await localBatchParse(body?.body?.file)});
          }
          const r = await consoleProxy(rows, body);
          return json(res, 200, {ok: true, result: r});
        }
      }
      if (path === '/api/open') {
        const urls = Array.isArray(body.urls) && body.urls.length ? body.urls : [`http://127.0.0.1:${normalizePort(body.port)}/`];
        // 嵌入式：标签由壳页面自身通过 postMessage 打开，无需外部浏览器。
        if (embedded) return json(res, 200, {ok: true, opened: urls.length, engine: 'embedded'});
        const engine = openConsoleWindows(urls);
        return json(res, 200, {ok: true, opened: urls.length, engine});
      }
      if (path === '/api/log') {
        const instance = normalizeInstance(body.instance);
        const cfg = parseInstanceArgs([instance]);
        let tail = '';
        try { tail = readFileSync(cfg.logFile, 'utf8').slice(-6000); } catch {}
        return json(res, 200, {ok: true, instance, tail});
      }
      if (path === '/api/status') {
        const instance = normalizeInstance(body.instance);
        const cfg = buildCfg([instance]);
        const pid = readPid(cfg.pidFile);
        const b = await health(cfg.instance, cfg.port);
        return json(res, 200, {ok: true, text: describe(cfg, pid, b)});
      }
      if (path === '/api/shutdown') {
        json(res, 200, {ok: true});
        setTimeout(() => { try { server.close(); } catch {} setTimeout(() => process.exit(0), 150); }, 120);
        return;
      }

      return json(res, 404, {ok: false, error: 'NOT_FOUND'});
    } catch (e) {
      guiLog('ERROR ' + (e?.stack || e?.message || String(e)));
      return json(res, 200, {ok: false, error: e?.message || String(e)});
    }
  });

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        guiLog(`GUI listening on http://${host}:${port}/ (${VERSION})`);
        try { if (persistToken) { mkdirSync(stateDir, {recursive: true}); writeFileSync(tokenFile, token, {mode: 0o600}); } } catch {}
        if (autoOpen && !embedded) openAppWindow(`http://${host}:${port}/`);
        resolve({port, host, token, url: `http://${host}:${port}/`});
      });
    });
  }
  function close() { return new Promise((r) => server.close(r)); }

  return {server, listen, close, token, url: `http://${host}:${port}/`};
}

// 等待 GUI 服务就绪，让调用方（总控台.cmd）能根据返回值给出成功/失败反馈。
async function waitForHealth(port, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, {signal: AbortSignal.timeout(1000)});
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 直接运行：先以隐藏子进程方式脱离控制台，再打开 GUI 应用窗口，双击后不残留黑色 CMD 窗口。
async function main() {
  const port = Number(process.env.NAVER_GUI_PORT || DEFAULT_GUI_PORT);
  if (process.env.NAVER_GUI_CHILD === '1') {
    // 真正的服务进程：监听端口并打开 GUI 应用窗口。
    const gui = createGuiServer({port, autoOpen: true});
    gui.listen().catch((e) => {
      if (e?.code === 'EADDRINUSE') {
        guiLog(`Port ${port} in use, opening existing GUI.`);
        if (!EMBEDDED) openAppWindow(`http://127.0.0.1:${port}/`);
        return;
      }
      guiLog('FATAL ' + (e?.stack || e?.message));
      process.exitCode = 1;
    });
    return;
  }
  // 启动器：派生隐藏、脱离父终端的子进程，并等待服务就绪后再退出。
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: here,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {...process.env, NAVER_GUI_CHILD: '1'},
    });
    child.unref();
    guiLog(`Launcher spawned GUI child PID ${child.pid}`);
    const ready = await waitForHealth(port);
    if (ready) guiLog('Launcher: GUI ready.');
    else { guiLog('Launcher: timeout waiting for GUI health on port ' + port); process.exitCode = 1; }
  } catch (e) {
    guiLog('LAUNCH_FAILED ' + (e?.message || String(e)));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { guiLog('FATAL ' + (e?.message || String(e))); process.exitCode = 1; });
}
