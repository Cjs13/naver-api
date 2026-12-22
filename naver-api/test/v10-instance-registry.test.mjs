import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const stateDir = mkdtempSync(join(tmpdir(), 'naver-v10-inst-'));
process.env.NAVER_INSTANCE_STATE_DIR = stateDir;
const reg = await import('../src/instance-registry.mjs');

function mkInstance(name, port, token = true) {
  writeFileSync(join(stateDir, name + '.meta'), JSON.stringify({instance: name, port, dataRoot: stateDir}));
  writeFileSync(join(stateDir, name + '.port'), String(port));
  writeFileSync(join(stateDir, name + '.pid'), '12345');
  mkdirSync(join(stateDir, name), {recursive: true});
  if (token) writeFileSync(join(stateDir, name, 'admin-token.txt'), 'tok-' + name + '\n');
}

mkInstance('app2', 18082);
mkInstance('app1', 18081);
mkInstance('app3', 18083, false); // 无 Token，不应被登录

const portMap = new Map([[18081, 'app1'], [18082, 'app2'], [18083, 'app3']]);
const calls = [];
const fakeFetch = async (url, opts = {}) => {
  calls.push({url, opts});
  const m = /:(\d+)\/(health|api\/task\/login)/.exec(url);
  const port = Number(m?.[1]);
  if (url.endsWith('/health')) return {ok: true, json: async () => ({instance: portMap.get(port)})};
  if (url.includes('/api/task/login')) return {ok: true, json: async () => ({ok: true})};
  return {ok: false, json: async () => ({})};
};

test('listInstances reads meta/pid, sorts by port, marks token availability', async () => {
  const list = await reg.listInstances({fetch: fakeFetch});
  assert.deepEqual(list.map((x) => x.instance), ['app1', 'app2', 'app3']);
  assert.deepEqual(list.map((x) => x.port), [18081, 18082, 18083]);
  assert.equal(list.every((x) => x.running), true);
  assert.deepEqual(list.map((x) => x.hasToken), [true, true, false]);
});

test('loginAllInstances maps accounts one-to-one with each instance token', async () => {
  calls.length = 0;
  const r = await reg.loginAllInstances([{user: 'u1', pwd: 'p1'}, {user: 'u2', pwd: 'p2'}], {fetch: fakeFetch});
  assert.equal(r.total, 2, '无 Token 的 app3 应被跳过');
  assert.equal(r.success, 2);
  assert.deepEqual(r.results.map((x) => x.instance), ['app1', 'app2']);
  assert.deepEqual(r.results.map((x) => x.user), ['u1', 'u2']);

  const logins = calls.filter((c) => c.url.includes('/api/task/login'));
  assert.equal(logins.length, 2);
  assert.equal(logins[0].opts.headers.Authorization, 'Bearer tok-app1');
  assert.equal(logins[1].opts.headers.Authorization, 'Bearer tok-app2');
  assert.equal(JSON.parse(logins[0].opts.body).user, 'u1');
  assert.equal(JSON.parse(logins[1].opts.body).pwd, 'p2');
});

test('loginAllInstances never reuses an account when accounts are fewer than instances', async () => {
  calls.length = 0;
  const instances = [
    {instance: 'app1', port: 18081, running: true, hasToken: true, dataRoot: stateDir},
    {instance: 'app2', port: 18082, running: true, hasToken: true, dataRoot: stateDir},
  ];
  const r = await reg.loginAllInstances([{user: 'u1', pwd: 'p1'}], {fetch: fakeFetch, instances});
  assert.equal(r.total, 1, 'only one instance gets an account');
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.skippedInstances, [{instance: 'app2', port: 18082}]);
  assert.deepEqual(r.results.map((x) => x.user), ['u1']);
  assert.equal(calls.filter((c) => c.url.includes('/api/task/login')).length, 1, 'no repeated login of the same account');
});

test('loginAllInstances rejects empty accounts and no running instances', async () => {
  const list = await reg.listInstances({fetch: fakeFetch});
  await assert.rejects(() => reg.loginAllInstances([], {fetch: fakeFetch}), /NO_ACCOUNTS/);
  await assert.rejects(() => reg.loginAllInstances([{user: 'u', pwd: 'p'}], {
    fetch: fakeFetch, instances: list.map((x) => ({...x, running: false})),
  }), /NO_RUNNING_INSTANCES/);
});
