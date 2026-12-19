// Run explicitly: node naver-api/test/rush-pause.sim.mjs
import {fork} from 'node:child_process';
import {createServer} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const recover = process.argv.includes('--recover');
if (!process.send) {
  const root = mkdtempSync(join(tmpdir(), 'rush-local-'));
  try {
    const results = await Promise.all(Array.from({length: 25}, (_, i) => new Promise(resolve => {
      const child = fork(new URL(import.meta.url), process.argv.slice(2), {
        env: {...process.env, NAVER_DATA_ROOT: join(root, String(i))}, timeout: 60000,
      });
      let result;
      child.on('message', x => { result = x; });
      child.on('exit', code => resolve(code === 0 ? result : null));
    })));
    console.log('Passed:', results.filter(Boolean).length, '/ 25', results.find(Boolean));
    assert(results.every(Boolean));
  } finally { rmSync(root, {recursive:true, force:true}); }
} else {
  let calls = 0, submissions = 0, premature = 0;
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let output = [];
    if (req.method === 'POST' && JSON.parse(body).res) {
      const {page, data} = JSON.parse(body).res;
      assert.equal(Buffer.byteLength(data), 390 * 1024);
      if (page === 2) {
        res.end(JSON.stringify({res:{code:'200'},output:{desc:'page complete'}}));
        return;
      }
      const n = ++submissions;
      if (n <= 5) {
        if (n === 1) res.write(' '); // headers then stalled body; other requests stall before headers
        return;
      }
      await sleep(120);
      output = {desc: recover || calls <= 5 ? 'task complete' : 'page complete'};
    } else if (req.method === 'POST') output = {tk:'mock'};
    else if (req.url.endsWith('362b39b733dd')) {
      const n = ++calls;
      if (n > 5 && task.rushStatus().completed < 5) premature++;
      await sleep(30);
      output = {time:{dead:new Date(Date.now()+15000).toISOString()},task:{id:String(n), link:'http://127.0.0.1/?query=test', pageList:[1,2]}};
    }
    res.end(JSON.stringify({res:{code:'200'},output}));
  });
  await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
  process.env.TASK_PLATFORM_BASE = 'http://127.0.0.1:' + mock.address().port;
  const task = await import('../src/task-platform.mjs');
  const payload = JSON.stringify('x'.repeat(390 * 1024 - 2));
  task.__setPageFetcher(async () => payload);
  const until = async predicate => {
    const end = Date.now()+20000;
    while (!predicate(task.rushStatus())) {
      assert(Date.now()<end, 'simulation timed out');
      await sleep(20);
    }
  };
  try {
    await task.taskLogin('test','test');
    task.rushStart({target:recover ? 10 : 0, takeConcurrency:5, submitConcurrency:5, maxPending:10, pageParallel:true});
    await until(s=>s.taking===5 || s.taken>0);
    assert.equal(task.rushStatus().takeCalls, 5);
    await until(s=>s.submitting.length===5 && s.taken===5);
    await until(s=>s.pauseReason.includes('超时'));
    assert.equal(task.rushStatus().takeCalls, 5);
    assert.equal(calls,5);
    if (recover) {
      await until(s=>!s.running);
      const s = task.rushStatus();
      assert.equal(s.taken,10);
      assert.equal(s.completed,10);
      assert.equal(s.pending,0);
      assert.equal(s.submit.timeouts,5);
      assert.equal(premature,0);
      process.send({calls, timeouts:s.submit.timeouts, completed:s.completed, held:s.pending, premature});
    } else {
      await until(s=>s.discarded===5 && s.submitting.length===0);
      await sleep(1100);
      const s = task.rushStatus();
      assert.equal(s.submit.timeouts,5);
      assert.equal(premature,0);
      assert.equal(calls,10);
      assert.equal(s.completed,5);
      assert.equal(s.pending,5);
      assert.equal(s.retrying,0);
      assert(s.pauseReason.includes('重试耗尽'));
      task.rushStop({roundRobinRetry:false});
      await until(s=>!s.running);
      process.send({calls, timeouts:s.submit.timeouts, completed:s.completed, held:s.pending, premature});
    }
  } finally {
    mock.close();
    mock.closeAllConnections();
    process.disconnect();
  }
}
