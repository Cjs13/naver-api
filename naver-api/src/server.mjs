import Fastify from 'fastify';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
  getState, save, adminToken, wasTokenGenerated, adminIdentity,
  createKey, findKeyByToken, revokeKey, addLog, publicKeyView, createAdminToken, revokeAdminToken,
  instanceName, dataRelativeDir,
} from './store.mjs';
import {PublicError} from './security.mjs';
import {runSearch} from './search.mjs';
import {transportInfo} from './naver.mjs';
import {createTaskPlatform} from './task-platform.mjs';

const port = Number(process.env.PORT || 18080);
const host = process.env.HOST || '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

const app = Fastify({bodyLimit: 64 * 1024, logger: false});
const hits = new Map();
const taskAccounts = new Map();

function taskFor(req) {
  const id = req.admin.id;
  if (!req.admin.canManageAdminTokens && !getState().adminTokens.some(t => t.id === id && !t.revokedAt)) {
    throw new PublicError(401, 'UNAUTHORIZED');
  }
  if (!taskAccounts.has(id)) taskAccounts.set(id, createTaskPlatform());
  return taskAccounts.get(id);
}

function rateLimit(keyId) {
  const limit = Math.max(1, Number(getState().settings.rateLimit) || 60);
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
    .header('X-Frame-Options', 'DENY')
    .header('Referrer-Policy', 'no-referrer');
  const path = (req.raw.url || '').split('?')[0];
  req.logStart = Date.now();
  if (path.startsWith('/v1/')) {
    reply.header('Cache-Control', 'no-store').header('Vary', 'Authorization');
    if (/[?&](?:api_?key|token)=/i.test(req.raw.url || '')) throw new PublicError(400, 'AUTH_HEADER_REQUIRED');
    const match = /^Bearer (nk_[0-9a-f-]{36}_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    const key = match ? findKeyByToken(match[1]) : null;
    if (!key) throw new PublicError(401, 'UNAUTHORIZED');
    if (rateLimit(key.id)) {
      reply.header('Retry-After', '60');
      throw new PublicError(429, 'RATE_LIMITED');
    }
    req.apiKey = key;
    key.lastUsedAt = new Date().toISOString();
    save();
  }
  if (path.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
});

app.addHook('preValidation', async (req) => {
  if (!(req.raw.url || '').startsWith('/api/')) return;
  const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  req.admin = match ? adminIdentity(match[1]) : null;
  if (!req.admin) throw new PublicError(401, 'UNAUTHORIZED');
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
  keyId: req.apiKey.id, name: req.apiKey.name, prefix: req.apiKey.prefix,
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
    demo: Boolean(state.settings.demo),
    sessionReady: Boolean(state.settings.sessionHeaders?.cookie),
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
app.get('/api/settings', async () => ({settings: getState().settings}));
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
  return {ok: true};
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
app.post('/api/task/auto/stop', async (req) => taskFor(req).autoStop());

const consoleHtml = readFileSync(fileURLToPath(new URL('../console/index.html', import.meta.url)), 'utf8')
  .replaceAll('__INSTANCE__', instanceName)
  .replaceAll('__DATA_DIR__', dataRelativeDir);
for (const path of ['/', '/console', '/console/']) {
  app.get(path, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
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

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  for (const task of taskAccounts.values()) task.dispose();
  void app.close();
});

const token = adminToken();
await app.listen({host, port});
console.log(`[naver-api-${instanceName}] 控制台  http://${host}:${port}/`);
console.log(`[naver-api-${instanceName}] 健康检查 http://${host}:${port}/health`);
console.log(`[naver-api-${instanceName}] 管理员 Token: ${token}`);
if (wasTokenGenerated()) console.log(`[naver-api-${instanceName}] 首次生成的管理员 Token 已写入 ${dataRelativeDir}/admin-token.txt，请妥善保存。`);
console.log(`[naver-api-${instanceName}] 传输层: ${transportInfo()} · 数据目录: ${dataRelativeDir}/ · 不使用 Docker`);
