// 手机版精简服务端：只保留「登录 + 自动循环领单 + 定时器」，去掉搜索/导出/控制台/批量接口。
// 与桌面版同一套领单逻辑（task-platform + scheduler），改动的只是路由表面积。
import Fastify from 'fastify';
import {
  getState, save, adminToken, wasTokenGenerated, verifyAdminToken, addLog,
  instanceName, dataRelativeDir,
} from './store.mjs';
import {PublicError} from './security.mjs';
import {transportInfo} from './naver.mjs';
import {
  taskStatus, taskLogin, taskLogout, autoStatus, autoStart, autoStop,
} from './task-platform.mjs';
import {
  getSchedulerConfig, setSchedulerConfig, schedulerStatus, startScheduler, stopScheduler,
} from './scheduler.mjs';

const port = Number(process.env.PORT || 18080);
const host = process.env.HOST || '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

const app = Fastify({bodyLimit: 256 * 1024, logger: false});

// 只保留 /api/* 的管理员 Token 校验（手机版没有对外 /v1 接口，也没有控制台）
app.addHook('onRequest', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  const path = (req.raw.url || '').split('?')[0];
  req.logStart = Date.now();
  if (path.startsWith('/api/')) {
    reply.header('Cache-Control', 'no-store');
    const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!match || !verifyAdminToken(match[1])) throw new PublicError(401, 'UNAUTHORIZED');
  }
});

app.addHook('onResponse', async (req, reply) => {
  const path = (req.raw.url || '').split('?')[0];
  if (!path.startsWith('/api/task/')) return;
  addLog({method: req.method, path, status: reply.statusCode, durationMs: Date.now() - (req.logStart || Date.now())});
  save();
});

app.setErrorHandler((error, req, reply) => {
  if (error instanceof PublicError) {
    return reply.code(error.status).send({error: {code: error.code, message: error.detail || error.code}});
  }
  if (error && typeof error === 'object' && 'validation' in error) {
    return reply.code(400).send({error: {code: 'INVALID_REQUEST', message: '参数不正确'}});
  }
  console.error('[naver-mobile]', error);
  return reply.code(500).send({error: {code: 'INTERNAL_ERROR', message: '服务内部错误'}});
});

app.get('/health', async () => ({status: 'ok', instance: instanceName, port, transport: transportInfo()}));

app.get('/api/task/status', async () => taskStatus());
app.post('/api/task/login', {
  schema: {
    body: {
      type: 'object', additionalProperties: false, required: ['user', 'pwd'],
      properties: {
        user: {type: 'string', minLength: 1, maxLength: 200},
        pwd: {type: 'string', minLength: 1, maxLength: 500},
      },
    },
  },
}, async (req) => taskLogin(req.body.user, req.body.pwd));
app.post('/api/task/logout', async () => taskLogout());

app.get('/api/task/auto/status', async () => autoStatus());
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
}, async (req) => autoStart(req.body));
app.post('/api/task/auto/stop', async () => autoStop());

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
      },
    },
  },
}, async (req) => {
  try { return {ok: true, config: setSchedulerConfig(req.body)}; }
  catch (e) { throw new PublicError(400, e?.message || 'SCHED_INVALID'); }
});

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stopScheduler(); void app.close(); });

const token = adminToken();
await app.listen({host, port});
startScheduler();
console.log(`[naver-mobile-${instanceName}] :${port} 传输层 ${transportInfo()} · 数据 ${dataRelativeDir}/ · token ${token.slice(0, 6)}…`);
if (wasTokenGenerated()) console.log(`[naver-mobile-${instanceName}] 新生成 token 已写入 ${dataRelativeDir}/admin-token.txt`);
