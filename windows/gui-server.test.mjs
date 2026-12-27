import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, existsSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import net from 'node:net';

import {createGuiServer, buildConsoleLaunchArgs} from './gui-server.mjs';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function withServer(fn) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-gui-'));
  const port = await freePort();
  const token = 'test-token-abcdef';
  const gui = createGuiServer({port, token, autoOpen: false, persistToken: false});
  const oldRoot = process.env.NAVER_DATA_ROOT;
  process.env.NAVER_DATA_ROOT = dataRoot;
  await gui.listen();
  const base = `http://127.0.0.1:${port}`;
  const H = {'x-gui-token': token};
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {...H, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return r.json();
  };
  try { await fn({call, base, H, dataRoot, gui, port}); }
  finally {
    await gui.close();
    if (oldRoot === undefined) delete process.env.NAVER_DATA_ROOT; else process.env.NAVER_DATA_ROOT = oldRoot;
    try { rmSync(dataRoot, {recursive: true, force: true}); } catch {}
  }
}

test('GUI serves HTML with injected token and health endpoint', {concurrency: false}, async () => {
  await withServer(async ({base, token}) => {
    const html = await (await fetch(base + '/')).text();
    assert.match(html, /Naver API 总控台/);
    assert.match(html, /x-gui-token/);
    assert.ok(html.includes('test-token-abcdef'), 'token injected into page');
    assert.ok(!html.includes('__GUI_TOKEN__'), 'placeholder replaced');
    // 停止/清除全部必须显式走 POST（空 body 走 GET 会被服务端 405 拒绝）。
    assert.ok(html.includes("api('/api/stop-all',{},'POST')"), 'stop-all uses explicit POST');
    assert.ok(html.includes("api('/api/clean-all',{},'POST')"), 'clean-all uses explicit POST');
    // 快速操作：起始端口只读且排在多开数量前面；启动全部按钮在停止全部左边。
    assert.ok(/id="mPort"[^>]*readonly/.test(html), 'start port is read-only');
    assert.ok(html.indexOf('id="mPort"') < html.indexOf('id="mCount"'), 'start port comes before count');
    assert.ok(html.includes('id="startAllBtn"'), 'start-all button exists');
    assert.ok(html.indexOf('id="startAllBtn"') < html.indexOf('id="stopAllBtn"'), 'start-all is left of stop-all');
    assert.ok(html.includes("api('/api/start-all',{},'POST')"), 'start-all uses explicit POST');
    // 退出确认：必须先停止全部实例才能关闭，等待全部停止后才发 app-exit。
    assert.ok(html.includes('id="exitMask"') && html.includes('id="exitOk"') && html.includes('id="exitCancel"'), 'exit confirmation modal');
    assert.ok(html.includes('需要停止全部实例才能关闭程序'), 'exit confirmation explains why');
    assert.ok(html.includes('一键关闭全部实例'), 'one-click close-all-instances button');
    assert.ok(html.includes('async function runningCount()') && html.includes("postMessage({type:'app-exit'}"), 'waits for all instances to stop before exit');
    // 实例列表：分页（每页条数可选）+ 按名称/状态筛选。
    assert.ok(html.includes('id="fPageSize"') && html.includes('id="pagerBox"'), 'instance list has pagination controls');
    for (const n of ['10', '20', '50', '100']) assert.ok(html.includes(`value="${n}"`), `page size ${n} available`);
    assert.ok(html.includes('id="fName"') && html.includes('id="fStatus"'), 'instance list has name/status filters');
    assert.ok(html.includes('value="running"') && html.includes('value="stopped"'), 'running/stopped status filters');
    // 实例列表按编号自然序升降排序；快速操作可一键开启/停止所有实例自动循环。
    assert.ok(html.includes('id="fSort"') && html.includes('value="desc"'), 'instance list has asc/desc sort');
    assert.ok(html.includes('naturalCmp'), 'natural numeric instance-name ordering');
    assert.ok(html.includes('id="autoStartAllBtn"') && html.includes('id="autoStopAllBtn"'), 'one-click auto-loop buttons');
    assert.ok(html.includes("api('/api/task-'+engine+'/'+action,body,'POST')") && html.includes("action==='start'?params:{roundRobinRetry"), 'auto-loop / rush use GUI endpoints and stop forwards round-robin retry');
    assert.ok(html.includes('id="rushMask"') && html.includes('id="rmMaxPending"'), 'rush start options modal with cap setting');
    const health = await (await fetch(base + '/api/health')).json();
    assert.equal(health.app, 'naver-gui');
  });
});

