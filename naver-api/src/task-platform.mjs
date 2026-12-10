import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {fetch as undiciFetch, Agent, ProxyAgent} from 'undici';
import {getState, save} from './store.mjs';
import {digest, PublicError} from './security.mjs';
import {createNaverAdapter, SourceError} from './naver.mjs';

// 仅供测试注入适配器的底层依赖（nativeFactory / tokenFetch），生产为空对象。
let adapterDependencies = {};
export function __setAdapterDependencies(deps = {}) { adapterDependencies = deps; }

const BASE = (process.env.TASK_PLATFORM_BASE || 'https://nlz.hauishbsjdc.com').replace(/\/$/, '');
const ENDPOINTS = {
  login: '/api/ve/7a3d1f597baf',
  list: '/api/ve/0660eeaca518',   // 任务列表（GET，无入参，Bearer tk，referer /task_list）
  take: '/api/ve/362b39b733dd',
  submit: '/api/ve/dd56a31a7b86',
  query: '/api/ve/90e72d64ee30', // 账户任务统计查询（按 st/et 时间范围）
};
const TAG = '1.0.0';
const MAX_PAGE = 3;

// 仅供测试注入分页抓取器；生产为空时使用真实 Naver 适配器。
let pageFetcher = null;
export function __setPageFetcher(fn) { pageFetcher = fn; }
// 仅供测试验证连接池是否复用；返回当前缓存的 dispatcher 实例。
export function __dispatcherIdentity() { return dispatcher(); }

function fail(code, status = 400, detail) {
  throw new PublicError(status, code, detail);
}

function publicTask(task) {
  if (!task) return null;
  const deadlineMs = task.dead ? Date.parse(task.dead.replace(' ', 'T')) : null;
  return {
    taskId: task.id,
    link: task.link,
    pageList: task.pageList,
    dead: task.dead,
    take: task.take,
    begin: task.begin,
    deadlineMs: Number.isFinite(deadlineMs) ? deadlineMs : null,
    remainingSeconds: Number.isFinite(deadlineMs) ? Math.max(0, Math.floor((deadlineMs - Date.now()) / 1000)) : null,
  };
}

// 连接池复用：同一代理配置下只创建一个 Agent，避免每个请求都重新 TCP+TLS 握手。
// 代理设置变化时才重建（先关旧池，避免泄漏）。
let dispatcherCache = null; // {proxy, agent}
function dispatcher() {
  const proxy = (getState().settings.proxy || '').trim();
  if (dispatcherCache && dispatcherCache.proxy === proxy) return dispatcherCache.agent;
  let agent;
  if (!proxy) {
    agent = new Agent({connect: {rejectUnauthorized: true}});
  } else {
    let parsed;
    try { parsed = new URL(proxy); } catch { fail('TASK_INVALID_PROXY'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      fail('TASK_INVALID_PROXY');
    }
    agent = new ProxyAgent({uri: proxy, requestTls: {rejectUnauthorized: true}, proxyTls: {rejectUnauthorized: true}});
  }
  if (dispatcherCache?.agent) {
    try { void dispatcherCache.agent.close(); } catch {}
  }
  dispatcherCache = {proxy, agent};
  return agent;
}

// 内置 api/search/all 真实 JSON 模板（用户抓包样例）。任务只需把搜索参数替换成
// 当前 link 的参数即可通过平台校验；平台校验 searchParam.query 匹配 task.link，
// 不校验 products 商品内容，且 link 直连 Naver 会 418，故用模板 + 参数替换的方式生成 data。
const TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'task-template.json');
let templateCache = null;
function loadTemplate() {
  if (!templateCache) templateCache = JSON.parse(readFileSync(TEMPLATE_PATH, 'utf8'));
  return templateCache;
}

