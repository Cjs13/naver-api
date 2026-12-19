# Windows 使用说明（独立版）

## 1. 运行环境

- Windows 11 x64（其他 Windows 版本未专门验证）
- Node.js **>= 20**（不再要求 26.x）
- **不需要 Docker Desktop，不需要 WSL 2，不需要 PostgreSQL**

## 2. 安装与启动

### 最简单：双击总控台

根目录**只有 `总控台.cmd` 一个 CMD**，双击后在同一窗口完成所有操作：

| 菜单项 | 作用 |
| --- | --- |
| `1) 多开实例` | 输入数量，自动分配不同端口并全部启动（数量填 `1` 即启动单个实例，可选打开控制台） |
| `2) 停止实例` | 输入 `0` 全部停止 / 输入序号停止指定 |
| `3) 查看实例列表 / 状态详情` | 查看 PID、端口、数据目录与日志 |
| `4) 打开历史实例` | 含已停止的实例，重新启动并登录 |
| `5) 清除实例数据` | 输入 `0` 全部清除 / 输入序号清除指定 |

> 打开控制台已并入启动流程：菜单 `1` 启动后可选打开全部控制台，菜单 `4` 打开历史实例时也会自动打开。

完整说明见 `安装部署教程.md` 第 15 节。

### 命令行

```bat
npm run setup     :: 安装 naver-api 依赖（只需一次）
npm start         :: 启动服务
npm run stop      :: 停止服务
npm run status    :: 查看状态
```

PowerShell 也可用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\windows\windows.ps1 -Action setup
powershell -NoProfile -ExecutionPolicy Bypass -File .\windows\windows.ps1 -Action start
```

服务默认只监听 `127.0.0.1:18080`。要改端口：`set PORT=18081 && npm start`。

## 3. 进入控制台

1. 打开 <http://127.0.0.1:18080/>。
2. 输入管理员 Token：首次启动时会打印在终端，之后保存在 `naver-api\data\admin-token.txt`。输入一次后浏览器会记住。
3. 控制台功能：
   - **概览**：服务状态、Key 数量、调用次数、30 秒接入示例
   - **快速调试**：直接发起搜索，查看完整 JSON
   - **API Key 管理**：创建/复制/吊销 Key（明文只显示一次）
   - **调用日志**：最近 200 条请求
   - **接口设置**：Naver 请求头、代理、缓存、限流、演示模式
   - **接口文档**：端点与 curl 示例

## 4. 两种数据模式

### 演示数据模式（推荐先试用）

在「接口设置」勾选「演示数据模式」并保存。此时调用 `/v1/search` 会返回明确标记为 `source: "demo"` 的示例商品，可立即验证接入流程，不会访问 Naver。

### 实时采集模式

1. 关闭演示模式。
2. 在「接口设置」的「Naver 搜索页请求头」中填入 JSON，至少包含：

```json
{
  "cookie": "从已登录 Naver 搜索页复制的完整 Cookie",
  "user-agent": "浏览器 User-Agent",
  "x-nstore-pagesession-id": "页面会话 ID"
}
```

3. 可选：填写代理（如 `http://127.0.0.1:7890`）。
4. 保存后调用搜索接口。若会话失效或被源站拦截，接口返回 `409 SOURCE_HTTP_403` / `SOURCE_CHALLENGE`，需更新请求头。

请求头以明文保存在 `naver-api\data\store.json`，请限制该文件访问权限，不要外发。

## 5. API 快速使用

创建 Key 后：

```bat
curl -s http://127.0.0.1:18080/v1/search -H "Authorization: Bearer nk_你的Key" -H "Content-Type: application/json" -d "{\"query\":\"无线耳机\"}"
```

主要接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查（无需鉴权） |
| POST | `/v1/search` | 发起搜索，`{"query":"...","page":1,"refresh":false}` |
| GET | `/v1/search/{searchId}?page=1` | 读取已缓存的分页结果 |
| GET | `/v1/me` | 当前 Key 信息 |
| GET | `/openapi.json` | OpenAPI 描述 |

鉴权：`Authorization: Bearer <API Key>`，不支持 URL 参数传 Key。默认限流 60 次/分钟（可在设置里调整）。

## 6. 数据与文件

- `naver-api/data/store.json` — Key、设置、搜索缓存、调用日志（JSON，原子写入）
- `naver-api/data/admin-token.txt` — 管理员 Token
- `.windows/api.log` — 服务输出日志
- `.windows/api.pid` — 运行中的进程号

停止服务只结束进程，不删除数据。备份时复制整个 `naver-api/data/` 目录即可。

## 7. 任务平台

控制台左侧「任务平台」页把对接文档的三个接口串成一条流程：

1. **登录**：输入任务平台账号密码 → 取 `tk`（只保存在服务进程内存，不写盘）
2. **领任务**：拿到 `task.id`、`task.link`、`pageList` 和截止时间
3. **提交当前任务**（手动）：按 `pageList` 逐页抓取 link 的原始 JSON 作为 `res.data` 提交；见 `task complete` 立即停止，不硬按页数跑完
4. **自动循环**：设置「目标数量」和「任务间隔」后启动，服务自动重复「领任务 → 逐页提交」直到完成指定数量的任务；目标填 `0` 表示一直循环，点「停止」在当前任务结束后退出

关于终止规则：每个任务无论 `pageList` 是 1、2 还是 3 页，都从第一页开始提交，**一旦某页返回 `task complete` 就立即停止该任务**，不再抓取/提交后续页（例如第一页就 `task complete`，第二页根本不会去采集）。自动循环据此判断任务是否真正完成并计入「完成数」。

关键点：

- 失败也返回 HTTP 200，靠 `res.code` 判断；错误码直接显示给操作者
- `pagingIndex` 与提交页码一一对应（1→1、2→2、3→3）；`res.link` 用领取时的原始 link
- 抓取 link 使用「接口设置」里的 Naver 请求头，需先配置有效会话；直连被源站拦截时返回 `TASK_NAVER_418`
- 账号密码与 `tk` 不进入调用日志、不写入数据文件；服务重启后需重新登录
- 领到任务后 6 分钟内要提交完，页面显示剩余秒数

对应的管理接口（均需管理员 Token）：`GET /api/task/status`、`POST /api/task/login`、`POST /api/task/logout`、`POST /api/task/take`、`POST /api/task/fetch`、`POST /api/task/submit`。自动循环接口：`GET /api/task/auto/status`、`POST /api/task/auto/start`（body `{"target":数量,"intervalMs":间隔毫秒}`）、`POST /api/task/auto/stop`。自动循环状态只在进程内存，服务重启后清空。任务平台地址默认 `https://nlz.hauishbsjdc.com`，可用环境变量 `TASK_PLATFORM_BASE` 覆盖（联调用）。

## 8. 与原版的关系

原 Docker + PostgreSQL + React 管理后台已归档到 `naver-api/.legacy/` 和 `windows/.legacy-docker/`，**不再运行**。原来的 `.windows/secrets`、Docker 卷和平台凭证未迁移、未删除；如需清理请自行确认后处理。

旧的平台自动化连接器（`platform-client/`）保留，与 API 服务独立，可按需使用。
