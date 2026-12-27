import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('standalone service has no Docker or PostgreSQL runtime dependency', () => {
  const parsed = JSON.parse(read('naver-api/package.json'));
  assert.equal(parsed.engines.node, '>=20.0.0');
  assert(!Object.keys(parsed.dependencies).some((name) => ['pg', 'react', 'react-dom', '@aws-sdk/client-s3', 'nodemailer'].includes(name)));
  assert(!Object.keys(parsed.devDependencies ?? {}).some((name) => ['typescript', 'vite'].includes(name)));
  assert.equal(parsed.scripts.start, 'node src/server.mjs');
});

test('root launcher manages a local Node process only', () => {
  const manage = read('windows/manage.mjs');
  assert(!manage.includes('docker'));
  assert(!manage.includes('composeArgs'));
  assert(manage.includes('spawn(process.execPath'));
  const rootPkg = JSON.parse(read('package.json'));
  assert.equal(rootPkg.scripts.start, 'node windows/manage.mjs start');
});

test('legacy admin UI and Docker deployment files are not active', () => {
  // 部署包刻意不包含 .legacy 归档目录，只要求旧文件不在生效路径上。
  assert(!existsSync(new URL('naver-api/src/admin-ui.ts', root)));
  assert(!existsSync(new URL('naver-api/Dockerfile', root)));
  assert(!existsSync(new URL('windows/compose.windows.yaml', root)));
});

test('single-page console and core adapter are present', () => {
  const html = read('naver-api/console/index.html');
  assert(html.includes('快速调试'));
  // API Key 管理已按需求移除，控制台不再提供创建 Key 的入口。
  assert(!html.includes('API Key 管理'));
  assert(!html.includes('去创建 Key'));
  assert(html.includes('快速接入'));
  assert(html.includes('接口设置'));
  assert(read('naver-api/src/naver.mjs').includes('createNaverAdapter'));
  assert(read('naver-api/src/search.mjs').includes('runSearch'));
});

test('task platform defaults to the current reachable API origin', () => {
  const task = read('naver-api/src/task-platform.mjs');
  assert(task.includes("TASK_PLATFORM_BASE || 'https://wz.shauoghcawd.com'"), 'current task platform origin');
  assert(!task.includes("TASK_PLATFORM_BASE || 'https://nlz.hauishbsjdc.com'"), 'retired API origin is not the default');
});

test('GUI inline script has valid syntax', () => {
  // 页面 JS 一旦有语法错误，所有按钮与退出流程都会静默失效，必须把语法纳入回归。
  for (const file of ['windows/gui/index.html', 'windows/gui/shell.html']) {
    const html = read(file);
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, file + ' has inline script');
    assert.doesNotThrow(() => new vm.Script(m[1]), file + ' inline script syntax');
  }
});

test('V11.5 fixes: sorting, custom-time default, account paging/no-reuse, auto-loop', () => {
  const gui = read('windows/gui/index.html');
  assert(gui.includes('id="fSort"') && gui.includes('naturalCmp'), 'instance list sorts by numeric order');
  assert(gui.includes('id="autoStartAllBtn"') && gui.includes('id="rushStartAllBtn"'), 'one-click auto-loop and rush buttons');
  const gs = read('windows/gui-server.mjs');
  assert(gs.includes("path === '/api/task-auto/start'") && gs.includes('taskEngineAll'), 'GUI orchestrates auto-loop');
  const html = read('naver-api/console/index.html');
  assert(html.includes('defaultCustomRange') && html.includes('id="bsTodayBtn"'), 'custom fixed time has a default');
  assert(html.includes('id="msPageSize"') && html.includes('data-mpg="jump"'), 'imported accounts are paginated');
  assert(html.includes('不会重复登录同一账号'), 'no repeated login hint');
  const reg = read('naver-api/src/instance-registry.mjs');
  assert(!reg.includes('accounts[i % accounts.length]'), 'no round-robin account reuse');
  assert(reg.includes('skippedInstances'), 'unassigned instances are reported');
  assert(read('naver-api/src/batch-scheduler.mjs').includes('todayRange'), 'backend default custom range');
});

