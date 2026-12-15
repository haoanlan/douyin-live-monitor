# 部署

三种常驻方式（1Panel / Docker / systemd）+ 一个 Windows 发布包。生产当前用的是 1Panel。

## 组件与端口

| 组件 | 进程 | 端口 | 说明 |
| --- | --- | --- | --- |
| 看板（HTTP） | `node web-dashboard.js`（`DASHBOARD_EMBED_WORKER=0`） | 9871 | 浏览器访问；REST + 静态前端 |
| 采集 worker | `node monitor.js --daemon` | — | WebSocket 采集、写库、托管 Go 代理；控制走 `monitor.sock`（Windows 为命名管道） |
| Go 抓取代理 | `douyinLive-linux-amd64` | 1088 | 只监听内网；worker 自动拉起 |
| SQLite | `db/douyin.db` | — | WAL 模式，约 1GB+，**不要放进镜像** |

最低配置：1 核 1G 能跑；出图（Chromium）建议 2G 内存以上。磁盘按数据量估：
6 个房间每天约几十万条消息，库一年可达数 GB。

---

## 方式 A：1Panel（生产在用）

生产路径是 `/opt/douyinlive-monitor`，容器 `douyin-live-env` 把该目录挂成 `/app`。

### 1. 放代码

```bash
cd /opt
git clone https://github.com/haoanlan/douyin-live-monitor.git douyinlive-monitor
cd douyinlive-monitor
cp config.example.yaml config.yaml
vi config.yaml          # 填 cookie.douyin；dashboard.host 保持 127.0.0.1
```

把代理二进制放到项目根目录并加执行位：

```bash
chmod +x douyinLive-linux-amd64
```

### 2. 建运行环境

1Panel → **运行环境** → 创建 → Node.js：

| 字段 | 值 |
| --- | --- |
| 名称 | `douyin-live` |
| 镜像 | `node:22`（生产用 `1panel/node:22.22.2`） |
| 项目目录 | `/opt/douyinlive-monitor` |
| 端口 | `9871` |
| 启动命令 | `bash /opt/douyinlive-monitor/deploy/container-entry.sh` |
| 环境变量 | `DASHBOARD_HOST=0.0.0.0`、`TZ=Asia/Shanghai` |
| 安装 node_modules | 开启（由 1Panel 执行 `npm install`） |

容器内必须监听 `0.0.0.0`，否则端口映射进不来。

### 3. 首次登录

首次启动时日志会打印初始账号（`admin` / `guest`，密码 `123456`）。
浏览器打开 `http://服务器IP:9871`，登录后立刻在「个人中心」修改密码。

### 4. 入口脚本做了什么

`deploy/container-entry.sh` 每次启动：

1. 补代理二进制的执行位（zip 解压会丢 `+x`）；
2. 固化 `TZ=Asia/Shanghai`（SQL 里 10+ 处 `localtime`，时区错了统计全偏 8 小时）；
3. 实测三件事：Xvfb 在不在、字体在不在、Chromium 的动态库缺不缺；
   缺什么装什么，齐了直接跳过；
4. 把 Chromium 下到项目目录 `.pw-browsers`、字体下到 `.runtime-fonts`（都在挂载盘，重建容器不丢）；
5. 后台起监管进程 `node lib/worker-supervisor.js`（它负责拉起 `node monitor.js --daemon`，崩溃/被杀 5 秒后自动拉起、连续失败退避到 60 秒；界面点「停止监控」后不拉起，等再点「启动」；日志 `logs/worker-supervisor.log`），再 `DASHBOARD_EMBED_WORKER=0 exec node web-dashboard.js`，node 成为容器主进程。

想彻底跳过 apt（重启秒起）：构建运行环境镜像，把依赖烘进镜像。

```bash
bash deploy/build-runtime-image.sh        # 生成 douyin-monitor-runtime:<日期>
```

然后 1Panel → 运行环境 → 编辑 → 镜像改成它，挂载目录不变。
（`Dockerfile.runtime` 预装 xvfb、字体、Chromium 系统库；`DY_RUNTIME_IMAGE=1` 时入口脚本跳过安装。）

### 5. 域名 + HTTPS

1Panel → 网站 → 创建网站 → **反向代理**：

| 字段 | 值 |
| --- | --- |
| 域名 | `live.example.com` |
| 代理地址 | `http://127.0.0.1:9871` |

在反代配置里加超时（导出/出图可能 1-3 分钟）：

```nginx
proxy_read_timeout 300s;
proxy_send_timeout 300s;
client_max_body_size 20m;
```

---

## 方式 B：Docker Compose

```bash
cp config.example.yaml config.yaml
mkdir -p db logs && sudo chown -R 1000:1000 db logs
docker compose up -d --build
```

| 端口 | 用途 |
| --- | --- |
| 9871 | 看板 |
| 1088 | Go 代理（建议只内网） |

- 镜像默认装 Chromium；不需要出图用 `WITH_PLAYWRIGHT=0 docker compose up -d --build`。
- 容器内以 uid 1000 运行；宿主机目录属主不对时用 `APP_UID=$(id -u) APP_GID=$(id -g)`。
- `runtime-config.json` 默认在容器内，重建容器会丢；需要保留就先在宿主机 `touch` 再取消 compose 里的挂载注释。

导出给离线机器：

```bash
docker save douyinlive:<tag> | gzip > douyin-live-image.tar.gz
# 目标机
docker load -i douyin-live-image.tar.gz && docker compose up -d
```

---

## 方式 C：systemd（Debian / Ubuntu）

