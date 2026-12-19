import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {fetch as undiciFetch, Agent, ProxyAgent} from 'undici';
import {getState, save} from './store.mjs';
import {PublicError, digest} from './security.mjs';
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

let pageFetcher = null;
export function __setPageFetcher(fn) { pageFetcher = fn; }

export function createTaskPlatform({primary = false} = {}) {
  let disposed = false;
  let busy = false;
  let manualTaskOpen = false;

  function requireActive() {
    if (disposed) fail('UNAUTHORIZED', 401);
  }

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

  // 登录态只保存在进程内存中，不写盘：tk 与账号密码都不持久化。
  let session = {tk: null, user: null, task: null, tasks: [], loggedAt: null, fetchCtx: null};
  // V7：本会话已 task complete 的任务 ID，避免同一任务被重复提交。登录/退出时清空。
  let completedTaskIds = new Set();

  function fail(code, status = 400, detail) {
    throw new PublicError(status, code, detail);
  }

  function deadlineOf(task) {
    const ms = typeof task.dead === 'string' ? Date.parse(task.dead.replace(' ', 'T')) : NaN;
    return Number.isFinite(ms) ? ms : Infinity;
  }

  function publicTask(task) {
    if (!task) return null;
    const deadlineMs = deadlineOf(task);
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

  // 连接池复用：同一代理配置下只创建一对 Agent，避免每个请求都重新 TCP+TLS 握手。
  // V11.15：通用池（登录/列表/领取/查询）与提交池分离。提交每页要上传约 390KB，
  // 与轻量 GET 共用一个 Agent 时大 body 会占住连接队列，把领取一起拖慢。
  // 代理设置变化时才重建（先关旧池，避免泄漏）。
  let dispatcherCache = null; // {proxy, agent, submitAgent}
  function makeAgents(proxy) {
    if (!proxy) {
      const opts = {connect: {rejectUnauthorized: true}};
      return {agent: new Agent(opts), submitAgent: new Agent(opts)};
    }
    let parsed;
    try { parsed = new URL(proxy); } catch { fail('TASK_INVALID_PROXY'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      fail('TASK_INVALID_PROXY');
    }
    const opts = {uri: proxy, requestTls: {rejectUnauthorized: true}, proxyTls: {rejectUnauthorized: true}};
    return {agent: new ProxyAgent(opts), submitAgent: new ProxyAgent(opts)};
  }
  function dispatcher() {
    const proxy = (getState().settings.proxy || '').trim();
    if (dispatcherCache && dispatcherCache.proxy === proxy) return dispatcherCache.agent;
    const {agent, submitAgent} = makeAgents(proxy);
    if (dispatcherCache) {
      try { void dispatcherCache.agent.close(); } catch {}
      try { void dispatcherCache.submitAgent.close(); } catch {}
    }
    dispatcherCache = {proxy, agent, submitAgent};
    return agent;
  }
  function submitDispatcher() {
    dispatcher();
    return dispatcherCache.submitAgent;
  }

  async function platformRequest(path, {method = 'GET', token, body, headers: extraHeaders, timeout = 20000, pool = 'default'} = {}) {
    requireActive();
    const headers = {accept: 'application/json', ...(extraHeaders || {})};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    let text;
    try {
      const response = await undiciFetch(BASE + path, {
        method,
        redirect: path === ENDPOINTS.submit ? 'error' : 'follow',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        dispatcher: pool === 'submit' ? submitDispatcher() : dispatcher(),
        signal: AbortSignal.timeout(timeout),
      });
      text = await response.text();
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') fail('TASK_TIMEOUT', 504);
      fail('TASK_NETWORK', 502);
    }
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

  async function readTaskRows(timeoutMs = 20000) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    // 与官方 cURL 的 header 一致（尤其 referer /task_list）。
    const out = await platformRequest(ENDPOINTS.list, {
      timeout: timeoutMs,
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
        : Array.isArray(out?.items) ? out.items : null;
    if (!raws) fail('TASK_BAD_RESPONSE', 502);
    return raws;
  }

  async function taskList() {
    const raws = await readTaskRows();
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
  async function taskQueryStats(st, et, strict = false) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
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
        signal: AbortSignal.timeout(strict ? 4000 : 20000),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') fail('TASK_TIMEOUT', 504);
      fail('TASK_NETWORK', 502);
    }
    const text = await response.text();
    let envelope;
    try { envelope = JSON.parse(text); } catch { fail('TASK_BAD_RESPONSE', 502); }
    const code = String(envelope?.res?.code);
    if (code !== '200') {
      const desc = envelope?.res?.desc;
      // 频率限制单独给明确错误码，前端可提示"稍后重试"
      if (code === '300' && typeof desc === 'string' && /[频頻]繁|frequent|fast/i.test(desc)) {
        fail('TASK_QUERY_TOO_FAST', 429, desc);
      }
      const c = typeof desc === 'string' && desc ? desc.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).toUpperCase() : 'TASK_REJECTED';
      fail(c || 'TASK_REJECTED', 400, typeof desc === 'string' && desc ? desc : undefined);
    }
    const out = envelope.output ?? {};
    if (strict) {
      const count = v => (typeof v === 'number' || typeof v === 'string') && /^\d+$/.test(String(v)) && Number.isSafeInteger(Number(v));
      if (!out.un || out.un !== session.user || !count(out.tc) || !count(out.cc) || Number(out.cc) > Number(out.tc)) fail('TASK_STATS_UNVERIFIED', 502);
    }
    const total = Math.max(0, Number(out.tc) || 0);
    const completed = Math.max(0, Number(out.cc) || 0);
    const rateStr = typeof out.cr === 'string' && out.cr ? out.cr : (total > 0 ? (completed / total * 100).toFixed(2) + '%' : '0.00%');
    return {
      user: out.un ?? session.user ?? null,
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
    completedTaskIds = new Set();
    return {ok: true, user, ul: out.ul ?? null};
  }

  function taskLogout() {
    runnerStop = true;
    rushStopRequested = true;
    drainAbort = true;
    rushNotify();
    session = {tk: null, user: null, task: null, tasks: [], loggedAt: null, fetchCtx: null};
    manualTaskOpen = false;
    lastQueryAt = 0;
    completedTaskIds = new Set();
    return {ok: true};
  }

  async function taskTake({refreshList = true} = {}) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    const out = await platformRequest(ENDPOINTS.take, {token: session.tk});
    const raw = out.task;
    if (!raw) fail('TASK_INVALID', 502);
    if (typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.link !== 'string') fail('TASK_BAD_RESPONSE', 502);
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

  // task 可显式传入（狂抢模式下领取与提交并行，不能依赖全局 session.task）。
  function pageLink(page, task = session.task) {
    if (!task) fail('TASK_NO_TASK', 409);
    if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) fail('TASK_INVALID_PAGE');
    if (!task.pageList.includes(page)) fail('TASK_PAGE_NOT_IN_LIST');
    const url = new URL(task.link);
    // 页码映射为 identity：page 1→pagingIndex=1、2→2、3→3。
    url.searchParams.set('pagingIndex', String(page));
    return url.toString();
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

  // 从任务 link 解析全部搜索参数（query / sort / 价格区间 / iq / eq / pagingIndex）。
  function taskLinkParams(page, task = session.task) {
    const url = pageLink(page, task);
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

  // V11.15：一次扫描替换全部占位符（原来 7 次全量 split/join，每次都要遍历约 390KB）。
  // 用 replace 回调也天然避免了替换值里再出现占位符文本被二次替换的问题。
  const TPL_TOKEN_RE = /"@@NAVER_TPL_(QUERY|SORT|PAGE|MIN|MAX|IQ|EQ)@@"/g;
  // 用模板 + 任务参数生成该页 data。返回 JSON 字符串（平台要求 data 为字符串）。
  function buildDataFromTemplate(params) {
    const values = {
      QUERY: params.query,
      SORT: params.sort,
      PAGE: params.pagingIndex,
      MIN: params.minPrice,
      MAX: params.maxPrice,
      IQ: params.iq ?? [],
      EQ: params.eq ?? [],
    };
    return templateSkeleton().replace(TPL_TOKEN_RE, (_m, key) => JSON.stringify(values[key]));
  }

  async function taskFetchPage(page, task = session.task) {
    if (!task) fail('TASK_NO_TASK', 409);
    const params = taskLinkParams(page, task);
    if (!params.query) fail('TASK_NO_QUERY', 409);
    // 测试注入的抓取器优先，其返回值仍需校验 JSON 合法性。
    if (pageFetcher) {
      const data = await pageFetcher({query: params.query, page, ctx: session.fetchCtx, params});
      try { JSON.parse(data); } catch { fail('TASK_FETCH_BAD_JSON', 502); }
      return {page, url: params.url, data};
    }
    // V11.15：内置模板骨架是本地常量、已在 templateSkeleton() 中序列化过，
    // 每页再 JSON.parse 一遍纯属浪费（约 1.8ms 同步阻塞）。
    return {page, url: params.url, data: buildDataFromTemplate(params)};
  }

  // ===== 提交链路观测（V11.15）=====
  // 提交慢时区分三段：本地构造（模板替换）、上传字节数、官方接口往返耗时。
  const SUBMIT_TIMEOUT_MS = 8000; // V11.16：官方排队时 12s 会白占提交名额 12 秒，缩到 8s 快速失败并重试
  let submitMetrics = {
    count: 0, bytes: 0, buildMs: 0, requestMs: 0,
    lastRequestMs: 0, maxRequestMs: 0, timeouts: 0, failures: 0,
    retried: 0, discarded: 0,
  };
  function taskSubmitStats() {
    const m = submitMetrics;
    return {
      ...m,
      avgRequestMs: m.count ? m.requestMs / m.count : 0,
      avgBuildMs: m.count ? m.buildMs / m.count : 0,
      avgBytes: m.count ? m.bytes / m.count : 0,
      timeoutMs: SUBMIT_TIMEOUT_MS,
    };
  }
  function recordSubmit(buildMs, bytes, requestMs, err) {
    const m = submitMetrics;
    m.count++;
    m.buildMs += buildMs;
    m.bytes += bytes;
    m.requestMs += requestMs;
    m.lastRequestMs = requestMs;
    m.maxRequestMs = Math.max(m.maxRequestMs, requestMs);
    if (err) {
      m.failures++;
      if (err?.code === 'TASK_TIMEOUT') m.timeouts++;
    }
  }

  async function taskSubmitPage(page, dataOverride, task = session.task) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    if (!task) fail('TASK_NO_TASK', 409);
    const deadline = deadlineOf(task);
    if (deadline <= Date.now()) fail('TASK_DEADLINE_EXPIRED', 409);
    const buildStart = performance.now();
    let data = dataOverride;
    if (data === undefined || data === null) {
      const fetched = await taskFetchPage(page, task);
      data = fetched.data;
    }
    // res.link 的 pagingIndex 必须跟随 page：page=1 用原始 link，page=2/3 把 link 的 pagingIndex 改成对应页。
    const payload = {
      res: {
        taskId: task.id,
        link: pageLink(page, task),
        page,
        source: 'api',
        data: typeof data === 'string' ? data : JSON.stringify(data),
      },
      tag: TAG,
    };
    requireActive();
    const key = submissionKey(task.id);
    const ledger = getState().taskSubmissionLedger;
    const prior = ledger[key] ?? {pages: [], complete: false, pending: null};
    if (prior.complete) fail('TASK_ALREADY_SUBMITTED', 409);
    if (prior.pending != null) fail('TASK_SUBMISSION_UNCERTAIN', 409);
    if (prior.pages.includes(page)) fail('TASK_PAGE_ALREADY_SUBMITTED', 409);
    // 手动和普通自动模式保持 ww 的持久化防重；狂抢及收尾由独立并发队列调度。
    const guarded = !rush.running && !drainState.active;
    if (guarded) {
      ledger[key] = {...prior, pending: page};
      save();
    }
    const bytes = Buffer.byteLength(payload.res.data);
    const buildMs = performance.now() - buildStart;
    const reqStart = performance.now();
    let out;
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) fail('TASK_DEADLINE_EXPIRED', 409);
      out = await platformRequest(ENDPOINTS.submit, {
        method: 'POST', token: session.tk, body: payload,
        pool: 'submit', timeout: Math.min(SUBMIT_TIMEOUT_MS, remaining),
      });
    } catch (e) {
      recordSubmit(buildMs, bytes, performance.now() - reqStart, e);
      throw e;
    }
    recordSubmit(buildMs, bytes, performance.now() - reqStart, null);
    if (Date.now() >= deadline) fail('TASK_DEADLINE_EXPIRED', 409);
    const desc = typeof out.desc === 'string' ? out.desc : '';
    if (guarded) {
      const complete = desc.includes('task complete');
      if (!complete && !desc.includes('page complete')) fail('TASK_SUBMISSION_UNCERTAIN', 409);
      const pending = ledger[key];
      ledger[key] = {pages: [...prior.pages, page], complete, pending: null};
      try { save(); } catch (error) { ledger[key] = pending; throw error; }
    }
    return {
      page,
      result: out.result ?? null,
      desc,
      id: out.id ?? null,
      pageComplete: desc.includes('page complete'),
      taskComplete: desc.includes('task complete'),
    };
  }

  // 按任务列表逐项提交：每个任务从 page 1 开始，收到 task complete 才进入下一个任务。
  async function taskSubmitAll({shouldStop, onTaskComplete} = {}) {
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    const list = session.tasks.slice();
    if (!list.length) fail('TASK_LIST_EMPTY', 409);
    // 不再临时改写全局 session.task：狂抢模式下领取循环与提交循环并行，改写会串任务。
    const results = [];
    for (const task of list) {
      if (typeof shouldStop === 'function' && shouldStop()) break;
      const base = {taskId: task?.id ?? null, pageList: task?.pageList?.slice() ?? [], pages: [], taskComplete: false};
      if (!task?.id || !task?.link || !base.pageList.length) {
        results.push({...base, error: 'TASK_INVALID'});
        continue;
      }
      // V7：本会话已 task complete 的任务直接跳过，避免重复提交浪费请求。
      const record = submissionRecord(task.id);
      if (record?.complete || completedTaskIds.has(task.id)) {
        results.push({...base, skipped: true});
        continue;
      }
      try {
        for (const page of base.pageList) {
          if (record?.pages.includes(page)) continue;
          if (typeof shouldStop === 'function' && shouldStop()) break;
          const r = await taskSubmitPage(page, undefined, task);
          base.pages.push(r);
          if (r.taskComplete) { base.taskComplete = true; break; }
          if (!r.pageComplete) break;
        }
      } catch (e) {
        base.error = e?.detail || e?.code || e?.message || String(e);
      }
      results.push(base);
      if (base.taskComplete) {
        completedTaskIds.add(task.id);
        if (typeof onTaskComplete === 'function') onTaskComplete(base, results);
      }
    }
    return {
      total: list.length,
      completed: results.filter((r) => r.taskComplete).length,
      results,
    };
  }

  // ===== 停止收尾 drain 引擎（V11.11）=====
  // 收到停止指令后：不再领取新任务，把任务表里已领取的任务按「领取时间早优先」逐个提交；
  // 单个任务最多连续重试 3 次，仍失败就转去提交下一个任务；一轮跑完若还有失败任务且
  // 「轮循重试」开启，则回来开始下一轮轮循。只有官方任务表清零（0 个未提交）才允许整体停止。
  const DRAIN_MAX_ATTEMPTS = 3;
  const DRAIN_MAX_ROUNDS = 200;   // 轮循保护，避免极端情况下无限循环
  const DRAIN_ROUND_GAP_MS = 400; // 每轮轮循之间的短暂间隔，避免高频打接口
  let drainRoundRobin = true;
  let drainAbort = false;
  let drainDone = null;           // 当前 drain 循环的完成句柄，供引擎主循环等待
  let drainReady = null;          // 收尾前需要等待的在途提交（停止时已在提交的任务先跑完，避免重复提交）
  let drainState = {
    active: false, engine: '', remaining: 0, round: 0, attempts: 0,
    completed: 0, failed: 0, roundRobinRetry: true,
    startedAt: null, finishedAt: null, logs: [],
  };

  function drainStatus() {
    return {...drainState, roundRobinRetry: drainRoundRobin, logs: drainState.logs.slice()};
  }
  function setDrainRoundRobin(value) {
    drainRoundRobin = Boolean(value);
    drainState.roundRobinRetry = drainRoundRobin;
    if (drainState.active) {
      drainNote(drainRoundRobin
        ? '已开启轮循重试：失败任务会在没有其它任务后回来继续提交'
        : '已取消轮循重试：本轮结束后放弃剩余失败任务并结束停止', 'warn');
    }
    return drainStatus();
  }
  function drainNote(msg, type = '') {
    drainState.logs.unshift({time: new Date().toLocaleTimeString('zh-CN', {hour12: false}), msg, type});
    if (drainState.logs.length > 120) drainState.logs.pop();
    if (drainState.engine === 'rush') rushLog(msg, type); else runnerLog(msg, type);
  }
  // 按领取时间从早到晚排序：优先用官方 take 时间，缺失时按 session.tasks 的 unshift 顺序倒推。
  function drainOrder(all) {
    const idx = new Map(all.map((t, i) => [t.id, i]));
    return (a, b) => {
      if (deadlineOf(a) !== deadlineOf(b)) return deadlineOf(a) - deadlineOf(b);
      const ta = a.take || '', tb = b.take || '';
      if (ta && tb && ta !== tb) return ta < tb ? -1 : 1;
      return (idx.get(b.id) ?? 0) - (idx.get(a.id) ?? 0); // 后插入的 index 大 = 更早领取
    };
  }
  // 一次尝试：逐页提交，收到 task complete 视为成功；某页未 page complete 视为本次失败（下次从第一页重来）。
  async function drainSubmitTask(task) {
    for (const page of (task.pageList || [])) {
      if (submissionRecord(task.id)?.pages.includes(page)) continue;
      const r = await taskSubmitPage(page, undefined, task);
      if (r.taskComplete) return true;
      if (!r.pageComplete) return false;
    }
    return false;
  }
  function drainPendingList() {
    return session.tasks.filter(t => !completedTaskIds.has(t.id) && !submissionRecord(t.id)?.complete);
  }
  function startDrain(engine, ready) {
    if (drainState.active) return drainDone;
    drainReady = typeof ready === 'function' ? ready() : (ready || null);
    drainAbort = false;
    drainState = {
      active: true, engine, remaining: drainPendingList().length, round: 0, attempts: 0,
      completed: 0, failed: 0, roundRobinRetry: drainRoundRobin,
      startedAt: new Date().toISOString(), finishedAt: null, logs: [],
    };
    drainDone = drainPendingTasks().finally(() => {
      drainState.active = false;
      drainState.finishedAt = new Date().toISOString();
      drainDone = null;
    });
    return drainDone;
  }
  async function drainPendingTasks() {
    try {
      // 停止瞬间已在提交的任务先跑完，再以官方任务表为准收尾，避免与引擎重复提交同一任务。
      if (drainReady) {
        try { await drainReady; } catch {}
        drainReady = null;
      }
      let round = 0;
      while (!drainAbort && session.tk && round < DRAIN_MAX_ROUNDS) {
        round++;
        drainState.round = round;
        // 以官方任务表为准：停止后不再领取，只把表里剩余的任务提交完。
        try { await taskList(); }
        catch (e) { drainNote('任务表刷新失败：' + (e?.code || e?.message || String(e)), 'err'); }
        const all = session.tasks.slice();
        const ordered = drainPendingList().sort(drainOrder(all));
        drainState.remaining = ordered.length;
        if (!ordered.length) { drainNote('任务表已清零（0 个未提交任务），停止完成', 'ok'); break; }
        drainNote(`停止收尾第 ${round} 轮：任务表还有 ${ordered.length} 个未提交任务，按截止时间优先提交`, 'warn');
        for (const t of ordered) {
          if (drainAbort || !session.tk) break;
          let ok = false;
          for (let attempt = 1; attempt <= DRAIN_MAX_ATTEMPTS; attempt++) {
            if (drainAbort || !session.tk) break;
            if (deadlineOf(t) <= Date.now()) break;
            drainState.attempts++;
            try { ok = await drainSubmitTask(t); }
            catch (e) { drainNote(`任务 ${t.id} 第 ${attempt}/${DRAIN_MAX_ATTEMPTS} 次提交异常：${e?.detail || e?.code || e?.message || String(e)}`, 'err'); }
            if (ok) break;
            drainNote(`任务 ${t.id} 第 ${attempt}/${DRAIN_MAX_ATTEMPTS} 次提交未完成`, 'err');
          }
          if (ok) {
            completedTaskIds.add(t.id);
            drainState.completed++;
            drainNote(`任务 ${t.id} 提交完成（收尾累计 ${drainState.completed} 个）`, 'ok');
          } else {
            drainState.failed++;
            drainNote(`任务 ${t.id} 连续 ${DRAIN_MAX_ATTEMPTS} 次提交失败，转去提交下一个任务`, 'err');
          }
          drainState.remaining = Math.max(0, drainState.remaining - 1);
        }
        if (drainAbort) break;
        // 一轮结束重新拉表确认：任务表为 0 才能整体停止。
        try { await taskList(); } catch {}
        const left = drainPendingList();
        drainState.remaining = left.length;
        if (!left.length) { drainNote('任务表已清零（0 个未提交任务），停止完成', 'ok'); break; }
        if (left.every(t => deadlineOf(t) <= Date.now())) {
          drainNote('剩余任务均已截止，请核对平台记录', 'warn');
          break;
        }
        if (!drainRoundRobin) {
          drainNote(`已取消轮循重试，放弃剩余 ${left.length} 个未提交任务并结束停止`, 'warn');
          break;
        }
        drainNote(`本轮结束，任务表仍有 ${left.length} 个未提交任务，开始第 ${round + 1} 轮轮循重试`, 'warn');
        await new Promise((r) => setTimeout(r, DRAIN_ROUND_GAP_MS));
      }
    } catch (e) {
      drainNote('停止收尾异常：' + (e?.message || String(e)), 'err');
    } finally {
      drainNote(`停止收尾结束（共 ${drainState.round} 轮轮循，成功 ${drainState.completed} 个，失败尝试 ${drainState.failed} 次）`, '');
    }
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
      drain: drainStatus(),
      submit: taskSubmitStats(),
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
    if (busy) fail('TASK_MANUAL_BUSY', 409);
    requireNoManualTask();
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    if (runner.running) fail('TASK_AUTO_RUNNING', 409);
    if (rush.running) fail('TASK_RUSH_RUNNING', 409);
    if (!Number.isInteger(target) || target < 0 || target > 100000) fail('TASK_AUTO_INVALID_TARGET');
    if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 600000) fail('TASK_AUTO_INVALID_INTERVAL');
    runner = {
      running: true, target, intervalMs, completed: 0, failed: 0,
      current: null, logs: [], startedAt: new Date().toISOString(), finishedAt: null,
    };
    runnerStop = false;
    drainAbort = true; // 新一轮自动循环开始，终止可能残留的停止收尾
    runnerLog('自动循环已启动' + (target > 0 ? '，目标 ' + target + ' 个任务' : '，持续循环直到手动停止'));
    void autoLoop();
    return autoStatus();
  }

  // V11.11：停止指令同时开启「停止收尾 drain」——不再领取，任务表清零才真正停止。
  function autoStop({roundRobinRetry} = {}) {
    if (roundRobinRetry !== undefined) setDrainRoundRobin(roundRobinRetry);
    if (!runner.running) {
      // 引擎已停但任务表还有已领取任务：也要提示并收尾提交完。
      if (session.tk && !rush.running && drainPendingList().length) startDrain('auto');
      return autoStatus();
    }
    runnerStop = true;
    // V11.11：停止指令只阻止「继续领取」；剩余任务交给「停止收尾 drain」按截止时间优先提交，
    // 单任务重试 3 次、轮循重试，直到官方任务表清零才真正停止。
    runnerLog('收到停止指令：不再领取新任务，剩余任务按截止时间优先收尾提交', 'warn');
    if (primary) startDrain('auto');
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
        if (runnerStop) break; // 停止后剩余任务统一交给 drain
        try {
          // 列表里还有未完成任务就直接提交，不再重复拉取；耗尽时才刷新。
          const pending = session.tasks.filter((t) => !completedTaskIds.has(t.id));
          if (!pending.length) {
            try { await taskList(); }
            catch (e) { runnerLog('任务列表刷新失败：' + (e?.code || e?.message || String(e)), 'err'); }
          }
          const taken = await taskTake({refreshList: false});
          runnerLog('领取任务 ' + taken.task.taskId + '，待提交 ' + taken.total + ' 个');
          const all = await taskSubmitAll({
            // V11.11：停止后当前批次立即收手，剩余任务交给 drain 按早优先 + 重试规则收尾。
            shouldStop: () => runnerStop || (runner.target > 0 && runner.completed >= runner.target),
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
      // V11.11：停止后必须等收尾 drain 把任务表清零，才允许整体停止。
      if (runnerStop && drainDone) await drainDone;
      runner.running = false;
      runner.finishedAt = new Date().toISOString();
      runnerLog(runnerStop ? '自动循环已停止' : '自动循环结束（已达成目标）', runnerStop ? 'warn' : 'ok');
    }
  }

  // ===== 狂抢任务引擎（领取与提交并行；提交按"先领取先提交"FIFO，并可并发提交）=====
  // 领取循环全速持续抢单：只要「已领取未完成 + 正在领取」没占满 maxPending，takeConcurrency 个线程
  // 就一直循环请求，抢到任务立刻入队并马上派发提交；提交侧是独立并发池，两边同时运行（流水线）。
  // V11.8：领取侧改为可配置线程数的 worker 池（takeConcurrency），并用 rushTakeReserved
  // 预约在途名额，保证多线程同时抢任务也不会突破 maxPending 上限。
  // V11.17：区分「已领取未完成」（pending）与「正在领取预约」（taking），两者共享 maxPending。
  // V11.19：去掉 V11.17 的「预约只能占一半名额」闸门与领取失败的指数退避——领取接口全速循环请求，
  // 唯一刹车是用户在途上限；上限达满即暂停，任一提交完成释放名额立即补位，继续下一轮抢单。
  // 状态只在进程内存，服务重启即清空。
  const RUSH_DEFAULT_MAX_PENDING = 10;
  const RUSH_DEFAULT_TAKE_CONCURRENCY = 1;
  let rush = {
    running: false,
    target: 0,          // 目标完成数，0 表示一直运行
    intervalMs: 0,      // 每次抢任务之间的间隔
    maxPending: RUSH_DEFAULT_MAX_PENDING,
    takeConcurrency: RUSH_DEFAULT_TAKE_CONCURRENCY, // 同时抢任务的领取线程数
    submitConcurrency: RUSH_DEFAULT_MAX_PENDING, // 同时提交的任务数（可与在途上限独立配置）
    pageParallel: true, // 同一任务的多个页面并发提交（加速）
    completed: 0,
    failed: 0,
    taken: 0,
    pending: 0,
    submitting: [],
    queue: [],          // 提交队列（FIFO，仅展示前若干个）
    waiting: false,
    current: null,
    logs: [],
    startedAt: null,
    finishedAt: null,
  };
  // V11.16：提交失败不再永久放弃，改为有界重试回队头（老任务优先于新抢的），
  // 避免官方偶发超时后任务永远挂在任务表里、越堆越多。
  const RUSH_TIMEOUT_LIMIT = 3;
  const RUSH_MAX_SUBMIT_RETRIES = 3;
  const RUSH_RETRY_GAP_MS = 300;
  // V11.19：领取失败不再指数退避（空任务/瞬时错误立刻重发下一次），仅当一轮请求快到没有产生
  // 自然节流时补足到这个最小间隔，防止纯 CPU 空转把事件循环打满。
  const RUSH_TAKE_MIN_LOOP_MS = 40;
  let rushStopRequested = false;
  let rushTakeDone = false;
  let rushTaking;
  let rushDiscarded = new Set(); // 待核对，仍占领取名额
  let rushRetry = new Map();     // taskId -> 已重试次数
  let rushRetryTimers = new Set(); // 待回队的重试定时器，停止时统一取消
  let rushRetryPending = 0;      // 已领取、正等待退避回队的重试任务数（仍占在途名额）
  let rushTakeCalls = 0;         // 狂抢启动以来发出的领取请求总数（观测"全速循环"是否真的在跑）
  let rushTakeFails = 0;         // 其中失败（空任务 / 官方异常）的次数
  let rushQueue = [];             // FIFO：按领取先后排队的待提交任务对象
  let rushActive = new Map();     // taskId -> Promise，正在提交的任务
  let rushTakeReserved = 0;       // 正在飞行的领取请求数（尚未返回，预约名额，不算"已领取"）
  let rushWaiters = new Set();    // 事件唤醒：新任务入队 / 提交完成 / 停止时立即唤醒所有等待中的循环

  function rushLog(msg, type = '') {
    rush.logs.unshift({time: new Date().toLocaleTimeString('zh-CN', {hour12: false}), msg, type});
    if (rush.logs.length > 300) rush.logs.pop();
  }

  // 抢到新任务、任务提交完成、收到停止指令时唤醒两侧循环，把调度延迟从 100ms 轮询降到 0。
  function rushNotify() {
    if (!rushWaiters.size) return;
    const ws = [...rushWaiters];
    rushWaiters.clear();
    for (const w of ws) w();
  }

  // 可被立即唤醒的等待；带兜底超时，防止极端情况永久挂起。
  function rushWaitEvent(ms = 250) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); rushWaiters.delete(finish); resolve(); } };
      const timer = setTimeout(finish, ms);
      rushWaiters.add(finish);
    });
  }

  // V11.14：领取预约名额统一用非负递减，停止时清零后飞行中的 worker 才不会把它减成 -1。
  function rushReleaseReserved() {
    rushTakeReserved = Math.max(0, rushTakeReserved - 1);
  }

  // V11.17：在途任务只统计"已经领取到、尚未提交完成"的任务（排队 + 正在提交 + 等待回队重试）。
  // 尚未返回的领取请求由 taking 单独表示，不算已领取；两者共享 maxPending 名额池：
  // pending + taking <= maxPending，达到上限即暂停领取，等待并行提交消耗掉再继续。
  function rushPendingCount() {
    return Math.max(0, rushQueue.length + rushActive.size + rushRetryPending);
  }

  // V11.19：领取请求同时在飞的上限 = 剩余名额内可同时启动的线程数（不再对领取设任何额外节流）。
  // 约束只剩 pending + taking <= maxPending：抢到即提交，提交释放名额后立刻继续抢。
  function rushTakeLimit() {
    return Math.max(1, Math.min(rush.takeConcurrency, rush.maxPending));
  }

  function rushShouldStopTaking() {
    return rushStopRequested || !rush.running || (rush.target > 0 && rush.completed >= rush.target);
  }

  function waitRush(ms) {
    return new Promise((resolve) => {
      const start = Date.now();
      const step = () => {
        if (!rush.running || Date.now() - start >= ms) { resolve(); return; }
        setTimeout(step, Math.min(100, ms - (Date.now() - start)));
      };
      step();
    });
  }

  // V11.16：提交失败/未完成时按次数退避重试，重试任务插到队头（先领先提交），
  // 用尽次数才真正放弃。定时器不阻塞事件循环，停止时由 rushStop 统一取消。
  // 暂停只拦截新领取，不清空已领取任务，也不取消在途请求。
  function pauseTaking(reason) {
    if (rush.unknownTakes) reason = '领取结果不明，请停止并核对平台任务表后再启动';
    if (rush.pauseReason === reason) return;
    rush.pauseReason = reason;
    rushLog('暂停领取：' + reason, 'warn');
  }

  // 同一账号、同一统计窗口、整批可归属才允许补记，不能用单个计数增量猜任务 ID。
  function statsTime() {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ');
  }

  async function reconcileCounts(run, owner, rows) {
    const base = run.baseline;
    if (!base || rows.length || !rushDiscarded.size || run.unknownTakes ||
        rushTakeReserved || rushPendingCount() || run.completed + run.closed + rushDiscarded.size !== run.taken ||
        statsTime() > base.et || Date.now() - lastQueryAt < QUERY_MIN_INTERVAL_MS) return;
    const ids = [...rushDiscarded];
    if (ids.some(id => !run.held.has(id) || completedTaskIds.has(id))) return;
    const previous = run.expiryCheck;
    run.expiryCheck = null;
    // 已关闭任务可能有迟到回执；只核对关闭后新领取的独立批次，不能直接把旧完成数相减。
    let start = base.st, total = base.total + run.taken, known = base.completed + run.completed;
    if (run.closed) {
      const boundary = run.closedBoundary;
      if (!boundary || boundary.closed !== run.closed || !boundary.start || boundary.ambiguous ||
          boundary.start <= boundary.previous || boundary.start < base.st || boundary.start > statsTime()) return;
      start = boundary.start;
      total = run.taken - boundary.taken;
      known = run.completed - boundary.completed;
      if (total !== known + ids.length) return;
    }
    const stats = await taskQueryStats(start, base.et, true);
    if (run !== rush || session !== owner || !run.running || rushStopRequested || stats.user !== base.user ||
        ids.some(id => !rushDiscarded.has(id)) || run.unknownTakes || rushTakeReserved || rushPendingCount()) return;
    if (stats.total !== total) return;
    const delta = stats.completed - known;
    // 只有整批未完成且均已截止，才用两次一致的空列表和统计关闭，绝不计为成功。
    const expired = delta === 0 && ids.every(id => deadlineOf(run.held.get(id)) <= Date.now());
    if (expired) {
      const key = JSON.stringify([ids,stats.total,stats.completed]);
      if (previous !== key) {
        run.expiryCheck = key;
        pauseTaking('已截止且平台待办为空，等待二次确认未完成数');
        return;
      }
    } else if (delta !== ids.length) return;
    for (const id of ids) {
      if (!expired) completedTaskIds.add(id);
      rushDiscarded.delete(id);
      run.held.delete(id);
      run.blocked.delete(id);
      run.requeued.delete(id);
    }
    session.tasks = session.tasks.filter(t => !ids.includes(t.id));
    run.timeoutStreak = 0;
    if (expired) {
      run.closed += ids.length;
      rushLog('连续两次核对确认已截止且未完成 ' + ids.length + ' 个，释放名额，不计成功', 'warn');
    } else {
      run.completed += ids.length;
      run.statsCredited += ids.length;
      rushLog('平台统计与空待办表一致，补记完成 ' + ids.length + ' 个，累计 ' + run.completed + ' 个', 'ok');
    }
  }

  // 只读取快照，不用远端表覆盖同时入队的本地任务。缺行不等于已完成。
  async function reconcileRush(run) {
    const owner = session;
    const ids = [...rushDiscarded];
    run.checking = true;
    try {
      const rows = await readTaskRows(8000);
      if (run !== rush || owner !== session || !run.running || rushStopRequested) return;
      for (const id of ids) {
        const matches = rows.filter(r => (r?.task?.id ?? r?.taskId) === id);
        if (matches.length !== 1 || !rushDiscarded.has(id) || rushActive.has(id)) continue;
        const row = matches[0];
        const state = String(row.task?.status ?? row.status ?? '').trim().toLowerCase();
        const done = state === 'completed' || row.taskComplete === true || row.desc === 'task complete';
        const expired = state === 'expired' || state === 'cancelled';
        if (done && (expired || state === 'pending' || row.canSubmit === true)) continue;
        if (done || expired) {
          rushDiscarded.delete(id);
          run.held.delete(id);
          run.blocked.delete(id);
          run.requeued.delete(id);
          rushRetry.delete(id);
          session.tasks = session.tasks.filter(t => t.id !== id);
          if (done && !completedTaskIds.has(id)) {
            completedTaskIds.add(id);
            run.completed++;
            rushLog('平台确认任务 ' + id + ' 已完成', 'ok');
          } else if (expired) {
            run.closed++;
            rushLog('平台确认任务 ' + id + ' 已过期或取消，不计成功', 'warn');
          }
          continue;
        }
        const fresh = normalizeListTask(row);
        const local = run.held.get(id) ?? session.tasks.find(t => t.id === id);
        if (!fresh || !fresh.pageList.length || !local || fresh.link !== local.link) continue;
        if (row.canSubmit === false || row.task?.canSubmit === false) continue;
        if (state && !['pending', 'submittable'].includes(state)) continue;
        // 旧版待办列表无状态字段，显式拒绝后不能仅凭仍在列表反复重发。
        const explicit = state === 'submittable' || state === 'pending' || row.canSubmit === true || row.task?.canSubmit === true;
        const attempts = run.requeued.get(id) || 0;
        if (attempts >= RUSH_MAX_SUBMIT_RETRIES || (!explicit && run.blocked.has(id))) continue;
        fresh.dead ??= local.dead;
        if (deadlineOf(fresh) <= Date.now()) continue;
        rushDiscarded.delete(id);
        run.held.delete(id);
        // 重新入队不等于平台拒绝；只有明确拒绝才禁止无状态待办重试。
        run.requeued.set(id, attempts + 1);
        submitMetrics.retried++;
        fresh.take ??= local.take;
        Object.assign(local, fresh);
        rushQueue.unshift(local);
        rushLog('平台核对后优先提交任务 ' + id);
      }
      if (rows.length) run.expiryCheck = null;
      else await reconcileCounts(run, owner, rows);
      if (run !== rush || owner !== session || !run.running || rushStopRequested) return;
      // 限频后本轮保留冷却，避免一次成功就回到 5 秒轮询。
      if (run.checkDelay) run.checkDelay = 60000;
      if (rushDiscarded.size && !run.pauseReason.includes('截止')) pauseTaking('待核对 ' + rushDiscarded.size + ' 个，自动复查中（重试耗尽或状态不明）');
      rushDispatch();
      rushNotify();
    } catch (e) {
      run.expiryCheck = null;
      if (e.code === 'TASK_QUERY_TOO_FAST' || /[频頻]繁/.test(e.detail || '')) {
        run.checkDelay = Math.min(120000, (run.checkDelay || 30000) * 2);
        if (run === rush && owner === session && !rushStopRequested) pauseTaking('平台限频，' + run.checkDelay / 1000 + ' 秒后复查');
        return;
      }
      if (run === rush && owner === session && !rushStopRequested) rushLog('核对失败，稍后复查：' + (e.code || '网络异常'), 'warn');
    } finally {
      run.checking = false;
      run.nextCheck = Date.now() + (run.checkDelay || 5000);
    }
  }

  function rushFailTask(task, reason, timedOut = false) {
    if (rushStopRequested) return;
    rush.timeoutStreak = timedOut ? rush.timeoutStreak + 1 : 0;
    if (timedOut && !rushDiscarded.size) {
      if (rush.timeoutStreak === RUSH_TIMEOUT_LIMIT) {
        pauseTaking('连续 3 次提交超时，保持暂停直到已领任务全部确认');
      } else if (!rush.pauseReason) {
        pauseTaking('提交超时，等待已领任务全部确认');
      }
    }
    if (!rush.pauseReason) pauseTaking('提交未确认，等待已领任务全部确认');
    const n = (rushRetry.get(task.id) || 0) + 1;
    rush.failed++;
    const remaining = deadlineOf(task) - Date.now();
    if (/不[處处][於于]可提交[態态]/.test(reason)) rush.blocked.add(task.id);
    if (!rush.requeued.has(task.id) && !rush.blocked.has(task.id) && remaining > 0 && n <= RUSH_MAX_SUBMIT_RETRIES && rush.running && !rushStopRequested) {
      rushRetry.set(task.id, n);
      submitMetrics.retried++;
      rushLog(`任务 ${task.id} ${reason}，${n}/${RUSH_MAX_SUBMIT_RETRIES} 次重试排队（优先提交）`, 'warn');
      // 等待回队期间任务仍是"已领取未完成"，继续占在途名额，避免领取侧误判有空位而超领。
      rushRetryPending++;
      const timer = setTimeout(() => {
        rushRetryTimers.delete(timer);
        rushRetryPending = Math.max(0, rushRetryPending - 1);
        if (!rush.running || rushStopRequested || completedTaskIds.has(task.id)) { rushNotify(); return; }
        if (!rushActive.has(task.id) && !rushQueue.some((t) => t.id === task.id)) rushQueue.unshift(task);
        rushDispatch();
        rushNotify();
      }, Math.min(RUSH_RETRY_GAP_MS * n, Math.floor(remaining / 10)));
      rushRetryTimers.add(timer);
    } else {
      rushRetry.delete(task.id);
      rushDiscarded.add(task.id);
      rush.held.set(task.id, task);
      if (remaining <= 0) {
        pauseTaking('已到截止时间仍未确认，自动核对平台记录');
        rushLog('任务 ' + task.id + ' 已截止，不再重试', 'err');
        return;
      }
      pauseTaking(n > RUSH_MAX_SUBMIT_RETRIES ? '重试耗尽，自动核对中' : '提交状态不明，自动核对中');
      submitMetrics.discarded++;
      rushLog(`任务 ${task.id} ${reason}，转入自动核对`, 'warn');
    }
  }

  function rushStatus() {
    return {
      running: rush.running,
      target: rush.target,
      intervalMs: rush.intervalMs,
      maxPending: rush.maxPending,
      takeConcurrency: rush.takeConcurrency,
      takeLimit: rushTakeLimit(),
      taking: Math.max(0, rushTakeReserved),
      takeCalls: rushTakeCalls,
      takeFails: rushTakeFails,
      unknownTakes: rush.unknownTakes || 0,
      submitConcurrency: rush.submitConcurrency,
      pageParallel: rush.pageParallel,
      completed: rush.completed,
      failed: rush.failed,
      taken: rush.taken,
      pending: rushPendingCount() + (rush.running && !rushStopRequested ? rushDiscarded.size : 0),
      pauseReason: rush.running && !rushStopRequested ? rush.pauseReason : '',
      timeoutStreak: rush.timeoutStreak || 0,
      submitting: rush.submitting.slice(),
      queue: rushQueue.slice(0, 20).map((t) => t.id),
      queued: rushQueue.length,
      retrying: rushRetryPending,
      discarded: rushDiscarded.size,
      reconcileVersion: 2, cooldownMs: rush.checkDelay || 0,
      statsCredited: rush.statsCredited || 0, statsReady: Boolean(rush.baseline),
      checking: Boolean(rush.checking), closed: rush.closed || 0,
      waiting: rush.waiting,
      current: rush.current,
      startedAt: rush.startedAt,
      finishedAt: rush.finishedAt,
      logs: rush.logs.slice(),
      drain: drainStatus(),
      submit: taskSubmitStats(),
    };
  }

  function rushStart({target = 0, intervalMs = 0, maxPending = RUSH_DEFAULT_MAX_PENDING, takeConcurrency = 0, submitConcurrency = 0, pageParallel = true} = {}) {
    if (busy) fail('TASK_MANUAL_BUSY', 409);
    requireNoManualTask();
    if (!session.tk) fail('TASK_NOT_LOGGED_IN', 401);
    if (runner.running) fail('TASK_AUTO_RUNNING', 409);
    if (rush.running) fail('TASK_RUSH_RUNNING', 409);
    if (!Number.isInteger(target) || target < 0 || target > 100000) fail('TASK_AUTO_INVALID_TARGET');
    if (!Number.isInteger(intervalMs) || intervalMs < 0 || intervalMs > 600000) fail('TASK_AUTO_INVALID_INTERVAL');
    if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 20) fail('TASK_RUSH_INVALID_MAX_PENDING');
    if (!Number.isInteger(takeConcurrency) || takeConcurrency < 0 || takeConcurrency > 20) fail('TASK_RUSH_INVALID_TAKE_CONCURRENCY');
    if (!Number.isInteger(submitConcurrency) || submitConcurrency < 0 || submitConcurrency > 20) fail('TASK_RUSH_INVALID_SUBMIT_CONCURRENCY');
    const takeThreads = takeConcurrency || RUSH_DEFAULT_TAKE_CONCURRENCY; // 0 / 未传 = 单线程领取（保持旧行为）
    const concurrency = submitConcurrency || maxPending; // 0 / 未传 = 与在途上限一致
    rush = {
      running: true, target, intervalMs, maxPending: Math.min(maxPending, concurrency), takeConcurrency: takeThreads,
      statsCredited: 0, baseline: null,
      unknownTakes: 0, checking: false, nextCheck: 0, closed: 0, blocked: new Set(), requeued: new Map(), held: new Map(),
      timeoutStreak: 0, pauseReason: '',
      submitConcurrency: concurrency, pageParallel: Boolean(pageParallel),
      completed: 0, failed: 0, taken: 0, pending: 0,
      submitting: [], queue: [], waiting: false, current: null, logs: [],
      startedAt: new Date().toISOString(), finishedAt: null,
    };
    rushStopRequested = false;
    rushTakeDone = false;
    drainAbort = true; // 新一轮狂抢开始，终止可能残留的停止收尾
    rushDiscarded = new Set();
    rushRetry = new Map();
    for (const timer of rushRetryTimers) clearTimeout(timer);
    rushRetryTimers.clear();
    rushRetryPending = 0;
    rushTakeCalls = 0;
    rushTakeFails = 0;
    rushActive = new Map();
    rushTakeReserved = 0;
    // session.tasks 是 unshift 顺序（新领的在前），倒序即为"先领取的在前"，保证 FIFO 提交。
    rushQueue = drainPendingList().reverse();
    if (rushQueue.length) pauseTaking('优先处理已有任务');
    rush.pending = rushPendingCount();
    rushLog(`狂抢任务已启动：领取 ${takeThreads} 线程全速循环抢单、抢到即派发提交，提交并发 ${concurrency} 个` + (rush.pageParallel ? '，多页并发加速' : '')
      + `，在途上限 ${rush.maxPending} 个（已领取未完成 + 正在领取，达上限暂停领取、提交腾出名额立刻补位）`
      + (target > 0 ? `，目标完成 ${target} 个` : '，持续运行直到手动停止'));
    void rushLoop();
    return rushStatus();
  }

  function rushStop({roundRobinRetry} = {}) {
    if (roundRobinRetry !== undefined) setDrainRoundRobin(roundRobinRetry);
    if (!rush.running) {
      // 引擎已停但任务表还有已领取任务：也要提示并收尾提交完。
      if (session.tk && !runner.running && drainPendingList().length) startDrain('rush');
      return rushStatus();
    }
    rushStopRequested = true;
    // V11.11：停止后不再领取、也不再派发新的提交任务；剩余任务统一交给「停止收尾 drain」。
    // V11.16：取消待回队的重试定时器，避免停止后又有任务插回提交队列。
    for (const timer of rushRetryTimers) clearTimeout(timer);
    rushRetryTimers.clear();
    rushRetryPending = 0; // 待回队任务交由 drain 收尾，不再占狂抢在途名额
    rushQueue = [];
    rushTakeReserved = 0;
    rushLog('收到停止指令：不再领取新任务，剩余任务按截止时间优先收尾提交', 'warn');
    // 已在提交的并发任务先跑完，drain 再以官方任务表为准收尾，避免重复提交。
    startDrain('rush', () => Promise.allSettled([rushTaking, ...rushActive.values()]));
    rushNotify();
    return rushStatus();
  }

  // 领取侧 worker：每个线程独立全速抢任务，共享在途名额池 pending + taking <= maxPending。
  // 发出请求前先预约一个名额，返回后预约转为已领取任务入队并立即派发提交，因此 N 个线程
  // 同时抢也不会突破 maxPending；保护暂停期间不发起新请求。
  async function rushTakeWorker() {
    while (!rushShouldStopTaking()) {
      const pending = rushPendingCount();
      const reserved = rushTakeReserved;
      const total = pending + reserved; // 已领取未完成 + 正在领取，共享同一个上限池
      rush.pending = pending;
      if (rush.pauseReason) {
        if (total || rushDiscarded.size || rush.unknownTakes) {
          rush.waiting = true;
          await rushWaitEvent(500);
          continue;
        }
        if (rush.closed) rush.closedBoundary = {
          previous: rush.lastTake || statsTime(), taken:rush.taken, completed:rush.completed, closed:rush.closed,
        };
        rush.pauseReason = '';
        rush.timeoutStreak = 0;
        rushLog('已领任务已核对，恢复领取', 'ok');
      }
      const limit = rush.target ? Math.min(rush.maxPending, rush.target - rush.completed) : rush.maxPending;
      if (total >= limit) {
        if (!rush.waiting) {
          rushLog(`已领取 ${pending} 个 + 正在领取 ${reserved} 个已达当前上限 ${limit}，暂停抢任务，等待并行提交消耗后继续`, 'warn');
        }
        rush.waiting = true;
        await rushWaitEvent(120);
        continue;
      }
      rush.waiting = false;
      rushTakeReserved++; // 预约：本线程即将发出的领取请求占一个名额（尚未算"已领取"）
      rushTakeCalls++;
      const reqStart = Date.now();
      let taken;
      try {
        taken = await taskTake({refreshList: false});
      } catch (e) {
        rushReleaseReserved();
        rushTakeFails++;
        // 断线时平台可能已派单，不能把缺失回执当作空单。
        if (['TASK_TIMEOUT', 'TASK_NETWORK', 'TASK_BAD_RESPONSE', 'TASK_INVALID_LINK'].includes(e?.code)) {
          rush.unknownTakes++;
          pauseTaking();
        }
        rush.failed++;
        rushLog('抢任务失败：' + (e?.detail || e?.code || e?.message || String(e)), 'err');
        rushNotify(); // 释放了一个预约名额，唤醒可能正因达上限而等待的线程
        // V11.19：失败立即重发下一次领取请求，不再指数退避（空任务/瞬时错误也全速重试）。
        // 只有当这一轮快到没有产生自然节流时才补足到最小间隔，避免纯 CPU 空转。
        const spent = Date.now() - reqStart;
        if (spent < RUSH_TAKE_MIN_LOOP_MS) await waitRush(RUSH_TAKE_MIN_LOOP_MS - spent);
        continue;
      }
      rushReleaseReserved(); // 预约转成实际入队任务（紧接着入队，同一个同步块内完成）
      // 新领取的任务排到队尾：提交侧永远从队头取"最早领取"的任务。
      const task = session.tasks.find((t) => t.id === taken.task.taskId);
      if (!rushStopRequested && !task) {
        rushDiscarded.add(taken.task.taskId);
        pauseTaking('已领取任务未入队，请停止收尾并核对平台任务表');
      }
      if (!rushStopRequested && task && !completedTaskIds.has(task.id) && !rushDiscarded.has(task.id) && !rushRetry.has(task.id) && !rushActive.has(task.id) && !rushQueue.some((t) => t.id === task.id)) rushQueue.push(task);
      if (!task || completedTaskIds.has(task.id) || rushActive.has(task.id) || rushRetry.has(task.id) || rushDiscarded.has(task.id)) rush.baseline = null;
      // 用平台领取时间划分批次，避免本机复查和下一次领取恰好落在同一秒。
      const stamp = task?.take;
      const boundary = rush.closedBoundary;
      if (typeof stamp === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp)) {
        if (!rush.lastTake || stamp > rush.lastTake) rush.lastTake = stamp;
        if (boundary && (!boundary.start || stamp < boundary.start)) boundary.start = stamp;
      } else if (boundary) boundary.ambiguous = true;
      rush.taken++;
      rush.pending = rushPendingCount();
      rushLog(`抢到任务 ${taken.task.taskId}（累计领取 ${rush.taken}，已领取未完成 ${rush.pending}/${rush.maxPending}，正在领取 ${rushTakeReserved}，排队第 ${rushQueue.length} 位提交）`);
      rushDispatch();
      rushNotify();
      if (rush.intervalMs > 0 && !rushShouldStopTaking()) await waitRush(rush.intervalMs);
    }
  }

  // 领取侧主循环：按 takeConcurrency 启动 N 个领取线程，全部结束后才允许提交侧收尾。
  async function rushTakeLoop() {
    try {
      const run = rush, owner = session;
      if (!rushQueue.length && !rushActive.size && !drainState.active) {
        const start = statsTime();
        try {
          const base = await taskQueryStats(start, start.slice(0, 10) + ' 23:59:59', true);
          if (session === owner && base.total === base.completed) run.baseline = base;
        } catch { /* 无可信基准时仅按逐任务回执核对。 */ }
        if (run !== rush || owner !== session || rushStopRequested) return;
        if (!run.baseline) rushLog('平台统计基准不可用或存在历史未完成任务，仅按任务明细核对', 'warn');
      }
      const workers = Math.max(1, rush.takeConcurrency);
      await Promise.all(Array.from({length: workers}, () => rushTakeWorker()));
    } finally {
      rushTakeDone = true;
      rushLog(`领取循环结束（${rush.takeConcurrency} 线程），等待在途任务全部提交完成`, rushStopRequested ? 'warn' : '');
      rushNotify();
    }
  }

  // 单个任务提交（显式传 task，不依赖全局 session.task，可与其他任务并发）。
  // 加速模式：同一任务的多个页面一次性并发提交（按页序发起），一个任务的耗时从 N×RTT 降到 ~1×RTT。
  async function rushSubmitOne(task) {
    const out = {taskId: task.id, pageList: task.pageList.slice(), pages: [], taskComplete: false};
    try {
      // 首轮超时后逐页重试，避免再次同时上传多份大请求。
      if (rush.pageParallel && !rushRetry.has(task.id) && !rush.requeued.has(task.id) && out.pageList.length > 1) {
        // V11.16：同步 map 保证请求按 page 1→2→3 先后发出；任一页 task complete 立即收工，
        // 不再用 allSettled 等最慢/超时的那一页（原来一个 8s 超时页会把整个任务拖满 8s，
        // 白占 submitConcurrency 名额）。剩余请求在后台自然结束，不产生未处理拒绝。
        const settled = out.pageList.map((page) => taskSubmitPage(page, undefined, task).then(
          (r) => ({ok: true, r}),
          (e) => ({ok: false, e}),
        ));
        let done = false;
        let firstError = null;
        await new Promise((resolve) => {
          let left = settled.length;
          for (const p of settled) {
            p.then((x) => {
              if (done) return;
              if (x.ok) {
                out.pages.push(x.r);
                if (x.r.taskComplete) { done = true; resolve(); return; }
              } else if (!firstError || x.e?.code === 'TASK_TIMEOUT') firstError = x.e;
              if (--left === 0) { done = true; resolve(); }
            });
          }
        });
        out.taskComplete = out.pages.some((r) => r.taskComplete);
        // 只要有一页 task complete 就算完成；否则任一页异常都视为该任务提交失败。
        if (!out.taskComplete && firstError) throw firstError;
      } else {
        for (const page of out.pageList) {
          if (!rush.running) break;
          const r = await taskSubmitPage(page, undefined, task);
          out.pages.push(r);
          if (r.taskComplete) { out.taskComplete = true; break; }
          if (!r.pageComplete) break;
        }
      }
      if (out.taskComplete) {
        completedTaskIds.add(task.id);
        rushRetry.delete(task.id);
        rush.blocked.delete(task.id);
        rush.requeued.delete(task.id);
        rush.timeoutStreak = 0;
        rush.completed++;
        rushLog(`任务 ${task.id} 提交完成，累计完成 ${rush.completed} 个`, 'ok');
      } else {
        rushFailTask(task, '未提交完成');
      }
    } catch (e) {
      rushFailTask(task, '提交异常：' + (e?.detail || e?.code || e?.message || String(e)), e?.code === 'TASK_TIMEOUT');
    } finally {
      rush.pending = rushPendingCount();
    }
    return out;
  }

  // 提交调度：严格 FIFO 从队头取任务，填满 submitConcurrency 个 worker；
  // 任一任务完成立即补位并唤醒领取侧，彻底去掉原来每轮 100ms 的轮询空转。
  function rushDispatch() {
    // 停止后不再派发新提交，剩余任务由 drain 独占收尾。
    if (!rush.running || rushStopRequested) return;
    rushQueue.sort((a, b) => deadlineOf(a) - deadlineOf(b));
    while (rush.running && rushActive.size < rush.submitConcurrency) {
      const idx = rushQueue.findIndex((t) => !completedTaskIds.has(t.id) && !rushDiscarded.has(t.id) && !rushActive.has(t.id));
      if (idx < 0) break;
      const [task] = rushQueue.splice(idx, 1);
      const p = rushSubmitOne(task).finally(() => {
        rushActive.delete(task.id);
        rush.submitting = [...rushActive.keys()];
        rush.current = rushActive.size ? {taskId: rush.submitting[0], pages: []} : null;
        rushDispatch(); // 名额一释放就补上下一个（仍是队头最早的任务）
        rushNotify();   // 名额一释放就允许继续抢
      });
      rushActive.set(task.id, p);
    }
    rush.submitting = [...rushActive.keys()];
    rush.current = rushActive.size ? {taskId: rush.submitting[0], pages: []} : null;
    rush.queue = rushQueue.slice(0, 20).map((t) => t.id);
    rush.pending = rushPendingCount();
  }

  // 提交侧主循环：只负责等待事件与判定收尾，实际调度全部由 rushDispatch 事件驱动。
  async function rushSubmitLoop() {
    try {
      rushDispatch();
      while (rush.running) {
        // V11.11：收到停止指令后，只等已在途的提交跑完，剩余任务交给 drain。
        if (rushStopRequested ? rushActive.size === 0
          : (rushTakeDone && rushPendingCount() === 0)) break;
        if (!rushStopRequested && rushDiscarded.size && !rush.checking && Date.now() >= rush.nextCheck) {
          void reconcileRush(rush);
        }
        await rushWaitEvent(250); // 兜底心跳；正常路径全部由 rushNotify 立即唤醒
        rushDispatch();
      }
    } finally {
      // 退出前把已启动的提交任务跑完，避免留下"抢到但没提交"的任务。
      if (rushActive.size) await Promise.allSettled([...rushActive.values()]);
      rush.submitting = [];
      rush.current = null;
      rush.queue = [];
    }
  }

  async function rushLoop() {
    try {
      rushTaking = rushTakeLoop();
      await Promise.all([rushTaking, rushSubmitLoop()]);
    } catch (e) {
      rushLog('狂抢任务异常：' + (e?.message || String(e)), 'err');
    } finally {
      // V11.11：停止后必须等收尾 drain 把任务表清零，才允许整体停止。
      if (rushStopRequested && drainDone) await drainDone;
      rush.running = false;
      rush.waiting = false;
      rush.pending = rushPendingCount();
      rush.finishedAt = new Date().toISOString();
      rushNotify();
      rushLog(rushStopRequested ? '狂抢任务已停止' : '狂抢任务结束（已达成目标）', rushStopRequested ? 'warn' : 'ok');
    }
  }

  // ===== 批量账号统计查询（导入 xlsx，逐账号登录 + 查询已完成数）=====
  // 与单账号 taskQueryStats 隔离：使用「局部 tk」，不读写全局 session，也不占用全局 lastQueryAt 限流。
  // 每个账号：先 POST 登录拿 tk，再用该 tk 请求官方统计接口；单个账号失败不影响其它账号。
  async function batchAccountQuery(user, pwd, st, et) {
    if (typeof user !== 'string' || !user.trim()) fail('TASK_INVALID_USER', 400);
    if (typeof pwd !== 'string' || !pwd) fail('TASK_INVALID_PWD', 400);
    // 登录拿 tk（platformRequest 不触碰 session），与官方登录端点同款。
    const loginOut = await platformRequest(ENDPOINTS.login, {method: 'POST', body: {user: user.trim(), pwd}});
    const tk = loginOut?.tk;
    if (typeof tk !== 'string' || !tk) fail('TASK_NO_TOKEN', 502);
    const stats = await queryStatsByToken(tk, st, et);
    return {
      user: user.trim(),
      pwd,
      platformUser: stats.user,
      total: stats.total,
      completed: stats.completed,
      rate: stats.rate,
      st: stats.st,
      et: stats.et,
    };
  }

  // 用指定 tk 请求统计接口；逻辑与 taskQueryStats 一致，但不依赖全局 session / 全局限流计时。
  async function queryStatsByToken(tk, st, et) {
    st = normalizeQueryTime(st);
    et = normalizeQueryTime(et);
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(st) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(et)) {
      fail('TASK_QUERY_INVALID_TIME', 400);
    }
    if (st > et) fail('TASK_QUERY_TIME_ORDER', 400);
    const qs = 'et=' + et.replace(/ /g, '+') + '&st=' + st.replace(/ /g, '+');
    let response;
    try {
      response = await undiciFetch(BASE + ENDPOINTS.query + '?' + qs, {
        headers: {
          accept: 'application/json', authorization: `Bearer ${tk}`,
          referer: 'https://nlz.hauishbsjdc.com/me',
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
        },
        dispatcher: dispatcher(),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') fail('TASK_TIMEOUT', 504);
      fail('TASK_NETWORK', 502);
    }
    const text = await response.text();
    let envelope;
    try { envelope = JSON.parse(text); } catch { fail('TASK_BAD_RESPONSE', 502); }
    const code = String(envelope?.res?.code);
    if (code !== '200') {
      const desc = envelope?.res?.desc;
      if (code === '300' && typeof desc === 'string' && /[频頻]繁|frequent|fast/i.test(desc)) {
        fail('TASK_QUERY_TOO_FAST', 429, desc);
      }
      const c = typeof desc === 'string' && desc
        ? desc.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60).toUpperCase() : 'TASK_REJECTED';
      fail(c || 'TASK_REJECTED', 400, typeof desc === 'string' && desc ? desc : undefined);
    }
    const out = envelope.output ?? {};
    const total = Math.max(0, Number(out.tc) || 0);
    const completed = Math.max(0, Number(out.cc) || 0);
    const rateStr = typeof out.cr === 'string' && out.cr ? out.cr : (total > 0 ? (completed / total * 100).toFixed(2) + '%' : '0.00%');
    return {user: out.un ?? null, total, completed, rate: rateStr, st, et};
  }

  function manual(fn) {
    return async (...args) => {
      requireActive();
      if (rush.running || drainState.active) fail('TASK_RUSH_RUNNING', 409);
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

  const engine = {
    taskStatus, publicTasks, taskList, taskQueryStats, taskLogin, taskLogout, taskTake, pageLink, taskFetchPage, taskSubmitStats, taskSubmitPage, taskSubmitAll, drainStatus, setDrainRoundRobin, autoStatus, autoStart, autoStop, rushStatus, rushStart, rushStop, batchAccountQuery,
    __dispatcherIdentity: dispatcher, __submitDispatcherIdentity: submitDispatcher,
  };
  const guarded = {
    ...engine,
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
    dispose() {
      disposed = true;
      taskLogout();
    },
  };
  return primary ? {engine, guarded} : guarded;
}

const primaryPlatform = createTaskPlatform({primary: true});
export const primaryTasks = primaryPlatform.guarded;
export const {
  taskStatus, publicTasks, taskList, taskQueryStats, taskLogin, taskLogout, taskTake, pageLink, taskFetchPage, taskSubmitStats, taskSubmitPage, taskSubmitAll, drainStatus, setDrainRoundRobin, autoStatus, autoStart, autoStop, rushStatus, rushStart, rushStop, batchAccountQuery,
  __dispatcherIdentity, __submitDispatcherIdentity,
} = primaryPlatform.engine;
