// 手机版守护：掉线/循环停了就自动重登重开（手机切网、省电杀后台后自愈）
// 用法：node mobile/watch.mjs        每 60 秒检查一次
//      node mobile/watch.mjs 30     每 30 秒
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join, resolve} from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(join(ROOT, 'mobile/accounts.json'), 'utf8'));
const EVERY = Number(process.argv[2] || 60) * 1000;
const INTERVAL = cfg.intervalMs ?? 500;
const STOP = process.env.STOP || cfg.stopTime || '';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tok = n => { try { return fs.readFileSync(join(ROOT, 'data', n, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; } };
const H = tk => ({Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json'});
const p2 = n => String(n).padStart(2, '0');
const localMinute = (d = new Date()) =>
  `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`;
const inWindow = () => !STOP || localMinute() < STOP;

console.log(`守护启动 每 ${EVERY / 1000}s 检查 | 窗口截止 ${STOP || '不限'}`);
for (;;) {
  await sleep(EVERY);
  if (!inWindow()) { console.log(`${new Date().toLocaleTimeString('zh-CN', {hour12: false})} 已过截止 ${STOP}，守护退出`); break; }
  const fixed = [];
  for (const a of cfg.accounts) {
    const h = H(tok(a.name));
    let s = null;
    try {
      s = await fetch(`http://127.0.0.1:${a.port}/api/task/auto/status`, {headers: h, signal: AbortSignal.timeout(8000)})
        .then(r => r.json());
    } catch { fixed.push(`${a.name}(不通)`); continue; }

    const ts = await fetch(`http://127.0.0.1:${a.port}/api/task/status`, {headers: h, signal: AbortSignal.timeout(8000)})
      .then(r => r.json()).catch(() => ({}));

    if (!ts.loggedIn) {
      const lg = await fetch(`http://127.0.0.1:${a.port}/api/task/login`, {
        method: 'POST', headers: h, body: JSON.stringify({user: a.user, pwd: a.pwd}),
        signal: AbortSignal.timeout(90000),
      }).then(r => r.json()).catch(() => ({ok: false}));
      if (!lg.ok) { fixed.push(`${a.name}(重登失败)`); continue; }
      fixed.push(`${a.name}(重登✓)`);
    }
    if (!s.running) {
      const st = await fetch(`http://127.0.0.1:${a.port}/api/task/auto/start`, {
        method: 'POST', headers: h, body: JSON.stringify({target: 0, intervalMs: INTERVAL}),
        signal: AbortSignal.timeout(20000),
      }).then(r => r.status).catch(() => 0);
      fixed.push(`${a.name}(重开循环${st === 200 ? '✓' : '✗' + st})`);
    }
  }
  const t = new Date().toLocaleTimeString('zh-CN', {hour12: false});
  console.log(`${t} ${fixed.length ? '自愈: ' + fixed.join(' ') : '全部正常'}`);
}