// V7 优化：模板骨架只序列化一次，之后每页仅做占位符替换，避免每页 structuredClone + stringify 整个 648KB 对象。
const PH = {
  query: '"@@NAVER_TPL_QUERY@@"',
  sort: '"@@NAVER_TPL_SORT@@"',
  page: '"@@NAVER_TPL_PAGE@@"',
  min: '"@@NAVER_TPL_MIN@@"',
  max: '"@@NAVER_TPL_MAX@@"',
  iq: '"@@NAVER_TPL_IQ@@"',
  eq: '"@@NAVER_TPL_EQ@@"',
};
let templateSkeletonCache = null;
function templateSkeleton() {
  if (templateSkeletonCache) return templateSkeletonCache;
  const tpl = structuredClone(loadTemplate());
  const sp = tpl.searchParam ?? {};
  sp.query = '@@NAVER_TPL_QUERY@@';
  sp.origQuery = '@@NAVER_TPL_QUERY@@';
  sp.adQuery = '@@NAVER_TPL_QUERY@@';
  sp.sort = '@@NAVER_TPL_SORT@@';
  sp.pagingIndex = '@@NAVER_TPL_PAGE@@';
  sp.minPrice = '@@NAVER_TPL_MIN@@';
  sp.maxPrice = '@@NAVER_TPL_MAX@@';
  sp.iq = '@@NAVER_TPL_IQ@@';
  sp.eq = '@@NAVER_TPL_EQ@@';
  tpl.searchParam = sp;
  if (tpl.shoppingResult) {
    tpl.shoppingResult.query = '@@NAVER_TPL_QUERY@@';
    tpl.shoppingResult.stopwordQuery = '@@NAVER_TPL_QUERY@@';
  }
  templateSkeletonCache = JSON.stringify(tpl);
  return templateSkeletonCache;
}

