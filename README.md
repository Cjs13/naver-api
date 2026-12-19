# ww · Windows V11.21 多成员版

运行总控台后，在实例页输入该实例的管理员 Token（位于 naver-api/data/实例名/admin-token.txt）。不再向匿名页面注入主管理员令牌。主管理员在页面顶部「管理员 Token」签发和撤销成员令牌。成员任务会话、运行状态及日志按令牌隔离；跨实例操作和定时配置限主管理员。旧版自动登录说明不适用于 ww。

# 获取数据 · Windows 独立版 V10

本地 API 服务 + 单页控制台，**不需要 Docker、不需要 PostgreSQL、不需要逐台配置**。多实例（不同端口）共用一份「共享配置」：配置好任意一台，一键同步全部实例。

## V11 内置浏览器版（单文件 exe）

除本目录部署包外，另提供 V11 单文件 exe（`../NaverAPI-内置浏览器版V11/NaverAPI.exe`）：内嵌 Node 运行时 + 全部代码 + WebView2 内置浏览器窗口，双击即弹出独立软件窗口（单窗口、多实例作为标签页），不再依赖外部 Edge/Chrome，源码不再明文散落。详见随包《使用说明.md》。

V11.1 补充：专属 logo 已用于总控台、标签栏、实例控制台与 exe 软件图标；首次运行弹出原生安装向导（安装路径可选 + 释放进度条），`NAVER_AUTO_INSTALL=1` 可无人值守；总控台「安装路径」可随时更换目录并迁移数据。实现见 `launcher/main.go`、`launcher/wizard_windows.go`，向导在独立 `--setup` 辅助进程中运行以避免影响实例派生。

V11.2 补充：以 GUI 子系统编译，双击不再闪出黑色控制台窗口；实例控制台移除「API Key 管理」（无需创建 Key，管理员 Token 可直接调用 `/v1/*`），概览页改为「当前实例 / 快速接入」；修复实例控制台左上角 logo 因 CSP 未放行 `data:` 图片而加载失败。版本标记 `NaverAPI-Embedded-V11.2`，覆盖旧 exe 会静默重释放运行环境并保留账号数据。

V11.3 补充：总控台实例列表支持分页（每页 10/20/50/100 条、页码与跳页）与筛选（实例名称模糊搜索、运行中/已停止状态），筛选分页基于本地缓存即时重绘，状态未变化时自动刷新不重绘表格。实现见 `windows/gui/index.html` 的 `filteredRows()` / `renderTable()` / `renderPager()`。

V11.4 补充：「快速操作」起始端口固定 18081 且只读，与多开数量互换位置；新增「▶ 启动全部」（`GET/POST /api/start-all`，复用 `windows/manage.mjs` 的 `startAllInstances()`），按原端口与数据目录启动所有已停止实例。**关闭窗口需先停止全部实例**：`launcher/main.go` 的 `installCloseGuard()` 拦截原生 `WM_CLOSE`，壳页 `windows/gui/shell.html` 转发退出请求，总控台弹出确认框（「一键关闭全部实例」/「取消」），确认后轮询 `/api/state` 等到运行实例为 0 才调用 `exitApp` 放行退出。

V11.5 补充：① 总控台实例列表加升降排序（`fSort` + `naturalCmp` 自然数字序）；② 系统设置「自定义固定时间」默认今天全天（`defaultCustomRange()` + 后端 `todayRange()` 兜底）；③ 多实例同步导入账号**分页展示**（`msPageSize`/页码/跳页），`loginAllInstances()` 去掉取模循环复用，账号少于实例时只登录前 N 个并返回 `skipped/skippedInstances`，前端同步提示；④ 总控台新增「▶ 开启自动循环」「■ 停止自动循环」，`windows/gui-server.mjs` 的 `taskAutoAll()` 用各实例管理员 Token 调用 `/api/task/auto/start|stop`，端点为 `/api/task-auto/start|stop`。

