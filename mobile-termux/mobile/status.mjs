// 手机版状态查看：node mobile/status.mjs        单次快照
//                node mobile/status.mjs 180    3 分钟增量测速（单号与全池 单/分）
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join, resolve} from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(join(ROOT, 'mobile/accounts.json'), 'utf8'));
const SEC = Number(process.argv[2] || 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tok = n => { try { return fs.readFileSync(join(ROOT, 'data', n, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; } };

async function snap() {
  const o = {};
  for (const a of cfg.accounts) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${a.port}/api/task/auto/status`, {
        headers: {Authorization: 'Bearer ' + tok(a.name)}, signal: AbortSignal.timeout(6000),
      })).json();
      o[a.name] = {r: !!j.running, d: j.completed || 0, f: j.failed || 0, i: j.intervalMs};
    } catch { o[a.name] = null; }
  }
  return o;
}

const t0 = await snap();
const time = () => new Date().toLocaleTimeString('zh-CN', {hour12: false});
const names = cfg.accounts.map(a => a.name);

if (!SEC) {
  let run = 0, d = 0, f = 0, off = 0;
  console.log(`实例\t端口\t循环\t完成\t拒绝\t间隔`);
  for (const a of cfg.accounts) {
    const s = t0[a.name];
    if (!s) { console.log(`${a.name}\t${a.port}\t离线\t-\t-\t-`); off++; continue; }
    console.log(`${a.name}\t${a.port}\t${s.r ? '跑' : '停'}\t${s.d}\t${s.f}\t${s.i}ms`);
    if (s.r) run++;
    d += s.d; f += s.f;
  }
  console.log(`\n循环运行 ${run}/${cfg.accounts.length} | 离线 ${off} | 累计完成 ${d} | 拒绝 ${f}`);
  process.exit(0);
}

console.log(`T0 ${time()} | 实例 ${cfg.accounts.length}`);
await sleep(SEC * 1000);
const t1 = await snap();
console.log(`T1 ${time()}\n`);
let D = 0, N = 0;
const rows = [];
for (const n of names) {
  const a = t0[n], b = t1[n];
  if (!a || !b) continue;
  N++; const dd = b.d - a.d; D += dd; rows.push([n, dd, b.d]);
}
rows.sort((x, y) => y[1] - x[1]);
const perMin = D / (SEC / 60);
console.log(`本段 ${D} 单 / ${SEC} 秒 = ${perMin.toFixed(1)} 单/分 | 单账号 ${(perMin / Math.max(N, 1)).toFixed(2)} 单/分`);
console.log(rows.map(([n, dd]) => `${n}=${dd}`).join(' '));
