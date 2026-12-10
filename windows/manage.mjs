import {spawn, spawnSync} from 'node:child_process';
import {mkdirSync, existsSync, readFileSync, writeFileSync, openSync, closeSync, unlinkSync, readdirSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {join, resolve} from 'node:path';
import net from 'node:net';

export const root = fileURLToPath(new URL('../', import.meta.url));
const apiDir = join(root, 'naver-api');
const stateDir = join(root, '.windows');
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
  };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readPid(pidFile) {
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {cwd: root, stdio: 'inherit', ...options});
  if (result.error || result.status !== 0) throw new Error('COMMAND_FAILED: ' + command + ' (exit ' + result.status + ')');
}

function portFree(port) {
  return new Promise((done) => {
    const server = net.createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

async function health(instance, port) {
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

function describe(cfg, pid, body) {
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
function buildCfg(args, env = process.env) {
  const cfg = parseInstanceArgs(args, env);
  if (!cfg.portExplicit && existsSync(cfg.portFile)) {
    const saved = Number(readFileSync(cfg.portFile, 'utf8').trim());
    if (Number.isInteger(saved) && saved >= 1 && saved <= 65535) cfg.port = saved;
  }
  if (!env.NAVER_DATA_ROOT && existsSync(cfg.dataRootFile)) {
    const savedRoot = readFileSync(cfg.dataRootFile, 'utf8').trim();
    if (savedRoot) {
      cfg.dataDir = join(savedRoot, cfg.instance);
      cfg.dataRelativeDir = cfg.dataDir;
    }
  }
  return cfg;
}

// 停止单个实例，返回结果对象；stop 和 stopall 共用，保证行为一致。
async function stopInstance(cfg) {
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
async function startOne(cfg, healthTimeoutMs = 5000) {
  const pid = readPid(cfg.pidFile);
  if (pid && alive(pid)) {
    const body = await health(cfg.instance, cfg.port);
    console.log(`Already running: ${cfg.instance} (PID ${pid}) - http://127.0.0.1:${cfg.port}/`);
    if (!body || body.instance !== cfg.instance) console.log('Warning: health check did not match this instance; run status to inspect.');
    console.log(`Admin token: ${cfg.dataRelativeDir}/admin-token.txt`);
    return {status: 'already', instance: cfg.instance, port: cfg.port};
  }
  if (!existsSync(join(apiDir, 'node_modules', 'fastify'))) throw new Error('SETUP_REQUIRED: run npm run setup first');
  if (!(await portFree(cfg.port))) throw new Error(`PORT_IN_USE: ${cfg.port} is occupied`);

  const out = openSync(cfg.logFile, 'a');
  const childEnv = {...process.env, NAVER_INSTANCE: cfg.instance, PORT: String(cfg.port)};
  if (process.env.NAVER_DATA_ROOT) childEnv.NAVER_DATA_ROOT = process.env.NAVER_DATA_ROOT;
  else delete childEnv.NAVER_DATA_ROOT;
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
  child.once('exit', () => { childExited = true; });
  const body = await waitForHealth(cfg.instance, cfg.port, healthTimeoutMs, () => childExited);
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
  console.log(`Started: ${cfg.instance} (PID ${child.pid}) - http://127.0.0.1:${cfg.port}/`);
  console.log(`Admin token: ${cfg.dataRelativeDir}/admin-token.txt | log: ${join('.windows', 'instances', cfg.instance + '.log')}`);
  return {status: 'started', instance: cfg.instance, port: cfg.port, pid: child.pid};
}

function normalizeCount(value) {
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

export async function main([action, ...args]) {
  if (!['setup', 'start', 'start-many', 'stop', 'stopall', 'status', 'list', 'urls'].includes(action)) {
    throw new Error('Usage: manage.mjs setup|start|start-many|stop|stopall|status|list|urls [instance] [port]');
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
  // 自动分配不冲突端口、自动命名、逐个启动，并打印每个实例的控制台地址（打开即自动登录）。
  if (action === 'start-many') {
    const count = normalizeCount(args[0]);
    const startPort = normalizePort(args[1] ?? 18081);
    const prefix = normalizeInstance(args[2] ?? 'app');
    if (!existsSync(join(apiDir, 'node_modules', 'fastify'))) throw new Error('SETUP_REQUIRED: run npm run setup first');
    const names = pickInstanceNames(prefix, count);
    console.log(`Batch starting ${count} instance(s):`);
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
          console.log(`  [OK] ${names[i]} -> http://127.0.0.1:${port}/`);
          done = true;
        } catch (e) {
          if (e.code === 'PORT_RACE' && attempt < 7) {
            port = nextPort++;
            usedPorts.add(port);
            continue;
          }
          failed.push({instance: names[i], error: e.message});
          console.log(`  [FAIL] ${names[i]} - ${e.message}`);
          done = true;
        }
      }
      if (i < count - 1) await new Promise((r) => setTimeout(r, 150));
    }
    console.log(`\nSummary: started=${started.length}/${count} failed=${failed.length}`);
    console.log('Consoles (auto-login):');
    for (const s of started) console.log(`  ${s.instance}\thttp://127.0.0.1:${s.port}/`);
    if (failed.length) throw new Error(`${failed.length} instance(s) failed to start`);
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
    let stopped = 0, skipped = 0, failed = 0;
    for (const file of files) {
      const instance = file.slice(0, -4);
      try {
        const r = await stopInstance(buildCfg([instance]));
        console.log(r.message);
        if (r.status === 'stopped') stopped++; else skipped++;
      } catch (e) {
        failed++;
        console.log(`Failed: ${instance} - ${e.message}`);
      }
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

  // action === 'start'
  await startOne(cfg);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