test('launcher intercepts native close button for exit confirmation', () => {
  const go = read('launcher/main.go');
  assert(go.includes('func installCloseGuard'), 'installs window close guard');
  assert(go.includes('guardedWndProc') && go.includes('WM_CLOSE intercepted'), 'intercepts WM_CLOSE');
  assert(go.includes('__naverRequestExit'), 'asks shell page for exit confirmation');
  assert(go.includes('atomic.StoreInt32(&allowClose, 1)'), 'only exitApp allows the real close');
  const manage = read('windows/manage.mjs');
  assert(manage.includes('export async function startAllInstances'), 'start-all reuses manage.mjs');
  const server = read('windows/gui-server.mjs');
  assert(server.includes("path === '/api/start-all'"), 'GUI exposes start-all endpoint');
});

test('instance console CSP allows inline base64 logo images', () => {
  const server = read('naver-api/src/server.mjs');
  // default-src 'none' 下必须显式放行 data: 图片，否则左上角 logo 加载失败。
  assert(server.includes("img-src 'self' data:"));
  assert(server.includes("frame-ancestors 'self' http://127.0.0.1:*"));
});

test('V11.8 rush mode: FIFO submission, event-driven pool, multi-page parallel and taking thread control', () => {
  const html = read('naver-api/console/index.html');
  assert(html.includes('id="rushStartBtn"') && html.includes('狂抢任务'), 'rush button next to auto loop');
  assert(html.includes('/task/rush/start') && html.includes('/task/rush/status') && html.includes('/task/rush/stop'), 'console calls rush endpoints');
  assert(html.includes('id="rushMaxPending"') && html.includes('paintRush'), 'rush status panel with configurable in-flight cap');
  assert(html.includes('id="rushConcurrency"') && html.includes('id="rushPageParallel"'), 'submission concurrency and page-parallel controls');
  assert(html.includes('id="rushTakeConcurrency"'), 'taking thread count control');
  assert(html.includes('maxPending,takeConcurrency,submitConcurrency,pageParallel'), 'console sends all rush options including maxPending');
  const server = read('naver-api/src/server.mjs');
  assert(server.includes("'/api/task/rush/start'") && server.includes("'/api/task/rush/stop'"), 'rush endpoints exposed');
  assert(server.includes('rushStatus, rushStart, rushStop'), 'rush engine imported');
  assert(server.includes('submitConcurrency:') && server.includes('pageParallel:') && server.includes('takeConcurrency:'), 'rush start schema accepts acceleration and taking options');
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('export function rushStart') && tp.includes('export function rushStop') && tp.includes('export function rushStatus'), 'rush engine');
  assert(tp.includes('RUSH_DEFAULT_MAX_PENDING = 10'), 'default in-flight cap is 10');
  assert(tp.includes('rushTakeLoop') && tp.includes('rushSubmitLoop') && tp.includes('Promise.all([rushTakeLoop(), rushSubmitLoop()])'), 'taking and submitting are parallel loops');
  assert(tp.includes('rushQueue') && tp.includes('rushDispatch') && tp.includes('rushWaitEvent') && tp.includes('rushNotify'), 'FIFO queue with event-driven worker pool');
  assert(tp.includes('rushActive.size < rush.submitConcurrency'), 'submission concurrency is independently configurable');
  assert(tp.includes('rushTakeWorker') && tp.includes('rushTakeReserved'), 'taking thread pool reserves in-flight slots');
  assert(tp.includes('Array.from({length: workers}') && tp.includes('TASK_RUSH_INVALID_TAKE_CONCURRENCY'), 'takeConcurrency is configurable and validated');
  assert(tp.includes('const settled = out.pageList.map((page) => taskSubmitPage(page, undefined, task).then('),
    'pages of one task are submitted concurrently for speed');
  assert(!tp.includes('await Promise.allSettled(out.pageList.map'), 'no longer waits for the slowest/timeout page');
  assert(tp.includes('total >= rush.maxPending') && tp.includes('暂停抢任务'), 'wait for submissions to free a slot');
  assert(tp.includes('taskSubmitPage(page, undefined, task)'), 'submission is parameterized so it can run concurrently');
  assert(!tp.includes('session.task = previous'), 'no global session.task rewriting during parallel submission');
});