export function createTaskPlatform({unwrapped = false} = {}) {
  let disposed = false;
  let busy = false;
  let manualTaskOpen = false;

  function requireActive() {
    if (disposed) fail('UNAUTHORIZED', 401);
  }

  // 登录态只保存在进程内存中，不写盘：tk 与账号密码都不持久化。
  let session = {tk: null, user: null, task: null, tasks: [], loggedAt: null, fetchCtx: null};
  // 新版单独记账；旧 taskSubmissions 保留但不参与查重。
  function submissionKey(taskId) {
    return digest(JSON.stringify([BASE, session.user, taskId]));
  }

  function submissionRecord(taskId) {
    return getState().taskSubmissionLedger[submissionKey(taskId)];
  }

  function manualTaskPending() {
    if (!manualTaskOpen) return false;
    const record = submissionRecord(session.task?.id);
    return !record?.complete && record?.pending == null;
  }

  function taskStatus() {
    return {
      loggedIn: Boolean(session.tk),
      manualBusy: busy,
      manualTaskOpen: manualTaskPending(),
      user: session.user,
      loggedAt: session.loggedAt,
      hasTask: Boolean(session.task),
      task: publicTask(session.task),
      taskCount: session.tasks.length,
      tasks: session.tasks.map(publicTask),
    };
  }

  async function platformRequest(path, {method = 'GET', token, body, headers: extraHeaders, timeout = 20000} = {}) {
    requireActive();
    const headers = {accept: 'application/json', ...(extraHeaders || {})};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    let response;
    try {
      response = await undiciFetch(BASE + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        dispatcher: dispatcher(),
        redirect: path === ENDPOINTS.submit ? 'error' : 'follow',
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') fail('TASK_TIMEOUT', 504);
      fail('TASK_NETWORK', 502);
    }
    const text = await response.text();
    requireActive();
    let envelope;
    try { envelope = JSON.parse(text); } catch { fail('TASK_BAD_RESPONSE', 502); }
    // 该平台失败时 HTTP 仍是 200，必须靠 res.code 判断。
    if (String(envelope?.res?.code) !== '200') {
      const desc = envelope?.res?.desc;
      const code = typeof desc === 'string' && desc ? desc.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).toUpperCase() : 'TASK_REJECTED';
      // 保留原清洗后的 code（兼容既有断言），同时把平台原始 desc 作为 detail 透传，
      // 避免纯中文提示被正则吞成空码后前端只显示空白。
      fail(code || 'TASK_REJECTED', 400, typeof desc === 'string' && desc ? desc : undefined);
    }
    return envelope.output ?? {};
  }

  // 任务列表。官方 cURL 无 query 参数；响应 output 为数组，字段映射来自官方前端：
  // task.id→taskId、task.link→taskUrl、task.pageList→pageList、time.dead→deadTime、time.take→takeTime。
  function normalizeListTask(raw) {
    const t = raw?.task ?? {};
    const tm = raw?.time ?? {};
    const id = t.id ?? raw?.taskId ?? null;
    const link = t.link ?? raw?.taskUrl ?? null;
    if (typeof id !== 'string' || !id || typeof link !== 'string' || !link) return null;
    const pageList = Array.isArray(t.pageList ?? raw?.pageList)
      ? (t.pageList ?? raw.pageList).filter((p) => Number.isInteger(p) && p >= 1 && p <= MAX_PAGE)
      : [];
    return {
      id, link,
      pageList: [...new Set(pageList)].sort((a, b) => a - b),
      dead: tm.dead ?? raw?.deadTime ?? null,
      take: tm.take ?? raw?.takeTime ?? null,
      begin: tm.begin ?? raw?.beginTime ?? null,
    };
  }

  function publicTasks() {
    return session.tasks.map(publicTask);
  }

  async function taskList() {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    // 与官方 cURL 的 header 一致（尤其 referer /task_list）。
    const out = await platformRequest(ENDPOINTS.list, {
      token: session.tk,
      headers: {
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
        referer: `${BASE}/task_list`,
        priority: 'u=1, i',
        'sec-ch-ua': '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Windows"',
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
      },
    });
    const raws = Array.isArray(out) ? out
      : Array.isArray(out?.dataList) ? out.dataList
        : Array.isArray(out?.items) ? out.items : [];
    session.tasks = raws.map(normalizeListTask).filter(Boolean);
    return {tasks: publicTasks(), total: session.tasks.length};
  }

  // 账户任务统计查询。平台统计口径：tc=总任务数，cc=已完成，cr=完成率（如 "75.00%"），un=账号名。
  // 注意：该接口有频率限制，短时间重复请求会返回 code=300 / "請不要頻繁請求"。
  let lastQueryAt = 0;
  const QUERY_MIN_INTERVAL_MS = 3000;
  // datetime-local 在秒为 00 时读回来是 YYYY-MM-DDTHH:mm（16 位），必须补成 19 位再发官方。
  function normalizeQueryTime(value) {
    let s = String(value ?? '').trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) s += ':00';
    return s;
  }
  async function taskQueryStats(st, et) {
    requireActive();
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    const user = session.user;
    st = normalizeQueryTime(st);
    et = normalizeQueryTime(et);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(st) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(et)) {
      fail('TASK_QUERY_INVALID_TIME', 400);
    }
    if (st > et) fail('TASK_QUERY_TIME_ORDER', 400);
    const now = Date.now();
    if (now - lastQueryAt < QUERY_MIN_INTERVAL_MS) fail('TASK_QUERY_TOO_FAST', 429);
    lastQueryAt = now;
    // 与官方 cURL 完全一致：URL 查询字符串，et 在前 st 在后，空格用 +，值不加引号。
    // 官方样例：?et=2026-12-09+23:59:59&st=2026-12-09+00:00:00
    const qs = 'et=' + et.replace(/ /g, '+') + '&st=' + st.replace(/ /g, '+');
    let response;
    try {
      response = await undiciFetch(BASE + ENDPOINTS.query + '?' + qs, {
        headers: {accept: 'application/json', authorization: `Bearer ${session.tk}`, referer: 'https://nlz.hauishbsjdc.com/me', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'},
        dispatcher: dispatcher(),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') fail('TASK_TIMEOUT', 504);
      fail('TASK_NETWORK', 502);
    }
    const text = await response.text();
    requireActive();
    let envelope;
    try { envelope = JSON.parse(text); } catch { fail('TASK_BAD_RESPONSE', 502); }
    const code = String(envelope?.res?.code);
    if (code !== '200') {
      const desc = envelope?.res?.desc;
      // 频率限制单独给明确错误码，前端可提示"稍后重试"
      if (code === '300' && typeof desc === 'string' && /频繁|frequent|fast/i.test(desc)) {
        fail('TASK_QUERY_TOO_FAST', 429, desc);
      }
      const c = typeof desc === 'string' && desc ? desc.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).toUpperCase() : 'TASK_REJECTED';
      fail(c || 'TASK_REJECTED', 400, typeof desc === 'string' && desc ? desc : undefined);
    }
    const out = envelope.output ?? {};
    const total = Math.max(0, Number(out.tc) || 0);
    const completed = Math.max(0, Number(out.cc) || 0);
    const rateStr = typeof out.cr === 'string' && out.cr ? out.cr : (total > 0 ? (completed / total * 100).toFixed(2) + '%' : '0.00%');
    return {
      user: out.un ?? user ?? null,
      total,
      completed,
      rate: rateStr,
      st, et,
    };
  }

  async function taskLogin(user, pwd) {
    const out = await platformRequest(ENDPOINTS.login, {method: 'POST', body: {user, pwd}});
    if (typeof out.tk !== 'string' || !out.tk) fail('TASK_NO_TOKEN', 502);
    session = {tk: out.tk, user, task: null, tasks: [], loggedAt: new Date().toISOString()};
    manualTaskOpen = false;
    lastQueryAt = 0;
    return {ok: true, user, ul: out.ul ?? null};
  }

  function taskLogout() {
    runnerStop = true;
    session = {tk: null, user: null, task: null, tasks: [], loggedAt: null, fetchCtx: null};
    manualTaskOpen = false;
    lastQueryAt = 0;
    return {ok: true};
  }

  async function taskTake({refreshList = true} = {}) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    const out = await platformRequest(ENDPOINTS.take, {token: session.tk});
    const raw = out.task;
    if (!raw || typeof raw.id !== 'string' || typeof raw.link !== 'string') fail('TASK_INVALID', 502);
    let link;
    try {
      link = new URL(raw.link);
      if (!['http:', 'https:'].includes(link.protocol)) fail('TASK_INVALID_LINK', 502);
    } catch { fail('TASK_INVALID_LINK', 502); }
    const pageList = Array.isArray(raw.pageList)
      ? [...new Set(raw.pageList.filter((p) => Number.isInteger(p) && p >= 1 && p <= MAX_PAGE))].sort((a, b) => a - b)
      : [];
    session.task = {
      id: raw.id,
      link: raw.link,
      pageList,
      dead: out.time?.dead ?? null,
      take: out.time?.take ?? null,
      begin: out.time?.begin ?? null,
    };
    session.fetchCtx = null;
    // V7：列表刷新改为可选。手动领取默认刷新并展示；自动循环传 refreshList:false 省掉一次往返。
    let listError = null;
    if (refreshList) {
      try {
        await taskList();
      } catch (e) {
        listError = e?.detail || e?.code || e?.message || String(e);
      }
    }
    const taken = publicTask(session.task);
    if (!session.tasks.some((x) => x.id === taken.taskId)) session.tasks.unshift({...session.task});
    return {task: taken, tasks: publicTasks(), total: session.tasks.length, listError};
  }

  function pageLink(page) {
    if (!session.task) fail('TASK_NO_TASK', 409);
    if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) fail('TASK_INVALID_PAGE');
    if (!session.task.pageList.includes(page)) fail('TASK_PAGE_NOT_IN_LIST');
    const url = new URL(session.task.link);
    // 页码映射为 identity：page 1→pagingIndex=1、2→2、3→3。
    url.searchParams.set('pagingIndex', String(page));
    return url.toString();
  }

  // 从任务 link 解析全部搜索参数（query / sort / 价格区间 / iq / eq / pagingIndex）。
  function taskLinkParams(page) {
    const url = pageLink(page);
    const p = new URL(url).searchParams;
    return {
      url,
      query: p.get('query') ?? '',
      sort: p.get('sort') ?? 'price_asc',
      minPrice: p.get('minPrice') ?? '',
      maxPrice: p.get('maxPrice') ?? '',
      pagingIndex: page,
      iq: p.getAll('iq'),
      eq: p.getAll('eq'),
    };
  }

  // 用模板 + 任务参数生成该页 data。返回 JSON 字符串（平台要求 data 为字符串）。
  // 占位符替换顺序：先替换短字段，最后替换 query，避免 query 内容里若含占位符文本被误替换。
  function buildDataFromTemplate(params) {
    let out = templateSkeleton();
    const sub = (token, value) => { out = out.split(token).join(JSON.stringify(value)); };
    sub(PH.sort, params.sort);
    sub(PH.page, params.pagingIndex);
    sub(PH.min, params.minPrice);
    sub(PH.max, params.maxPrice);
    sub(PH.iq, params.iq ?? []);
    sub(PH.eq, params.eq ?? []);
    sub(PH.query, params.query);
    return out;
  }

  async function taskFetchPage(page) {
    if (!session.task) fail('TASK_NO_TASK', 409);
    const params = taskLinkParams(page);
    if (!params.query) fail('TASK_NO_QUERY', 409);
    // 测试注入的抓取器优先；生产走内置模板 + 参数替换。
    const data = pageFetcher
      ? await pageFetcher({query: params.query, page, ctx: session.fetchCtx, params})
      : buildDataFromTemplate(params);
    try { JSON.parse(data); } catch { fail('TASK_FETCH_BAD_JSON', 502); }
    return {page, url: params.url, data};
  }

  async function taskSubmitPage(page, dataOverride) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    if (!session.task) fail('TASK_NO_TASK', 409);
    let data = dataOverride;
    if (data === undefined || data === null) {
      const fetched = await taskFetchPage(page);
      data = fetched.data;
    }
    // res.link 的 pagingIndex 必须跟随 page：page=1 用原始 link，page=2/3 把 link 的 pagingIndex 改成对应页。
    const payload = {
      res: {
        taskId: session.task.id,
        link: pageLink(page),
        page,
        source: 'api',
        data: typeof data === 'string' ? data : JSON.stringify(data),
      },
      tag: TAG,
    };
    requireActive();
    const key = submissionKey(payload.res.taskId);
    const ledger = getState().taskSubmissionLedger;
    const prior = ledger[key] ?? {pages: [], complete: false, pending: null};
    if (prior.complete) fail('TASK_ALREADY_SUBMITTED', 409);
    if (prior.pending != null) fail('TASK_SUBMISSION_UNCERTAIN', 409);
    if (prior.pages.includes(page)) fail('TASK_PAGE_ALREADY_SUBMITTED', 409);

    // 发出前落盘；超时、进程中断或未知回执都保留 pending，不能重发。
    const pending = ledger[key] = {...prior, pending: page};
    save();
    const out = await platformRequest(ENDPOINTS.submit, {method: 'POST', token: session.tk, body: payload});
    const desc = typeof out.desc === 'string' ? out.desc : '';
    const pageComplete = desc.includes('page complete');
    const taskComplete = desc.includes('task complete');
    if (!pageComplete && !taskComplete) fail('TASK_SUBMISSION_UNCERTAIN', 409);
    ledger[key] = {pages: [...prior.pages, page], complete: taskComplete, pending: null};
    try {
      save();
    } catch (error) {
      ledger[key] = pending;
      throw error;
    }
    return {
      page,
      result: out.result ?? null,
      desc,
      id: out.id ?? null,
      pageComplete,
      taskComplete,
    };
  }

  // 按任务列表逐项提交：每个任务从 page 1 开始，收到 task complete 才进入下一个任务。
  async function taskSubmitAll({shouldStop, onTaskComplete} = {}) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    const list = session.tasks.slice();
    if (!list.length) fail('TASK_LIST_EMPTY', 409);
    const previous = session.task;
    const results = [];
    try {
      for (const task of list) {
        if (typeof shouldStop === 'function' && shouldStop()) break;
        const base = {taskId: task?.id ?? null, pageList: task?.pageList?.slice() ?? [], pages: [], taskComplete: false};
        if (!task?.id || !task?.link || !base.pageList.length) {
          results.push({...base, error: 'TASK_INVALID'});
          continue;
        }
        const record = submissionRecord(task.id);
        if (record?.complete) {
          results.push({...base, skipped: true});
          continue;
        }
        session.task = task;
        session.fetchCtx = null;
        try {
          for (const page of base.pageList) {
            if (typeof shouldStop === 'function' && shouldStop()) break;
            if (record?.pages.includes(page)) continue;
            const r = await taskSubmitPage(page);
            base.pages.push(r);
            if (r.taskComplete) { base.taskComplete = true; break; }
            if (!r.pageComplete) break;
          }
        } catch (e) {
          base.error = e?.detail || e?.code || e?.message || String(e);
        }
        results.push(base);
        if (base.taskComplete) {
          if (typeof onTaskComplete === 'function') onTaskComplete(base, results);
        }
      }
    } finally {
      session.task = previous;
    }
    return {
      total: list.length,
      completed: results.filter((r) => r.taskComplete).length,
      results,
    };
  }

  // ---- 自动循环引擎 ----
  // 运行状态只保存在进程内存，服务重启即清空；不写盘、不进调用日志。
  let runner = {
    running: false,
    target: 0,        // 目标完成数，0 表示一直循环
    intervalMs: 0,    // 每个任务之间的等待间隔
    completed: 0,
    failed: 0,
    current: null,
    logs: [],
    startedAt: null,
    finishedAt: null,
  };
  let runnerStop = false;

  function runnerLog(msg, type = '') {
    runner.logs.unshift({time: new Date().toLocaleTimeString('zh-CN', {hour12: false}), msg, type});
    if (runner.logs.length > 300) runner.logs.pop();
  }

  function autoStatus() {
    return {
      running: runner.running,
      target: runner.target,
      intervalMs: runner.intervalMs,
      completed: runner.completed,
      failed: runner.failed,
      current: runner.current,
      startedAt: runner.startedAt,
      finishedAt: runner.finishedAt,
      logs: runner.logs.slice(),
    };
  }

  function waitAbortable(ms) {
    return new Promise((resolve) => {
      const start = Date.now();
      const step = () => {
        if (runnerStop || !runner.running || Date.now() - start >= ms) { resolve(); return; }
        setTimeout(step, Math.min(200, ms - (Date.now() - start)));
      };
      step();
    });
  }

  function autoStart({target = 0, intervalMs = 0} = {}) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    if (runner.running) fail('TASK_AUTO_RUNNING', 409);
    if (!Number.isInteger(target) || target < 0 || target > 100000) fail('TASK_AUTO_INVALID_TARGET');
    if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 600000) fail('TASK_AUTO_INVALID_INTERVAL');
    runner = {
      running: true, target, intervalMs, completed: 0, failed: 0,
      current: null, logs: [], startedAt: new Date().toISOString(), finishedAt: null,
    };
    runnerStop = false;
    runnerLog('自动循环已启动' + (target > 0 ? '，目标 ' + target + ' 个任务' : '，持续循环直到手动停止'));
    void autoLoop();
    return autoStatus();
  }

  function autoStop() {
    if (!runner.running) return autoStatus();
    runnerStop = true;
    runnerLog('收到停止指令，当前任务结束后退出', 'warn');
    return autoStatus();
  }

  async function autoLoop() {
    try {
      // V7：启动时加载一次列表供首轮提交；之后仅在列表无待办时才刷新，省掉每轮一次往返。
      if (!session.tasks.length) {
        try { await taskList(); runnerLog('任务列表已加载 ' + session.tasks.length + ' 个'); }
        catch (e) { runnerLog('任务列表加载失败：' + (e?.code || e?.message || String(e)), 'err'); }
      }
      while (!runnerStop && runner.running) {
        if (runner.target > 0 && runner.completed >= runner.target) break;
        try {
          // 列表里还有未完成任务就直接提交，不再重复拉取；耗尽时才刷新。
          const pending = session.tasks.some((t) => {
            const record = submissionRecord(t.id);
            return !record?.complete && record?.pending == null;
          });
          if (!pending) {
            try { await taskList(); }
            catch (e) { runnerLog('任务列表刷新失败：' + (e?.code || e?.message || String(e)), 'err'); }
          }
          if (runnerStop) break;
          const taken = await taskTake({refreshList: false});
          runnerLog('领取任务 ' + taken.task.taskId + '，待提交 ' + taken.total + ' 个');
          const all = await taskSubmitAll({
            shouldStop: () => runnerStop || !runner.running || (runner.target > 0 && runner.completed >= runner.target),
            onTaskComplete: (r) => {
              runner.completed++;
              runnerLog('任务 ' + r.taskId + ' 完成，累计 ' + runner.completed + ' 个', 'ok');
            },
          });
          for (const r of all.results) {
            if (r.skipped) continue; // 已完成跳过项不计入失败，也不刷屏
            runner.current = {taskId: r.taskId, pages: r.pageList.slice(), remainingSeconds: null};
            if (r.error) runnerLog('任务 ' + r.taskId + ' 异常：' + r.error, 'err');
            for (const p of r.pages) {
              runnerLog('任务 ' + r.taskId + ' 第 ' + p.page + ' 页：' + (p.desc || p.result || 'OK') + (p.taskComplete ? '（task complete）' : ''), p.taskComplete ? 'ok' : '');
            }
            if (!r.taskComplete && !runnerStop && runner.running) {
              runner.failed++;
              runnerLog('任务 ' + r.taskId + ' 未完成', 'err');
            }
            if (runnerStop || !runner.running) break;
          }
        } catch (e) {
          const msg = e?.code || e?.message || String(e);
          if (runnerStop) runnerLog('任务中断：' + msg, 'warn');
          else { runner.failed++; runnerLog('任务异常：' + msg, 'err'); }
        } finally {
          runner.current = null;
        }
        if (!runnerStop && runner.running && runner.intervalMs > 0) {
          runnerLog('等待 ' + (runner.intervalMs / 1000) + ' 秒后领取下一个任务');
          await waitAbortable(runner.intervalMs);
        }
      }
    } finally {
      runner.running = false;
      runner.finishedAt = new Date().toISOString();
      runnerLog(runnerStop ? '自动循环已停止' : '自动循环结束（已达成目标）', runnerStop ? 'warn' : 'ok');
    }
  }

  function manual(fn) {
    return async (...args) => {
      requireActive();
      if (runner.running) fail('TASK_AUTO_RUNNING', 409);
      if (busy) fail('TASK_MANUAL_BUSY', 409);
      busy = true;
      try {
        const result = await fn(...args);
        requireActive();
        return result;
      } finally {
        busy = false;
      }
    };
  }

  function requireNoManualTask() {
    if (manualTaskPending()) fail('TASK_MANUAL_TASK_ACTIVE', 409);
  }

  if (unwrapped) return {taskStatus, publicTasks, taskList, taskQueryStats, taskLogin, taskLogout, taskTake, pageLink, taskFetchPage, taskSubmitPage, taskSubmitAll, autoStatus, autoStart, autoStop};
  return {
    taskStatus, publicTasks, pageLink, taskQueryStats, autoStatus, autoStop,
    taskLogin: manual((...args) => { requireNoManualTask(); return taskLogin(...args); }),
    taskLogout: manual(taskLogout),
    taskList: manual(taskList),
    taskTake: manual(async () => {
      requireNoManualTask();
      const result = await taskTake();
      manualTaskOpen = true;
      return result;
    }),
    taskFetchPage: manual(taskFetchPage),
    taskSubmitPage: manual(async (...args) => {
      const result = await taskSubmitPage(...args);
      if (result.taskComplete) manualTaskOpen = false;
      return result;
    }),
    taskSubmitAll: manual(() => taskSubmitAll({shouldStop: () => disposed})),
    autoStart(options) {
      requireActive();
      if (busy) fail('TASK_MANUAL_BUSY', 409);
      requireNoManualTask();
      return autoStart(options);
    },
    dispose() {
      disposed = true;
      taskLogout();
    },
  };
}

export const {taskStatus, publicTasks, taskList, taskQueryStats, taskLogin, taskLogout, taskTake, pageLink, taskFetchPage, taskSubmitPage, taskSubmitAll, autoStatus, autoStart, autoStop} = createTaskPlatform({unwrapped: true});
