import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, existsSync, readFileSync, rmSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import net from 'node:net';
import {normalizeInstance, normalizePort, parseInstanceArgs} from '../../windows/manage.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const serverFile = join(here, '../src/server.mjs');
const apiDir = dirname(serverFile);

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitHealth(port, instance) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(400)});
      if (res.ok) {
        const body = await res.json();
        if (body?.instance === instance) return body;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`health timeout for ${instance} on ${port}`);
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    new Promise((r) => setTimeout(r, 2000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

test('manage args: instance and port parsing/validation', () => {
  assert.equal(normalizeInstance(''), 'default');
  assert.equal(normalizeInstance('shop_01'), 'shop_01');
  assert.throws(() => normalizeInstance('bad name'));
  assert.equal(normalizePort('18081'), 18081);
  assert.throws(() => normalizePort('70000'));

  const cfg = parseInstanceArgs(['shop', '18081'], {});
  assert.equal(cfg.instance, 'shop');
  assert.equal(cfg.port, 18081);
  assert.equal(cfg.portExplicit, true);
  assert.match(cfg.dataDir, /data[\\/]shop$/);
  assert.match(cfg.pidFile, /shop\.pid$/);
  assert.equal(parseInstanceArgs(['shop'], {}).portExplicit, false);

  const cfg2 = parseInstanceArgs(['--instance=orders', '--port=18082'], {});
  assert.equal(cfg2.instance, 'orders');
  assert.equal(cfg2.port, 18082);
});

test('manage stopall stops every instance listed by pid files', async () => {
  const manageFile = join(here, '../../windows/manage.mjs');
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-api-stopall-'));
  const portA = await freePort();
  let portB = await freePort();
  while (portB === portA) portB = await freePort();
  const instancesDir = join(dataRoot, '.windows/instances');
  mkdirSync(instancesDir, {recursive: true});
  const madePidFiles = [];
  const children = [];

  const call = (args) => spawnSync(process.execPath, [manageFile, ...args], {
    cwd: join(here, '../..'), encoding: 'utf8',
    env: {...process.env, NAVER_DATA_ROOT: dataRoot, NAVER_TEST_ROOT: dataRoot},
  });

  try {
    for (const [instance, port] of [['sa', portA], ['sb', portB]]) {
      const out = call(['start', instance, String(port)]);
      assert.equal(out.status, 0, `start ${instance}: ${out.stdout} ${out.stderr}`);
      const pidFile = join(instancesDir, instance + '.pid');
      madePidFiles.push(pidFile, join(instancesDir, instance + '.port'), join(instancesDir, instance + '.dataroot'));
      assert.equal(existsSync(pidFile), true);
    }
    const listOut = call(['list']);
    assert.match(listOut.stdout, /sa/);
    assert.match(listOut.stdout, /sb/);

    const stopOut = call(['stopall']);
    assert.equal(stopOut.status, 0, `stopall: ${stopOut.stdout} ${stopOut.stderr}`);
    assert.match(stopOut.stdout, /Stopped: sa/);
    assert.match(stopOut.stdout, /Stopped: sb/);
    for (const f of madePidFiles) assert.equal(existsSync(f), false, `state file should be removed: ${f}`);

    const after = call(['list']);
    assert.doesNotMatch(after.stdout, /\brunning\b/);
  } finally {
    for (const child of children) await stop(child);
    for (const f of madePidFiles) { try { rmSync(f, {force: true}); } catch {} }
    rmSync(dataRoot, {recursive: true, force: true});
  }
});

test('two instances run on different ports with isolated data and tokens', async (t) => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-api-v5-'));
  const portA = await freePort();
  let portB = await freePort();
  while (portB === portA) portB = await freePort();
  const children = [];

  try {
    for (const [instance, port] of [['shop', portA], ['orders', portB]]) {
      const child = spawn(process.execPath, [serverFile], {
        cwd: apiDir,
        env: {...process.env, NAVER_INSTANCE: instance, PORT: String(port), NAVER_DATA_ROOT: dataRoot},
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
    }

    const [a, b] = await Promise.all([waitHealth(portA, 'shop'), waitHealth(portB, 'orders')]);
    assert.equal(a.instance, 'shop');
    assert.equal(a.port, portA);
    assert.equal(b.instance, 'orders');
    assert.equal(b.port, portB);

    const tokenA = join(dataRoot, 'shop', 'admin-token.txt');
    const tokenB = join(dataRoot, 'orders', 'admin-token.txt');
    assert.equal(existsSync(tokenA), true);
    assert.equal(existsSync(tokenB), true);
    assert.notEqual(readFileSync(tokenA, 'utf8').trim(), readFileSync(tokenB, 'utf8').trim());
    assert.equal(existsSync(join(dataRoot, 'shop', 'store.json')), true);
    assert.equal(existsSync(join(dataRoot, 'orders', 'store.json')), true);
    t.diagnostic(`instances: shop@${portA}, orders@${portB}; dataRoot=${dataRoot}`);
  } finally {
    for (const child of children) await stop(child);
    rmSync(dataRoot, {recursive: true, force: true});
  }
});
