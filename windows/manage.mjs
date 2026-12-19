import {spawn, spawnSync} from 'node:child_process';
import {mkdirSync, existsSync, readFileSync, writeFileSync, openSync, closeSync, unlinkSync, readdirSync, rmSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join, resolve} from 'node:path';
import net from 'node:net';

export const root = fileURLToPath(new URL('../', import.meta.url));
const apiDir = join(root, 'naver-api');
const stateDir = join(process.env.NAVER_TEST_ROOT || root, '.windows');
const instanceDir = join(stateDir, 'instances');

export const DEFAULT_INSTANCE = 'default';
export const DEFAULT_PORT = 18080;

export function normalizeInstance(value) {
  const s = String(value ?? '').trim();
  if (!s) return DEFAULT_INSTANCE;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(s)) throw new Error('Invalid instance name: use 1-40 letters, digits, _ or -');
  return s;
}

export function normalizePort(value) {
  const s = String(value ?? '').trim();
  if (!s) return DEFAULT_PORT;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('Invalid port: use an integer from 1 to 65535');
  return n;
}

// 支持：manage.mjs start shop 18081 / start --instance shop --port 18081 / start --instance=shop --port=18081
export function parseInstanceArgs(args = [], env = process.env) {
  let instance = env.NAVER_INSTANCE || DEFAULT_INSTANCE;
  let port = env.PORT || DEFAULT_PORT;
  let portExplicit = Boolean(env.PORT);
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--instance' || a === '--name') instance = args[++i];
    else if (a === '--port') { port = args[++i]; portExplicit = true; }
    else if (a.startsWith('--instance=')) instance = a.slice('--instance='.length);
    else if (a.startsWith('--name=')) instance = a.slice('--name='.length);
    else if (a.startsWith('--port=')) { port = a.slice('--port='.length); portExplicit = true; }
    else if (a.startsWith('--')) throw new Error('Unknown option: ' + a);
    else positional.push(a);
  }
  if (positional[0] !== undefined) instance = positional[0];
  if (positional[1] !== undefined) { port = positional[1]; portExplicit = true; }
  if (positional.length > 2) throw new Error('Too many arguments: expected [instance] [port]');
  instance = normalizeInstance(instance);
  port = normalizePort(port);
  const dataRoot = env.NAVER_DATA_ROOT ? resolve(String(env.NAVER_DATA_ROOT)) : join(apiDir, 'data');
  return {
    instance, port, portExplicit,
    dataDir: join(dataRoot, instance),
    dataRelativeDir: env.NAVER_DATA_ROOT ? join(dataRoot, instance) : `naver-api/data/${instance}`,
    dataRoot,
    pidFile: join(instanceDir, instance + '.pid'),
    portFile: join(instanceDir, instance + '.port'),
    logFile: join(instanceDir, instance + '.log'),
    dataRootFile: join(instanceDir, instance + '.dataroot'),
    metaFile: join(instanceDir, instance + '.meta'),
  };
}

// 永久实例档案：停止实例时只删 .pid/.port/.dataroot，保留 .meta 以便「打开历史实例」。
function persistMeta(cfg) {
  mkdirSync(instanceDir, {recursive: true});
  writeFileSync(cfg.metaFile, JSON.stringify({instance: cfg.instance, port: cfg.port, dataRoot: cfg.dataRoot}, null, 2));
}

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function readPid(pidFile) {
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {cwd: root, stdio: 'inherit', ...options});
  if (result.error || result.status !== 0) throw new Error('COMMAND_FAILED: ' + command + ' (exit ' + result.status + ')');
}

export function portFree(port) {
  return new Promise((done) => {
    const server = net.createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

export async function health(instance, port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(500)});
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body === 'object' ? body : null;
  } catch { return null; }
}

async function waitForHealth(instance, port, timeoutMs = 5000, shouldAbort = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 子进程若已退出（如端口冲突崩溃），立即失败，不必等满超时。
    if (shouldAbort && shouldAbort()) return null;
    const body = await health(instance, port);
    if (body && body.instance === instance) return body;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
}

export function describe(cfg, pid, body) {
  const tag = body?.instance === cfg.instance ? 'OK' : (pid ? 'PID_ALIVE_HEALTH_MISMATCH' : 'NOT_RUNNING');
  return [
    `Instance: ${cfg.instance} [${tag}]`,
    `PID:      ${pid ?? '-'}`,
    `Port:     ${cfg.port}`,
    `Console:  http://127.0.0.1:${cfg.port}/`,
    `Data:     ${cfg.dataRelativeDir}`,
    `Log:      ${join('.windows', 'instances', cfg.instance + '.log')}`,
  ].join('\n');
}

