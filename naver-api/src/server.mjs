import Fastify from 'fastify';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
  getState, save, adminToken, wasTokenGenerated, adminIdentity, createAdminToken, revokeAdminToken,
  createKey, findKeyByToken, revokeKey, addLog, publicKeyView,
  instanceName, dataRelativeDir,
  getSharedHeaders, hasSharedHeaders, setSharedHeaders, clearSharedHeaders,
  getSharedConfig, hasSharedConfig, setSharedConfig, clearSharedConfig, getEffectiveSettings,
  getEffectiveBatchSchedule,
} from './store.mjs';
import {PublicError} from './security.mjs';
import {runSearch} from './search.mjs';
import {transportInfo} from './naver.mjs';
import {createTaskPlatform, primaryTasks, batchAccountQuery} from './task-platform.mjs';
import {parseAccountsXlsx, buildResultXlsx, buildExportFilename} from './account-xlsx.mjs';
import {
  getSchedulerConfig, setSchedulerConfig, schedulerStatus, startScheduler, stopScheduler,
} from './scheduler.mjs';
import {
  setBatchScheduleConfig, setBatchSchedulesConfig, getEffectiveBatchSchedules,
  runBatchOnce, runBatchScheduleById, batchSchedulerStatus, startBatchScheduler, stopBatchScheduler,
} from './batch-scheduler.mjs';
import {listInstances, loginAllInstances} from './instance-registry.mjs';

const port = Number(process.env.PORT || 18080);
const host = process.env.HOST || '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

const app = Fastify({bodyLimit: 8 * 1024 * 1024, logger: false});
const hits = new Map();

const taskAccounts = new Map();

function taskFor(req) {
  if (req.admin.canManageAdminTokens) return primaryTasks;
  const id = req.admin.id;
  if (!getState().adminTokens.some(t => t.id === id && !t.revokedAt)) {
    throw new PublicError(401, 'UNAUTHORIZED');
  }
  if (!taskAccounts.has(id)) taskAccounts.set(id, createTaskPlatform());
  return taskAccounts.get(id);
}

function rateLimit(keyId) {
  const limit = Math.max(1, Number(getEffectiveSettings().rateLimit) || 60);
  const now = Date.now();
  const entry = hits.get(keyId);
  if (!entry || now - entry.start >= 60_000) {
    hits.set(keyId, {start: now, count: 1});
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

app.addHook('onRequest', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff')
    // 服务只监听 127.0.0.1。控制台需要被本机总控台（18090）以 iframe 承载，
    // 父子页面跨端口即跨源，X-Frame-Options 的 SAMEORIGIN/DENY 都会拒绝加载。
    // 改用 CSP 精确放行本机任意端口、任意主机名的父页面嵌入，外部站点仍被阻止。
    .header('Content-Security-Policy', "frame-ancestors 'self' http://127.0.0.1:* http://localhost:*")
    .header('Referrer-Policy', 'no-referrer');
  const path = (req.raw.url || '').split('?')[0];
  req.logStart = Date.now();
  if (path.startsWith('/v1/')) {
    reply.header('Cache-Control', 'no-store').header('Vary', 'Authorization');
    if (/[?&](?:api_?key|token)=/i.test(req.raw.url || '')) throw new PublicError(400, 'AUTH_HEADER_REQUIRED');
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || '';
    // 控制台已移除「API Key 管理」，不需要再创建 Key：管理员 Token 可直接调用 /v1/*。
    // 历史创建的 nk_ Key 仍保持兼容，不破坏既有客户端。
    const key = bearer.startsWith('nk_') ? findKeyByToken(bearer) : null;
    const isAdmin = !key && adminIdentity(bearer)?.canManageAdminTokens;
    if (!key && !isAdmin) throw new PublicError(401, 'UNAUTHORIZED');
    if (rateLimit(key ? key.id : 'admin')) {
      reply.header('Retry-After', '60');
      throw new PublicError(429, 'RATE_LIMITED');
    }
    req.apiKey = key;
    req.adminMode = isAdmin;
    if (key) {
      key.lastUsedAt = new Date().toISOString();
      save();
    }
  }
  if (path.startsWith('/api/')) {
    reply.header('Cache-Control', 'no-store');
    const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    req.admin = match ? adminIdentity(match[1]) : null;
    if (!req.admin) throw new PublicError(401, 'UNAUTHORIZED');
    const route = req.routeOptions.url;
    if (route !== '/api/login' && !(route?.startsWith('/api/task/') && route !== '/api/task/login-all')) {
      await requireTokenManager(req);
    }
  }
});

app.addHook('onResponse', async (req, reply) => {
  const path = (req.raw.url || '').split('?')[0];
  if (!path.startsWith('/v1/') && path !== '/api/test') return;
  addLog({
    method: req.method,
    path,
    keyId: req.apiKey?.id ?? null,
    keyName: req.apiKey?.name ?? '管理员',
    status: reply.statusCode,
    durationMs: Date.now() - (req.logStart || Date.now()),
  });
  save();
});

app.setErrorHandler((error, req, reply) => {
  if (error instanceof PublicError) {
    if (error.status === 429 && !reply.hasHeader('Retry-After')) reply.header('Retry-After', '60');
    return reply.code(error.status).send({error: {code: error.code, message: error.detail || error.code}});
  }
  if (error && typeof error === 'object' && 'validation' in error) {
    return reply.code(400).send({error: {code: 'INVALID_REQUEST', message: '参数不正确'}});
  }
  if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 400) {
    return reply.code(400).send({error: {code: 'INVALID_REQUEST', message: '请求格式不正确'}});
  }
  console.error('[naver-api]', error);
  return reply.code(500).send({error: {code: 'INTERNAL_ERROR', message: '服务内部错误'}});
});