V11.6 补充：实例控制台「任务平台」新增**狂抢任务**（`rushStartBtn`）。后端 `naver-api/src/task-platform.mjs` 增加 `rushStart/rushStop/rushStatus` 与两个并行循环：`rushTakeLoop()` 持续抢任务，`rushSubmitLoop()` 用 worker 池（最多 `maxPending`，默认 5）**并发提交**多个任务；`rushPendingCount()` 统计在途任务，达到上限时领取循环等待提交释放名额。为支持并发，`pageLink/taskLinkParams/taskFetchPage/taskSubmitPage/taskSubmitAll` 改为显式传 `task`，不再临时改写全局 `session.task`。端点 `/api/task/rush/status|start|stop`（start 可传 `target/intervalMs/maxPending`）；控制台 `paintRush()` 展示在途/上限、并发提交中、已领取/完成/失败与日志，轮询同时拉两个 status，「停止」按钮同时停自动循环与狂抢。狂抢与自动循环互斥。
V11.7 补充：狂抢任务提交侧改为 **FIFO 优先队列**（`rushQueue` + `rushDispatch()`），保证先领取的任务先提交；新增 `submitConcurrency`（默认 5，1~20）与 `pageParallel`（默认 true，同一任务多页 `Promise.allSettled` 并发提交）以**增强提交并发与速度**；`rushNotify()/rushWaitEvent()` 事件驱动取代 100/120ms 轮询，`rushActive` worker 池完成即补位，`rushPendingCount()` 改为 O(1) 队列长度。状态新增 `submitConcurrency/pageParallel/queue`，控制台加「提交并发」输入与「多页并发加速」勾选，面板显示 FIFO 队列；`rush/start` 端点接受两个新参数。

V11.8 补充：狂抢任务新增**领取任务线程控制** `takeConcurrency`（默认 1，1~20，0=默认），领取侧 `rushTakeLoop()` 改为按 `takeConcurrency` 启动 N 个 `rushTakeWorker()` 并发抢任务，与提交侧的 worker 池相互独立，可分别调领取速度和提交速度；新增 `rushTakeReserved` **在途名额预约**（发请求前占位、返回后转实际入队），`rushPendingCount()` = 预约 + 队列 + 提交中，保证多线程同时抢也不突破 `maxPending=5` 上限；`rushStatus()` 新增 `takeConcurrency/taking`，控制台加「领取线程（狂抢）」输入与面板「领取线程 / 正在领取」，`rush/start` schema 接受 `takeConcurrency`，越界返回 `TASK_RUSH_INVALID_TAKE_CONCURRENCY`。默认单线程领取与旧版行为一致。

V11.9 补充：**总控台集中化**。「快速操作」改三行排版（实例控制 4 按钮 / 任务循环 4 按钮 / 设置弹窗 4 按钮），新增 `/api/task-rush/start|stop` 对所有运行中实例一键启停狂抢任务；`taskEngineAll()` 泛化编排自动循环与狂抢。**点停止后不再领取新任务，已领取任务全部提交完成才退出**：`autoStop()` 只阻止下一轮领取，`taskSubmitAll()` 不再因 `runnerStop` 中断，`rushStop()` 原本已 drain 在途任务，定时任务到停止时间同样遵循。新增 `/api/console/*` 端点：`config`（一次性读共享配置/实例/默认参数）、`settings`、`shared-headers`、`scheduler`、`schedules`、`sync-now`、`shared-config/clear`、`shared-headers/clear` 与通用 `proxy`；总控台直接读写 `dataRoot/_shared-config.json` 与 `_shared-session-headers.json`，配置不依赖实例运行即对所有实例（含以后新建）生效。四个弹窗分别迁移「接口设置」「系统设置·定时任务」「系统设置·批量查询定时任务」「多实例同步」全部功能。后端 `scheduler.mjs` 增 `mode`（`auto`/`rush`，勾选二选一，签名含 mode，状态暴露 mode）；`batch-scheduler.mjs` 增 `batchSchedules` 数组多任务（`setBatchSchedulesConfig`/`getEffectiveBatchSchedules`/`runBatchScheduleById`，每任务独立 firedKey/runner/lastRun），`store.mjs` 的 `setSharedConfig` 保留该数组；`server.mjs` 增 `PUT /api/batch-schedules`、`POST /api/batch-schedulers/run`。