test('V11.9 console panels: three-row quick actions, rush orchestration, shared config endpoints', () => {
  const html = read('windows/gui/index.html');
  for (const id of ['rushStartAllBtn', 'rushStopAllBtn', 'settingsBtn', 'schedulerBtn', 'syncBtn', 'batchSchedBtn']) {
    assert(html.includes('id="' + id + '"'), 'quick action / panel button ' + id);
  }
  assert(html.includes('oprow'), 'quick actions are grouped into rows');
  assert(html.includes("'/api/task-'+engine+'/'+action"), 'GUI orchestrates both auto loop and rush');
  assert(html.includes('scModeAuto') && html.includes('scModeRush'), 'scheduler mode is a two-choice checkbox');
  assert(html.includes('bpAdd') && html.includes('gBpSaveAll'), 'multiple batch schedules are manageable');
  assert(html.includes('不再领取新任务，剩余任务按领取时间早优先收尾提交'), 'V11.11 stop semantics documented');
  const gs = read('windows/gui-server.mjs');
  assert(gs.includes("'/api/task-rush/start'") && gs.includes('taskEngineAll'), 'rush one-click endpoints');
  assert(gs.includes('/api/console/config') && gs.includes('patchSharedConfig') && gs.includes('cleanSchedules'), 'console config endpoints');
  assert(gs.includes('consoleProxy'), 'instance API proxy for xlsx parsing / login / run');
  const sched = read('naver-api/src/scheduler.mjs');
  assert(sched.includes("mode: s.mode === 'rush'") && sched.includes('rushStart') && sched.includes('rushStop'), 'scheduler drives rush mode');
  const bs = read('naver-api/src/batch-scheduler.mjs');
  assert(bs.includes('getEffectiveBatchSchedules') && bs.includes('batchSchedules') && bs.includes('runBatchScheduleById'), 'multiple batch schedules backend');
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('停止收尾 drain 引擎') && tp.includes('DRAIN_MAX_ATTEMPTS = 3') && tp.includes('drainRoundRobin'), 'autoStop/rushStop hand over to the V11.11 drain engine');
});


test('V11.10 fixes: confirm dialog above panels, configurable rush cap 10, scrollable tab bar for many instances', () => {
  const html = read('windows/gui/index.html');
  // 一、确认框层级必须高于设置弹窗（两者都用 .mask，原先同 z-index 被后面的 panelMask 盖住）
  assert(/\.mask\{[^}]*z-index:50\}/.test(html), 'base mask z-index 50');
  assert(/#mask\{z-index:80\}/.test(html) && /#exitMask\{z-index:85\}/.test(html), 'confirm masks stacked above panelMask');
  assert(html.indexOf('#mask{z-index:80}') < html.indexOf('</style>'), 'z-index overrides inside style block');
  // 二、狂抢在途上限默认 10 且可在总控台弹窗设置
  assert(html.includes('id="rushMask"') && html.includes('id="rmMaxPending"'), 'rush start options modal with maxPending field');
  assert(html.includes('value="10"') && html.includes("id=\"rmMaxPending\""), 'default cap 10');
  assert(html.includes("Math.min(20,Math.max(1,Math.trunc(n))") || html.includes('clamp('), 'rush options are clamped to 1..20');
  assert(html.includes("taskEngineAll('rush','start',params)"), 'modal passes params to orchestrator');
  assert(html.includes("action==='start'?params:{roundRobinRetry"), 'orchestrator sends params for both start and V11.11 stop');
  const gs = read('windows/gui-server.mjs');
  assert(gs.includes('maxPending: Number(params.maxPending) || 10'), 'GUI server forwards maxPending to instances');
  const consoleHtml = read('naver-api/console/index.html');
  assert(consoleHtml.includes('id="rushMaxPending"') && consoleHtml.includes('value="10"'), 'instance console exposes cap input default 10');
  assert(consoleHtml.includes("{target,intervalMs,maxPending,takeConcurrency,submitConcurrency,pageParallel}"), 'instance console sends maxPending');
  // 三、标签栏：左右滚动按钮、滚轮横滑、全部标签搜索菜单、批量打开静默创建
  const shell = read('windows/gui/shell.html');
  for (const id of ['tabLeft', 'tabRight', 'allTabsBtn', 'tabMenu', 'tmSearch', 'tabs']) {
    assert(shell.includes('id="' + id + '"'), 'shell tab bar element ' + id);
  }
  assert(shell.includes("addEventListener('wheel'") && shell.includes('scrollLeft+='), 'horizontal wheel scrolling');
  assert(shell.includes('scrollBy') && shell.includes('smooth'), 'arrow buttons scroll tabs');
  assert(shell.includes('ensureActiveVisible'), 'active tab kept in view');
  assert(shell.includes("{silent:true}"), 'batch open creates tabs silently before one render');
  assert(shell.includes('renderMenu') && shell.includes('tmSearch'), 'searchable all-tabs menu');
});