test('GUI serves shell page with injected token for embedded WebView2', {concurrency: false}, async () => {
  await withServer(async ({base}) => {
    const html = await (await fetch(base + '/shell')).text();
    assert.match(html, /Naver API 总控台/);
    assert.ok(html.includes('test-token-abcdef'), 'token injected into shell');
    assert.ok(!html.includes('__GUI_TOKEN__'), 'placeholder replaced');
    assert.ok(html.includes('open-tabs'), 'shell handles open-tabs message');
    assert.ok(html.includes('app-exit'), 'shell handles app-exit message');
    assert.ok(html.includes('__naverRequestExit'), 'shell exposes native close-button exit hook');
    assert.ok(html.includes("postMessage({type:'exit-request'}"), 'shell forwards exit request to console iframe');
    assert.ok(html.includes("createElement('iframe')"), 'shell uses iframe to host instance consoles');
    assert.ok(!html.includes('class="titlebar"'), 'shell has no self-drawn titlebar (native WebView2 window only)');
    assert.ok(!html.includes('id="minBtn"'), 'shell has no duplicate minimize button');
  });
});

test('GUI API rejects requests without token', {concurrency: false}, async () => {
  await withServer(async ({base}) => {
    const r = await (await fetch(base + '/api/state')).json();
    assert.equal(r.ok, false);
    assert.equal(r.error, 'FORBIDDEN');
  });
});

test('GUI start / state / stop / clean full lifecycle', {concurrency: false}, async () => {
  await withServer(async ({call, dataRoot}) => {
    const port = await freePort();
    const name = 'gui' + Math.floor(Math.random() * 100000);
    const started = await call('/api/start', {instance: name, port});
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.result.status, 'started');
    assert.ok(existsSync(join(dataRoot, name, 'admin-token.txt')));

    const state = await call('/api/state');
    assert.equal(state.ok, true);
    const row = state.instances.find((x) => x.instance === name);
    assert.ok(row, 'instance appears in state');
    assert.equal(row.running, true);
    assert.equal(row.port, port);
    assert.equal(row.hasToken, true);
    assert.equal(row.pid > 0, true);

    const stopped = await call('/api/stop', {instance: name, port});
    assert.equal(stopped.ok, true);
    assert.equal(stopped.result.status, 'stopped');

    const state2 = await call('/api/state');
    assert.equal(state2.instances.find((x) => x.instance === name).running, false);

    const cleaned = await call('/api/clean', {instance: name, port, dataRoot});
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.result.status, 'cleaned');
    assert.equal(existsSync(join(dataRoot, name)), false, 'data dir removed');
  });
});

test('GUI start-many and stop-all and clean-all', {concurrency: false}, async () => {
  await withServer(async ({call, dataRoot}) => {
    const startPort = await freePort();
    const prefix = 'gm' + Math.floor(Math.random() * 100000);
    const r = await call('/api/start-many', {count: 2, startPort, prefix});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.result.started.length, 2, JSON.stringify(r.result));
    assert.equal(r.result.failed.length, 0);
    assert.match(r.log, /Summary: started=2\/2 failed=0/);

    const state = await call('/api/state');
    const names = r.result.started.map((s) => s.instance);
    for (const n of names) assert.equal(state.instances.find((x) => x.instance === n).running, true);

    const stopAll = await call('/api/stop-all', {});
    assert.equal(stopAll.ok, true);
    assert.ok(stopAll.result.filter((x) => x.status === 'stopped').length >= 2);

    const cleanAll = await call('/api/clean-all', {});
    assert.equal(cleanAll.ok, true);
    for (const n of names) assert.equal(existsSync(join(dataRoot, n)), false, `${n} data removed`);
  });
});