V11.10 补充：①修复总控台在设置弹窗内点删除/确认时确认框被弹窗遮挡：`#mask` z-index 80、`#exitMask` 85，高于功能弹窗 `panelMask` 的 50，toast 提到 95。②狂抢任务在途上限可配置且默认改为 **10**（`RUSH_DEFAULT_MAX_PENDING = 10`，1~20）：实例控制台新增「在途上限（狂抢）」输入（默认 10）、提交并发默认同步为 10；总控台「⚡ 开启狂抢任务」改为参数弹窗（在途上限/领取线程/提交并发/目标数量/任务间隔/多页并发加速，记住上次设置），`taskEngineAll` 启动时把参数 POST 给各实例（`gui-server` 转发 `maxPending`）。③壳页标签栏支持多实例：标签区改为独立横向滚动容器，新增「‹ / ›」左右滚动按钮、鼠标滚轮横向滑动、新开/激活标签自动滚入视野；新增「☰ 全部 N」下拉菜单可搜索实例名称或端口并点击跳转；`open-tabs` 一次打开几十个实例时先静默创建再统一重绘，避免重复渲染卡顿。

V11.11 补充：①实例控制台「任务平台 → 4. 自动循环 / 狂抢任务」的「目标数量」「任务间隔(秒)」默认 0 且前端不展示；第 3 卡与运行日志只显示最近 2 条。②实例控制台「系统设置·定时任务」去掉「同步本实例配置 → 全部实例」；实例控制台与总控台「接口设置」去掉「一键同步配置到所有实例（V10）」，并默认隐藏代理 / 缓存分钟 / 每分钟限流 / 最大页数 / 演示数据模式输入（保留默认值，仍可保存）。③**停止收尾 drain 引擎**：自动循环 / 狂抢任务收到停止指令后不再领取，改由 drain 以官方任务表为准，按领取时间从早到晚逐个提交；单个任务最多连续重试 3 次，仍失败就转下一个；一轮结束后若仍有任务且勾选「轮循重试」，则开始下一轮，直到任务表清零才真正停止。新增 `/api/task/drain/status|config`（`drainStopSchema` 允许 stop 带 `roundRobinRetry`），`autoStatus/rushStatus` 暴露 `drain` 字段；总控台新增 `/api/task-drain/status|config` 汇总所有实例收尾状态并透传开关。④停止时弹出**非阻塞提示浮层**，显示任务表未提交任务数与「轮循重试」勾选，提交继续照常进行，提交完自动关闭。

V11.12 补充：①实例控制台左侧导航只保留「概览 / 任务平台 / 系统设置」，隐藏「快速调试 / 调用日志 / 接口设置 / 批量查询 / 多实例同步 / 接口文档」（配置与同步登录统一在总控台弹窗操作）；左侧导航固定不滚动，仅右侧内容区滚动（`.layout` 锁定 100vh，`.sidebar` `overflow:hidden`，`.main` `overflow-y:auto`）。②**批量查询搬到总控台**：快速操作第三行新增「批量查询」按钮，弹窗内完整保留导入 xlsx 账号、时间范围（今天/本月）、串行查询/停止、结果表与导出 xlsx，调用经 `/api/console/proxy` 转发到运行中实例的 `/api/batch/parse|query|export`。③总控台「账号同步登录」弹窗去掉「共享配置状态」与「已启动的实例」板块；「接口设置」弹窗去掉「已启动的实例」板块。

V11.13 补充：①实例控制台左侧导航只保留「任务平台」（「概览」「系统设置」不再展示），登录后默认进入任务平台；②总控台「接口设置」弹窗去掉「共享配置状态」板块，仅保留全局共享请求头与接口参数；③任意弹窗（确认框 / 退出确认 / 狂抢参数 / 功能弹窗）打开时锁定背景页面滚动，关闭全部弹窗后恢复；④去掉总控台右上角「安装路径」按钮与壳页标签栏最左上角图标，改为给原生窗口标题栏左上角设置应用图标（`NewWithOptions` + `IconId: 1`）。