app.get('/health', async () => ({status: 'ok', instance: instanceName, port, transport: transportInfo()}));

app.get('/v1/me', async (req) => ({
  keyId: req.apiKey?.id ?? null, name: req.apiKey?.name ?? '管理员', prefix: req.apiKey?.prefix ?? null,
  mode: req.adminMode ? 'admin-token' : 'api-key',
}));

app.post('/v1/search', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: {
        query: {type: 'string', minLength: 1, maxLength: 100},
        page: {type: 'integer', minimum: 1, maximum: 1000, default: 1},
        refresh: {type: 'boolean', default: false},
      },
    },
  },
}, async (req, reply) => {
  const result = await runSearch(req.body.query, req.body.page, {refresh: req.body.refresh});
  if (result.cached) reply.header('X-Cache', 'HIT');
  return result;
});

app.get('/v1/search/:searchId', {
  schema: {
    params: {type: 'object', additionalProperties: false, required: ['searchId'], properties: {searchId: {type: 'string', minLength: 1, maxLength: 64}}},
    querystring: {type: 'object', additionalProperties: false, properties: {page: {type: 'integer', minimum: 1, maximum: 1000, default: 1}}},
  },
}, async (req, reply) => {
  const search = getState().searches[req.params.searchId];
  if (!search) throw new PublicError(404, 'NOT_FOUND');
  const page = req.query.page || 1;
  const products = search.pages[page];
  if (!products) throw new PublicError(404, 'PAGE_NOT_FOUND');
  reply.header('X-Cache', 'HIT');
  return {
    searchId: search.id, query: search.query, page, pageSize: 50,
    products, total: search.total, hasMore: search.hasMore, cached: true, source: search.source,
  };
});

app.get('/api/login', async (req) => ({ok: true, admin: req.admin, transport: transportInfo()}));

async function requireTokenManager(req) {
  if (!req.admin.canManageAdminTokens) throw new PublicError(403, 'FORBIDDEN');
}

app.get('/api/admin-tokens', {preHandler: requireTokenManager}, async () => ({tokens: getState().adminTokens.map(publicKeyView)}));
app.post('/api/admin-tokens', {
  preHandler: requireTokenManager,
  schema: {body: {
    type: 'object', additionalProperties: false, required: ['name'],
    properties: {name: {type: 'string', minLength: 1, maxLength: 100, pattern: '\\S'}},
  }},
}, async (req) => createAdminToken(req.body.name));
app.delete('/api/admin-tokens/:id', {
  preHandler: requireTokenManager,
  schema: {params: {
    type: 'object', required: ['id'],
    properties: {id: {type: 'string', minLength: 1, maxLength: 64}},
  }},
}, async (req) => {
  if (!revokeAdminToken(req.params.id)) throw new PublicError(404, 'NOT_FOUND');
  taskAccounts.get(req.params.id)?.dispose();
  taskAccounts.delete(req.params.id);
  return {ok: true};
});