// 统一构造实例配置：stop/status 只给实例名时，从 .port / .dataroot 记录恢复端口和数据根目录。
export function buildCfg(args, env = process.env) {
  const cfg = parseInstanceArgs(args, env);
  if (!cfg.portExplicit && existsSync(cfg.portFile)) {
    const saved = Number(readFileSync(cfg.portFile, 'utf8').trim());
    if (Number.isInteger(saved) && saved >= 1 && saved <= 65535) cfg.port = saved;
  }
  if (!env.NAVER_DATA_ROOT && existsSync(cfg.dataRootFile)) {
    const savedRoot = readFileSync(cfg.dataRootFile, 'utf8').trim();
    if (savedRoot) {
      cfg.dataRoot = resolve(savedRoot);
      cfg.dataDir = join(cfg.dataRoot, cfg.instance);
      cfg.dataRelativeDir = cfg.dataDir;
    }
  }
  return cfg;
}

// 停止单个实例，返回结果对象；stop 和 stopall 共用，保证行为一致。
export async function stopInstance(cfg) {
  const stateFiles = [cfg.pidFile, cfg.portFile, cfg.dataRootFile];
  const pid = readPid(cfg.pidFile);
  if (!pid || !alive(pid)) {
    for (const f of stateFiles) if (existsSync(f)) unlinkSync(f);
    return {instance: cfg.instance, status: 'not-running', message: `Not running: ${cfg.instance}`};
  }
  const body = await health(cfg.instance, cfg.port);
  if (body && body.instance !== cfg.instance) {
    throw new Error(`REFUSED: port ${cfg.port} is serving instance "${body.instance}", not "${cfg.instance}"`);
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 30 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
    for (let i = 0; i < 10 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  }
  for (const f of stateFiles) if (existsSync(f)) unlinkSync(f);
  return {instance: cfg.instance, status: 'stopped', message: `Stopped: ${cfg.instance} (PID ${pid})`};
}

// 启动单个实例（供 start 与 start-many 复用）
export async function startOne(cfg, healthTimeoutMs = 5000) {
  const pid = readPid(cfg.pidFile);
  if (pid && alive(pid)) {
    const body = await health(cfg.instance, cfg.port);
    console.log(`Already running: ${cfg.instance} (PID ${pid}) - http://127.0.0.1:${cfg.port}/`);
    if (!body || body.instance !== cfg.instance) console.log('Warning: health check did not match this instance; run status to inspect.');
    console.log(`Admin token: ${cfg.dataRelativeDir}/admin-token.txt`);
    persistMeta(cfg);
    return {status: 'already', instance: cfg.instance, port: cfg.port};
  }
  if (!existsSync(join(apiDir, 'node_modules', 'fastify'))) throw new Error('SETUP_REQUIRED: run npm run setup first');
  if (!(await portFree(cfg.port))) throw new Error(`PORT_IN_USE: ${cfg.port} is occupied`);

  const out = openSync(cfg.logFile, 'a');
  // 历史实例重启时必须带上它原来的数据根目录，否则会读不到原 Token / 配置。
  const childEnv = {...process.env, NAVER_INSTANCE: cfg.instance, PORT: String(cfg.port), NAVER_DATA_ROOT: cfg.dataRoot};
  const child = spawn(process.execPath, [join(apiDir, 'src', 'server.mjs')], {
    cwd: apiDir, detached: true, windowsHide: true,
    stdio: ['ignore', out, out], env: childEnv,
  });
  closeSync(out);
  child.unref();
  writeFileSync(cfg.pidFile, String(child.pid));
  writeFileSync(cfg.portFile, String(cfg.port));
  writeFileSync(cfg.dataRootFile, cfg.dataRoot);

  // 监听子进程提前退出（端口冲突等），避免空等健康检查超时。
  let childExited = false;
  let spawnError = '';
  child.once('error', (e) => { spawnError = e?.message || String(e); childExited = true; });
  child.once('exit', () => { childExited = true; });
  const body = await waitForHealth(cfg.instance, cfg.port, healthTimeoutMs, () => childExited);
  if (spawnError) {
    try { writeFileSync(cfg.logFile, 'SPAWN_ERROR: ' + spawnError + '\n', {flag: 'a'}); } catch {}
  }
  if (!body) {
    if (child.pid && alive(child.pid)) { try { process.kill(child.pid, 'SIGTERM'); } catch {} }
    for (const f of [cfg.pidFile, cfg.portFile, cfg.dataRootFile]) if (existsSync(f)) unlinkSync(f);
    // 识别端口被占用（EADDRINUSE），抛出可重试的错误，让批量启动换端口重试。
    let logTail = '';
    try { logTail = readFileSync(cfg.logFile, 'utf8').slice(-4000); } catch {}
    if (/EADDRINUSE|address already in use/i.test(logTail)) {
      const err = new Error(`PORT_RACE: ${cfg.port}`);
      err.code = 'PORT_RACE';
      throw err;
    }
    throw new Error(`START_FAILED: ${cfg.instance} did not become healthy on port ${cfg.port}. See ${cfg.logFile}`);
  }
  persistMeta(cfg);
  console.log(`Started: ${cfg.instance} (PID ${child.pid}) - http://127.0.0.1:${cfg.port}/`);
  console.log(`Admin token: ${cfg.dataRelativeDir}/admin-token.txt | log: ${join('.windows', 'instances', cfg.instance + '.log')}`);
  return {status: 'started', instance: cfg.instance, port: cfg.port, pid: child.pid};
}

export function normalizeCount(value) {
  const n = Number(String(value ?? '').trim());
  if (!Number.isInteger(n) || n < 1 || n > 200) throw new Error('Invalid count: use an integer from 1 to 200');
  return n;
}

// 选 count 个未被占用的实例名（前缀+序号）
function pickInstanceNames(prefix, count) {
  const names = [];
  let i = 1;
  while (names.length < count) {
    const name = `${prefix}${i}`;
    const used = existsSync(join(instanceDir, name + '.pid')) || existsSync(join(apiDir, 'data', name));
    if (!used) names.push(name);
    i++;
    if (i > 100000) throw new Error('NO_FREE_INSTANCE_NAME');
  }
  return names;
}

// 汇总所有历史实例：优先读 .meta 永久档案，再补充 data 目录下遗留的实例。
export async function collectHistory() {
  const found = new Map();
  const defaultRoot = join(process.env.NAVER_TEST_ROOT || apiDir, 'data');
  for (const file of readdirSync(instanceDir)) {
    if (!file.endsWith('.meta')) continue;
    try {
      const meta = JSON.parse(readFileSync(join(instanceDir, file), 'utf8'));
      if (!meta.instance) continue;
      found.set(meta.instance, {
        instance: meta.instance,
        port: Number(meta.port) || DEFAULT_PORT,
        dataRoot: meta.dataRoot || defaultRoot,
      });
    } catch {}
  }
  // 兼容旧版本：只有 data 目录、没有 .meta 的实例也纳入（端口用 .port 或默认值）。
  for (const root of new Set([defaultRoot, ...[...found.values()].map((x) => x.dataRoot)])) {
    let dirs = [];
    try { dirs = readdirSync(root, {withFileTypes: true}).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
    for (const instance of dirs) {
      if (found.has(instance) || !/^[A-Za-z0-9_-]{1,40}$/.test(instance)) continue;
      const portFile = join(instanceDir, instance + '.port');
      const port = existsSync(portFile) ? Number(readFileSync(portFile, 'utf8').trim()) : DEFAULT_PORT;
      found.set(instance, {instance, port: Number.isInteger(port) ? port : DEFAULT_PORT, dataRoot: root});
    }
  }
  const list = [];
  for (const cfg of found.values()) {
    const body = await health(cfg.instance, cfg.port);
    list.push({...cfg, running: body?.instance === cfg.instance});
  }
  return list;
}

// 输出 instance|port|dataRoot|running，供交互菜单「打开历史实例 / 清除数据」解析。
async function listHistory() {
  for (const cfg of await collectHistory()) {
    console.log(`${cfg.instance}|${cfg.port}|${cfg.dataRoot}|${cfg.running ? 'running' : 'stopped'}`);
  }
}

// 彻底清除一个实例：先停止（校验实例名，避免误杀），再删除数据目录和全部状态档案。
export async function cleanInstance(cfg) {
  const pid = readPid(cfg.pidFile);
  if (pid && alive(pid)) {
    const body = await health(cfg.instance, cfg.port);
    if (body && body.instance !== cfg.instance) {
      throw new Error(`REFUSED: port ${cfg.port} is serving instance "${body.instance}", not "${cfg.instance}"`);
    }
  }
  await stopInstance(cfg);
  const targets = [
    cfg.dataDir, cfg.pidFile, cfg.portFile, cfg.dataRootFile, cfg.metaFile, cfg.logFile,
  ];
  for (const target of targets) {
    if (target) rmSync(target, {recursive: true, force: true});
  }
  return cfg.instance;
}

// 批量启动核心逻辑，CLI 与 GUI 共用。log 默认为空函数，CLI 传入 console.log 保持原输出。
export async function startManyInstances(count, startPort, prefix, log = () => {}) {
  count = normalizeCount(count);
  startPort = normalizePort(startPort ?? 18081);
  prefix = normalizeInstance(prefix ?? 'app');
  if (!existsSync(join(apiDir, 'node_modules', 'fastify'))) throw new Error('SETUP_REQUIRED: run npm run setup first');
  const names = pickInstanceNames(prefix, count);
  log(`Batch starting ${count} instance(s):`);
  const started = [];
  const failed = [];
  const usedPorts = new Set();
  let nextPort = startPort;
  for (let i = 0; i < count; i++) {
    // 启动前即时找一个空闲端口，避免预先预留导致的端口竞态。
    while (usedPorts.has(nextPort) || !(await portFree(nextPort))) {
      nextPort++;
      if (nextPort > 65535) throw new Error('NO_FREE_PORT: port range exhausted');
    }
    let port = nextPort;
    usedPorts.add(port);
    nextPort++; // 下一个实例从更高端口找起，保证端口互不相同
    let done = false;
    // 端口竞态重试：若 server 实际 bind 时发现被占用，换更高端口重试同一实例。
    for (let attempt = 0; attempt < 8 && !done; attempt++) {
      try {
        // 批量场景给每个实例更长的健康检查时间（15000ms），避免冷启动竞态。
        const r = await startOne(buildCfg([names[i], String(port)]), 15000);
        started.push({instance: names[i], port, status: r.status});
        log(`  [OK] ${names[i]} -> http://127.0.0.1:${port}/`);
        done = true;
      } catch (e) {
        if (e.code === 'PORT_RACE' && attempt < 7) {
          port = nextPort++;
          usedPorts.add(port);
          continue;
        }
        failed.push({instance: names[i], error: e.message});
        log(`  [FAIL] ${names[i]} - ${e.message}`);
        done = true;
      }
    }
    if (i < count - 1) await new Promise((r) => setTimeout(r, 150));
  }
  log(`\nSummary: started=${started.length}/${count} failed=${failed.length}`);
  log('Consoles:');
  for (const s of started) log(`  ${s.instance}\thttp://127.0.0.1:${s.port}/`);
  return {count, started, failed};
}

// 启动全部「已停止」的历史实例（GUI 的「启动全部」按钮复用）。
// 沿用每个实例档案里的原端口与原数据目录，已运行中的实例直接跳过。
export async function startAllInstances(healthTimeoutMs = 15000) {
  const all = await collectHistory();
  const started = [];
  const failed = [];
  for (const cfg of all) {
    if (cfg.running) continue;
    try {
      const c = buildCfg([cfg.instance, String(cfg.port)], {NAVER_DATA_ROOT: cfg.dataRoot, PORT: String(cfg.port)});
      const r = await startOne(c, healthTimeoutMs);
      started.push({instance: cfg.instance, port: cfg.port, status: r.status});
    } catch (e) {
      failed.push({instance: cfg.instance, error: e.message});
    }
  }
  return {started, failed};
}

// 停止所有运行中实例，返回结构化结果（GUI 复用）。
export async function stopAllInstances() {
  const files = readdirSync(instanceDir).filter((f) => f.endsWith('.pid'));
  const results = [];
  for (const file of files) {
    const instance = file.slice(0, -4);
    try {
      const r = await stopInstance(buildCfg([instance]));
      results.push({instance, status: r.status, message: r.message});
    } catch (e) {
      results.push({instance, status: 'failed', message: e.message});
    }
  }
  return results;
}

// 清除所有实例数据，返回结构化结果（GUI 复用）。
export async function cleanAllInstances() {
  const all = await collectHistory();
  const results = [];
  for (const cfg of all) {
    try {
      await cleanInstance(buildCfg([cfg.instance], {NAVER_DATA_ROOT: cfg.dataRoot, PORT: String(cfg.port)}));
      results.push({instance: cfg.instance, status: 'cleaned'});
    } catch (e) {
      results.push({instance: cfg.instance, status: 'failed', message: e.message});
    }
  }
  return results;
}

export async function main([action, ...args]) {
  if (!['setup', 'start', 'start-many', 'stop', 'stopall', 'status', 'list', 'urls', 'history', 'clean', 'cleanall'].includes(action)) {
    throw new Error('Usage: manage.mjs setup|start|start-many|stop|stopall|status|list|urls|history|clean|cleanall [instance] [port]');
  }
  mkdirSync(instanceDir, {recursive: true});

  if (action === 'setup') {
    run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--fund=false'], {cwd: apiDir});
    console.log('Install complete. Run start [instance] [port] to launch the API.');
    return;
  }

  if (action === 'list') {
    const files = readdirSync(instanceDir).filter((f) => f.endsWith('.pid'));
    if (!files.length) { console.log('No instances'); return; }
    for (const file of files) {
      const instance = file.slice(0, -4);
      const pid = readPid(join(instanceDir, file));
      const portFile = join(instanceDir, instance + '.port');
      const port = existsSync(portFile) ? Number(readFileSync(portFile, 'utf8').trim()) : DEFAULT_PORT;
      const body = await health(instance, port);
      console.log(`${instance}\tport=${port}\tpid=${pid ?? '-'}\t${body?.instance === instance ? 'running' : 'stopped'}`);
    }
    return;
  }

  // 批量启动：start-many <count> [startPort] [prefix]
  // 自动分配不冲突端口、自动命名、逐个启动，并打印每个实例的控制台地址（首次打开需输入令牌）。
  if (action === 'start-many') {
    const {started, failed} = await startManyInstances(args[0], args[1] ?? 18081, args[2] ?? 'app', console.log);
    if (failed.length) throw new Error(`${failed.length} instance(s) failed to start`);
    return;
  }

  // 所有历史实例（含已停止）：每行 instance|port|dataRoot|running
  if (action === 'history') {
    await listHistory();
    return;
  }

  // 清除所有实例的数据（含停止、数据目录、状态档案）。
  if (action === 'cleanall') {
    const all = await collectHistory();
    if (!all.length) { console.log('No instances to clean'); return; }
    const results = await cleanAllInstances();
    const failed = results.filter((r) => r.status === 'failed');
    for (const r of results) console.log(r.status === 'failed' ? `Failed: ${r.instance} - ${r.message}` : `Cleaned: ${r.instance}`);
    const cleaned = results.length - failed.length;
    console.log(`Summary: cleaned=${cleaned} failed=${failed.length}`);
    if (failed.length) throw new Error(`${failed.length} instance(s) failed to clean`);
    return;
  }

  // 机器可读实例列表：每行 instance|port|pid|running，供交互菜单解析
  if (action === 'urls') {
    const files = readdirSync(instanceDir).filter((f) => f.endsWith('.pid'));
    for (const file of files) {
      const instance = file.slice(0, -4);
      const portFile = join(instanceDir, instance + '.port');
      const port = existsSync(portFile) ? Number(readFileSync(portFile, 'utf8').trim()) : DEFAULT_PORT;
      const pid = readPid(join(instanceDir, file));
      const body = await health(instance, port);
      const running = body?.instance === instance ? 'running' : 'stopped';
      console.log(`${instance}|${port}|${pid ?? '-'}|${running}`);
    }
    return;
  }

  // 停止所有实例：遍历 .windows/instances/*.pid，逐个安全停止（校验 health 实例名，避免误杀别人进程）。
  if (action === 'stopall') {
    const files = readdirSync(instanceDir).filter((f) => f.endsWith('.pid'));
    if (!files.length) { console.log('No instances to stop'); return; }
    const results = await stopAllInstances();
    let stopped = 0, skipped = 0, failed = 0;
    for (const r of results) {
      console.log(r.status === 'failed' ? `Failed: ${r.instance} - ${r.message}` : r.message);
      if (r.status === 'stopped') stopped++; else if (r.status === 'failed') failed++; else skipped++;
    }
    console.log(`Summary: stopped=${stopped} skipped=${skipped} failed=${failed}`);
    if (failed) throw new Error(`${failed} instance(s) failed to stop`);
    return;
  }

  const cfg = buildCfg(args);
  const pid = readPid(cfg.pidFile);

  if (action === 'status') {
    const body = await health(cfg.instance, cfg.port);
    console.log(describe(cfg, pid, body));
    return;
  }

  if (action === 'stop') {
    console.log((await stopInstance(cfg)).message);
    return;
  }

  if (action === 'clean') {
    console.log(`Cleaned: ${await cleanInstance(cfg)}`);
    return;
  }

  // action === 'start'
  await startOne(cfg);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
