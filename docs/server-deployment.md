# 在自己的服务器 / 本机部署 灵群 LingQun

同一套 API 和类微信网页支持两种后端：**Cloudflare Worker + D1（0 元免费）**，或 **Node.js + 本地 SQLite（零外部数据库）**。自有服务器版本无需 PostgreSQL、Redis 或 Cloudflare 账号。

## 方式 A：3 条命令本机一键启动（推荐，Node.js 22.15+ / 24+）

```sh
git clone https://github.com/SultanSah/lingqun.git
cd lingqun
npm install && npm start
```

- **首次启动自动完成一切**：自动编译前端与服务端（约 5 秒），若未配置 `SETUP_SECRET` 会自动生成并保存到 `data/.setup-secret`，终端直接打印访问地址与一次性初始化密钥。
- 打开 `http://127.0.0.1:3000` 或 `http://localhost:3000`，粘贴终端打印的密钥创建群主即可开聊！

## 方式 B：Docker Compose 一键部署（NAS / 云服务器推荐）

```sh
git clone https://github.com/SultanSah/lingqun.git
cd lingqun
docker compose up -d --build
```

- 默认内置国内 npm 镜像加速与自动健康检查（`HEALTHCHECK`），数据持久化在 `./data/lingqun.sqlite`。
- 查看首次自动生成的初始化密钥：`docker compose logs lingqun`（或直接看 `./data/.setup-secret`）。
- **局域网零配置直连**：默认已开启 `LINGQUN_ALLOW_LAN_HTTP=1`，在局域网直接打开 `http://你的NAS或服务器局域网IP:3000` 即可登录、聊天与实时推送，无需额外改配置。

## 生产配置（公网 HTTPS）

| 环境变量 | 默认值 | 用途 |
| :--- | :--- | :--- |
| `SETUP_SECRET` | 留空自动生成 | 首次创建群主（至少 24 位随机字符）；生产环境推荐由凭据管理器或 `.env` 注入 |
| `LINGQUN_MASTER_KEY` | 复用 `SETUP_SECRET` | 强烈建议单独配置 32 位随机主密钥用于加密模型 API Key |
| `HOST` | `127.0.0.1` | 监听地址（容器或局域网访问填 `0.0.0.0`） |
| `PORT` | `3000` | 监听端口 |
| `LINGQUN_PUBLIC_URL` | 留空兼容本机/局域网 | 公网访问必须配置完整 HTTPS origin，例如 `https://lingqun.example.com`（不含末尾斜杠） |
| `LINGQUN_ALLOW_LOCAL_BRIDGES` | `1` | 允许服务端直连本机 Ollama / LM Studio / 内网 Dify |
| `LINGQUN_DATABASE` | `data/lingqun.sqlite` | SQLite 持久化文件路径 |

### Nginx 反向代理参考（含 WebSocket 实时推送 & MCP SSE 防缓冲）

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_read_timeout 300s;
}
```

> 使用 **Caddy** 更省心，只需两行：`lingqun.example.com { reverse_proxy 127.0.0.1:3000 }`（自动申请 HTTPS 证书并原生支持 WebSocket 与 SSE）。

## 持久化、无损升级与备份

- **自动增量迁移**：每次启动自动执行 `migrations/` 中新增 SQL，重启绝不清空历史数据与密钥。
- **无损升级**：
  - Node.js：`git pull && npm install && npm run build:server && npm start`
  - Docker：`git pull && docker compose up -d --build`
- **完整备份**：停止服务后直接复制整个 `data/` 目录（含 `lingqun.sqlite` 及 WAL 文件）；请勿把 SQLite 数据库放到 NFS/SMB 网络共享盘，且只运行单进程。

## Cloudflare vs 自有服务器对比

| 维度 | Cloudflare 免费版 | 自有服务器 / Docker |
| :--- | :--- | :--- |
| 成本与门槛 | **0 元/月，免服务器免运维** | 需自有电脑 / NAS / VPS |
| 实时与持久化 | Workers + D1 + Durable Object | Node.js 单进程 + 本地 SQLite |
| 直连本机 Ollama | 需公网隧道 | **原生直连** |
| 千问/豆包云端 MCP | 绑自定义域名直通 | 配 HTTPS 域名直通 |