test('V11.11 UI: hidden defaults, 2-line logs, removed sync buttons, drain notice and round-robin switch', () => {
  const c = read('naver-api/console/index.html');
  // 一、第 4 卡「目标数量」「任务间隔(秒)」默认 0 且前端不展示
  assert(c.includes('id="autoTarget" type="hidden" value="0"'), 'target input hidden with default 0');
  assert(c.includes('id="autoInterval" type="hidden" value="0"'), 'interval input hidden with default 0');
  // 二、日志只显示 2 条
  assert(c.includes('taskState.logs.slice(0,2)') && c.includes('s.logs.slice(0,2)')
    && c.includes('(r.results||[]).slice(0,2)'), 'logs limited to 2 lines');
  // 三、系统设置 / 接口设置去掉「同步本实例配置」与「一键同步配置到所有实例」
  assert(!c.includes('id="sysSyncBtn"') && !c.includes('id="syncNowBtn"'), 'instance-level sync buttons removed');
  assert(!c.includes('一键同步配置到所有实例（V10）'), 'V10 sync card removed');
  // 四、接口设置隐藏代理/缓存分钟/每分钟限流/最大页数/演示数据模式
  for (const id of ['proxy', 'cacheMinutes', 'rateLimit', 'maxPages']) {
    assert(c.includes('id="' + id + '" type="hidden"'), 'settings input ' + id + ' hidden');
  }
  assert(c.includes('id="demo"') && c.includes('style="display:none"'), 'demo mode input hidden');
  // 五、停止提示浮层 + 轮循重试开关 + drain 端点
  assert(c.includes('id="drainNotice"') && c.includes('id="drainRoundRobin"'), 'non-blocking drain notice with round-robin checkbox');
  assert(c.includes("api('/task/drain/status')") && c.includes("api('/task/drain/config'"), 'drain status/config endpoints used');
  assert(c.includes('JSON.stringify({roundRobinRetry:rr})'), 'stop forwards the round-robin switch');
  assert(c.includes("api('/task/auto/stop',{method:'POST',body})"), 'auto stop sends round-robin body');
  const html = read('windows/gui/index.html');
  assert(!html.includes('一键同步配置到所有实例') && !html.includes('id="gSyncNow"'), 'control center sync card/button removed');
  assert(html.includes('id="gProxy" type="hidden"') && html.includes('id="gDemo"'), 'control center hides the same five inputs');
  assert(html.includes('id="drainNotice"') && html.includes('id="gDrainRoundRobin"'), 'control center drain notice');
  assert(html.includes("'/api/task-drain/status'") && html.includes("'/api/task-drain/config'"), 'control center drain endpoints');
  const gs = read('windows/gui-server.mjs');
  assert(gs.includes('taskDrainAll') && gs.includes("'/api/task/drain/status'"), 'GUI server aggregates drain status');
  assert(gs.includes('roundRobinRetry: Boolean(params.roundRobinRetry)'), 'stop params forwarded to instances');
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('drainPendingTasks') && tp.includes('drainOrder') && tp.includes('DRAIN_MAX_ATTEMPTS = 3')
    && tp.includes('setDrainRoundRobin'), 'drain engine with FIFO, 3 retries and round-robin');
  const sv = read('naver-api/src/server.mjs');
  assert(sv.includes("'/api/task/drain/status'") && sv.includes("'/api/task/drain/config'")
    && sv.includes('drainStopSchema'), 'drain API endpoints');
});