test('GUI start-all starts only the stopped instances', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    await call('/api/clean-all', {}); // 清掉历史档案，只测本用例创建的实例
    const startPort = await freePort();
    const prefix = 'sa' + Math.floor(Math.random() * 100000);
    const r = await call('/api/start-many', {count: 2, startPort, prefix});
    assert.equal(r.result.started.length, 2, JSON.stringify(r.result));
    const [a, b] = r.result.started;
    const stopped = await call('/api/stop', {instance: a.instance, port: a.port});
    assert.equal(stopped.result.status, 'stopped');
    const all = await call('/api/start-all', {});
    assert.equal(all.ok, true, JSON.stringify(all));
    assert.equal(all.result.started.length, 1, 'only the stopped instance is restarted');
    assert.equal(all.result.started[0].instance, a.instance);
    assert.equal(all.result.failed.length, 0);
    const state = await call('/api/state');
    for (const s of [a, b]) assert.equal(state.instances.find((x) => x.instance === s.instance).running, true);
    await call('/api/stop-all', {});
    await call('/api/clean-all', {});
  });
});

test('GUI task-auto endpoints orchestrate all running instances', {concurrency: false}, async () => {
  await withServer(async ({call, dataRoot}) => {
    const empty = await call('/api/task-auto/start', {});
    assert.equal(empty.ok, true, JSON.stringify(empty));
    assert.equal(empty.result.action, 'start');
    assert.ok(Number.isInteger(empty.result.total));
    assert.equal((await call('/api/task-auto/stop', {})).result.action, 'stop');

    const port = await freePort();
    const name = 'ta' + Math.floor(Math.random() * 100000);
    await call('/api/start', {instance: name, port});
    const r = await call('/api/task-auto/start', {});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(r.result.total >= 1, 'running instance is targeted');
    assert.ok(r.result.results.some((x) => x.instance === name), 'returns per-instance result');
    assert.equal(r.result.failed + r.result.success, r.result.results.length);
    await call('/api/stop', {instance: name, port});
    await call('/api/clean', {instance: name, port, dataRoot});
  });
});

test('embedded mode: /api/open does not spawn an external browser', {concurrency: false}, async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'naver-gui-emb-'));
  const port = await freePort();
  const gui = createGuiServer({port, token: 'emb-token', autoOpen: false, persistToken: false, embedded: true});
  await gui.listen();
  try {
    const r = await (await fetch(`http://127.0.0.1:${port}/api/open`, {
      method: 'POST',
      headers: {'x-gui-token': 'emb-token', 'Content-Type': 'application/json'},
      body: JSON.stringify({urls: ['http://127.0.0.1:18081/']}),
    })).json();
    assert.equal(r.ok, true);
    assert.equal(r.engine, 'embedded', 'no external browser engine used');
    assert.equal(r.opened, 1);
  } finally {
    await gui.close();
    try { rmSync(dataRoot, {recursive: true, force: true}); } catch {}
  }
});

test('console windows launch as one multi-tab window with address bar', () => {
  const urls = ['http://127.0.0.1:18081/', 'http://127.0.0.1:18082/', 'http://127.0.0.1:18083/'];
  const args = buildConsoleLaunchArgs(urls);
  // 必须是普通窗口（有地址栏/标签栏），不能用 --app（无地址栏）。
  assert.ok(!args.some((a) => String(a).startsWith('--app=')), 'must not use --app (no address bar)');
  // 不能用 --new-window：否则每次点击都新开窗口；要靠固定 profile 复用同一个窗口。
  assert.ok(!args.includes('--new-window'), 'must not force a new window each time');
  assert.ok(args.some((a) => String(a).startsWith('--user-data-dir=')), 'uses one fixed isolated profile so all instances share one window');
  for (const u of urls) assert.ok(args.includes(u), `includes tab url ${u}`);
  assert.equal(args.filter((a) => String(a).startsWith('http')).length, 3, 'all 3 instances become tabs in the same window');
});

test('GUI no-body action endpoints accept GET (cached old page compatibility)', {concurrency: false}, async () => {
  await withServer(async ({base, H}) => {
    // 旧前端页面对 stop-all/clean-all 发的是 GET，服务端需兼容，避免浏览器缓存导致按钮失效。
    const stop = await (await fetch(base + '/api/stop-all', {headers: H})).json();
    assert.equal(stop.ok, true, JSON.stringify(stop));
    assert.ok(Array.isArray(stop.result));
    const clean = await (await fetch(base + '/api/clean-all', {headers: H})).json();
    assert.equal(clean.ok, true, JSON.stringify(clean));
    assert.ok(Array.isArray(clean.result));
  });
});

