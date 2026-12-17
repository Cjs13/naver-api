import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import net from 'node:net';
import {createGuiServer} from './gui-server.mjs';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// 每个用例独立 dataRoot（通过 NAVER_DATA_ROOT 注入），避免污染真实共享配置。
async function withServer(fn) {
  const port = await freePort();
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-console-'));
  const token = 'test-console-token';
  const old = process.env.NAVER_DATA_ROOT;
  process.env.NAVER_DATA_ROOT = dataRoot;
  const gui = createGuiServer({port, token, autoOpen: false, persistToken: false});
  await gui.listen();
  const call = async (path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {'x-gui-token': token, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return r.json();
  };
  try { await fn({call, dataRoot}); }
  finally {
    await gui.close();
    if (old === undefined) delete process.env.NAVER_DATA_ROOT; else process.env.NAVER_DATA_ROOT = old;
    try { rmSync(dataRoot, {recursive: true, force: true}); } catch {}
  }
}

const sharedConfigPath = (d) => join(d, '_shared-config.json');
const sharedHeadersPath = (d) => join(d, '_shared-session-headers.json');
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

test('V11.9 console endpoints manage shared settings, scheduler mode, multiple schedules and headers', {concurrency: false}, async () => {
  await withServer(async ({call, dataRoot}) => {
    const c = await call('/api/console/config');
    assert.equal(c.ok, true);
    assert.equal(c.sharedEnabled, false);
    assert.equal(c.scheduler.mode, 'auto');
    assert.ok(Array.isArray(c.schedules));
    assert.equal(c.dataRoot, dataRoot, 'dataRoot comes from NAVER_DATA_ROOT');

    const s = await call('/api/console/settings', {settings: {proxy: 'http://p:8080', cacheMinutes: 10, rateLimit: 20, maxPages: 5, demo: true}});
    assert.equal(s.ok, true);
    assert.equal(readJson(sharedConfigPath(dataRoot)).settings.proxy, 'http://p:8080');
    assert.equal(readJson(sharedConfigPath(dataRoot)).settings.demo, true);

    const sc = await call('/api/console/scheduler', {scheduler: {
      enabled: true, startTime: '2026-12-20T09:00', stopTime: '2026-12-20T18:00', target: 3, intervalMs: 100, mode: 'rush',
    }});
    assert.equal(sc.config.scheduler.mode, 'rush');
    // 写 scheduler 不应抹掉别的共享字段
    assert.equal(readJson(sharedConfigPath(dataRoot)).settings.proxy, 'http://p:8080');

    const bs = await call('/api/console/schedules', {schedules: [
      {id: 'a', enabled: true, time: '08:00', rangeMode: 'today', exportPath: 'C:/out1', accounts: [{user: 'u1', pwd: 'p1'}], runner: 'app1'},
      {id: 'b', enabled: true, time: '09:30', rangeMode: 'custom', exportPath: 'C:/out2', accounts: [{user: 'u2', pwd: 'p2'}], runner: 'app2'},
    ]});
    assert.equal(bs.schedules.length, 2);
    const cfg = readJson(sharedConfigPath(dataRoot));
    assert.equal(cfg.batchSchedules.length, 2);
    assert.equal(cfg.batchSchedule.id, 'a', 'first schedule also written for legacy readers');
    assert.match(cfg.batchSchedules[1].st, /^\d{4}-\d{2}-\d{2} 00:00:00$/, 'custom range gets today default');
    assert.equal(cfg.scheduler.mode, 'rush', 'writing schedules does not erase scheduler');

    const h = await call('/api/console/shared-headers', {headers: {Cookie: 'NID=X', 'User-Agent': 'UA', 'X-NStore-PageSession-Id': 'PS'}});
    assert.equal(h.headers.cookie, 'NID=X');
    assert.equal(readJson(sharedHeadersPath(dataRoot))['user-agent'], 'UA');

    const c2 = await call('/api/console/config');
    assert.equal(c2.sharedEnabled, true);
    assert.equal(c2.sharedHeaders.enabled, true);
    assert.equal(c2.sharedHeaders.headers.cookie, 'NID=X');
    assert.equal(c2.scheduler.mode, 'rush');
    assert.equal(c2.schedules.length, 2);
    assert.equal(c2.settings.proxy, 'http://p:8080');

    assert.equal((await call('/api/console/shared-headers/clear', {})).ok, true);
    assert.equal(existsSync(sharedHeadersPath(dataRoot)), false);
    assert.equal((await call('/api/console/shared-config/clear', {})).ok, true);
    assert.equal(existsSync(sharedConfigPath(dataRoot)), false);
  });
});

test('V11.9 rush orchestration endpoint and proxy path guard', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const r = await call('/api/task-rush/start', {});
    assert.equal(r.ok, true);
    assert.equal(r.result.engine, 'rush');
    assert.equal(r.result.action, 'start');
    const stop = await call('/api/task-rush/stop', {});
    assert.equal(stop.result.engine, 'rush');
    assert.equal(stop.result.action, 'stop');
    const a = await call('/api/task-auto/stop', {});
    assert.equal(a.result.engine, 'auto');
    const bad = await call('/api/console/proxy', {method: 'POST', path: 'http://evil.example/api/x', body: {}});
    assert.equal(bad.result.ok, false);
    assert.equal(bad.result.error, 'INVALID_PATH');
    const noInstance = await call('/api/console/proxy', {method: 'GET', path: '/api/scheduler'});
    assert.equal(noInstance.result.ok, false);
    assert.equal(noInstance.result.error, 'NO_RUNNING_INSTANCE');
  });
});

test('V11.18 xlsx account import parses locally without any running instance', {concurrency: false}, async () => {
  const {createRequire} = await import('node:module');
  const XLSX = createRequire(import.meta.url)('../naver-api/node_modules/xlsx');
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    ['账号', '密码', '使用人员'], ['u1', 'p1', '张三'], ['u2', 'p2', ''],
  ]), '账号');
  const b64 = XLSX.write(wb, {type: 'base64', bookType: 'xlsx'});
  await withServer(async ({call}) => {
    const r = await call('/api/console/proxy', {method: 'POST', path: '/api/batch/parse', body: {file: b64}});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.local, true, 'parsed locally in the console service, no instance proxy');
    assert.equal(r.result.data.total, 2);
    assert.deepEqual(r.result.data.accounts.map((a) => a.user), ['u1', 'u2']);
    assert.equal(r.result.data.accounts[0].owner, '张三');
    assert.equal(r.result.data.sheet, '账号');
    const empty = await call('/api/console/proxy', {method: 'POST', path: '/api/batch/parse', body: {file: ''}});
    assert.equal(empty.result.ok, false);
    assert.equal(empty.result.error, 'EMPTY_FILE');
    const bad = await call('/api/console/proxy', {method: 'POST', path: '/api/batch/parse', body: {file: 'bm90LXhsc3g='}});
    assert.ok(['INVALID_XLSX','NO_ACCOUNTS_FOUND'].includes(bad.result.error), 'invalid xlsx reports a parse error code');
    // 其它代理操作仍然要求有可用的运行中实例
    const noInstance = await call('/api/console/proxy', {method: 'GET', path: '/api/scheduler'});
    assert.equal(noInstance.result.error, 'NO_RUNNING_INSTANCE');
  });
});
