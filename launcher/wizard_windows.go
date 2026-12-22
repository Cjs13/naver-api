package main

// 原生 Win32 首次安装向导：目录选择 + 进度条 + logo 图标。
// 在 WebView2 主窗口创建之前运行，完全不依赖浏览器 JS 引擎，稳定可靠。

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32dll = syscall.NewLazyDLL("kernel32.dll")
	gdi32dll    = syscall.NewLazyDLL("gdi32.dll")
	comctl32dll = syscall.NewLazyDLL("comctl32.dll")
)

var (
	procRegisterClassEx   = user32.NewProc("RegisterClassExW")
	procCreateWindowEx    = user32.NewProc("CreateWindowExW")
	procDestroyWindow     = user32.NewProc("DestroyWindow")
	procShowWindowApi     = user32.NewProc("ShowWindow")
	procUpdateWindow      = user32.NewProc("UpdateWindow")
	procGetMessage        = user32.NewProc("GetMessageW")
	procTranslateMessage  = user32.NewProc("TranslateMessage")
	procDispatchMessage   = user32.NewProc("DispatchMessageW")
	procPostQuitMessage   = user32.NewProc("PostQuitMessage")
	procSendMessage       = user32.NewProc("SendMessageW")
	procPostMessage       = user32.NewProc("PostMessageW")
	procSetWindowText     = user32.NewProc("SetWindowTextW")
	procGetWindowText     = user32.NewProc("GetWindowTextW")
	procGetDlgItem        = user32.NewProc("GetDlgItem")
	procInvalidateRect    = user32.NewProc("InvalidateRect")
	procBeginPaint        = user32.NewProc("BeginPaint")
	procEndPaint          = user32.NewProc("EndPaint")
	procFillRect          = user32.NewProc("FillRect")
	procGetClientRect     = user32.NewProc("GetClientRect")
	procLoadIcon          = user32.NewProc("LoadIconW")
	procSendDlgItemMessage = user32.NewProc("SendDlgItemMessageW")
	procSetFocus          = user32.NewProc("SetFocus")
	procEnableWindow      = user32.NewProc("EnableWindow")
	procSetBkMode         = gdi32dll.NewProc("SetBkMode")
	procCreateSolidBrush  = gdi32dll.NewProc("CreateSolidBrush")
	procDeleteObject      = gdi32dll.NewProc("DeleteObject")
	procGetModuleHandle   = kernel32dll.NewProc("GetModuleHandleW")
	procGetSystemMetrics  = user32.NewProc("GetSystemMetrics")
	procGetConsoleWindow   = kernel32dll.NewProc("GetConsoleWindow")
)

const (
	wsOverlappedWindow = 0x00CF0000
	wsVisible          = 0x10000000
	wsChild            = 0x40000000
	wsBorder           = 0x00800000
	wsTabStop          = 0x00010000
	esAutoHScroll      = 0x0080
	bsPushButton       = 0x00000000
	ssLeft             = 0x00000000
	swShow             = 5
	wmDestroy          = 0x0002
	wmClose            = 0x0010
	wmCommand          = 0x0111
	wmPaint            = 0x000F
	wmSetIcon          = 0x0080
	wmAppProgress      = 0x8000 + 1
	wmAppDone          = 0x8000 + 2
	iconBig            = 1
	iconSmall          = 0
	emSetSel           = 0x00B1
	bnClicked          = 0
	idEdit             = 1001
	idBrowse           = 1002
	idStart            = 1003
	idStatus           = 1004
	idLogo             = 1005
	transpBkMode       = 1
)

type wndClassEx struct {
	Size       uint32
	Style      uint32
	WndProc    uintptr
	ClsExtra   int32
	WndExtra   int32
	Instance   uintptr
	Icon       uintptr
	Cursor     uintptr
	Background uintptr
	MenuName   *uint16
	ClassName  *uint16
	IconSm     uintptr
}

type paintStruct struct {
	Hdc        uintptr
	Erase      int32
	RcPaint    rect
	Restore    int32
	IncUpdate  int32
	Reserved   [32]byte
}