app.get('/api/overview', async () => {
  const state = getState();
  const keys = state.keys.filter((k) => !k.revokedAt);
  return {
    activeKeys: keys.length,
    totalCalls: state.logs.length,
    searches: Object.keys(state.searches).length,
    demo: Boolean(getEffectiveSettings().demo),
    sessionReady: Boolean(getSharedHeaders()?.cookie || state.settings.sessionHeaders?.cookie),
    sharedHeaders: hasSharedHeaders(),
    sharedConfig: hasSharedConfig(),
    sharedConfigSource: getSharedConfig()?.sourceInstance || '',
    transport: transportInfo(),
    port,
    instance: instanceName,
    dataDir: dataRelativeDir,
  };
});

app.get('/api/keys', async () => ({keys: getState().keys.map(publicKeyView)}));
app.post('/api/keys', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {name: {type: 'string', minLength: 1, maxLength: 100}},
    },
  },
}, async (req) => createKey(req.body.name || '未命名'));
app.delete('/api/keys/:id', {
  schema: {params: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', minLength: 1}}}},
}, async (req, reply) => {
  if (!revokeKey(req.params.id)) throw new PublicError(404, 'NOT_FOUND');
  return {ok: true};
});

app.get('/api/logs', async () => ({logs: getState().logs.slice(0, 100)}));
// 返回实际生效的设置（共享配置优先），让控制台显示的是同步后的值，而不是各实例过期的本地旧值。
app.get('/api/settings', async () => ({settings: getEffectiveSettings()}));
app.put('/api/settings', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      required: ['sessionHeaders', 'proxy', 'cacheMinutes', 'rateLimit', 'maxPages', 'demo'],
      properties: {
        sessionHeaders: {type: 'object', additionalProperties: {type: 'string'}},
        proxy: {type: 'string', maxLength: 500},
        cacheMinutes: {type: 'integer', minimum: 0, maximum: 10080},
        rateLimit: {type: 'integer', minimum: 1, maximum: 10000},
        maxPages: {type: 'integer', minimum: 1, maximum: 100},
        demo: {type: 'boolean'},
      },
    },
  },
}, async (req) => {
  getState().settings = {...getState().settings, ...req.body};
  save();
  // 共享配置生效时，任意实例保存都同步给全部实例（无需再逐台填写）。
  if (hasSharedConfig()) {
    const {sessionHeaders, ...syncable} = req.body;
    setSharedConfig({settings: syncable});
  }
  return {ok: true};
});

// ===== 全局共享请求头（跨实例统一，一次导入所有实例生效）=====
app.get('/api/shared-headers', async () => {
  const headers = getSharedHeaders();
  return {enabled: headers !== null, headers: headers || {}, fallback: getState().settings.sessionHeaders || {}};
});
app.put('/api/shared-headers', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['headers'],
      properties: {headers: {type: 'object', additionalProperties: {type: 'string'}}},
    },
  },
}, async (req) => {
  const saved = setSharedHeaders(req.body.headers);
  return {ok: true, headers: saved};
});
app.delete('/api/shared-headers', async () => {
  clearSharedHeaders();
  return {ok: true};
});

// ===== V10 全局共享配置（一次配置，所有实例同步）=====
app.get('/api/shared-config', async () => ({
  enabled: hasSharedConfig(),
  config: getSharedConfig() || null,
  instance: instanceName,
  preview: hasSharedConfig() ? {
    settings: getEffectiveSettings(),
    scheduler: getSchedulerConfig(),
  } : null,
}));
app.put('/api/shared-config', async (req) => {
  try { return {ok: true, config: setSharedConfig({...req.body, sourceInstance: instanceName})}; }
  catch (e) { throw new PublicError(400, e?.message || 'SHARED_CONFIG_INVALID'); }
});
app.delete('/api/shared-config', async () => {
  clearSharedConfig();
  return {ok: true};
});
// 一键同步：把当前实例的设置 / 定时任务 / 批量查询定时任务快照写入共享，
// 同时把当前实例的请求头写入共享请求头，其它实例立即生效。
app.post('/api/sync-now', async () => {
  const state = getState();
  const {sessionHeaders, scheduler: _sched, batchSchedule: _batch, ...settings} = state.settings;
  const cfg = setSharedConfig({
    settings,
    scheduler: getSchedulerConfig(),
    batchSchedule: getEffectiveBatchSchedule(),
    sourceInstance: instanceName,
  });
  if (sessionHeaders && Object.keys(sessionHeaders).length) setSharedHeaders(sessionHeaders);
  addLog({method: 'SYNC', path: '/sync-now', keyName: '配置同步', status: 200, durationMs: 0, detail: `from ${instanceName}`});
  save();
  return {ok: true, config: cfg, instance: instanceName, headersSynced: Object.keys(sessionHeaders || {}).length};
});

