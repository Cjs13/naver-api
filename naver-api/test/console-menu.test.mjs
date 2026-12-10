import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, existsSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import net from 'node:net';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');
const manage = join(root, 'windows', 'manage.mjs');
const node = process.execPath;

function run(args, env = {}) {
  return spawnSync(node, [manage, ...args], {cwd: root, encoding: 'utf8', env: {...process.env, ...env}});
}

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

// 停止指定前缀的实例（避免 stopall 影响其它并行测试）
function stopByPrefix(prefix) {
  const u = run(['urls']);
  const names = u.stdout.split(/\r?\n/).map((l) => l.split('|')[0]).filter((n) => n.startsWith(prefix));
  for (const name of names) run(['stop', name]);
}

test('start-many launches N instances with distinct ports and isolated data', {concurrency: false}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-many-'));
  const prefix = 'mt' + Math.floor(Math.random() * 100000);
  const startPort = await freePort();
  try {
    const r = run(['start-many', '3', String(startPort), prefix], {NAVER_DATA_ROOT: dataRoot});
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 0, out);
    assert.match(r.stdout, /started=3\/3 failed=0/);
    const ports = [...r.stdout.matchAll(/http:\/\/127\.0\.0\.1:(\d+)\//g)].map((m) => Number(m[1]));
    assert.equal(new Set(ports).size, 3, `expected 3 distinct ports, got ${ports}`);

    // 从 start-many 自己的输出解析实例名，不依赖全局 urls（多文件测试并行时 urls 会被其它 stopall 干扰）
    const names = [...r.stdout.matchAll(/\[OK\] (\S+) ->/g)].map((m) => m[1]);
    assert.equal(names.length, 3, `expected 3 instances from output, got ${names}`);
    for (const name of names) {
      assert.ok(existsSync(join(dataRoot, name, 'admin-token.txt')), `${name} token missing`);
      assert.ok(existsSync(join(dataRoot, name, 'store.json')), `${name} store missing`);
    }
    // 逐一停止
    for (const name of names) {
      const s = run(['stop', name]);
      assert.equal(s.status, 0, s.stdout + s.stderr);
    }
  } finally {
    stopByPrefix(prefix);
    rmSync(dataRoot, {recursive: true, force: true});
  }
});

test('console HTML has auto-login token injected and placeholder replaced', {concurrency: false}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-autologin-'));
  const prefix = 'al' + Math.floor(Math.random() * 100000);
  const startPort = await freePort();
  try {
    const start = run(['start-many', '1', String(startPort), prefix], {NAVER_DATA_ROOT: dataRoot});
    assert.equal(start.status, 0, start.stdout + start.stderr);
    const name = [...start.stdout.matchAll(/\[OK\] (\S+) ->/g)].map((m) => m[1])[0];
    assert.ok(name, 'instance should be in start output');
    const token = readFileSync(join(dataRoot, name, 'admin-token.txt'), 'utf8').trim();
    const html = await (await fetch(`http://127.0.0.1:${startPort}/`)).text();
    assert.ok(html.includes(`const AUTO_TOKEN='${token}'`), 'auto token must match admin-token.txt');
    assert.ok(!html.includes('__AUTOTOKEN__'), 'no unresolved placeholder');
    assert.ok(!html.includes('__INSTANCE__') && !html.includes('__DATA_DIR__'), 'no unresolved placeholders');
    assert.ok(html.includes('localStorage.setItem(TKEY,AUTO_TOKEN)'));
    assert.ok(html.includes('naver_api_manual_logout'));
    run(['stop', name]);
  } finally {
    stopByPrefix(prefix);
    rmSync(dataRoot, {recursive: true, force: true});
  }
});

test('menu and cmd entry files exist', () => {
  assert.ok(existsSync(join(root, 'windows', 'menu.mjs')));
  assert.ok(existsSync(join(root, '总控台.cmd')));
});

test('总控台 is the only cmd entry and integrates all legacy actions', () => {
  const cmds = readdirSync(root).filter((f) => f.toLowerCase().endsWith('.cmd'));
  assert.deepEqual(cmds, ['总控台.cmd'], `unexpected cmd files: ${cmds.join(', ')}`);
  const menu = readFileSync(join(root, 'windows', 'menu.mjs'), 'utf8');
  for (const label of ['多开实例', '新建 / 启动单个实例', '打开控制台', '停止全部实例', '选择部分实例停止', '实例列表 / 状态详情']) {
    assert.ok(menu.includes(label), `menu missing: ${label}`);
  }
});