type rect struct {
	Left, Top, Right, Bottom int32
}

// 向导窗口状态（跨 WndProc 与主流程共享）
var (
	wizardMu      sync.Mutex
	wizardHwnd    uintptr
	wizardPct     float64
	wizardStage   string
	wizardDone    bool
	wizardErr     string
	wizardTarget  string
	wizardWndProc uintptr
)

func utf16ptr(s string) *uint16 {
	p, _ := syscall.UTF16PtrFromString(s)
	return p
}

func setWizardProgress(pct float64, stage string) {
	wizardMu.Lock()
	wizardPct, wizardStage = pct, stage
	wizardMu.Unlock()
	if wizardHwnd != 0 {
		procPostMessage.Call(wizardHwnd, wmAppProgress, 0, 0)
	}
}

func wizardWndProcFunc(hwnd uintptr, msg uint32, wparam, lparam uintptr) uintptr {
	switch msg {
	case wmPaint:
		var ps paintStruct
		hdc, _, _ := procBeginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
		var rc rect
		procGetClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
		// 进度条：x=30..530, y=292..308
		bar := rect{Left: 30, Top: 292, Right: 530, Bottom: 310}
		bg, _, _ := procCreateSolidBrush.Call(0x00F2F6FB)
		procFillRect.Call(hdc, uintptr(unsafe.Pointer(&bar)), bg)
		procDeleteObject.Call(bg)
		wizardMu.Lock()
		p := wizardPct
		wizardMu.Unlock()
		if p < 0 {
			p = 0
		}
		if p > 100 {
			p = 100
		}
		if p > 0 {
			w := int32(500 * p / 100)
			fill := rect{Left: 30, Top: 292, Right: 30 + w, Bottom: 310}
			blue, _, _ := procCreateSolidBrush.Call(0x00D64F1E) // BGR: #1e4fd6
			procFillRect.Call(hdc, uintptr(unsafe.Pointer(&fill)), blue)
			procDeleteObject.Call(blue)
		}
		procEndPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
		return 0
	case wmAppProgress:
		wizardMu.Lock()
		st := wizardStage
		p := wizardPct
		wizardMu.Unlock()
		h, _, _ := procGetDlgItem.Call(hwnd, idStatus)
		if h != 0 {
			text := fmt.Sprintf("%s  %d%%", st, int(p))
			procSetWindowText.Call(h, uintptr(unsafe.Pointer(utf16ptr(text))))
		}
		procInvalidateRect.Call(hwnd, 0, 1)
		return 0
	case wmAppDone:
		wizardMu.Lock()
		errStr := wizardErr
		wizardMu.Unlock()
		h, _, _ := procGetDlgItem.Call(hwnd, idStatus)
		if errStr != "" {
			if h != 0 {
				procSetWindowText.Call(h, uintptr(unsafe.Pointer(utf16ptr("安装失败："+errStr))))
			}
			bs, _, _ := procGetDlgItem.Call(hwnd, idStart)
			procEnableWindow.Call(bs, 1)
			return 0
		}
		if h != 0 {
			procSetWindowText.Call(h, uintptr(unsafe.Pointer(utf16ptr("环境已就绪，正在进入总控台…"))))
		}
		procPostQuitMessage.Call(0)
		return 0
	case wmCommand:
		id := wparam & 0xffff
		if id == idBrowse {
			p := chooseFolder()
			if p != "" {
				h, _, _ := procGetDlgItem.Call(hwnd, idEdit)
				procSetWindowText.Call(h, uintptr(unsafe.Pointer(utf16ptr(p))))
			}
			return 0
		}
		if id == idStart {
			h, _, _ := procGetDlgItem.Call(hwnd, idEdit)
			buf := make([]uint16, 1024)
			procGetWindowText.Call(h, uintptr(unsafe.Pointer(&buf[0])), 1024)
			dir := strings.TrimSpace(syscall.UTF16ToString(buf))
			if dir == "" {
				sh, _, _ := procGetDlgItem.Call(hwnd, idStatus)
				procSetWindowText.Call(sh, uintptr(unsafe.Pointer(utf16ptr("请先选择安装目录"))))
				return 0
			}
			bs, _, _ := procGetDlgItem.Call(hwnd, idStart)
			procEnableWindow.Call(bs, 0)
			bb, _, _ := procGetDlgItem.Call(hwnd, idBrowse)
			procEnableWindow.Call(bb, 0)
			setWizardProgress(0, "正在准备…")
			go runWizardInstall(hwnd, dir)
			return 0
		}
	case wmClose:
		procDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}
	defProc := user32.NewProc("DefWindowProcW")
	r, _, _ := defProc.Call(hwnd, uintptr(msg), wparam, lparam)
	return r
}