test('GUI log and status endpoints return data', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const port = await freePort();
    const name = 'gl' + Math.floor(Math.random() * 100000);
    await call('/api/start', {instance: name, port});
    const log = await call('/api/log', {instance: name});
    assert.equal(log.ok, true);
    assert.equal(log.instance, name);
    const status = await call('/api/status', {instance: name, port});
    assert.equal(status.ok, true);
    assert.match(status.text, new RegExp('Instance: ' + name));
    await call('/api/stop', {instance: name, port});
  });
});

test('V11.11 drain aggregation endpoints report instances and forward round-robin config', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const port = await freePort();
    const name = 'dr' + Math.floor(Math.random() * 100000);
    await call('/api/start', {instance: name, port});
    const s = await call('/api/task-drain/status');
    assert.equal(s.ok, true, JSON.stringify(s));
    assert.equal(s.result.total, 1, 'one running instance aggregated');
    assert.equal(s.result.active, 0);
    assert.equal(s.result.remaining, 0);
    assert.equal(s.result.results[0].instance, name);
    assert.equal(s.result.results[0].drain.active, false);
    const off = await call('/api/task-drain/config', {roundRobinRetry: false});
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.result.results[0].drain.roundRobinRetry, false, 'round-robin retry turned off on the instance');
    const on = await call('/api/task-drain/config', {roundRobinRetry: true});
    assert.equal(on.result.results[0].drain.roundRobinRetry, true);
    // 停止编排端点必须接受并透传轮循重试开关（不再固定空 body）。
    const stop = await call('/api/task-auto/stop', {roundRobinRetry: false});
    assert.equal(stop.ok, true, JSON.stringify(stop));
    await call('/api/stop', {instance: name, port});
  });
});

test('V11.12 console proxy supports batch query endpoints on running instance', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const port = await freePort();
    const name = 'bq' + Math.floor(Math.random() * 100000);
    await call('/api/start', {instance: name, port});
    const st = '2026-12-16 00:00:00', et = '2026-12-16 23:59:59';
    const exp = await call('/api/console/proxy', {method: 'POST', path: '/api/batch/export', body: {
      rows: [{user: 'u1', pwd: 'p1', owner: '测试员', st, et, total: 10, completed: 8, rate: '80.0%'}], st, et,
    }});
    assert.equal(exp.ok, true, JSON.stringify(exp));
    assert.equal(exp.result.ok, true, JSON.stringify(exp.result));
    assert.ok(exp.result.data && exp.result.data.file, 'xlsx base64 returned through proxy');
    assert.match(exp.result.data.filename, /\.xlsx$/);
    const bad = await call('/api/console/proxy', {method: 'POST', path: '/api/batch/parse', body: {file: 'bm90LXhsc3g='}});
    assert.equal(bad.result.ok, false, 'invalid xlsx reports failure through proxy');
    await call('/api/stop', {instance: name, port});
  });
});

test('V11.14 console scheduler clamps and persists rush params', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const r = await call('/api/console/scheduler', {scheduler: {
      enabled: true, startTime: '2026-12-22T09:00', stopTime: '2026-12-22T18:00',
      mode: 'rush', target: 0, intervalMs: 0,
      maxPending: 12, takeConcurrency: 4, submitConcurrency: 8,
    }});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.config.scheduler.maxPending, r.config.scheduler.takeConcurrency, r.config.scheduler.submitConcurrency], [12, 4, 8]);
    const cfg = await call('/api/console/config');
    assert.equal(cfg.scheduler.mode, 'rush');
    assert.equal(cfg.scheduler.maxPending, 12, 'rush cap read back from shared config');
    // 非法值回退到默认，不让前端脏数据写进共享配置。
    const bad = await call('/api/console/scheduler', {scheduler: {
      enabled: false, startTime: '2026-12-22T09:00', stopTime: '2026-12-22T18:00',
      mode: 'rush', maxPending: 99, takeConcurrency: 0, submitConcurrency: 'x',
    }});
    assert.deepEqual([bad.config.scheduler.maxPending, bad.config.scheduler.takeConcurrency, bad.config.scheduler.submitConcurrency], [10, 1, 10]);
  });
});

