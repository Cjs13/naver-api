// 手机版停止：先停自动循环（等当前单提交完），再停进程
// 用法：node mobile/stop.mjs         全部
//      node mobile/stop.mjs shop33  只停一个
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join, resolve} from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(join(ROOT, 'mobile/accounts.json'), 'utf8'));
const pick = (process.argv[2] || '').split(',').filter(Boolean);
const list = pick.length ? cfg.accounts.filter(a => pick.includes(a.name)) : cfg.accounts;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tok = n => { try { return fs.readFileSync(join(ROOT, 'data', n, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; } };
const H = tk => ({Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json'});

for (const a of list) {
  const h = H(tok(a.name));
  // 先停循环，避免半途 kill 导致任务卡在手里
  const code = await fetch(`http://127.0.0.1:${a.port}/api/task/auto/stop`, {
    method: 'POST', headers: h, body: '{}', signal: AbortSignal.timeout(20000),
  }).then(r => r.status).catch(() => 0);
  let stopped = false;
  for (let i = 0; i < 20; i++) {
    const s = await fetch(`http://127.0.0.1:${a.port}/api/task/auto/status`, {headers: h, signal: AbortSignal.timeout(6000)})
      .then(r => r.json()).catch(() => null);
    if (!s || s.running === false) { stopped = true; break; }
    await sleep(600);
  }
  let killed = '无 pid';
  try {
    const pid = Number(fs.readFileSync(join(ROOT, '.run', `${a.name}.pid`), 'utf8').trim());
    process.kill(pid, 'SIGTERM');
    killed = `已停 pid=${pid}`;
    fs.rmSync(join(ROOT, '.run', `${a.name}.pid`), {force: true});
  } catch (e) { killed = '进程已不在'; }
  console.log(`${a.name}\t停止循环 HTTP ${code} 复查 ${stopped ? 'running=false' : '仍 running'} | ${killed}`);
}
console.log('\n完成');