// 后台安装：释放运行时、写配置、启动服务，完成后通知消息循环退出。
func runWizardInstall(hwnd uintptr, dir string) {
	wizardMu.Lock()
	wizardErr = ""
	wizardMu.Unlock()
	dir, _ = filepath.Abs(dir)
	installTarget = dir
	logf("wizard install started dir=%s", dir)
	setWizardProgress(2, "正在准备文件")

	if _, err := releaseRuntime(dir, setWizardProgress); err != nil {
		logf("wizard releaseRuntime FAILED: %v", err)
		wizardMu.Lock()
		wizardErr = err.Error()
		wizardMu.Unlock()
		procPostMessage.Call(hwnd, wmAppDone, 0, 0)
		return
	}
	if err := writeConfig(dir); err != nil {
		wizardMu.Lock()
		wizardErr = err.Error()
		wizardMu.Unlock()
		procPostMessage.Call(hwnd, wmAppDone, 0, 0)
		return
	}
	if strings.EqualFold(dir, defaultInstallDir()) {
		hideDir(dir)
	}
	setWizardProgress(100, "运行环境已就绪，正在进入总控台…")
	// 注意：服务必须在向导窗口关闭、消息循环结束后由 main 的主流程启动。
	// 在向导的后台 goroutine 里 startNode 会让后续 gui-server 以 DETACHED_PROCESS
	// 派生的实例 node 进程立即退出（日志为空），导致首次安装后无法多开。
	wizardMu.Lock()
	wizardDone = true
	wizardMu.Unlock()
	logf("wizard install done")
	procPostMessage.Call(hwnd, wmAppDone, 0, 0)
}

func createChild(class, text string, style uint32, x, y, w, h int32, parent uintptr, id uintptr) uintptr {
	inst, _, _ := procGetModuleHandle.Call(0)
	r, _, _ := procCreateWindowEx.Call(
		0,
		uintptr(unsafe.Pointer(utf16ptr(class))),
		uintptr(unsafe.Pointer(utf16ptr(text))),
		uintptr(style),
		uintptr(x), uintptr(y), uintptr(w), uintptr(h),
		parent, id, inst, 0,
	)
	return r
}