app.post('/api/test', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: {
        query: {type: 'string', minLength: 1, maxLength: 100},
        page: {type: 'integer', minimum: 1, maximum: 1000, default: 1},
        refresh: {type: 'boolean', default: false},
      },
    },
  },
}, async (req) => runSearch(req.body.query, req.body.page, {refresh: req.body.refresh}));

app.get('/api/task/status', async (req) => taskFor(req).taskStatus());
app.post('/api/task/login', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['user', 'pwd'],
      properties: {user: {type: 'string', minLength: 1, maxLength: 200}, pwd: {type: 'string', minLength: 1, maxLength: 500}},
    },
  },
}, async (req) => taskFor(req).taskLogin(req.body.user, req.body.pwd));
app.post('/api/task/logout', async (req) => taskFor(req).taskLogout());
// 官方 GET /api/ve/0660eeaca518，无入参，Bearer tk + referer /task_list。
app.get('/api/task/list', async (req) => taskFor(req).taskList());
app.post('/api/task/take', async (req) => taskFor(req).taskTake());
app.post('/api/task/fetch', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['page'],
      properties: {page: {type: 'integer', minimum: 1, maximum: 3}},
    },
  },
}, async (req) => taskFor(req).taskFetchPage(req.body.page));
app.post('/api/task/submit', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['page'],
      properties: {page: {type: 'integer', minimum: 1, maximum: 3}, data: {type: 'string', minLength: 1, maxLength: 8 * 1024 * 1024}},
    },
  },
}, async (req) => taskFor(req).taskSubmitPage(req.body.page, req.body.data));
// 按任务列表逐项提交：每个任务从第一页开始，收到 task complete 才进入下一个。
app.post('/api/task/submit/all', async (req) => taskFor(req).taskSubmitAll());
// V11.15：提交链路耗时/字节数观测，用于区分本地构造慢、上传慢、官方接口慢。
app.get('/api/task/submit/stats', async (req) => taskFor(req).taskSubmitStats());

// 与任务平台官方 cURL 同款：GET 查询字符串，参数名/顺序/编码保持一致，值不带引号。
// 例：GET /api/task/query?et=2026-12-09+23:59:59&st=2026-12-09+00:00:00
const taskQuerySchema = {
  querystring: {
    type: 'object', additionalProperties: false, required: ['st', 'et'],
    properties: {
      // 允许 16 位（秒为 00 时 datetime-local 会省略秒），后端统一补成 19 位再转发官方。
      st: {type: 'string', minLength: 16, maxLength: 19},
      et: {type: 'string', minLength: 16, maxLength: 19},
    },
  },
};
app.get('/api/task/query', {schema: taskQuerySchema}, async (req) => taskFor(req).taskQueryStats(req.query.st, req.query.et));
// 兼容旧调用方：仍可用 POST JSON，但控制台已统一改为上面的 GET。
app.post('/api/task/query', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['st', 'et'],
      properties: {
        st: {type: 'string', minLength: 16, maxLength: 19},
        et: {type: 'string', minLength: 16, maxLength: 19},
      },
    },
  },
}, async (req) => taskFor(req).taskQueryStats(req.body.st, req.body.et));