### 一键脚本

```bash
bash deploy/deploy.sh /opt/douyin-monitor
```

脚本用普通用户执行（内部 sudo），幂等：已装的依赖不重装、已有 `config.yaml` 不覆盖，
装 Node 22、npm 依赖、构建前端、装字体/Chromium 依赖、写 systemd 单元并启动。

### 手动

```bash
npm install
cd frontend && npm install && npm run build && cd ..
cp config.example.yaml config.yaml && vi config.yaml

sudo cp deploy/douyin-monitor.service deploy/douyin-dashboard.service /etc/systemd/system/
# 按实际路径改 WorkingDirectory / ExecStart
sudo systemctl daemon-reload
sudo systemctl enable --now douyin-monitor douyin-dashboard
```

> 两个 unit 现在是**两进程模式**：`douyin-dashboard.service` 带 `DASHBOARD_EMBED_WORKER=0`，
> worker 由 `douyin-monitor.service` 单独起（控制走 `monitor.sock`）。
> 想退回单进程（`node web-dashboard.js` 内嵌 worker）：删掉 dashboard unit 里的
> `DASHBOARD_EMBED_WORKER=0` 并停掉 `douyin-monitor.service` 即可（`deploy/deploy.sh`
> 生成的单 unit 就是这种）。

常用命令：

```bash
systemctl status douyin-dashboard
journalctl -u douyin-dashboard -f
node monitor.js status
```

---

## 方式 D：Windows 发布包

```bash
node scripts/build-release.js
```

产物在 `dist-release/`，自带 `frontend/dist`、`node_modules`、代理二进制。

```text
1. 解压
2. config.example.yaml → config.yaml，填 cookie
3. 双击 start.bat
4. http://127.0.0.1:9871
```

`better-sqlite3` 与打包时的 Node 大版本绑定。报 `NODE_MODULE_VERSION` 不匹配：
`nvm use 22` 或 `npm rebuild better-sqlite3`。

---

## 代理二进制

```bash
node scripts/fetch-proxy-binary.js linux     # 只取 Linux
node scripts/fetch-proxy-binary.js both      # Linux + Windows
```

生产在跑的是本地编译版：`/health` 返回 `tag=dev`、`source=local`、`commit=unknown`
（编译时没注入版本号），带 web/enter 优先的补丁。官方发布版是 v2.3.3。验证：

```bash
./douyinLive-linux-amd64 --version
curl -s http://127.0.0.1:1088/health
# {"data":{"status":"ok","tag":"v2.3.3","port":"1088"}}
```

代理配置由 `lib/proxy-binary.js` 生成到 `proxy-config.yaml`（含 cookie，已被 gitignore）。
**不要和 `config.yaml` 共用**：v2.3.x 严格校验 YAML，遇到 `dashboard` / `feishu` / `rooms`
未知字段会直接拒启动。

---

## 升级

```bash
cd /opt/douyinlive-monitor
git fetch origin && git switch vue && git pull --ff-only
npm install
cd frontend && npm install && npm run build && cd ..
# 重启 1Panel 运行环境 / docker compose restart / systemctl restart
```

- 数据库不动，升级前建议备份（见下）。
- 旧场次的预聚合不会重算；需要重算走界面/脚本。
- 前端 `dist` 是构建产物，不能只拉代码不重建。

## 备份与恢复

```bash
# 备份（WAL 模式下先 checkpoint 更干净）
node scripts/db-checkpoint.js
cp db/douyin.db backups/douyin-$(date +%F).db

# 恢复
systemctl stop douyin-dashboard   # 或停容器
cp backups/douyin-2026-01-01.db db/douyin.db
rm -f db/douyin.db-wal db/douyin.db-shm
systemctl start douyin-dashboard
```

`scripts/db-verify.js` 校验完整性，`scripts/db-recover.js` 处理损坏库。

---

## 部署后验证

```bash
curl -s http://127.0.0.1:1088/health            # 代理 ok
curl -sI http://127.0.0.1:9871 | head -1        # 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9871/api/overview   # 401
```

登录后看「状态监控」：

| 检查 | 期望 |
| --- | --- |
| Go 代理 | 已连接（没连上 = 二进制没执行位或端口被占） |
| WebSocket | 正常 |
| 房间管理 | 能看到房间，能新增 |
| 总览 | 有历史数据（新库为 0 正常） |

---

## 排障

| 现象 | 原因 / 处理 |
| --- | --- |
| 图片里中文是方框 | 缺中文字体：`apt install fonts-noto-cjk fonts-noto-color-emoji`；1Panel 入口脚本会自动装 |
| 出图报 Chromium 找不到 | `npx playwright install chromium`；或装系统 Chrome；Docker 镜像已含 |
| 统计时间偏 8 小时 | 容器 `TZ` 不是 `Asia/Shanghai`；SQL 用 `localtime`，不报错但全偏 |
| 代理启动即退出 | 用 `config.yaml` 当代理配置了；v2.3.x 严格校验，必须用生成的 `proxy-config.yaml` |
| 重启后采集不起来 | 代理二进制丢了执行位（zip 解压常见）；`chmod +x douyinLive-linux-amd64` |
| 登录 401 循环 | 令牌按进程签发，重启即失效，重新登录；账号在 `dashboard_users` 表 |
| 端口被占 | `DASHBOARD_PORT=9872` 或改 `config.yaml` |
| 磁盘增长快 | `logs/`、`reports/`、WAL；定期 `db-checkpoint` 与清理旧报告 |
