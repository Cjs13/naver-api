// NaverAPI 内置浏览器版启动器（单文件 exe）。
// - 内嵌 Node 运行时 + 全部项目代码，首次运行释放到隐藏目录。
// - 以嵌入式模式启动本地 GUI 服务（不启动任何外部浏览器）。
// - 打开 WebView2 内置窗口加载壳页面（单窗口多标签）。
package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	webview "github.com/jchv/go-webview2"
)

//go:embed all:runtime
var runtimeFS embed.FS


const (
	appName    = "NaverAPI"
	runtimeDir = ".NaverAPIRuntime"
	versionTag = "NaverAPI-Embedded-V11.17"
	guiPort    = 18090
	configName = "naverapi-install.json"
)

var (
	user32                  = syscall.NewLazyDLL("user32.dll")
	shell32                 = syscall.NewLazyDLL("shell32.dll")
	ole32                   = syscall.NewLazyDLL("ole32.dll")
	procShowWindow          = user32.NewProc("ShowWindow")
	procSetForeground       = user32.NewProc("SetForegroundWindow")
	procSHBrowseForFolder   = shell32.NewProc("SHBrowseForFolderW")
	procSHGetPathFromIDList = shell32.NewProc("SHGetPathFromIDListW")
	procCoTaskMemFree       = ole32.NewProc("CoTaskMemFree")
	// 窗口关闭拦截：原生标题栏的 X 会发 WM_CLOSE，需先弹退出确认再放行。
	procSetWindowLongPtrW = user32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW   = user32.NewProc("CallWindowProcW")
	procDefWindowProcW    = user32.NewProc("DefWindowProcW")
	origWndProc           uintptr
	closeWebView          webview.WebView
	allowClose            int32
	swMinimize            = 6
	swRestore             = 9
	swMaximize            = 3
	nodeProc              *exec.Cmd
	logFile               *os.File
	installTarget         string
	configPathVar         string
)

// 拦截窗口关闭按钮：先让壳页/总控台弹出「需停止全部实例才能关闭」的确认框，
// 用户点「一键关闭全部实例」并等待全部实例停止后，页面调用 exitApp 才真正放行。
func installCloseGuard(w webview.WebView) {
	closeWebView = w
	cb := syscall.NewCallback(guardedWndProc)
	idx := -4 // GWLP_WNDPROC
	ret, _, _ := procSetWindowLongPtrW.Call(uintptr(w.Window()), uintptr(idx), cb)
	if ret != 0 {
		origWndProc = ret
	}
	logf("close guard installed (origWndProc=%v)", origWndProc)
}

func guardedWndProc(hwnd, msg, wp, lp uintptr) uintptr {
	if msg == 0x0010 && atomic.LoadInt32(&allowClose) == 0 { // WM_CLOSE
		logf("WM_CLOSE intercepted -> exit confirmation")
		if closeWebView != nil {
			// 延后到 UI 消息循环执行，避免在窗口过程内重入 WebView2。
			closeWebView.Dispatch(func() {
				closeWebView.Eval("window.__naverRequestExit&&window.__naverRequestExit()")
			})
		}
		return 0
	}
	if origWndProc != 0 {
		r, _, _ := procCallWindowProcW.Call(origWndProc, hwnd, msg, wp, lp)
		return r
	}
	r, _, _ := procDefWindowProcW.Call(hwnd, msg, wp, lp)
	return r
}

func logf(format string, args ...interface{}) {
	line := fmt.Sprintf("[%s] %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(format, args...))
	if logFile != nil {
		fmt.Fprint(logFile, line)
	}
	// GUI 子系统无控制台，写文件即可；调试时也可看 %TEMP%
}

func exeDir() string {
	p, err := os.Executable()
	if err != nil {
		cwd, _ := os.Getwd()
		return cwd
	}
	return filepath.Dir(p)
}

// 收集内嵌运行时的全部文件（相对路径 -> 内容），供释放与进度统计。
func collectRuntimeFiles() (map[string][]byte, error) {
	files := map[string][]byte{}
	err := fs.WalkDir(runtimeFS, "runtime", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel := strings.TrimPrefix(path, "runtime")
		rel = strings.TrimPrefix(rel, string(os.PathSeparator))
		if rel == "" || d.IsDir() {
			return nil
		}
		b, e := runtimeFS.ReadFile(path)
		if e != nil {
			return e
		}
		files[filepath.FromSlash(rel)] = b
		return nil
	})
	return files, err
}