app.get('/api/task/auto/status', async (req) => taskFor(req).autoStatus());
app.post('/api/task/auto/start', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {
        target: {type: 'integer', minimum: 0, maximum: 100000, default: 0},
        intervalMs: {type: 'integer', minimum: 0, maximum: 600000, default: 0},
      },
    },
  },
}, async (req) => taskFor(req).autoStart(req.body));
// 停止指令可带「轮循重试」开关；停止后由 drain 引擎把任务表提交到 0 才真正停止。
const drainStopSchema = {
  body: {
    type: 'object', additionalProperties: false,
    properties: {roundRobinRetry: {type: 'boolean', default: true}},
  },
};
app.post('/api/task/auto/stop', drainStopSchema, async (req) => taskFor(req).autoStop(req.body || {}));
app.get('/api/task/drain/status', async (req) => ({ok: true, drain: taskFor(req).drainStatus()}));
app.post('/api/task/drain/config', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {roundRobinRetry: {type: 'boolean'}},
      required: ['roundRobinRetry'],
    },
  },
}, async (req) => ({ok: true, drain: taskFor(req).setDrainRoundRobin(req.body.roundRobinRetry)}));

// 狂抢任务：领取与提交并行，先领取的任务优先提交（FIFO），可配置提交并发与多页并发加速。
app.get('/api/task/rush/status', async (req) => taskFor(req).rushStatus());
app.post('/api/task/rush/start', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {
        target: {type: 'integer', minimum: 0, maximum: 100000, default: 0},
        intervalMs: {type: 'integer', minimum: 0, maximum: 600000, default: 0},
        maxPending: {type: 'integer', minimum: 1, maximum: 20, default: 10},
        takeConcurrency: {type: 'integer', minimum: 0, maximum: 20, default: 0},
        submitConcurrency: {type: 'integer', minimum: 0, maximum: 20, default: 0},
        pageParallel: {type: 'boolean', default: true},
      },
    },
  },
}, async (req) => taskFor(req).rushStart(req.body));
app.post('/api/task/rush/stop', drainStopSchema, async (req) => taskFor(req).rushStop(req.body || {}));

// ===== 定时任务调度（按指定日期时间一次性自动启动/停止自动循环）=====
app.get('/api/scheduler', async () => ({config: getSchedulerConfig(), status: schedulerStatus()}));
app.put('/api/scheduler', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {
        enabled: {type: 'boolean'},
        startTime: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T([01]\\d|2[0-3]):[0-5]\\d$'},
        stopTime: {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T([01]\\d|2[0-3]):[0-5]\\d$'},
        target: {type: 'integer', minimum: 0, maximum: 100000},
        intervalMs: {type: 'integer', minimum: 0, maximum: 600000},
        mode: {type: 'string', enum: ['auto', 'rush']},
        // V11.14：定时任务选择「狂抢任务」时的在途上限 / 领取线程 / 提交并发。
        maxPending: {type: 'integer', minimum: 1, maximum: 20},
        takeConcurrency: {type: 'integer', minimum: 1, maximum: 20},
        submitConcurrency: {type: 'integer', minimum: 1, maximum: 20},
        // V11.20：定时任务「狂抢任务」下的多页并发加速勾选（默认关闭）。
        pageParallel: {type: 'boolean'},
      },
    },
  },
}, async (req) => {
  try {
    const config = setSchedulerConfig(req.body);
    if (hasSharedConfig()) setSharedConfig({scheduler: config});
    return {ok: true, config};
  } catch (e) { throw new PublicError(400, e?.message || 'SCHED_INVALID'); }
});