test('V11.12 UI: hidden instance nav items, fixed sidebar, batch query moved to control center, trimmed panels', () => {
  const c = read('naver-api/console/index.html');
  // 二、实例左侧导航只保留 任务平台（V11.13 起概览/系统设置也不展示）
  const nav = [...c.matchAll(/<button data-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(nav, ['task'], 'instance nav only shows task');
  assert(!c.includes('data-tab=debug') && !c.includes('data-tab=settings') && !c.includes('data-tab=system'), 'no shortcuts point at hidden tabs');
  // 五、左侧导航固定不滚动，右侧内容区滚动
  assert(c.includes('.layout{display:flex;height:100vh;overflow:hidden}'), 'app layout locks viewport height');
  assert(c.includes('.sidebar{') && c.includes('height:100vh;overflow:hidden;position:relative'), 'sidebar fixed and non-scrollable');
  assert(c.includes('.main{flex:1;padding:28px 34px;max-width:1180px;height:100vh;overflow-y:auto;overflow-x:hidden}'), 'main content scrolls');
  // 一、批量查询搬到总控台（新增按钮、弹窗与全套导入/查询/导出）
  const html = read('windows/gui/index.html');
  assert(html.includes('id="batchQueryBtn"'), 'control center has batch query button');
  assert(html.includes("batchQuery:{title:'批量查询',render:renderBatchQueryPanel}"), 'batch query panel registered');
  assert(html.includes('function renderBatchQueryPanel') && html.includes('async function gBqRun') && html.includes('async function gBqExport'), 'batch query panel logic');
  for (const ep of ['/api/batch/parse', '/api/batch/query-many', '/api/batch/export']) {
    assert(html.includes("proxy('POST','" + ep + "'"), 'batch query proxies ' + ep);
  }
  assert(!html.includes("proxy('POST','/api/batch/query'"), 'batch query no longer sends one request per account');
  assert(html.includes('id="bqFile"') && html.includes('id="bqSt"') && html.includes('id="bqEt"') && html.includes('id="bqExportBtn"'), 'batch query controls');
  // 三、账号同步登录弹窗去掉「共享配置状态」「已启动的实例」
  const syncSec = html.slice(html.indexOf('async function renderSyncPanel'), html.indexOf('// ---- 弹窗 4'));
  assert(syncSec.length > 200, 'sync panel located');
  assert(!syncSec.includes('gSharedBlock') && !syncSec.includes('共享配置状态'), 'sync panel has no shared config block');
  assert(!syncSec.includes('已启动的实例') && !syncSec.includes('gInstanceTable'), 'sync panel has no running instances block');
  // 四、接口设置弹窗去掉「已启动的实例」；V11.13 起也去掉「共享配置状态」
  const settingsSec = html.slice(html.indexOf('async function renderSettingsPanel'), html.indexOf('// ---- 弹窗 2'));
  assert(!settingsSec.includes('gSharedBlock') && !settingsSec.includes('共享配置状态') && !settingsSec.includes('gClearCfg'), 'settings panel has no shared config block');
  assert(!settingsSec.includes('已启动的实例') && !settingsSec.includes('gInstanceTable'), 'settings panel has no running instances block');
  assert(!html.includes('已启动的实例'), 'no panel shows the running instances section');
});

test('V11.13 UI: instance nav hides overview/system, settings drops shared-config, modal scroll lock, window icon', () => {
  const c = read('naver-api/console/index.html');
  assert.deepEqual([...c.matchAll(/<button data-tab="([^"]+)"/g)].map((m) => m[1]), ['task'], 'instance sidebar only shows task platform');
  assert(c.includes("let current='task';"), 'instance console lands on task platform');
  assert(c.includes('<button data-tab="task" class="active">任务平台</button>'), 'task tab active by default');
  assert(!c.includes('data-tab="overview"') && !c.includes('data-tab="system"'), 'overview/system tabs not rendered');
  const html = read('windows/gui/index.html');
  assert(!html.includes('gSharedBlock(c)+') && !html.includes('共享配置状态') && !html.includes('id="gClearCfg"'), 'settings panel removed shared config status block');
  // 弹窗打开时锁定背景滚动，关闭后恢复
  assert(html.includes('html.modal-open,body.modal-open{overflow:hidden}'), 'modal-open CSS locks scrolling');
  assert(html.includes('function syncModalScroll()') && html.includes("document.querySelector('.mask.show')"), 'detects any open modal');
  assert(html.includes('new MutationObserver(syncModalScroll)') && html.includes("attributeFilter:['class']"), 'watches mask visibility changes');
  assert(html.includes("classList.toggle('modal-open',open)"), 'toggles scroll lock on html/body');
  // 右上角安装路径按钮与标签栏最左上角图标已移除
  assert(!html.includes('id="changeDirBtn"') && !html.includes('更改运行时安装目录'), 'install-path header button removed');
  const shell = read('windows/gui/shell.html');
  assert(!shell.includes('brandLogo') && !shell.includes('brandlogo') && !shell.includes('__LOGO__'), 'shell tab bar brand logo removed');
  assert(!shell.includes('openChangeDir') && !shell.includes('change-install-dir'), 'shell no longer handles change-install-dir');
  // 原生窗体左上角标题栏设置应用图标（RT_GROUP_ICON 资源 ID 1）
  const go = read('launcher/main.go');
  assert(go.includes('webview.NewWithOptions(webview.WebViewOptions{') && go.includes('WindowOptions: webview.WindowOptions{IconId: 1}'), 'native window gets app icon');
});

test('V11.14 rush dialog and scheduler hide target/interval, mode-dependent rush params, non-negative status', () => {
  const html = read('windows/gui/index.html');
  // 一、狂抢启动弹窗不展示目标数量 / 任务间隔
  assert(html.includes('id="rmTarget" type="hidden" value="0"') && html.includes('id="rmInterval" type="hidden" value="0"'),
    'rush dialog hides target/interval with default 0');
  // 二、定时任务弹窗同样隐藏两个输入
  assert(html.includes('id="scTarget" type="hidden" value="0"') && html.includes('id="scInterval" type="hidden" value="0"'),
    'scheduler panel hides target/interval with default 0');
  assert(!html.includes('目标数量（0=无限）') && !html.includes('任务间隔（毫秒）'), 'scheduler labels removed');
  // 三、狂抢模式才展示在途上限 / 领取线程 / 提交并发
  assert(html.includes('id="scRushFields"') && html.includes('syncScMode'), 'rush-only field group toggled by mode');
  for (const [id, label] of [['scMaxPending', '在途上限（1~20）'], ['scTake', '领取线程（1~20）'], ['scSubmit', '提交并发（1~20）']]) {
    assert(html.includes("gNum('" + id + "','" + label + "'"), 'rush field ' + id + ' present');
  }
  assert(html.includes("mode:$('scModeRush').checked?'rush':'auto'") && html.includes('maxPending:scClamp'), 'saved scheduler carries rush params');
  const sched = read('naver-api/src/scheduler.mjs');
  assert(sched.includes('rushStart({...params') && sched.includes('maxPending: cfg.maxPending')
    && sched.includes('SCHED_INVALID_RUSH_PARAM'), 'scheduler applies rush params on timed start');
  assert(sched.includes('cfg.maxPending}|${cfg.takeConcurrency}|${cfg.submitConcurrency}'), 'rush params in config signature');
  const gs = read('windows/gui-server.mjs');
  assert(gs.includes('maxPending: clampInt(raw.maxPending, 1, 20, 10)'), 'GUI server clamps rush params');
  const sv = read('naver-api/src/server.mjs');
  assert(sv.includes('maxPending: {type: \'integer\', minimum: 1, maximum: 20}'), 'scheduler PUT schema accepts rush params');
  // 四、停止后在途任务 / 正在领取不为负
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('rushReleaseReserved') && tp.includes('Math.max(0, rushQueue.length + rushActive.size + rushRetryPending)')
    && tp.includes('taking: Math.max(0, rushTakeReserved)'), 'backend clamps reserved/in-flight counters');
  const c = read('naver-api/console/index.html');
  assert(c.includes('const pending=Math.max(0,Number(s.pending)||0),taking=Math.max(0,Number(s.taking)||0);'), 'instance console clamps displayed counters');
});

test('V11.15 submit link: separate pool, single-pass template, stable timeout, observable stats', () => {
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('submitDispatcher') && tp.includes("pool === 'submit' ? submitDispatcher() : dispatcher()"),
    'submissions use a dedicated connection pool');
  assert(tp.includes('TPL_TOKEN_RE') && tp.includes('.replace(TPL_TOKEN_RE'), 'one-pass placeholder substitution');
  assert(!tp.includes('const PH = {'), 'seven full-string split/join passes removed');
  assert(tp.includes('SUBMIT_TIMEOUT_MS = 20000') && tp.includes('timeout: SUBMIT_TIMEOUT_MS'),
    'submit timeout preserves the stable V11.8 response headroom');
  assert(tp.includes('export function taskSubmitStats') && tp.includes('submit: taskSubmitStats()'),
    'submit metrics exported and attached to engine status');
  assert(tp.includes('if (pageFetcher)') && tp.includes('TASK_FETCH_BAD_JSON'), 'injected fetcher output still validated');
  assert(tp.includes('return {page, url: params.url, data: buildDataFromTemplate(params)}'), 'built-in template skips redundant JSON.parse');
  const sv = read('naver-api/src/server.mjs');
  assert(sv.includes("'/api/task/submit/stats'"), 'stats endpoint exposed');
  const c = read('naver-api/console/index.html');
  assert(c.includes('提交链路（官方往返）') && c.includes('avgRequestMs'), 'rush panel shows submit chain metrics');
});

test('V11.16 submit throughput: bounded retries, fast page completion', () => {
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('RUSH_MAX_SUBMIT_RETRIES = 3') && tp.includes('rushFailTask'), 'failed tasks retry instead of permanent discard');
  assert(tp.includes('rushQueue.unshift(task)') && tp.includes('submitMetrics.retried++'), 'retries requeue to the head and are counted');
  assert(tp.includes('RUSH_RETRY_GAP_MS * n'), 'retry delay backs off with attempt count');
  assert(tp.includes('const settled = out.pageList.map') && tp.includes('x.r.taskComplete) { done = true; resolve(); return; }'),
    'a task finishes as soon as any page reports task complete');
  assert(tp.includes('queued: rushQueue.length') && tp.includes('retrying: rushRetry.size'), 'status exposes queue and retry counts');
  const c = read('naver-api/console/index.html');
  assert(c.includes('排队待提交') && c.includes('重试中') && c.includes('sm.retried'), 'console shows queue, retries and discards');
});


