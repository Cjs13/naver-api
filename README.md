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

打开 <http://127.0.0.1:18080/>，管理员 Token 在 `naver-api/data/admin-token.txt`。

首次进入控制台后：

1. 在「API Key 管理」创建一个 Key。
2. 想先体验接口：在「接口设置」打开「演示数据模式」，然后到「快速调试」发一条请求。
3. 要真实采集：在「接口设置」填入 Naver 搜索页的请求头（Cookie / User-Agent / X-NStore-PageSession-Id），关闭演示模式。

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