// 释放内嵌运行时到指定目录。版本相同则跳过；版本变化重新释放但保留用户数据目录。
// progress 回调用于驱动首次安装进度条（0-100 与阶段文案）。
func releaseRuntime(dest string, progress func(float64, string)) (string, error) {
	verFile := filepath.Join(dest, ".version")
	report := func(p float64, s string) {
		if progress != nil {
			progress(p, s)
		}
	}

	if data, err := os.ReadFile(verFile); err == nil && strings.TrimSpace(string(data)) == versionTag {
		logf("runtime already released, version matches")
		ensureRuntimeDirs(dest)
		report(100, "环境已是最新")
		return dest, nil
	}
	logf("releasing runtime to %s", dest)
	report(2, "正在准备文件")
	if err := os.MkdirAll(dest, 0755); err != nil {
		return "", err
	}

	// 保留 data：读取旧 data 目录树到内存后恢复（数据量小，仅配置/token/缓存）
	dataDir := filepath.Join(dest, "naver-api", "data")
	dataBackup := map[string][]byte{}
	if entries, err := os.ReadDir(dataDir); err == nil {
		for _, e := range entries {
			full := filepath.Join(dataDir, e.Name())
			walkBackup(full, strings.TrimPrefix(full, dataDir+string(os.PathSeparator)), dataBackup)
		}
	}

	files, err := collectRuntimeFiles()
	if err != nil {
		return "", err
	}
	total := len(files)
	if total == 0 {
		return "", fmt.Errorf("内嵌运行时为空")
	}
	logf("runtime files: %d", total)

	// 直接覆盖写入内嵌文件（同名覆盖），删除多余旧文件由版本标记兜底。
	done := 0
	for rel, b := range files {
		target := filepath.Join(dest, rel)
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return "", err
		}
		mode := fs.FileMode(0644)
		if strings.HasSuffix(strings.ToLower(target), ".exe") || strings.HasSuffix(target, "node") {
			mode = 0755
		}
		if err := os.WriteFile(target, b, mode); err != nil {
			return "", err
		}
		done++
		// 2% 准备 + 88% 释放 + 10% 收尾
		if done%12 == 0 || done == total {
			report(2+88*float64(done)/float64(total), fmt.Sprintf("正在释放运行环境 %d/%d", done, total))
		}
	}

	report(92, "正在恢复配置与数据")
	if len(dataBackup) > 0 {
		_ = os.MkdirAll(dataDir, 0755)
		for rel, b := range dataBackup {
			t := filepath.Join(dataDir, filepath.FromSlash(rel))
			_ = os.MkdirAll(filepath.Dir(t), 0755)
			_ = os.WriteFile(t, b, 0644)
		}
	}
	// 确保运行时依赖的空目录存在（embed 不保留空目录）
	ensureRuntimeDirs(dest)

	report(97, "正在写入版本信息")
	_ = os.WriteFile(verFile, []byte(versionTag), 0644)
	report(100, "运行环境已就绪")
	logf("runtime released OK")
	return dest, nil
}

func walkBackup(root, rel string, out map[string][]byte) {
	info, err := os.Stat(root)
	if err != nil {
		return
	}
	if !info.IsDir() {
		if b, err := os.ReadFile(root); err == nil {
			out[rel] = b
		}
		return
	}
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		walkBackup(filepath.Join(root, e.Name()), filepath.Join(rel, e.Name()), out)
	}
}

