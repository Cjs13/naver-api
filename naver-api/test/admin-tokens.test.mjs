import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {once} from 'node:events';
import Fastify from 'fastify';
import {digest} from '../src/security.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
test('admin token HTTP lifecycle, hashing, revocation and restart persistence', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'naver-admin-tokens-'));
  const socket = createServer();
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const platform = Fastify({logger: false});
  const submissions = [];
  const takeCounts = new Map();
  const waiting = new Map();
  let hold = false;
  let releaseTake;
  let holdTake = false;
  let repeatId;
  const owner = req => req.headers.authorization?.replace('Bearer tk-', '');
  platform.post('/api/ve/7a3d1f597baf', async req => ({res: {code: '200'}, output: {tk: 'tk-'+req.body.user}}));
  platform.get('/api/ve/0660eeaca518', async () => ({res: {code: '200'}, output: []}));
  platform.get('/api/ve/90e72d64ee30', async req => ({res: {code: '200'}, output: {un: owner(req), tc: 1, cc: 0}}));
  platform.get('/api/ve/362b39b733dd', async req => {
    const user = owner(req);
    if (holdTake) await new Promise(resolve => { releaseTake = resolve; });
    const count = (takeCounts.get(user) || 0)+1; takeCounts.set(user, count);
    return {res: {code: '200'}, output: {task: {
      id: repeatId ?? user+'-'+count, link: 'https://msearch.shopping.naver.com/api/search/all?query='+user+'&pagingIndex=1', pageList: [1, 2, 3],
    }}};
  });
  platform.post('/api/ve/dd56a31a7b86', async req => {
    const user = owner(req); submissions.push({user, payload: req.body});
    if (hold) await new Promise(resolve => waiting.set(user, resolve));
    return {res: {code: '200'}, output: {result: 'SUCCESS', desc: 'task complete'}};
  });
  const platformURL = await platform.listen({host: '127.0.0.1', port: 0});
  const oldRecord = {[digest(JSON.stringify([platformURL, 'employee-B', 'employee-B-restart']))]: {pages:[1], complete:true}};
  const storeDir = join(dir, 'token-test');
  mkdirSync(storeDir);
  writeFileSync(join(storeDir, 'store.json'), JSON.stringify({taskSubmissions: oldRecord}));
  const waitFor = async predicate => {
    const end = Date.now()+5000;
    while (!await predicate()) {
      if (Date.now()>end) throw new Error('Waiting for mock task state timed out');
      await new Promise(resolve=>setTimeout(resolve, 10));
    }
  };
  let child;
  async function stop() {
    if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  }
  async function start() {
    child = spawn(process.execPath, [join(root, 'src/server.mjs')], {
      env: {...process.env, HOST: '127.0.0.1', PORT: String(port), TASK_PLATFORM_BASE: platformURL, NAVER_DATA_ROOT: dir, NAVER_INSTANCE: 'token-test'}, stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server startup timeout')), 10000);
      child.stdout.on('data', chunk => { if (chunk.toString().includes('控制台')) { clearTimeout(timeout); resolve(); } });
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', code => { clearTimeout(timeout); reject(new Error('Server exited: '+code)); });
    });
  }
  const request = async (path, token, method = 'GET', body) => {
    const headers = {};
    if (token) headers.authorization = 'Bearer ' + token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {status: res.status, body: await res.json()};
  };
  try {
    await start();
    const master = readFileSync(join(dir, 'token-test/admin-token.txt'), 'utf8').trim();
    for (const path of ['/', '/console', '/console/']) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      assert.equal(res.status, 200);
      assert.ok(!(await res.text()).includes(master), 'unauthenticated console must not embed the primary token');
    }
    assert.equal((await request('/api/admin-tokens')).status, 401);
    assert.equal((await request('/api/admin-tokens', master, 'POST', {name: '   '})).status, 400);
    const a = await request('/api/admin-tokens', master, 'POST', {name: '管理员甲'});
    const b = await request('/api/admin-tokens', master, 'POST', {name: '管理员乙'});
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    assert.notEqual(a.body.token, b.body.token);
    assert.match(a.body.token, /^na_[a-f0-9-]{36}_[A-Za-z0-9_-]{43}$/);
    assert.equal((await request('/api/login', a.body.token)).status, 200);
    assert.equal((await request('/api/login', b.body.token)).status, 200);
    assert.equal((await request('/v1/me', a.body.token)).status, 401);
    await t.test('only primary administrator can list, create or revoke administrator tokens', async () => {
      assert.equal((await request('/api/login', master)).body.admin.canManageAdminTokens, true);
      assert.equal((await request('/api/login', a.body.token)).body.admin.canManageAdminTokens, false);
      for (const member of [a.body.token, b.body.token]) {
        assert.equal((await request('/api/admin-tokens', member)).status, 403);
        assert.equal((await request('/api/admin-tokens', member, 'POST', {name:'not-allowed'})).status, 403);
        assert.equal((await request('/api/admin-tokens/'+a.body.id, member, 'DELETE')).status, 403);
        assert.equal((await request('/api/admin-tokens/'+b.body.id, member, 'DELETE')).status, 403);
        assert.equal((await request('/api/login', member)).status, 200);
        assert.equal((await request('/api/task/status', member)).status, 200);
      }
    });
    const list = await request('/api/admin-tokens', master);
    assert.equal(list.body.tokens.length, 2);
    assert(!JSON.stringify(list.body).includes(a.body.token));
    assert(!JSON.stringify(list.body).includes('hash'));
    const persisted = readFileSync(join(dir, 'token-test/store.json'), 'utf8');
    assert(!persisted.includes(a.body.token)); assert(!persisted.includes(b.body.token));
    await t.test('two admin HTTP sessions isolate credentials, tasks, logs and concurrent runners', async () => {
      const A = a.body.token, B = b.body.token;
      assert.equal((await request('/api/task/login', A, 'POST', {user:'employee-A',pwd:'mock-password'})).status, 200);
      assert.equal((await request('/api/task/status', B)).body.loggedIn, false);
      assert.equal((await request('/api/task/login', B, 'POST', {user:'employee-B',pwd:'mock-password'})).status, 200);
      assert.equal((await request('/api/task/login-all', A, 'POST', {})).status, 403);
      assert.equal((await request('/api/task/rush/status', B)).body.timeoutStreak, 0);
      assert.equal((await request('/api/task/rush/status', A)).body.pauseReason, '');
      const taskA = await request('/api/task/take', A, 'POST');
      assert.equal(taskA.body.task.taskId, 'employee-A-1');
      assert.equal((await request('/api/task/status', B)).body.hasTask, false);
      assert.equal((await request('/api/task/status?adminId='+a.body.id, B)).body.user, 'employee-B');
      assert.equal((await request('/api/task/status', master)).body.loggedIn, false);
      assert.equal((await request('/api/task/auto/start', A, 'POST', {})).status, 409);
      assert.equal((await request('/api/task/rush/start', A, 'POST', {})).status, 409);
      const date = '2026-12-09';
      assert.equal((await request('/api/task/query?et='+date+'+23:59:59&st='+date+'+00:00:00', A)).body.user, 'employee-A');
      assert.equal((await request('/api/task/query', B, 'POST', {st:date+' 00:00:00',et:date+' 23:59:59'})).body.user, 'employee-B');
      assert.equal((await request('/api/task/list', B)).body.total, 0);
      const submitA = await request('/api/task/submit/all', A, 'POST');
      assert.equal(submitA.body.completed, 1);

      holdTake = true;
      const pending = request('/api/task/take', A, 'POST');
      await waitFor(()=>Boolean(releaseTake));
      assert.equal((await request('/api/task/take', A, 'POST')).status, 409);
      assert.equal((await request('/api/task/logout', A, 'POST')).status, 409);
      assert.equal((await request('/api/task/auto/start', A, 'POST', {})).status, 409);
      holdTake = false; releaseTake(); await pending;
      await request('/api/task/submit', A, 'POST', {page:1});

      hold = true;
      assert.equal((await request('/api/task/auto/start', A, 'POST', {target:2})).status, 200);
      assert.equal((await request('/api/task/auto/start', B, 'POST', {target:2})).status, 200);
      await waitFor(()=>waiting.has('employee-A')&&waiting.has('employee-B'));
      for (const endpoint of ['/api/task/take','/api/task/logout','/api/task/login','/api/task/submit']) {
        const body = endpoint.endsWith('login') ? {user:'other',pwd:'password'} : endpoint.endsWith('submit') ? {page:1} : undefined;
        assert.equal((await request(endpoint, A, 'POST', body)).status, 409);
      }
      await request('/api/task/auto/stop', B, 'POST');
      waiting.get('employee-B')();
      await waitFor(async () => !(await request('/api/task/auto/status', B)).body.running);
      assert.equal((await request('/api/task/auto/status', A)).body.running, true);
      assert.equal((await request('/api/task/auto/status', B)).body.completed, 1);
      hold = false; waiting.get('employee-A')();
      await waitFor(async () => !(await request('/api/task/auto/status', A)).body.running);
      assert.equal((await request('/api/task/auto/status', A)).body.completed, 2);
      assert.equal((await request('/api/task/auto/status', A)).body.logs.some(l=>l.msg.includes('employee-B')), false);
      for (const {user,payload} of submissions) {
        assert(payload.res.taskId.startsWith(user+'-'));
        assert.equal(new URL(payload.res.link).searchParams.get('query'), user);
        assert.equal(JSON.parse(payload.res.data).searchParam.query, user);
      }
      await request('/api/task/logout', B, 'POST');
      assert.equal((await request('/api/task/status', A)).body.user, 'employee-A');
      assert.equal((await request('/api/task/status', B)).body.loggedIn, false);
    });
    await t.test('revoking a token stops its runner without exposing its state', async () => {
      hold = true; waiting.clear();
      await request('/api/task/auto/start', a.body.token, 'POST', {target:0});
      await waitFor(()=>waiting.has('employee-A'));
      assert.equal((await request('/api/admin-tokens/'+a.body.id, master, 'DELETE')).status, 200);
      assert.equal((await request('/api/task/status', a.body.token)).status, 401);
      const count = takeCounts.get('employee-A');
      waiting.get('employee-A')();hold = false;
      await new Promise(resolve=>setTimeout(resolve, 80));
      assert.equal(takeCounts.get('employee-A'), count);
      assert.equal((await request('/api/task/status', b.body.token)).status, 200);
    });
    assert.equal((await request('/api/admin-tokens/'+a.body.id, master, 'DELETE')).status, 404);
    assert.equal((await request('/api/login', a.body.token)).status, 401);
    assert.equal((await request('/api/task/status', a.body.token)).status, 401);
    assert.equal((await request('/api/login', b.body.token)).status, 200);
    assert.equal((await request('/api/admin-tokens/not-found', master, 'DELETE')).status, 404);
    repeatId = 'employee-B-restart';
    const loginB = () => request('/api/task/login', b.body.token, 'POST', {user:'employee-B', pwd:'mock-password'});
    assert.equal((await loginB()).status, 200);
    assert.equal((await request('/api/task/take', b.body.token, 'POST')).body.task.taskId, repeatId);
    const count = submissions.length;
    assert.equal((await request('/api/task/submit', b.body.token, 'POST', {page:1})).body.taskComplete, true);
    assert.equal(submissions.length, count + 1, 'legacy ledger must not prevent a new submission');
    await stop(); await start();
    assert.equal((await request('/api/task/status', b.body.token)).body.loggedIn, false);
    assert.equal((await loginB()).status, 200);
    assert.equal((await request('/api/task/take', b.body.token, 'POST')).body.task.taskId, repeatId);
    const retry = await request('/api/task/submit', b.body.token, 'POST', {page:1});
    assert.equal(retry.status, 409);
    assert.equal(retry.body.error.code, 'TASK_ALREADY_SUBMITTED');
    assert.equal(submissions.length, count + 1, 'server restart must not resend a completed task');
    assert.deepEqual(JSON.parse(readFileSync(join(storeDir, 'store.json'), 'utf8')).taskSubmissions, oldRecord);
    assert.equal((await request('/api/login', a.body.token)).status, 401);
    assert.equal((await request('/api/login', b.body.token)).status, 200);
    assert.equal((await request('/api/login', master)).status, 200);
  } finally {
    hold = false; releaseTake?.(); for (const release of waiting.values()) release();
    await stop(); await platform.close(); rmSync(dir, {recursive: true, force: true});
  }
});
