// GUI 总控台本地服务：只监听 127.0.0.1，提供静态管理页面 + 实例管理 API。
// 所有实例操作都复用 windows/manage.mjs 的导出函数，与命令行总控台行为完全一致。
import http from 'node:http';
import {spawn} from 'node:child_process';
import {readFileSync, writeFileSync, existsSync, mkdirSync} from 'node:fs';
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
const VERSION = 'V11.6 内置浏览器版';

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

// 跨实例编排：用各实例自己的管理员 Token 调用其任务平台的自动循环启停。
// 只作用于「运行中且 Token 可读」的实例，逐台返回结果，便于总控台一键开启/停止运行。
async function taskAutoAll(action, params = {}) {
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
      const res = await fetch(`http://127.0.0.1:${it.port}/api/task/auto/${action}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token},
        body: JSON.stringify(action === 'start'
          ? {target: Number(params.target) || 0, intervalMs: Number(params.intervalMs) || 0}
          : {}),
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
  return {action, total: targets.length, success, failed: results.length - success, results};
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
      if (size > 128 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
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

      // 无 body 的动作端点（启动/停止/清除全部）也接受 GET：前端空 body 会走 GET，兼容之。
      const noBodyActions = new Set(['/api/start-all', '/api/stop-all', '/api/clean-all', '/api/task-auto/start', '/api/task-auto/stop']);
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
      // 总控台一键开启 / 停止所有实例的任务平台自动循环。
      if (path === '/api/task-auto/start' || path === '/api/task-auto/stop') {
        const action = path.endsWith('/start') ? 'start' : 'stop';
        const r = await serialize(() => taskAutoAll(action, body));
        return json(res, 200, {ok: true, result: r});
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