// ===== 批量账号统计（导入 xlsx → 逐账号登录查询 → 导出 xlsx）=====
// 上传解析：前端把 xlsx 读成 base64 传来，后端解析出账号/密码列表（不落盘、不进日志）。
app.post('/api/batch/parse', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['file'],
      properties: {file: {type: 'string', minLength: 1, maxLength: 6 * 1024 * 1024}},
    },
  },
}, async (req) => {
  try {
    return {ok: true, ...parseAccountsXlsx(req.body.file)};
  } catch (e) {
    const code = e?.message || 'PARSE_FAILED';
    throw new PublicError(400, code === 'EMPTY_FILE' || code === 'INVALID_XLSX' || code === 'NO_ACCOUNTS_FOUND' ? code : 'PARSE_FAILED');
  }
});
// 逐账号查询：一次处理一个账号（登录拿 tk + 查询统计），前端串行调用以展示进度。
// 用局部 tk，不污染「任务平台」页当前登录的 session；单账号失败只返回该行 error。
app.post('/api/batch/query', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['user', 'pwd', 'st', 'et'],
      properties: {
        user: {type: 'string', minLength: 1, maxLength: 200},
        pwd: {type: 'string', minLength: 1, maxLength: 500},
        owner: {type: 'string', maxLength: 200},
        st: {type: 'string', minLength: 16, maxLength: 19},
        et: {type: 'string', minLength: 16, maxLength: 19},
      },
    },
  },
}, async (req) => {
  const {user, pwd, st, et, owner} = req.body;
  const withOwner = (row) => ({...row, owner: owner ?? ''});
  try {
    return {ok: true, row: withOwner(await batchAccountQuery(user, pwd, st, et))};
  } catch (e) {
    return {ok: false, row: withOwner({user, pwd, st, et, error: e?.detail || e?.code || e?.message || String(e)})};
  }
});
// 导出：把查询结果生成 xlsx，返回 base64 由前端下载。
app.post('/api/batch/export', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['rows'],
      properties: {
        rows: {type: 'array', maxItems: 10000, items: {
          type: 'object', additionalProperties: true,
          properties: {
            user: {type: 'string'}, pwd: {type: 'string'}, owner: {type: 'string'}, st: {type: 'string'}, et: {type: 'string'},
            total: {type: 'integer'}, completed: {type: 'integer'}, rate: {type: 'string'}, error: {type: 'string'},
          },
        }},
        st: {type: 'string'}, et: {type: 'string'},
      },
    },
  },
}, async (req) => ({
  ok: true,
  file: buildResultXlsx(req.body.rows, req.body.st, req.body.et),
  filename: buildExportFilename(req.body.rows, req.body.st, req.body.et),
}));

// ===== V10 批量查询定时任务（每天 HH:mm 批量查询并导出到本地路径）=====
app.get('/api/batch-scheduler', async () => {
  const status = batchSchedulerStatus();
  return {config: status.config, status, schedules: status.schedules};
});
app.put('/api/batch-scheduler', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {
        enabled: {type: 'boolean'},
        time: {type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$'},
        rangeMode: {type: 'string', enum: ['today', 'yesterday', 'month', 'last7', 'custom']},
        st: {type: 'string', maxLength: 19},
        et: {type: 'string', maxLength: 19},
        exportPath: {type: 'string', maxLength: 500},
        accounts: {type: 'array', maxItems: 500, items: {
          type: 'object', additionalProperties: true,
          properties: {user: {type: 'string'}, pwd: {type: 'string'}},
        }},
      },
    },
  },
}, async (req) => {
  try { return {ok: true, config: setBatchScheduleConfig(req.body)}; }
  catch (e) { throw new PublicError(400, e?.message || 'BATCH_SCHED_INVALID'); }
});
// V11.9：总控台可一次保存多个批量查询定时任务（写共享配置，所有实例统一生效）。
app.put('/api/batch-schedules', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['schedules'],
      properties: {schedules: {type: 'array', maxItems: 50, items: {type: 'object', additionalProperties: true}}},
    },
  },
}, async (req) => {
  try { return {ok: true, schedules: setBatchSchedulesConfig(req.body.schedules)}; }
  catch (e) { throw new PublicError(400, e?.message || 'BATCH_SCHED_INVALID'); }
});
// 按任务 id 立即执行一次（总控台弹窗「立即执行一次」用）。
app.post('/api/batch-schedulers/run', {
  schema: {
    body: {type: 'object', additionalProperties: false, required: ['id'], properties: {id: {type: 'string', maxLength: 80}}},
  },
}, async (req) => {
  try { return {ok: true, result: await runBatchScheduleById(req.body.id, {trigger: 'manual'})}; }
  catch (e) { throw new PublicError(400, e?.message || 'BATCH_SCHED_RUN_FAILED'); }
});
app.post('/api/batch-scheduler/run', {
  schema: {
    body: {
      type: 'object', additionalProperties: false,
      properties: {id: {type: 'string', maxLength: 80}},
    },
  },
}, async (req) => {
  try {
    const result = req.body.id
      ? await runBatchScheduleById(req.body.id, {trigger: 'manual'})
      : await runBatchOnce(getEffectiveBatchSchedule(), {trigger: 'manual'});
    return {ok: true, result};
  } catch (e) { throw new PublicError(400, e?.message || 'BATCH_SCHED_RUN_FAILED'); }
});

