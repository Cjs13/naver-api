#!/usr/bin/env bash
# 准备要内嵌进 exe 的运行时目录：Node 运行时 + 项目代码 + 裁剪后的依赖。
set -euo pipefail

ROOT="/c/Users/23139/Desktop/获取数据_windows版本(1)"
SRC="$ROOT/naver-api-独立部署包V10"
SRC_WIN="$ROOT/获取数据_windows版本"
DST="$ROOT/获取数据_windows版本/launcher/runtime"
NODE_EXE="/c/Users/23139/.workbuddy/binaries/node/versions/22.23.4-6/node.exe"

echo "=== 清理旧 runtime ==="
mkdir -p "$DST"
# 浏览器配置目录含 LOCK 文件，若被运行中的窗口占用会删除失败；先单独移走再逐项清空。
rm -rf "$DST/.windows/gui-browser-profile" "$DST/.windows/gui-consoles-profile" 2>/dev/null || true
find "$DST" -mindepth 1 -delete

echo "=== 复制 node.exe ==="
cp "$NODE_EXE" "$DST/node.exe"

echo "=== 复制项目骨架 ==="
cp "$SRC/package.json" "$DST/package.json"
cp "$SRC/package-lock.json" "$DST/package-lock.json"
cp -r "$SRC/windows" "$DST/windows"
cp -r "$SRC/naver-api" "$DST/naver-api"
cp -r "$SRC/node_modules" "$DST/node_modules"

echo "=== 用最新源码覆盖 GUI / naver-api 代码（含本次内置化改动）==="
for f in gui-server.mjs gui-server.test.mjs manage.mjs; do
  cp "$SRC_WIN/windows/$f" "$DST/windows/$f"
done
mkdir -p "$DST/windows/gui"
for f in index.html shell.html logo.b64; do
  cp "$SRC_WIN/windows/gui/$f" "$DST/windows/gui/$f"
done
# 控制台页面同样需要 logo（base64 data URI）
cp "$SRC_WIN/naver-api/console/logo.b64" "$DST/naver-api/console/logo.b64"
for f in account-xlsx.mjs server.mjs batch-scheduler.mjs task-platform.mjs store.mjs scheduler.mjs search.mjs instance-registry.mjs; do
  [ -f "$SRC_WIN/naver-api/src/$f" ] && cp "$SRC_WIN/naver-api/src/$f" "$DST/naver-api/src/$f"
done
cp "$SRC_WIN/naver-api/console/index.html" "$DST/naver-api/console/index.html"

echo "=== 裁剪 cycletls：仅保留 Windows x64 需要的 index.exe ==="
CT="$DST/naver-api/node_modules/cycletls/dist"
find "$CT" -type f ! -name "index.exe" ! -name "index.js" ! -name "index.d.ts" -delete 2>/dev/null || true

echo "=== 清空运行时数据（data / 实例运行时残留）==="
find "$DST/naver-api/data" -mindepth 1 -delete 2>/dev/null || true
mkdir -p "$DST/naver-api/data"
find "$DST/.windows" -type f \( -name "*.log" -o -name "*.meta" -o -name "*.pid" -o -name "*.port" -o -name "*.dataroot" -o -name "gui-token.txt" \) -delete 2>/dev/null || true
rm -rf "$DST/.windows/gui-browser-profile" "$DST/.windows/gui-consoles-profile" 2>/dev/null || true

echo "=== 写入版本号 ==="
echo "NaverAPI-Embedded-V11.21" > "$DST/.version"

echo "=== 结果 ==="
du -sh "$DST"
echo "node.exe: $(ls -lh "$DST/node.exe" | awk '{print $5}')"
echo "cycletls/dist: $(ls -lh "$CT" | tail -n +2 | awk '{s+=$5} END {print s/1024/1024 " MB"}')"
echo "总文件数: $(find "$DST" -type f | wc -l)"