V11.14 补充：①总控台「开启狂抢任务」参数弹窗与「定时任务」弹窗均不再展示「目标数量」「任务间隔」，固定默认 0（不限 / 无间隔）。②「定时任务」按控制对象二选一动态展示：选「启动自动循环」只显示启动/停止时间；选「狂抢任务」额外显示「在途上限（1~20）」「领取线程（1~20）」「提交并发（1~20）」，保存后到点由 `rushStart` 按这些参数启动（配置签名含三者，改参数可重新触发）。`/api/scheduler` 的 PUT schema 与总控台 `cleanScheduler` 同步支持并校验这三个参数。③修复狂抢停止瞬间「在途任务 / 正在领取」短时出现 -1 的问题：领取预约名额改为非负递减、在途计数与状态统一钳制为 0，实例控制台展示也做非负处理。

V11.15 补充（提交链路提速与可观测）：①**提交连接池与通用池分离**——提交每页要上传约 390KB 数据，原来与登录/列表/领取共用一个 undici Agent，大 body 会占住连接队列把轻量 GET 一起拖慢；现拆成 `agent` / `submitAgent` 两个池（代理变更时同步重建），`platformRequest` 用 `pool:'submit'` 选池。②**模板构造单次扫描**：占位符替换由 7 次全量 `split().join()`（每次遍历约 390KB）改为一次 `replace(TPL_TOKEN_RE, ...)`，实测每页 2.608ms → 0.386ms；内置模板骨架是本地常量，去掉每页多余的 `JSON.parse` 校验（约 2.576ms），注入式抓取器仍保留校验。③**提交专用超时 12s**（原 20s），避免慢请求挂死白占 `submitConcurrency` 名额。④**提交链路观测**：`taskSubmitStats()` 记录次数、上传字节数、本地构造耗时、官方往返耗时（平均/峰值）、超时/失败数；`autoStatus`/`rushStatus` 暴露 `submit` 字段，新增 `GET /api/task/submit/stats`，实例控制台狂抢面板新增「提交链路（官方往返）」一格显示平均/峰值耗时、单次上传体积、超时次数。

V11.16 补充（提升提交吞吐）：实测 63 实例同时跑狂抢时，官方提交平均往返 7.4~8.4s、超时率 35~50%（峰值恰好撞在 12s 超时线），领取端 10 线程高频返回 `TASK_INVALID`，导致「已领取」持续增长而「已完成」跟不上。①**失败任务有界重试**：新增 `rushFailTask()` 与 `RUSH_MAX_SUBMIT_RETRIES=3`，超时/异常/未完成的任务按 300/600/900ms 退避后 `unshift` 回队头（老任务优先于新抢的），取代 `rushDiscarded` 的永久放弃；停止时统一取消待回队定时器。②**慢页不再拖住整个任务**：`pageParallel` 由 `Promise.allSettled` 等全部页改为任一页 `taskComplete` 立即收工，剩余页请求后台自然结束，避免一个超时页白占 `submitConcurrency` 名额 8~12 秒。③**领取失败自适应退避**：连续 `TASK_INVALID` 按 300/600/1200/2400/3000ms 退避，任一线程抢到即重置，消掉多线程高频空转。④**提交超时 12s → 8s**，快速失败并交给重试。⑤统计新增 `retried`/`discarded`，`rushStatus` 暴露 `queued`/`retrying`/`discarded`，狂抢面板显示「排队待提交 / 重试中 / 已放弃」与提交链路里的重试、放弃次数。drain 的「早优先 + 单任务连续 3 次重试」串行语义与 FIFO 顺序保持不变。

