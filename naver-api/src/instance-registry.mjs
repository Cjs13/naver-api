// V10 实例注册表：从 .windows/instances 读取总控台启动过的实例（端口 / 数据目录 / 运行状态），
// 供「一键同步配置」「批量账号一键登录」做跨实例编排。只读，不修改任何实例状态文件。
import {readdirSync, readFileSync, existsSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const defaultStateDir = fileURLToPath(new URL('../../.windows/instances/', import.meta.url));
export function stateDir() {
  return process.env.NAVER_INSTANCE_STATE_DIR
    ? resolve(String(process.env.NAVER_INSTANCE_STATE_DIR))
    : defaultStateDir;
}

function tokenPath(it) {
  return it.dataRoot ? join(it.dataRoot, it.instance, 'admin-token.txt') : '';
}

async function probe(fetchFn, instance, port) {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/health`, {signal: AbortSignal.timeout(500)});
    if (!res.ok) return false;
    const body = await res.json();
    return body?.instance === instance;
  } catch { return false; }
}

// 返回所有已知实例（含已停止）；按端口排序。tokens 不返回，仅标记是否可读到。
export async function listInstances(deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const dir = stateDir();
  const found = new Map();
  let files = [];
  try { files = readdirSync(dir); } catch { files = []; }

  // 永久档案 .meta 保留端口和数据根目录（停止实例后仍在）。
  for (const file of files) {
    if (!file.endsWith('.meta')) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (!m.instance) continue;
      found.set(m.instance, {instance: m.instance, port: Number(m.port) || 18080, dataRoot: m.dataRoot || ''});
    } catch { /* 忽略损坏档案 */ }
  }
  // .pid / .port / .dataroot 补充正在运行但尚无 .meta 的实例。
  for (const file of files) {
    if (!file.endsWith('.pid')) continue;
    const instance = file.slice(0, -4);
    let port = 18080, dataRoot = '';
    try { const p = join(dir, instance + '.port'); if (existsSync(p)) port = Number(readFileSync(p, 'utf8').trim()) || port; } catch {}
    try { const p = join(dir, instance + '.dataroot'); if (existsSync(p)) dataRoot = readFileSync(p, 'utf8').trim(); } catch {}
    const cur = found.get(instance);
    if (!cur) found.set(instance, {instance, port, dataRoot});
    else if (!cur.dataRoot && dataRoot) cur.dataRoot = dataRoot;
  }

  const out = [];
  for (const it of found.values()) {
    const running = await probe(fetchFn, it.instance, it.port);
    out.push({...it, running, hasToken: Boolean(tokenPath(it) && existsSync(tokenPath(it)))});
  }
  out.sort((a, b) => a.port - b.port || String(a.instance).localeCompare(String(b.instance)));
  return out;
}

// 把导入的账号按顺序**一一对应**分配给「运行中且 Token 可读」的实例。
// 账号比实例少时只登录前 N 个实例，绝不循环复用账号造成同一账号重复登录；
// 未分配到账号的实例通过 skipped/skippedInstances 反馈，由前端提示用户补充账号。
export async function loginAllInstances(accounts, deps = {}) {
  if (!Array.isArray(accounts) || !accounts.length) throw new Error('NO_ACCOUNTS');
  const fetchFn = deps.fetch || fetch;
  const all = deps.instances || (await listInstances({fetch: fetchFn}));
  const targets = all.filter((x) => x.running && x.hasToken);
  if (!targets.length) throw new Error('NO_RUNNING_INSTANCES');

  const paired = Math.min(targets.length, accounts.length);
  const results = [];
  for (let i = 0; i < paired; i++) {
    const it = targets[i];
    const acc = accounts[i];
    try {
      const token = readFileSync(tokenPath(it), 'utf8').trim();
      const res = await fetchFn(`http://127.0.0.1:${it.port}/api/task/login`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token},
        body: JSON.stringify({user: acc.user, pwd: acc.pwd}),
        signal: AbortSignal.timeout(15000),
      });
      let body = {};
      try { body = await res.json(); } catch {}
      results.push({
        instance: it.instance, port: it.port, user: acc.user,
        ok: Boolean(res.ok && body.ok !== false),
        message: body?.error?.message || (res.ok ? '登录成功' : `HTTP ${res.status}`),
      });
    } catch (e) {
      results.push({
        instance: it.instance, port: it.port, user: acc.user,
        ok: false, message: e?.message || String(e),
      });
    }
  }
  const success = results.filter((r) => r.ok).length;
  const skippedInstances = targets.slice(paired).map((x) => ({instance: x.instance, port: x.port}));
  return {total: paired, success, failed: paired - success, skipped: skippedInstances.length, skippedInstances, results};
}