// ===== V10 多实例编排：列出实例 / 导入账号一键登录全部实例 =====
app.get('/api/instances', async () => ({instances: await listInstances()}));
app.post('/api/task/login-all', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['accounts'],
      properties: {
        accounts: {type: 'array', minItems: 1, maxItems: 500, items: {
          type: 'object', additionalProperties: false, required: ['user', 'pwd'],
          properties: {user: {type: 'string', minLength: 1, maxLength: 200}, pwd: {type: 'string', minLength: 1, maxLength: 500}, owner: {type: 'string', maxLength: 200}},
        }},
      },
    },
  },
}, async (req) => {
  try { return {ok: true, ...(await loginAllInstances(req.body.accounts))}; }
  catch (e) { throw new PublicError(400, e?.message || 'LOGIN_ALL_FAILED'); }
});

// 把当前实例的管理员 Token 注入控制台，实现本机打开即自动登录（服务仅监听 127.0.0.1，
// Token 不对外暴露；用户仍可在控制台退出登录并手动输入）。
// 网页 logo（base64 data URI）随页面内嵌，避免额外的静态资源路由。
let logoDataURI = '';
try { logoDataURI = readFileSync(fileURLToPath(new URL('../console/logo.b64', import.meta.url)), 'utf8').trim(); } catch {}
const consoleHtml = readFileSync(fileURLToPath(new URL('../console/index.html', import.meta.url)), 'utf8')
  .replaceAll('__INSTANCE__', instanceName)
  .replaceAll('__DATA_DIR__', dataRelativeDir)
  .replaceAll('__LOGO__', logoDataURI);
for (const path of ['/', '/console', '/console/']) {
  app.get(path, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
      // 放行本机总控台以 iframe 承载本控制台；iframe 跨端口属跨源，不能用 SAMEORIGIN/none。
      .header('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*")
      .type('text/html; charset=utf-8').send(consoleHtml);
  });
}

app.get('/openapi.json', async () => ({
  openapi: '3.0.3',
  info: {title: 'Naver API', version: '7.0.0', description: '本地独立运行的商品搜索 API（支持多实例 + 任务列表批量提交 + 连接复用加速）'},
  servers: [{url: `http://${host}:${port}`}],
  paths: {
    '/v1/search': {post: {summary: '发起搜索', security: [{bearerAuth: []}], requestBody: {required: true, content: {'application/json': {schema: {type: 'object', required: ['query'], properties: {query: {type: 'string'}, page: {type: 'integer'}, refresh: {type: 'boolean'}}}}}}, responses: {'200': {description: '搜索结果'}}}},
    '/v1/search/{searchId}': {get: {summary: '读取已缓存的分页结果', security: [{bearerAuth: []}], parameters: [{name: 'searchId', in: 'path', required: true, schema: {type: 'string'}}, {name: 'page', in: 'query', schema: {type: 'integer'}}], responses: {'200': {description: '分页结果'}}}},
    '/v1/me': {get: {summary: '当前 Key 信息', security: [{bearerAuth: []}], responses: {'200': {description: 'Key 信息'}}}},
  },
  components: {securitySchemes: {bearerAuth: {type: 'http', scheme: 'bearer'}}},
}));

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopScheduler(); stopBatchScheduler(); void app.close(); });

adminToken();
await app.listen({host, port});
startScheduler();
startBatchScheduler();
console.log(`[naver-api-${instanceName}] 控制台  http://${host}:${port}/`);
console.log(`[naver-api-${instanceName}] 健康检查 http://${host}:${port}/health`);
console.log(`[naver-api-${instanceName}] 管理员 Token 文件: ${dataRelativeDir}/admin-token.txt`);
if (wasTokenGenerated()) console.log(`[naver-api-${instanceName}] 首次生成的管理员 Token 已写入 ${dataRelativeDir}/admin-token.txt，请妥善保存。`);
console.log(`[naver-api-${instanceName}] 传输层: ${transportInfo()} · 数据目录: ${dataRelativeDir}/ · 不使用 Docker`);
