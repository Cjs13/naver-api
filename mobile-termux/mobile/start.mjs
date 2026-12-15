// 手机版一键启动：拉起 10 个实例 → 等健康 → 登录 → 写定时器 → 开自动领单循环
// 用法：node mobile/start.mjs            （全部账号）
//      node mobile/start.mjs shop33,shop37 （只启指定几个）
import fs from 'node:fs';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname, join, resolve} from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(join(ROOT, 'mobile/accounts.json'), 'utf8'));
const pick = (process.argv[2] || '').split(',').filter(Boolean);
const list = pick.length ? cfg.accounts.filter(a => pick.includes(a.name)) : cfg.accounts;
const INTERVAL = cfg.intervalMs ?? 500;
const STOP = process.env.STOP || cfg.stopTime || '';
const logDir = join(ROOT, 'logs');
fs.mkdirSync(logDir, {recursive: true});
fs.mkdirSync(join(ROOT, '.run'), {recursive: true});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const p2 = n => String(n).padStart(2, '0');
const localMinute = (d = new Date(), offsetMin = 0) => {
  const t = new Date(d.getTime() + offsetMin * 60000);
  return `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}T${p2(t.getHours())}:${p2(t.getMinutes())}`;
};
const START = cfg.startTime || localMinute(new Date(), -1);
const tok = name => {
  try { return fs.readFileSync(join(ROOT, 'data', name, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; }
};
const H = tk => ({Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json'});
const listening = port => new Promise(res => {
  const s = net.connect({host: '127.0.0.1', port});
  const done = v => { try { s.destroy(); } catch {} res(v); };
  s.setTimeout(800); s.once('connect', () => done(true)); s.once('timeout', () => done(false)); s.once('error', () => done(false));
});

console.log(`手机版启动 ${list.length} 个 | ${INTERVAL}ms | 窗口 ${START} → ${STOP || '不限'}`);
console.log(`数据目录 ${join(ROOT, 'data')}\n`);

// 1) 拉起进程
for (const a of list) {
  if (await listening(a.port)) { a.launched = '已在运行'; continue; }
  const out = fs.openSync(join(logDir, `${a.name}.log`), 'a');
  const child = spawn(process.execPath, [join(ROOT, 'src/mobile-server.mjs')], {
    cwd: ROOT,
    env: {...process.env, PORT: String(a.port), NAVER_INSTANCE: a.name, HOST: '127.0.0.1'},
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  fs.writeFileSync(join(ROOT, '.run', `${a.name}.pid`), String(child.pid));
  fs.writeFileSync(join(ROOT, '.run', `${a.name}.port`), String(a.port));
  a.launched = `已拉起 pid=${child.pid}`;
  console.log(`${a.name} ${a.port} ${a.launched}`);
}

// 2) 等健康 → 登录 → 定时器 → 开循环
console.log('\n等待健康并登录...');
const result = [];
for (const a of list) {
  let ok = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${a.port}/health`, {signal: AbortSignal.timeout(2000)});
      if (r.ok) { ok = true; break; }
    } catch {}
    await sleep(500);
  }
  if (!ok) { console.log(`${a.name} 健康检查超时`); result.push({...a, login: false, auto: false}); continue; }

  const tk = tok(a.name);
  const h = H(tk);
  let lg = {ok: false};
  for (let attempt = 1; attempt <= 3 && !lg.ok; attempt++) {
    lg = await fetch(`http://127.0.0.1:${a.port}/api/task/login`, {
      method: 'POST', headers: h, body: JSON.stringify({user: a.user, pwd: a.pwd}),
      signal: AbortSignal.timeout(90000),
    }).then(r => r.json()).catch(e => ({ok: false, msg: e.message}));
    if (!lg.ok) await sleep(2500);
  }
  if (!lg.ok) { console.log(`${a.name} 登录失败 ${JSON.stringify(lg).slice(0, 80)}`); result.push({...a, login: false, auto: false}); continue; }

  if (STOP) {
    await fetch(`http://127.0.0.1:${a.port}/api/scheduler`, {
      method: 'PUT', headers: h,
      body: JSON.stringify({enabled: true, startTime: START, stopTime: STOP, target: 0, intervalMs: INTERVAL}),
      signal: AbortSignal.timeout(15000),
    }).catch(() => {});
  }

  const st = await fetch(`http://127.0.0.1:${a.port}/api/task/auto/start`, {
    method: 'POST', headers: h, body: JSON.stringify({target: 0, intervalMs: INTERVAL}),
    signal: AbortSignal.timeout(20000),
  }).then(r => r.status).catch(() => 0);

  console.log(`${a.name} ${a.port} 登录✓ 循环${st === 200 ? '✓' : '✗' + st}`);
  result.push({...a, login: true, auto: st === 200});
  await sleep(300);
}

const good = result.filter(r => r.login && r.auto).length;
console.log(`\n就绪 ${good}/${list.length}`);
const bad = result.filter(r => !(r.login && r.auto));
if (bad.length) console.log('异常：' + bad.map(b => `${b.name}(${b.login ? '循环失败' : '登录失败'})`).join(' '));
console.log('\n查看状态：node mobile/status.mjs    停止：node mobile/stop.mjs');
