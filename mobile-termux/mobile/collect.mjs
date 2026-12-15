// 汇总手机 30 个实例的完成/失败与速率（一次采样，可重复执行对比）
import fs from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(fs.readFileSync(join(ROOT, 'mobile/accounts.json'), 'utf8'));
const tok = n => { try { return fs.readFileSync(join(ROOT, 'data', n, 'admin-token.txt'), 'utf8').trim(); } catch { return ''; } };

const rows = [];
await Promise.all(cfg.accounts.map(async a => {
  const r = {name: a.name, port: a.port, ok: false};
  try {
    const res = await fetch(`http://127.0.0.1:${a.port}/api/task/auto/status`, {
      headers: {Authorization: 'Bearer ' + tok(a.name)}, signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) { r.err = 'HTTP' + res.status; return rows.push(r); }
    const j = await res.json();
    const done = Number(j.completed) || 0, bad = Number(j.failed) || 0;
    const startMs = j.startedAt ? Date.parse(j.startedAt) : 0;
    const mins = startMs ? Math.max(0.1, (Date.now() - startMs) / 60000) : 0;
    Object.assign(r, {
      ok: true, running: !!j.running, intervalMs: j.intervalMs, done, bad,
      total: done + bad, rate: done + bad > 0 ? done / (done + bad) * 100 : 0,
      mins, perMin: mins ? done / mins : 0, startLocal: startMs ? new Date(startMs).toLocaleTimeString('zh-CN', {hour12: false}) : '-',
    });
  } catch (e) { r.err = e.message; }
  rows.push(r);
}));

const order = cfg.accounts.map(a => a.name);
rows.sort((x, y) => order.indexOf(x.name) - order.indexOf(y.name));
const pad = (s, n) => String(s).padEnd(n);
console.log(pad('账号', 8) + pad('端口', 7) + pad('启动', 10) + pad('分钟', 7) + pad('完成', 7) + pad('失败', 7) + pad('完成率', 9) + '单/分');
for (const r of rows) {
  if (!r.ok) { console.log(pad(r.name, 8) + pad(r.port, 7) + '异常 ' + (r.err || '')); continue; }
  console.log(pad(r.name, 8) + pad(r.port, 7) + pad(r.startLocal, 10) + pad(r.mins.toFixed(0), 7) +
    pad(r.done, 7) + pad(r.bad, 7) + pad(r.rate.toFixed(1) + '%', 9) + r.perMin.toFixed(2));
}
const g = rows.filter(r => r.ok);
const D = g.reduce((s, r) => s + r.done, 0), B = g.reduce((s, r) => s + r.bad, 0);
const running = g.filter(r => r.running).length;
console.log('\n在跑 ' + running + '/' + g.length + ' | 完成 ' + D + ' | 失败 ' + B +
  ' | 总完成率 ' + (D + B ? (D / (D + B) * 100).toFixed(1) : '0') + '%');
const sumMin = g.reduce((s, r) => s + r.mins, 0);
console.log('单实例平均 ' + (sumMin ? (D / sumMin).toFixed(2) : '0') + ' 单/分 | 合计吞吐 ' +
  g.reduce((s, r) => s + r.perMin, 0).toFixed(1) + ' 单/分');

// 供二次采样对比
fs.mkdirSync(join(ROOT, '.run'), {recursive: true});
fs.writeFileSync(join(ROOT, '.run', 'sample.json'), JSON.stringify({
  at: Date.now(), rows: g.map(({name, done, bad}) => ({name, done, bad})),
}));