test('taking pipeline has no half reservation gate, paces failures, and dispatches successful grabs immediately', () => {
  const tp = read('naver-api/src/task-platform.mjs');
  assert(!tp.includes('Math.ceil(rush.maxPending / 2)'), 'half-reservation gate removed: all take threads may fire at once');
  assert(!tp.includes('reserved >= rushTakeLimit()'), 'taking no longer gated below the configured thread count');
  assert(!tp.includes('rushTakeFailStreak') && tp.includes('retryDelay = isOutstandingTaskError(e) ? RUSH_TAKE_MIN_LOOP_MS : 300'),
    'ordinary take failures preserve the stable 300ms retry cadence');
  assert(tp.includes('if (spent < retryDelay) await waitRush(retryDelay - spent)'),
    'the retry cadence subtracts request time and waits only for the remaining delay');
  assert(tp.includes('rushTakeCalls++') && tp.includes('rushTakeFails++'), 'take request counters track request volume');
  assert(tp.includes('rushTakeCalls = 0') && tp.includes('takeCalls: rushTakeCalls') && tp.includes('takeFails: rushTakeFails'),
    'status resets and exposes take request counters');
  const grab = tp.slice(tp.indexOf('rushQueue.push(task);'), tp.indexOf('rushQueue.push(task);') + 400);
  assert(grab.includes('rushDispatch();'), 'a grabbed task is dispatched to the submit pool immediately');
  assert(tp.includes('线程循环抢单、普通失败 300ms 后重试、抢到即派发提交'),
    'startup log describes paced failure retries and immediate dispatch');
  const c = read('naver-api/console/index.html');
  assert(c.includes('领取请求累计') && c.includes('takeCalls') && c.includes('失败后 300ms 重试'), 'console shows take request counters');
  assert(c.includes('流水线：领取线程循环抢单（普通失败 300ms 后重试）'), 'console explains the producer/consumer pipeline');
});

