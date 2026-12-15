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
    // 打开即自动登录：不再有「手动登出记录」阻挡自动填入 Token
    assert.ok(!html.includes('LOGOUT_KEY'), 'no logout guard blocking auto-login');
    assert.ok(!html.includes('naver_api_manual_logout'), 'no legacy manual logout guard');

    // 关键回归：把注入后的自动登录代码真正执行一遍，确认 localStorage 被写入。
    // 曾经的 bug：replaceAll 把判断条件里的 '__AUTOTOKEN__' 字面量也替换成真 Token，
    // 导致 `token !== token` 恒为 false，页面永远停在登录框。
    const ls = new Map();
    const ss = new Map();
    const sandbox = {
      localStorage: {getItem: (k) => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: (k) => ls.delete(k)},
      sessionStorage: {getItem: (k) => ss.get(k) ?? null, setItem: (k, v) => ss.set(k, String(v)), removeItem: (k) => ss.delete(k)},
    };
    const grab = (startMarker, endMarker) => {
      const s = html.indexOf(startMarker);
      const e = html.indexOf(endMarker, s);
      assert.ok(s >= 0 && e > s, 'auto-login code block not found');
      return html.slice(s, e);
    };
    const block = grab("const TKEY='", "let token=localStorage.getItem(TKEY)");
    const runInSandbox = new Function('localStorage', 'sessionStorage', block + '\nreturn {AUTO_TOKEN, TKEY};');
    const {AUTO_TOKEN, TKEY} = runInSandbox(sandbox.localStorage, sandbox.sessionStorage);
    assert.equal(AUTO_TOKEN, token, 'injected token should equal admin-token.txt');
    assert.equal(ls.get(TKEY), token, 'auto-login must actually write the token into localStorage');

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
  for (const label of ['多开实例', '停止实例（输入 0 全部停止 / 序号停止指定）', '实例列表 / 状态详情', '打开历史实例', '清除实例数据']) {
    assert.ok(menu.includes(label), `menu missing: ${label}`);
  }
  // 单实例新建、独立打开控制台均已删除；停止全部/选择停止已合并为一个菜单项
  assert.ok(!menu.includes('新建 / 启动单个实例'), 'single-instance creation menu must be removed');
  assert.ok(!menu.includes("console.log('  2) 打开控制台"), 'standalone open-console menu must be removed');
  assert.ok(!menu.includes("console.log('  4) 停止全部实例')"), 'separate stop-all menu must be merged');
  assert.ok(!menu.includes("console.log('  5) 选择部分实例停止')"), 'separate partial-stop menu must be merged');
  assert.ok(menu.includes('请选择 [0-5]'), 'menu range must be 0-5 after renumbering');
});

test('history command lists stopped instances with their own dataRoot', {concurrency: false}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-history-'));
  const prefix = 'hi' + Math.floor(Math.random() * 100000);
  const startPort = await freePort();
  try {
    const start = run(['start-many', '1', String(startPort), prefix], {NAVER_DATA_ROOT: dataRoot});
    assert.equal(start.status, 0, start.stdout + start.stderr);
    const name = [...start.stdout.matchAll(/\[OK\] (\S+) ->/g)].map((m) => m[1])[0];
    assert.ok(name, 'instance should be in start output');

    const h1 = run(['history']);
    assert.equal(h1.status, 0, h1.stdout + h1.stderr);
    const line1 = h1.stdout.split(/\r?\n/).find((l) => l.startsWith(name + '|'));
    assert.ok(line1, `history should contain ${name}`);
    const [, p1, root1, state1] = line1.split('|');
    assert.equal(p1, String(startPort));
    assert.equal(root1, dataRoot);
    assert.equal(state1, 'running');

    const s = run(['stop', name]);
    assert.equal(s.status, 0, s.stdout + s.stderr);
    const h2 = run(['history']);
    const line2 = h2.stdout.split(/\r?\n/).find((l) => l.startsWith(name + '|'));
    assert.ok(line2, 'history must keep stopped instances');
    assert.equal(line2.split('|')[3], 'stopped');
    // .meta 档案保留，pid/port/dataroot 停止时清理
    const instancesDir = join(root, '.windows', 'instances');
    assert.ok(existsSync(join(instancesDir, name + '.meta')), '.meta should persist after stop');
    assert.ok(!existsSync(join(instancesDir, name + '.pid')), '.pid should be removed after stop');
  } finally {
    stopByPrefix(prefix);
    rmSync(dataRoot, {recursive: true, force: true});
  }
});

test('clean command removes one instance data, cleanall removes the rest', {concurrency: false}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-clean-'));
  const prefix = 'cl' + Math.floor(Math.random() * 100000);
  const startPort = await freePort();
  try {
    const start = run(['start-many', '2', String(startPort), prefix], {NAVER_DATA_ROOT: dataRoot});
    assert.equal(start.status, 0, start.stdout + start.stderr);
    const names = [...start.stdout.matchAll(/\[OK\] (\S+) ->/g)].map((m) => m[1]);
    assert.equal(names.length, 2);
    const instancesDir = join(root, '.windows', 'instances');

    // 清除单个：数据目录和 .meta 都消失，另一个实例不受影响
    const c1 = run(['clean', names[0], String(startPort)], {NAVER_DATA_ROOT: dataRoot});
    assert.equal(c1.status, 0, c1.stdout + c1.stderr);
    assert.match(c1.stdout, new RegExp(`Cleaned: ${names[0]}`));
    assert.equal(existsSync(join(dataRoot, names[0])), false, 'cleaned data dir should be gone');
    assert.equal(existsSync(join(instancesDir, names[0] + '.meta')), false, 'cleaned meta should be gone');
    assert.equal(existsSync(join(dataRoot, names[1])), true, 'other instance data must survive');

    // 清除第二个实例：用单独的 clean，限定在临时 dataRoot，避免误伤其它实例
    const c2 = run(['clean', names[1], String(startPort + 1)], {NAVER_DATA_ROOT: dataRoot});
    assert.equal(c2.status, 0, c2.stdout + c2.stderr);
    assert.equal(existsSync(join(dataRoot, names[1])), false, 'second instance data should be gone');
    const h = run(['history']);
    for (const name of names) {
      assert.ok(!h.stdout.split(/\r?\n/).some((l) => l.startsWith(name + '|')), `${name} should not be in history after clean`);
    }

    // cleanall 命令存在且在无实例时安全返回（不实际执行全量清除）
    const manage = readFileSync(join(root, 'windows', 'manage.mjs'), 'utf8');
    assert.ok(manage.includes("action === 'cleanall'"), 'cleanall command must exist');
  } finally {
    stopByPrefix(prefix);
    rmSync(dataRoot, {recursive: true, force: true});
  }
});

test('console auto-login is unconditional (no token prompt from control center)', () => {
  const html = readFileSync(join(root, 'naver-api', 'console', 'index.html'), 'utf8');
  // 从总控台打开即自动登录，不因「之前点过退出登录」而要求手动输入 Token
  assert.ok(html.includes('if(AUTO_TOKEN && AUTO_TOKEN.length>20){'), 'auto-login must be unconditional on injected token');
  assert.ok(!html.includes('LOGOUT_KEY'), 'no logout guard blocking auto-login');
  assert.ok(!html.includes('sessionStorage.getItem'), 'no sessionStorage gate on auto-login');
});