V11.17 补充（任务上限语义与提交全程并行）：此前 `rushTakeReserved`（正在飞行的领取请求）与"已领取任务"混在同一个 `pending` 计数里，`takeConcurrency` 个领取线程齐射时会瞬间把 `maxPending` 名额全部占成**尚未返回的预约**，队列为空、提交侧要等第一批领取返回才启动，表现为"领满一批才开始提交"。①**拆分两个池子**：`rushPendingCount()` 只统计"已领取且未完成"（排队 + 正在提交 + 等待回队重试），领取请求由 `rushStatus().taking` 单独表示，两者共享同一个上限池，约束 `pending + taking <= maxPending`；达到上限暂停领取，等并行提交消耗掉名额再继续。②**领取预约闸门** `rushTakeLimit() = max(1, min(takeConcurrency, ceil(maxPending/2)))`：同时在飞的领取请求最多占一半名额，另一半名额始终有已领取任务供提交侧并行，`rushStatus` 新增 `takeLimit`。③**重试任务仍占名额**：`rushRetryPending` 让等待退避回队的任务继续占用在途名额，避免领取侧误判有空位而超领。④实例控制台狂抢面板把「在途任务 / 上限」改为「已领取未完成 / 上限」，「领取线程 / 正在领取」追加预约上限，并注明"达上限暂停领取，领取与提交全程并行"。实测（`maxPending=10, takeConcurrency=10, submitConcurrency=10`，领取 60ms / 提交 150ms mock）：首个提交在只领到 5 个任务时即发起，稳态平均 6.72 个任务并行提交 + 3.16 路领取在飞，真实提交请求并发峰值 20（多页并发），60% 采样时刻领取与提交同时进行。

V11.18 补充（修复导入账号表格报 `NO_RUNNING_INSTANCE`）：重启 exe 后若实例尚未启动，总控台导入 xlsx 账号表格会失败——因为 `/api/batch/parse` 原本通过 `/api/console/proxy` **转发到一台运行中实例**去解析，而 `consoleProxy` 要求 `running && hasToken` 且能读到 `admin-token.txt`，没有实例就返回 `NO_RUNNING_INSTANCE`。解析 xlsx 是纯本地操作，不依赖实例登录态或官方接口。①`windows/gui-server.mjs` 新增 `localBatchParse()`，复用实例端同一个 `naver-api/src/account-xlsx.mjs` 的 `parseAccountsXlsx()`；`/api/console/proxy` 收到 `POST /api/batch/parse` 时直接本地解析并返回与实例端一致的结构（`accounts`/`total`/`sheet`/`hasOwnerColumn`）和错误码（`EMPTY_FILE`/`INVALID_XLSX`/`NO_ACCOUNTS_FOUND`/`PARSE_FAILED`），响应带 `local:true`。②其余代理操作（一键登录、立即执行定时任务、状态日志、`sync-now`、批量查询导出等）仍要求可用的运行中实例。③前端 `proxy()` 把 `NO_RUNNING_INSTANCE` 等错误码映射为中文提示，避免只显示英文码。现在**不启动任何实例也能导入表格、配置定时任务与查看账号映射**；真正执行登录/查询时再启动实例即可。

V11.19 补充（领取全速流水线）：狂抢按"抢单—提交"两条独立流水线运行，领取侧不再做人为节流。①去掉 V11.17 的「预约最多占一半名额」闸门：`takeConcurrency` 个领取线程只要名额池未满（`pending + taking < maxPending`）就同时全速循环请求，`takeLimit` 改为"可同时在飞 = min(领取线程, 在途上限)"。②去掉领取失败的指数退避（原 300/600/1200/2400/3000ms）：空任务 / `TASK_INVALID` / 异常立即重发下一次领取请求，仅当一轮请求快到没有自然节流（<40ms）时补足最小间隔，防止纯 CPU 空转。③抢到任务同步入队并立即 `rushDispatch()` 派发提交，提交池（`submitConcurrency`）与领取循环同时运行；在途名额一释放立即唤醒等待中的领取线程补位。④新增观测字段 `takeCalls`/`takeFails`（累计领取请求数与失败数），实例控制台狂抢面板显示「领取请求累计 N 次（失败 M 次）· 失败立即重试」与流水线说明。实测（mock 领取 60ms 带抖动 / 提交 150ms，10/10/10）：2.5 秒发出 93 次领取请求、完成 83 个任务，10 个领取线程可同时在飞，163 次采样中 111 次领取与提交同时进行。