// ensureRuntimeDirs 确保运行时需要的空目录存在（embed 不保留空目录）。
func ensureRuntimeDirs(dest string) {
	_ = os.MkdirAll(filepath.Join(dest, ".windows", "instances"), 0755)
	_ = os.MkdirAll(filepath.Join(dest, "naver-api", "data"), 0755)
}

func hideDir(path string) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return
	}
	// FILE_ATTRIBUTE_HIDDEN = 0x2
	kernel := syscall.NewLazyDLL("kernel32.dll")
	proc := kernel.NewProc("SetFileAttributesW")
	proc.Call(uintptr(unsafe.Pointer(p)), 2)
}

// ============ 安装配置：记住用户选择的运行时释放目录 ============

type installConfig struct {
	Dir     string `json:"dir"`
	Version string `json:"version"`
}

// 配置文件放在 exe 同目录，便于用户查看/备份；若 exe 目录不可写，退回 %APPDATA%。
func configPath() string {
	if configPathVar != "" {
		return configPathVar
	}
	p := filepath.Join(exeDir(), configName)
	// 用独立的探针文件测试可写性，绝不能触碰 configName 本身（否则会清空已有配置）。
	probe := filepath.Join(exeDir(), ".naverapi-write-probe")
	if err := os.WriteFile(probe, []byte(""), 0600); err == nil {
		_ = os.Remove(probe)
		configPathVar = p
		return p
	}
	base, _ := os.UserConfigDir()
	if base == "" {
		base = os.TempDir()
	}
	d := filepath.Join(base, appName)
	_ = os.MkdirAll(d, 0755)
	configPathVar = filepath.Join(d, configName)
	return configPathVar
}

func readConfig() *installConfig {
	b, err := os.ReadFile(configPath())
	if err != nil {
		return nil
	}
	var c installConfig
	if json.Unmarshal(b, &c) != nil || c.Dir == "" {
		return nil
	}
	return &c
}

func writeConfig(dir string) error {
	b, _ := json.Marshal(installConfig{Dir: dir, Version: versionTag})
	return os.WriteFile(configPath(), b, 0600)
}

// 判断已配置的目录是否仍是可用的运行时（版本标记存在且匹配）。
func runtimeReady(dir string) bool {
	if dir == "" {
		return false
	}
	b, err := os.ReadFile(filepath.Join(dir, ".version"))
	return err == nil && strings.TrimSpace(string(b)) == versionTag
}

// 默认安装目录：exe 同级的隐藏目录。
func defaultInstallDir() string {
	return filepath.Join(exeDir(), runtimeDir)
}

// ============ Win32 目录选择对话框（SHBrowseForFolderW） ============

type browseInfo struct {
	HwndOwner      uintptr
	PidlRoot       uintptr
	PszDisplayName *uint16
	LpszTitle      *uint16
	UlFlags        uint32
	Lpfn           uintptr
	LParam         uintptr
	IImage         int32
}

// chooseFolder 弹出系统"选择文件夹"对话框，返回用户选择的绝对路径；取消返回 ""。
func chooseFolder() string {
	title, _ := syscall.UTF16PtrFromString("选择 Naver API 运行时安装目录")
	display := make([]uint16, 260)
	bi := browseInfo{
		PszDisplayName: &display[0],
		LpszTitle:      title,
		// BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX
		UlFlags: 0x00000001 | 0x00000040 | 0x00000010,
	}
	pidl, _, _ := procSHBrowseForFolder.Call(uintptr(unsafe.Pointer(&bi)))
	if pidl == 0 {
		return ""
	}
	defer procCoTaskMemFree.Call(pidl)
	buf := make([]uint16, 1024)
	r, _, _ := procSHGetPathFromIDList.Call(pidl, uintptr(unsafe.Pointer(&buf[0])))
	if r == 0 {
		return ""
	}
	return syscall.UTF16ToString(buf)
}

func portOpen(port int) bool {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	ln.Close()
	return true
}