test('V11.17 split taken/in-flight pool from taking reservations so submitting runs in parallel throughout', () => {
  const tp = read('naver-api/src/task-platform.mjs');
  assert(tp.includes('Math.max(0, rushQueue.length + rushActive.size + rushRetryPending)'),
    'pending counts only taken tasks, not in-flight take requests');
  assert(!tp.includes('rushTakeReserved + rushQueue.length + rushActive.size'), 'taking reservations no longer occupy the taken-task count');
  assert(tp.includes('function rushTakeLimit()') && tp.includes('Math.min(rush.takeConcurrency, rush.maxPending)'),
    'taking in-flight limit equals the configured threads within the cap');
  assert(tp.includes('const total = pending + reserved') && tp.includes('if (total >= rush.maxPending) {'),
    'taking workers only pause at the shared in-flight cap');
  assert(tp.includes('rushRetryPending++') && tp.includes('rushRetryPending = Math.max(0, rushRetryPending - 1)'),
    'pending retries keep occupying a slot while waiting to requeue');
  assert(tp.includes('takeLimit: rushTakeLimit()'), 'status exposes the taking in-flight limit');
  const c = read('naver-api/console/index.html');
  assert(c.includes('已领取未完成 / 上限') && c.includes('可同时在飞') && c.includes('两边同时运行'),
    'console explains the split cap and the parallel pipeline');
});