V11.20 补充（定时任务「多页并发加速」可勾选，默认关闭）：总控台「定时任务」选择「狂抢任务」后，参数区新增「多页并发加速（同一任务多个页面一次并发提交，默认关闭）」勾选。此前定时任务到点启动狂抢时后端硬编码 `pageParallel: true`，用户在定时任务里无法关闭；现在该值由勾选决定，并贯穿整条链路：前端 `scPageParallel` → `/api/console/scheduler` 的 `cleanScheduler()`（默认 false、只接受布尔值）→ 共享配置 `scheduler.pageParallel` → 实例端 `getSchedulerConfig()` / `setSchedulerConfig()`（旧配置缺省视为 false）→ 到点 `rushStart({pageParallel: cfg.pageParallel === true})`。同时把该字段加入配置签名（改动勾选视为新配置，可重新触发），调度日志与总控台状态栏显示「多页并发加速：开启/关闭」，`PUT /api/scheduler` 与 `configSig` 同步支持。总控台「⚡ 开启狂抢任务」弹窗的同类勾选仍默认开启，两者互不影响。`npm test` 137/137。

---
## 快速开始

```bat
双击 总控台.cmd
```

双击后会弹出一个**独立的图形界面窗口**（无浏览器地址栏，像桌面程序）。在窗口里用鼠标即可：多开实例（自动分配不同端口）、启动/停止单个实例、打开控制台（令牌登录）、查看日志、删除实例、停止全部、清除全部数据。每 3 秒自动刷新实例状态。黑色 CMD 窗口会立即消失，只留图形窗口。

命令行等价操作：

```bat
npm run setup
npm start
```

打开 <http://127.0.0.1:18080/>，管理员 Token 在 `naver-api/data/<实例名>/admin-token.txt`。

## V10 新功能

0. **图形总控台（V10.1 新增）**：双击 `总控台.cmd` 弹出图形窗口管理所有实例（多开/启动/停止/删除/打开控制台/日志），本地服务只监听 `127.0.0.1`，页面内嵌随机令牌。
1. **一键同步配置到所有实例**（左侧「多实例同步」或「接口设置」/「系统设置」里的同步按钮）
   - 同步内容：接口设置（代理/缓存/限流/最大页数/演示模式）、自动循环定时任务、批量查询定时任务、Naver 请求头。
   - 共享配置写在 `naver-api/data/_shared-config.json`，请求头写在 `naver-api/data/_shared-session-headers.json`，所有实例运行时读取，立即生效，无需重启。
   - 共享生效后，任意实例保存设置都会同步给全部实例；也可一键「清除共享」恢复各实例独立。
   - API Key 与管理员 Token 仍各实例独立，不会被覆盖。

2. **全部实例一键账号密码登录**（左侧「多实例同步」）
   - 导入含「账号」「密码」列的 xlsx，选择后立即解析，展示「实例 → 账号」分配预览。
   - 点「一键登录所有实例」：按端口顺序把账号分配给所有运行中且 Token 可读的实例，每个实例用各自 Token 调自己的登录接口，登录态留在该实例进程内。账号少于实例时循环复用。

3. **批量查询定时任务 + 本地导出**（左侧「系统设置」第二个卡片）
   - 每天 `HH:mm` 定时执行：按导入的 xlsx 账号逐账号登录查询统计。
   - 时间范围支持：今天 / 昨天 / 本月 / 最近 7 天 / 自定义固定时间。
   - 导出到运行本服务的电脑上的指定目录（或 `.xlsx` 文件），按日期命名 `账号统计_YYYY-MM-DD.xlsx`，不覆盖历史。
   - 多实例同步后只由配置该任务的实例（`runner`）执行一次，不会重复导出。也有「立即执行一次」按钮便于验证。

## 调用示例

```bash
curl -s http://127.0.0.1:18080/v1/search \
  -H "Authorization: Bearer nk_xxxx_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"query":"无线耳机"}'
```

详细使用见 [安装部署教程.md](安装部署教程.md) 和 [naver-api/README.md](naver-api/README.md)。

## 结构

- `naver-api/` — API 服务与控制台（本地 JSON 文件存储）
- `windows/` — 图形总控台（`gui-server.mjs` + `gui/index.html`）与多实例管理脚本
- `.windows/instances/` — 实例运行状态（pid / 端口 / 数据目录 / 历史档案）
- `总控台.cmd` — 唯一 CMD 入口
