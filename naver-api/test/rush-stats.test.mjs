import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';

test('stats reconcile only a matching account, empty list and exact deltas, then resume once', async () => {
  let queries = 0, takes = 0, posts = 0;
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let output = [];
    if (req.url.includes('90e72d64ee30')) {
      queries++;
      output = [
        {un:'test', tc:4, cc:4},
        {un:'other', tc:6, cc:6},
        {un:'test', tc:7, cc:7},
        {un:'test', tc:6, cc:5},
        {un:'test', tc:6, cc:6},
      ][queries - 1];
    } else if (req.url.endsWith('362b39b733dd')) {
      output = {task:{id:String(++takes),link:'http://127.0.0.1/?query=x',pageList:[1]}};
    } else if (req.method === 'POST' && JSON.parse(body).res) {
      if (++posts === 2) {
        res.end(JSON.stringify({res:{code:'400', desc:'任務不處於可提交態'}}));
        return;
      }
      output = {desc:'task complete'};
    } else if (req.method === 'POST') output = {tk:'mock'};
    res.end(JSON.stringify({res:{code:'200'}, output}));
  });
  await new Promise(resolve => mock.listen(0,'127.0.0.1',resolve));
  process.env.TASK_PLATFORM_BASE = 'http://127.0.0.1:' + mock.address().port;
  const task = await import('../src/task-platform.mjs');
  task.__setPageFetcher(async () => '{}');
  try {
    await task.taskLogin('test','test');
    task.rushStart({target:3,maxPending:1});
    const end = Date.now()+30000;
    while (task.rushStatus().running && Date.now()<end) {
      if (queries >= 2 && queries < 5) {
        assert.equal(takes,2);
        assert.equal(task.rushStatus().completed,1);
      }
      await sleep(50);
    }
    const s = task.rushStatus();
    assert.equal(queries,5);
    assert.equal(s.statsCredited,1);
    assert.equal(s.completed,3);
    assert.equal(s.discarded,0);
    assert.equal(takes,3);
    assert.equal(posts,3);
  } finally {
    task.rushStop();
    mock.close();
    mock.closeAllConnections();
  }
});

test('4/3: two empty checks after deadline release the slot without false credit', async () => {
  let queries = 0, takes = 0, resumedAt;
  const mock = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    let output = [];
    if (req.url.includes('90e72d64ee30')) {
      queries++;
      output = {un:'test',tc:queries===1?0:4,cc:queries===1?0:3};
    } else if (req.url.endsWith('362b39b733dd')) {
      takes++;
      if (takes === 5) resumedAt = queries;
      output = {task:{id:String(takes),link:'http://127.0.0.1/?query=x',pageList:[1]},
        time:{dead:new Date(Date.now()+(takes===4?-500:60000)).toISOString()}};
    } else if (req.method==='POST') output = JSON.parse(body).res ? {desc:'task complete'} : {tk:'mock'};
    res.end(JSON.stringify({res:{code:'200'},output}));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  process.env.TASK_PLATFORM_BASE = 'http://127.0.0.1:' + mock.address().port;
  const task = await import('../src/task-platform.mjs?expired');
  task.__setPageFetcher(async ()=>'{}');
  try {
    await task.taskLogin('test','test');
    task.rushStart({target:4,maxPending:1});
    const end = Date.now()+16000;
    while (task.rushStatus().running && Date.now()<end) await sleep(50);
    const s = task.rushStatus();
    assert.equal(resumedAt,3);
    assert.equal(s.taken,5);
    assert.equal(s.completed,4);
    assert.equal(s.closed,1);
    assert.equal(s.statsCredited,0);
    assert.equal(s.discarded,0);
  } finally {
    task.rushStop();
    mock.close();
    mock.closeAllConnections();
  }
});

test('18106: closed batch does not mask later confirmed completions; throttle backs off', async () => {
  let takes = 0, queries = 0, lists = 0, lastStart, firstTake;
  const mock = createServer(async (req,res)=>{
    let body = '';
    for await (const c of req) body += c;
    let output = [];
    if (req.url.includes('90e72d64ee30')) {
      queries++;
      lastStart = new URL(req.url,'http://localhost').searchParams.get('st');
      output = {un:'test', tc:queries===1 ? 0 : 2, cc:queries>=4 ? 2 : 0};
    } else if (req.url.endsWith('362b39b733dd')) {
      const n = ++takes;
      if (n===3 || n===4) await sleep(1100);
      const d = new Date();
      const take = new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,19).replace('T',' ');
      if (n===3) firstTake=take;
      output={task:{id:String(n),link:'http://127.0.0.1/?query=x',pageList:[1]},
        time:{take,dead:new Date(Date.now()+(n<=2?-500:60000)).toISOString()}};
    } else if(req.method==='POST' && JSON.parse(body).res) {
      res.end(JSON.stringify({res:{code:'300',desc:'任務不處於可提交態'}}));return;
    } else if(req.method==='POST') output={tk:'mock'};
    else {
      lists++;
      if(takes>4){res.end(JSON.stringify({res:{code:'300',desc:'請不要頻繁請求'}}));return;}
    }
    res.end(JSON.stringify({res:{code:'200'},output}));
  });
  await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve));
  process.env.TASK_PLATFORM_BASE='http://127.0.0.1:'+mock.address().port;
  const t=await import('../src/task-platform.mjs?app25');
  t.__setPageFetcher(async()=>'{}');
  try {
    await t.taskLogin('test','test');
    t.rushStart({target:3,maxPending:2,takeConcurrency:2});
    const end=Date.now()+30000;
    while (!t.rushStatus().cooldownMs && Date.now()<end) await sleep(50);
    const s=t.rushStatus();
    assert.equal(lastStart,firstTake);
    assert.equal(s.statsCredited,2);
    assert.equal(s.completed,2);
    assert.equal(s.closed,2);
    assert.equal(s.taken,5);
    assert.equal(s.cooldownMs,60000);
    const prev=lists;
    await sleep(5200);
    assert.equal(lists,prev);
  } finally {
    t.taskLogout();
    mock.close();mock.closeAllConnections();
  }
});