test('V11.20 timed-rush multi-page acceleration is an opt-in checkbox, off by default', () => {
  const html = read('windows/gui/index.html');
  assert(html.includes('id="scPageParallel"') && html.includes("s.pageParallel===true?'checked':''"),
    'checkbox lives in the rush-only field group and is unchecked by default');
  assert(html.includes('多页并发加速（同一任务多个页面一次并发提交，默认关闭）'), 'checkbox is labelled clearly');
  assert(html.includes("pageParallel:$('scPageParallel').checked"), 'saving the scheduler carries the checkbox');
  assert(html.includes("cfg.pageParallel?'开启':'关闭'"), 'scheduler status shows the acceleration state');
  const gs = read('windows/gui-server.mjs');
  assert(gs.includes('pageParallel: false') && gs.includes('pageParallel: raw.pageParallel === true'),
    'GUI server defaults acceleration off and only accepts a real boolean');
  const sched = read('naver-api/src/scheduler.mjs');
  assert(sched.includes('pageParallel: false') && sched.includes('pageParallel: s.pageParallel === true'),
    'scheduler defaults off and migrates legacy configs to off');
  assert(!sched.includes('pageParallel: true') && sched.includes('pageParallel: cfg.pageParallel === true'),
    'timed rush start no longer forces acceleration on');
  assert(sched.includes('|${cfg.pageParallel}') && sched.includes('SCHED_INVALID_PAGE_PARALLEL'),
    'checkbox is part of the config signature and validated');
  const sv = read('naver-api/src/server.mjs');
  assert(sv.includes('pageParallel: {type: \'boolean\'}'), 'scheduler PUT schema accepts the boolean');
});

test('multi-page acceleration stays visually consistent between global and instance consoles', () => {
  const globalHtml = read('windows/gui/index.html');
  const instanceHtml = read('naver-api/console/index.html');
  assert(globalHtml.includes('id="rmPageParallel">') && !globalHtml.includes('id="rmPageParallel" checked'),
    'global rush dialog defaults multi-page acceleration off');
  assert(instanceHtml.includes('id="rushPageParallel" style=') && !instanceHtml.includes('id="rushPageParallel" checked'),
    'instance console defaults multi-page acceleration off');
  assert(instanceHtml.includes('if(rs.running&&pageParallelToggle)pageParallelToggle.checked=Boolean(rs.pageParallel)'),
    'instance console reflects the actual running parameter received from global control');
});

test('account sync login is bounded-parallel and only sends mapped accounts', () => {
  const registry = read('naver-api/src/instance-registry.mjs');
  const globalHtml = read('windows/gui/index.html');
  const instanceHtml = read('naver-api/console/index.html');
  const server = read('naver-api/src/server.mjs');
  assert(registry.includes('Promise.all(Array.from({length: concurrency}') && registry.includes(': 8)'),
    'instance logins use an eight-worker bounded pool');
  assert(registry.includes('results[i] =') && registry.includes('one failed instance') === false,
    'parallel completion preserves the original account-instance mapping order');
  assert(globalHtml.includes('P.accounts.slice(0,gMsTargets().length)') && instanceHtml.includes('multiState.accounts.slice(0,msTargets().length)'),
    'both consoles send only accounts that can be mapped to running instances');
  assert(!server.includes("accounts: {type: 'array', minItems: 1, maxItems: 500"),
    'account sync endpoint no longer rejects imports solely because they exceed 500 rows');
});

test('failed account logins can be corrected and retried directly in either console', () => {
  const registry = read('naver-api/src/instance-registry.mjs');
  const globalHtml = read('windows/gui/index.html');
  const instanceHtml = read('naver-api/console/index.html');
  for (const html of [globalHtml, instanceHtml]) {
    assert(html.includes('仅重试失败账号') && html.includes('修改并重试'), 'failed rows expose batch and single retry actions');
    assert(html.includes('data-ms-user') && html.includes('data-ms-pwd'), 'failed rows allow inline account/password correction');
    assert(html.includes('instance:b.dataset.instance,accountIndex'), 'single retry carries the original instance mapping');
  }
  assert(registry.includes('attempt <= 3') && registry.includes('res.status >= 500'),
    'transient failures retry automatically with a bounded attempt count');
  assert(registry.includes("targets.find((x) => x.instance === acc.instance)"),
    'targeted retries resolve the original instance by name');
});