func waitHealth(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 800 * time.Millisecond}
	for time.Now().Before(deadline) {
		resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/api/health", guiPort))
		if err == nil {
			var j map[string]interface{}
			_ = json.NewDecoder(resp.Body).Decode(&j)
			resp.Body.Close()
			if j["ok"] == true {
				return true
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	return false
}

func startNode(dest string) error {
	nodeExe := filepath.Join(dest, "node.exe")
	server := filepath.Join(dest, "windows", "gui-server.mjs")
	cmd := exec.Command(nodeExe, server)
	cmd.Dir = dest
	// 构造完整环境：过滤掉开发机/沙箱注入的 Node 变量（NODE_OPTIONS 的 --require shim
	// 会被 detached 孙进程继承并可能导致崩溃），并显式补齐 Windows 系统关键变量。
	// 关键：GUI 子系统 exe 在某些启动方式下 os.Environ() 可能缺少 SystemRoot/TEMP，
	// 而 node Spawn 孙进程时若缺 SystemRoot 会静默失败（子进程无法初始化）。
	envMap := map[string]string{}
	for _, kv := range os.Environ() {
		kv = strings.TrimPrefix(kv, "\xef\xbb\xbf") // 去掉可能的 UTF-8 BOM
		parts := strings.SplitN(kv, "=", 2)
		if len(parts) != 2 {
			continue
		}
		key := parts[0]
		if key == "NODE_OPTIONS" || key == "NODE_EXTRA_CA_CERTS" || key == "NODE_PATH" {
			continue
		}
		envMap[key] = parts[1]
	}
	// 系统变量兜底（从当前进程读，读不到用标准默认值）
	systemRoot := envMap["SystemRoot"]
	if systemRoot == "" {
		systemRoot = envMap["SYSTEMROOT"]
	}
	if systemRoot == "" {
		systemRoot = os.Getenv("SystemRoot")
	}
	if systemRoot == "" {
		systemRoot = `C:\Windows`
	}
	envMap["SystemRoot"] = systemRoot
	tmp := envMap["TEMP"]
	if tmp == "" {
		tmp = envMap["TMP"]
	}
	if tmp == "" {
		tmp = os.TempDir()
	}
	envMap["TEMP"] = tmp
	envMap["TMP"] = tmp
	if envMap["ComSpec"] == "" {
		envMap["ComSpec"] = systemRoot + `\system32\cmd.exe`
	}
	if envMap["PATHEXT"] == "" {
		envMap["PATHEXT"] = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.JSE;.WSF;.WSH;.MSC"
	}
	if envMap["OS"] == "" {
		envMap["OS"] = "Windows_NT"
	}
	if envMap["PROCESSOR_ARCHITECTURE"] == "" {
		envMap["PROCESSOR_ARCHITECTURE"] = "AMD64"
	}
	if envMap["NUMBER_OF_PROCESSORS"] == "" {
		envMap["NUMBER_OF_PROCESSORS"] = strconv.Itoa(runtime.NumCPU())
	}
	if envMap["PATH"] == "" {
		envMap["PATH"] = systemRoot + `\system32;` + systemRoot + `;` + systemRoot + `\System32\Wbem`
	}
	if envMap["USERPROFILE"] == "" {
		if home, e := os.UserHomeDir(); e == nil {
			envMap["USERPROFILE"] = home
		}
	}
	envMap["NAVER_EMBEDDED"] = "1"
	envMap["NAVER_GUI_CHILD"] = "1"
	envMap["PORT"] = strconv.Itoa(guiPort)
	envMap["NAVER_DATA_ROOT"] = filepath.Join(dest, "naver-api", "data")
	env := make([]string, 0, len(envMap))
	for k, v := range envMap {
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	lf, err := os.OpenFile(filepath.Join(dest, ".windows", "node-stdio.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	if err == nil {
		cmd.Stdout = lf
		cmd.Stderr = lf
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	nodeProc = cmd
	logf("node started PID %d", cmd.Process.Pid)
	return nil
}

func killNode() {
	if nodeProc != nil && nodeProc.Process != nil {
		_ = nodeProc.Process.Kill()
		logf("node killed")
	}
}

func showWindow(hwnd unsafe.Pointer, cmd int) {
	procShowWindow.Call(uintptr(hwnd), uintptr(cmd))
	procSetForeground.Call(uintptr(hwnd))
}

// ============ 服务启动与安装流程 ============

func shellURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d/shell", guiPort)
}

// 启动（或复用）本地 GUI 服务并等待就绪。
func startServices(dest string, timeout time.Duration) error {
	if !portOpen(guiPort) {
		logf("port %d in use; trying to reuse existing service", guiPort)
		if !waitHealth(2 * time.Second) {
			return fmt.Errorf("端口 %d 已被其他程序占用，请关闭后重试", guiPort)
		}
		return nil
	}
	if err := startNode(dest); err != nil {
		return fmt.Errorf("启动服务失败：%v", err)
	}
	if !waitHealth(timeout) {
		killNode()
		return fmt.Errorf("本地服务未能在 %v 内启动", timeout)
	}
	return nil
}

// 递归复制目录树（用于更改安装路径时迁移用户数据）。
func copyTree(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return nil // 源不存在视为无需复制
	}
	if !info.IsDir() {
		b, e := os.ReadFile(src)
		if e != nil {
			return e
		}
		_ = os.MkdirAll(filepath.Dir(dst), 0755)
		return os.WriteFile(dst, b, 0644)
	}
	_ = os.MkdirAll(dst, 0755)
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if err := copyTree(filepath.Join(src, e.Name()), filepath.Join(dst, e.Name())); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	// 以 GUI 子系统编译（-H=windowsgui），双击运行时不会闪出黑色控制台窗口。
	// 原生安装向导必须放在独立 --setup 辅助进程里：若本进程创建过向导的 Win32
	// 窗口/消息循环，之后 gui-server 以 DETACHED_PROCESS 派生的实例 node 进程
	// 会以 exit code 5 (ACCESS_DENIED) 立即退出，导致首次安装后无法多开。
	// 隔离后主进程不再有向导窗口，GUI 子系统与派生实例互不干扰。

	// 日志放到 %TEMP%，避免污染程序目录
	tmp := os.Getenv("TEMP")
	if tmp == "" {
		tmp = os.TempDir()
	}
	lf, _ := os.OpenFile(filepath.Join(tmp, appName+"-launcher.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	logFile = lf
	defer func() {
		if logFile != nil {
			logFile.Close()
		}
	}()

	logf("=== launcher start (runtime=%s, arch=%s) ===", runtime.Version(), runtime.GOARCH)

	// 安装向导辅助进程：原生 Win32 窗口/消息循环必须在独立进程里运行。
	// 若在本进程创建过向导窗口，之后 gui-server 以 DETACHED_PROCESS 派生的实例
	// node 进程会以 exit code 5 (ACCESS_DENIED) 立即退出，导致首次安装后无法多开。
	if len(os.Args) > 1 && os.Args[1] == "--setup" {
		if !runInstallWizard() {
			os.Exit(1)
		}
		os.Exit(0)
	}

	// ===== 首次运行：原生 Win32 安装向导（目录选择 + 进度条） =====
	// 在创建 WebView2 主窗口之前完成，避免首次导航到额外端口的不确定性。
	if c := readConfig(); c == nil {
		logf("no valid install config, showing native setup wizard")
		// 用独立辅助进程跑向导，主进程只等待，避免被向导的 Win32 窗口状态污染。
		exe, err := os.Executable()
		if err != nil {
			showError("启动失败", "无法定位程序文件："+err.Error())
			return
		}
		helper := exec.Command(exe, "--setup")
		helper.Stdout, helper.Stderr = nil, nil
		if err := helper.Run(); err != nil {
			logf("setup helper FAILED: %v", err)
			showError("初始化失败", "安装向导未完成："+err.Error())
			return
		}
		logf("setup helper finished")
	} else if !runtimeReady(c.Dir) {
		// 已有配置但运行时版本不匹配（覆盖新版 exe 升级）：静默重新释放，自动保留 data 数据。
		// 向导只在真正首次运行（无配置）时出现，升级时不再打扰用户。
		logf("runtime version mismatch, re-releasing silently to %s", c.Dir)
		if _, err := releaseRuntime(c.Dir, nil); err != nil {
			showError("启动失败", "更新运行环境失败："+err.Error())
			return
		}
		if err := writeConfig(c.Dir); err != nil {
			logf("writeConfig after re-release FAILED: %v", err)
		}
	}

	c := readConfig()
	if c == nil || c.Dir == "" {
		showError("启动失败", "未找到安装配置，请重新运行程序完成初始化。")
		return
	}
	installTarget = c.Dir
	if strings.EqualFold(c.Dir, defaultInstallDir()) {
		hideDir(c.Dir)
	}
	logf("install dir: %s", c.Dir)
	if err := startServices(c.Dir, 20*time.Second); err != nil {
		logf("startServices FAILED: %v", err)
		showError("启动失败", err.Error()+"\n日志："+filepath.Join(tmp, appName+"-launcher.log"))
		return
	}

	logf("service ready, opening WebView2 window")
	// V11.13：给原生窗口标题栏左上角设置应用图标（resource.syso 中 RT_GROUP_ICON 资源 ID 为 1）。
	w := webview.NewWithOptions(webview.WebViewOptions{
		WindowOptions: webview.WindowOptions{IconId: 1},
	})
	defer func() {
		w.Destroy()
		killNode()
		logf("=== launcher exit ===")
	}()
	w.SetTitle("Naver API 总控台")
	w.SetSize(1360, 900, webview.HintNone)

	hwnd := w.Window()
	_ = w.Bind("exitApp", func() {
		// 页面已等待全部实例关闭，放行真正的窗口销毁（否则 WM_CLOSE 会被再次拦截）。
		atomic.StoreInt32(&allowClose, 1)
		go func() {
			w.Destroy()
			killNode()
			os.Exit(0)
		}()
		return
	})
	_ = w.Bind("winMin", func() {
		showWindow(hwnd, swMinimize)
		return
	})
	_ = w.Bind("winMax", func() {
		showWindow(hwnd, swMaximize)
		return
	})
	_ = w.Bind("winRestore", func() {
		showWindow(hwnd, swRestore)
		return
	})
	_ = w.Bind("appVersion", func() string { return versionTag })
	// 软件内「更改安装路径」：停止服务 -> 选新目录 -> 迁移数据 -> 重启并刷新主界面。
	_ = w.Bind("changeInstallDir", func() string {
		go func() {
			// 迁移/释放等重活在后台 goroutine 做，服务启动与界面刷新必须在 UI 主线程的
			// Dispatch 回调里执行，否则 detached 派生的实例进程会异常退出。
			newDir, ok := changeInstallPath()
			w.Dispatch(func() {
				if ok {
					installTarget = newDir
					if err := startServices(newDir, 20*time.Second); err != nil {
						logf("startServices after change dir FAILED: %v", err)
					}
				} else {
					// 取消或失败：仍尝试恢复服务
					_ = startServices(installTarget, 20*time.Second)
				}
				w.Navigate(shellURL())
			})
		}()
		return "ok"
	})

	// 原生窗口关闭按钮（X）先走退出确认，不允许直接带运行中的实例退出。
	installCloseGuard(w)

	w.Navigate(shellURL())
	w.Run()
	killNode()
}

func showError(title, msg string) {
	// 用 WebView2 弹一个简易错误页不现实（服务可能没起来），直接用 MessageBox。
	user32dll := syscall.NewLazyDLL("user32.dll")
	mb := user32dll.NewProc("MessageBoxW")
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(msg)
	mb.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0x10) // MB_ICONERROR
}

// 便于编译期确认 strconv 被使用（保留端口解析扩展位）
var _ = strconv.Itoa
