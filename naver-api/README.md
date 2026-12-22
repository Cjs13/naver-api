# Naver API（独立版 V10）

本地运行的商品搜索 API + 单页管理控制台。无 Docker、无 PostgreSQL、无构建步骤。支持一台电脑多开（不同端口），并可一键把配置同步给所有实例。

## 运行

```bat
npm install
npm start
```

打开 <http://127.0.0.1:18080/>，管理员 Token 在 `data/<实例名>/admin-token.txt`（默认实例名 `default`）。

环境变量：`PORT`（默认 18080）、`HOST`（默认 127.0.0.1）、`NAVER_INSTANCE`（实例名）、`NAVER_DATA_ROOT`（data 根目录）。

## 目录

| 路径 | 说明 |
| --- | --- |
| `src/server.mjs` | Fastify 服务、鉴权、路由（含 V10 同步/登录/批量调度接口） |
| `src/search.mjs` | 搜索编排、缓存与演示数据 |
| `src/naver.mjs` | Naver 搜索页适配器（cycletls 可用时使用，否则回退 undici） |
| `src/bootstrap.mjs` | 解析上游页面中的 Flight 数据 |
| `src/product.mjs` | 商品字段映射 |
| `src/store.mjs` | 本地 JSON 存储 + 跨实例共享配置/共享请求头 |
| `src/scheduler.mjs` | 按指定日期时间自动启停「自动循环」 |
| `src/batch-scheduler.mjs` | V10 批量查询定时任务：每天 HH:mm 查询并导出 xlsx |
| `src/instance-registry.mjs` | V10 实例注册表：枚举实例并一键分发登录账号 |
| `src/task-platform.mjs` | 任务平台登录/领取/提交/自动循环/批量查询 |
| `src/account-xlsx.mjs` | xlsx 账号导入与结果导出 |
| `src/security.mjs` | 哈希、Token、错误类型 |
| `console/index.html` | 单页控制台（原生 HTML/CSS/JS） |
| `data/` | 运行时生成：Key、设置、缓存、日志、管理员 Token、共享配置 |
| `.legacy/` | 旧 Docker / PostgreSQL / React 后台归档，不参与运行 |

## V10 共享配置

- `data/_shared-config.json`：接口设置、自动循环定时任务、批量查询定时任务。
- `data/_shared-session-headers.json`：Naver 搜索页请求头（V7.5 起）。
- 两份文件在所有实例的共同 `data` 根目录，运行时读取、立即生效；清除共享后各实例回退自己的 `store.json`。
- API Key、管理员 Token、任务登录态不共享。

## API

全部 `/v1/*` 接口使用 `Authorization: Bearer <API Key>`。

```bash
# 发起搜索
curl -s http://127.0.0.1:18080/v1/search \
  -H "Authorization: Bearer nk_..." \
  -H "Content-Type: application/json" \
  -d '{"query":"无线耳机","page":1}'

# 读取缓存分页
curl -s "http://127.0.0.1:18080/v1/search/<searchId>?page=2" -H "Authorization: Bearer nk_..."

# 当前 Key
curl -s http://127.0.0.1:18080/v1/me -H "Authorization: Bearer nk_..."

# 健康检查（无需鉴权）
curl -s http://127.0.0.1:18080/health
```

`POST /v1/search` 参数：`query`（1–100 字符）、`page`（1–1000，默认 1）、`refresh`（默认 false）。

响应字段：`searchId`、`query`、`page`、`pageSize`、`products`、`total`、`hasMore`、`cached`、`source`（`live` / `demo`）、`transport`。

错误码：`401 UNAUTHORIZED`、`400 INVALID_REQUEST`、`409 SESSION_NOT_CONFIGURED` / `SOURCE_*`、`429 RATE_LIMITED`、`502 SOURCE_*`。

## 管理接口

全部 `/api/*` 使用 `Authorization: Bearer <管理员 Token>`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/login` | 校验 Token |
| GET | `/api/overview` | 概览统计 |
| GET/POST | `/api/keys` | 列出 / 创建 Key |
| DELETE | `/api/keys/:id` | 吊销 Key |
| GET | `/api/logs` | 调用日志 |
| GET/PUT | `/api/settings` | 读取 / 更新设置 |
| POST | `/api/test` | 用管理员身份调试搜索 |
| GET/PUT/DELETE | `/api/shared-headers` | 全局共享请求头 |
| GET/PUT/DELETE | `/api/shared-config` | 全局共享配置 |
| POST | `/api/sync-now` | 一键同步当前实例配置到所有实例 |
| GET | `/api/scheduler` | 自动循环定时任务 |
| PUT | `/api/scheduler` | 保存自动循环定时任务 |
| GET/PUT | `/api/batch-scheduler` | 批量查询定时任务配置与状态 |
| POST | `/api/batch-scheduler/run` | 立即执行一次批量查询导出 |
| GET | `/api/instances` | 列出已知实例（端口/运行状态/Token 可读性） |
| POST | `/api/task/login-all` | 导入 xlsx 账号后一键登录所有实例 |

## 测试

```bat
npm test
```
