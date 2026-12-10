# 获取数据 · Windows 独立版

这是一个**不需要 Docker、不需要 PostgreSQL** 的本地 API 服务：Node.js 直接运行，数据存到本地文件，自带一个单页 Web 控制台。

## 快速开始

```bat
双击 管理控制台.cmd
```

或命令行：

```bat
npm run setup
npm start
```

打开 <http://127.0.0.1:18080/>，管理员 Token 在 `naver-api/data/default/admin-token.txt`。

首次进入控制台后：

1. 在「API Key 管理」创建一个 Key。
2. 想先体验接口：在「接口设置」打开「演示数据模式」，然后到「快速调试」发一条请求。
3. 要真实采集：在「接口设置」填入 Naver 搜索页的请求头（Cookie / User-Agent / X-NStore-PageSession-Id），关闭演示模式。

## 多人使用

用实例原有的主管理员 Token 登录，在「管理员 Token」为成员分别生成并私发 Token。明文只在生成时显示一次；只有主管理员能列出、签发和撤销成员 Token。成员用自己的 Token 登录控制台，再在「任务平台」登录各自的第三方账号。

同一个实例内，不同 Token 的第三方登录、任务列表、操作锁和自动循环日志相互隔离。同一个 Token 的多个标签页仍共享其服务端任务状态。撤销会阻止该成员继续访问并停止其循环，已经发出的上游请求无法撤回。重启后成员 Token 仍有效，第三方登录和循环状态不会恢复。升级后浏览器中原先记住的 Token 需重新输入。

这不是完整的租户权限隔离：同一实例的接口设置（包括 Naver 会话和代理）、API Key 管理和 API 调用日志仍由成员共享。仅向可信成员签发 Token。不同实例继续使用各自的数据目录。

### 新版防重复提交

不读取旧版的提交记录。新版发出的提交会按任务平台、第三方账号、任务和页码记账，重启后仍有效。已确认的页不会重发，完成的任务会跳过；如果请求超时、进程中断或回执不明确，系统会保留未确认状态，不自动重发，需在任务平台核对。记录只对使用同一数据目录的服务实例有效；不要让不同实例用同一个第三方账号提交任务。

## 调用示例

```bash
curl -s http://127.0.0.1:18080/v1/search \
  -H "Authorization: Bearer nk_xxxx_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"query":"无线耳机"}'
```

详细使用见 [README_Windows.md](README_Windows.md) 和 [naver-api/README.md](naver-api/README.md)。

## 结构

- `naver-api/` — 独立 API 服务与控制台（本地文件存储）
- `platform-client/` — 可选的浏览器连接器
- `windows/` — 启动/停止脚本
- `naver-api/.legacy/` — 原 Docker / PostgreSQL / React 管理后台归档（不参与运行）

旧 Docker 部署与后台已归档，不再启动。原有 `.windows/secrets` 是历史私有数据，未做改动；确认不再需要后可自行处理。