// runInstallWizard 显示原生安装向导并阻塞直到安装完成。返回是否完成。
func runInstallWizard() bool {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	inst, _, _ := procGetModuleHandle.Call(0)
	wizardWndProc = syscall.NewCallback(wizardWndProcFunc)
	clsName := utf16ptr("NaverAPIWizardClass")
	wc := wndClassEx{
		Size:       uint32(unsafe.Sizeof(wndClassEx{})),
		WndProc:    wizardWndProc,
		Instance:   inst,
		Background: 5 + 1, // COLOR_WINDOW + 1
		ClassName:  clsName,
	}
	procRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc)))

	sw, _, _ := procGetSystemMetrics.Call(0)
	sh, _, _ := procGetSystemMetrics.Call(1)
	w, h := 580, 430
	x, y := (int(sw)-w)/2, (int(sh)-h)/2
	hwnd, _, _ := procCreateWindowEx.Call(
		0, uintptr(unsafe.Pointer(clsName)),
		uintptr(unsafe.Pointer(utf16ptr("Naver API 安装"))),
		uintptr(wsOverlappedWindow & ^uintptr(0x00040000)), // 去掉 WS_THICKFRAME，禁止缩放
		uintptr(x), uintptr(y), uintptr(w), uintptr(h),
		0, 0, inst, 0,
	)
	if hwnd == 0 {
		logf("wizard CreateWindowEx failed")
		return false
	}
	wizardHwnd = hwnd

	// 窗口图标：优先用 exe 内嵌图标资源
	if ico, _, _ := procLoadIcon.Call(inst, 1); ico != 0 {
		procSendMessage.Call(hwnd, wmSetIcon, iconBig, ico)
		procSendMessage.Call(hwnd, wmSetIcon, iconSmall, ico)
	}

	child := wsChild | wsVisible
	createChild("STATIC", "Naver API 初始化", uint32(child|ssLeft), 30, 24, 500, 26, hwnd, 0)
	createChild("STATIC", "首次运行需要把内置运行时与组件释放到本机目录（约 150 MB）。请选择安装位置，完成后自动进入总控台。", uint32(child|ssLeft), 30, 56, 510, 42, hwnd, 0)
	createChild("STATIC", "运行时安装目录", uint32(child|ssLeft), 30, 108, 200, 20, hwnd, 0)
	def := defaultInstallDir()
	createChild("EDIT", def, uint32(child|wsBorder|wsTabStop|esAutoHScroll), 30, 132, 400, 26, hwnd, idEdit)
	createChild("BUTTON", "浏览…", uint32(child|bsPushButton|wsTabStop), 440, 132, 90, 26, hwnd, idBrowse)
	createChild("STATIC", "默认安装在程序同目录；配置与数据会随该目录一起保存。", uint32(child|ssLeft), 30, 166, 510, 20, hwnd, 0)
	createChild("BUTTON", "开始安装", uint32(child|bsPushButton|wsTabStop), 30, 206, 500, 38, hwnd, idStart)
	createChild("STATIC", "准备中…", uint32(child|ssLeft), 30, 260, 500, 20, hwnd, idStatus)
	createChild("STATIC", "", uint32(child|ssLeft), 30, 320, 500, 20, hwnd, 0)

	procShowWindowApi.Call(hwnd, swShow)
	procUpdateWindow.Call(hwnd)

	// 无人值守安装（批量部署）
	auto := "0"
	if os.Getenv("NAVER_AUTO_INSTALL") == "1" {
		auto = "1"
	}
	if auto == "1" {
		go func() {
			time.Sleep(300 * time.Millisecond)
			procPostMessage.Call(hwnd, wmCommand, idStart, 0)
		}()
	}

	var msg struct {
		Hwnd    uintptr
		Message uint32
		WParam  uintptr
		LParam  uintptr
		Time    uint32
		Pt      struct{ X, Y int32 }
	}
	for {
		r, _, _ := procGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if r == 0 || int32(r) == -1 {
			break
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procDispatchMessage.Call(uintptr(unsafe.Pointer(&msg)))
	}
	procDestroyWindow.Call(hwnd)
	wizardHwnd = 0
	wizardMu.Lock()
	done := wizardDone
	wizardMu.Unlock()
	return done
}

// 软件内「更改安装路径」：停服务、迁移数据、释放新目录；服务重启由 UI 主线程的
// Dispatch 回调负责（见 main.go 的 changeInstallDir 绑定）。
func changeInstallPath() (string, bool) {
	killNode()
	old := readConfig()
	// 选新目录
	newDir := chooseFolder()
	if newDir == "" {
		return "", false
	}
	newDir, _ = filepath.Abs(newDir)
	if old != nil && old.Dir != "" && !strings.EqualFold(old.Dir, newDir) {
		if err := copyTree(filepath.Join(old.Dir, "naver-api", "data"), filepath.Join(newDir, "naver-api", "data")); err != nil {
			logf("changeInstallPath data migrate failed: %v", err)
		}
	}
	if _, err := releaseRuntime(newDir, nil); err != nil {
		logf("changeInstallPath release FAILED: %v", err)
		return "", false
	}
	if err := writeConfig(newDir); err != nil {
		logf("changeInstallPath writeConfig FAILED: %v", err)
		return "", false
	}
	return newDir, true
}
