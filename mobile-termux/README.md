# Naver 采集 · 手机版（Android / Termux）

主仓库的**手机端精简部署包**：只保留「登录 + 自动循环领单 + 定时器」，裁掉搜索、商品映射、Excel 导出、批量查询、网页控制台、`/v1` 对外接口，资源占用小，适合在旧安卓手机上常驻。
领单逻辑与桌面版完全一致（`task-platform.mjs` + `scheduler.mjs`），只是路由表面积更小（`mobile-server.mjs`）。

## 目录结构

```
mobile-termux/
├── package.json              # 手机版独立依赖（fastify / undici / cycletls）
├── src/
│   ├── mobile-server.mjs     # 精简服务端：只暴露 health / login / auto / scheduler 路由
│   ├── scheduler.mjs         # 定时窗口
│   ├── task-platform.mjs     # 任务平台对接（与桌面版同源）
│   ├── naver.mjs             # 传输层（cycletls 指纹 / undici 回退）
│   ├── store.mjs / security.mjs / contracts.mjs / bootstrap.mjs
│   └── task-template.json    # 提交模板（与桌面版一致）
└── mobile/
    ├── accounts.example.json # 账号清单示例，复制为 accounts.json 后填写
    ├── start.mjs             # 一键拉起全部（或指定）实例 + 登录 + 定时器 + 开循环
    ├── status.mjs            # 查看每个实例状态 / 测速率
    ├── collect.mjs           # 汇总完成率与单分钟速率，写 .run/sample.json
    ├── stop.mjs              # 停止全部实例
    └── watch.mjs             # 守护进程：掉线自动重登重开
```

## 安装（Termux）

1. 安装 **F-Droid 版 Termux**（或 GitHub releases 的 `arm64-v8a` apk），打开后先更新：

```bash
pkg update -y && pkg upgrade -y
pkg install -y nodejs-lts
node -v          # 需要 v20 或更高
```

2. 把本目录连 `node_modules`（或 `npm install --omit=dev` 安装依赖）放到手机 `~/naver-mobile`，确保指纹二进制可执行：

```bash
cd ~/naver-mobile
npm install --omit=dev
chmod +x node_modules/cycletls/dist/index-arm64
ls -l node_modules/cycletls/dist/
```

3. 自检指纹是否生效（必须显示 `cycletls`，而不是 `undici-fallback`）：

```bash
PORT=19099 NAVER_INSTANCE=shop01 node src/mobile-server.mjs &
sleep 5
curl -s http://127.0.0.1:19099/health
# 期望：{"status":"ok","instance":"shop01","port":19099,"transport":"cycletls"}
pkill -f mobile-server
```

如果显示 `undici-fallback`：`chmod +x` 没生效或二进制缺失；指纹不对账号容易判异常，先修好再跑。

## 配置账号

```bash
cp mobile/accounts.example.json mobile/accounts.json
# 编辑 mobile/accounts.json：填 name / user / pwd / port，可设 intervalMs、startTime、stopTime
```

- `intervalMs`：领取间隔，默认 500ms
- `startTime` / `stopTime`：定时窗口（`YYYY-MM-DDTHH:mm` 本地时间）；留空则不定时
- 每个实例首次启动会在 `data/<name>/` 生成 `admin-token.txt`（本地管理口令）和 `store.json`，**不要删**

## 开跑

```bash
cd ~/naver-mobile
termux-wake-lock

# 1) 拉起全部实例 + 登录 + 定时器 + 开循环
node mobile/start.mjs

# 只跑指定账号
node mobile/start.mjs shop01,shop02

# 2) 看状态
node mobile/status.mjs
node mobile/status.mjs 180     # 3 分钟速率采样

# 3) 汇总完成率 / 单分钟速率（可重复执行，写 .run/sample.json 便于对比）
node mobile/collect.mjs

# 4) 守护（另开一个 Termux 会话，掉线自动重登重开）
node mobile/watch.mjs 60

# 5) 收工
node mobile/stop.mjs
```

多会话：Termux 左滑出侧栏 → `NEW SESSION`，一个跑 `start.mjs`，一个跑 `watch.mjs`。

## 手机保活要点（ColorOS / 各家系统通用）

1. `termux-wake-lock`（每次开跑前）
2. 系统设置 → 应用管理 → Termux → 耗电管理 → 允许后台高耗电 / 不限制
3. 关闭「睡眠待机优化」、关闭省电模式
4. 最近任务卡片里锁定 Termux
5. 插着充电器跑；实例多时注意手机发热

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `transport` 显示 `undici-fallback` | 二进制没执行权限 / 缺失 | `chmod +x node_modules/cycletls/dist/index-arm64` |
| 登录失败 `TASK_NETWORK` | 切网、并发登录偶发 | 重跑 `node mobile/start.mjs <名字>`，2–4 次内必过 |
| `EADDRINUSE` | 上一个进程没退 | `node mobile/stop.mjs` 或 `pkill -f mobile-server` |
| 完成数一直是 0 但拒绝很多 | 平台当前不放单（正常现象） | 用 `node mobile/status.mjs 180` 看速率，或等放单时段 |
| 跑几小时后全停 | 被系统冻结/杀掉 | 检查保活设置，确认 `watch.mjs` 在跑 |
| 手机发烫/耗电快 | N 个 Node 进程常驻 | 正常；减少账号数可降温 |

## 说明

- 每个实例的 `data/<name>/` 只保存本地管理口令与会话头，**任务平台登录态只在进程内存中，不落盘**
- `mobile-server.mjs` 与桌面版 `server.mjs` 共用同一套 `task-platform.mjs` 与 `scheduler.mjs`，提交的数据为完整模板（与桌面版一致）