test('V11.14 console scheduler clamps and persists rush params', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const r = await call('/api/console/scheduler', {scheduler: {
      enabled: true, startTime: '2026-12-22T09:00', stopTime: '2026-12-22T18:00',
      mode: 'rush', target: 0, intervalMs: 0,
      maxPending: 12, takeConcurrency: 4, submitConcurrency: 8,
    }});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.config.scheduler.maxPending, r.config.scheduler.takeConcurrency, r.config.scheduler.submitConcurrency], [12, 4, 8]);
    const cfg = await call('/api/console/config');
    assert.equal(cfg.scheduler.mode, 'rush');
    assert.equal(cfg.scheduler.maxPending, 12, 'rush cap read back from shared config');
    // 非法值回退到默认，不让前端脏数据写进共享配置。
    const bad = await call('/api/console/scheduler', {scheduler: {
      enabled: false, startTime: '2026-12-22T09:00', stopTime: '2026-12-22T18:00',
      mode: 'rush', maxPending: 99, takeConcurrency: 0, submitConcurrency: 'x',
    }});
    assert.deepEqual([bad.config.scheduler.maxPending, bad.config.scheduler.takeConcurrency, bad.config.scheduler.submitConcurrency], [10, 1, 10]);
  });
});

test('V11.14 console config works on a fresh install with no instances dir', {concurrency: false}, async () => {
  await withServer(async ({call, dataRoot}) => {
    const cfg = await call('/api/console/config');
    assert.equal(cfg.ok, true, JSON.stringify(cfg));
    assert.equal(cfg.scheduler.mode, 'auto');
    assert.deepEqual([cfg.scheduler.maxPending, cfg.scheduler.takeConcurrency, cfg.scheduler.submitConcurrency], [10, 1, 10]);
    assert.ok(cfg.sharedHeaders && cfg.settings, 'fresh install returns full console config');
    assert.ok(dataRoot, 'isolated data root used');
  });
});

test('V11.20 console scheduler persists the multi-page acceleration checkbox, off by default', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const fresh = await call('/api/console/config');
    assert.equal(fresh.scheduler.pageParallel, false, 'fresh install does not enable acceleration');
    const base = {enabled: true, startTime: '2026-12-24T09:00', stopTime: '2026-12-24T18:00',
      mode: 'rush', target: 0, intervalMs: 0, maxPending: 10, takeConcurrency: 1, submitConcurrency: 10};
    const on = await call('/api/console/scheduler', {scheduler: {...base, pageParallel: true}});
    assert.equal(on.ok, true, JSON.stringify(on));
    assert.equal(on.config.scheduler.pageParallel, true, 'checked box is written to shared config');
    assert.equal((await call('/api/console/config')).scheduler.pageParallel, true, 'checked box reads back');
    const off = await call('/api/console/scheduler', {scheduler: {...base}});
    assert.equal(off.config.scheduler.pageParallel, false, 'omitted checkbox stays off');
    const bad = await call('/api/console/scheduler', {scheduler: {...base, pageParallel: 'true'}});
    assert.equal(bad.config.scheduler.pageParallel, false, 'non-boolean falls back to off');
  });
});

test('batch schedules preserve every imported account beyond the old 500-account limit', {concurrency: false}, async () => {
  await withServer(async ({call}) => {
    const accounts = Array.from({length: 750}, (_, i) => ({
      user: `user-${i + 1}`,
      pwd: `pwd-${i + 1}`,
      owner: `owner-${i + 1}`,
    }));
    const schedule = {
      id: 'all-accounts', enabled: true, time: '09:00', rangeMode: 'today',
      st: '', et: '', exportPath: '', runner: '', accounts,
    };
    const saved = await call('/api/console/schedules', {schedules: [schedule]});
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.schedules[0].accounts.length, 750, 'save response keeps every account');
    assert.equal(saved.schedules[0].accounts.at(-1).user, 'user-750');

    const config = await call('/api/console/config');
    assert.equal(config.schedules[0].accounts.length, 750, 'persisted config keeps every account');
    assert.equal(config.schedules[0].accounts.at(-1).pwd, 'pwd-750');
  });
});
