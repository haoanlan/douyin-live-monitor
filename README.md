# 抖音直播监控

多房间直播采集 + Web 看板。自动检测开播/下播，把弹幕、礼物、进场、在线人数写进本地 SQLite，
在看板里做场次复盘、榜单、趋势对比、合并查看和图片导出。

- **当前版本**：1.3.8
- **默认分支**：`vue`
- **运行环境**：Node ≥ 20.19（推荐 22.x）+ Go 抓取代理

> 仅供学习与研究。请遵守抖音平台规则与所在地法律法规，不要用于商业或非法用途。

---

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 自动采集 | 轮询房间状态，开播自动建 WebSocket；弹幕、礼物、进场、在线人数入库 |
| 场次归档 | 下播确认后归档场次，算好预聚合（榜单/汇总/时间线），看板直接读 |
| 场次复盘 | 统计卡、礼物排行、团播主播排名、弹幕排行、词云、最新动态 |
| 趋势分析 | 多主播多选，按天/场次/周/月，量类柱状、人数/比率折线，带环比 |
| 合并查看 | 跨主播、跨场次合并数据，出总报告和三张榜单 |
| 榜单出图 | 送礼榜 10 套可见模板（含钻石榜）、场次报告、合并报告，Chromium 截图为 JPEG |
| 通知 | 开播、下播战报、断播告警、在线骤降、钻石爆发、关键词命中；企业微信/飞书/钉钉/自定义 Webhook |
| 上场提醒 | 接团播人脸消息（OnCamRecognition），按人/按房间配置「谁在麦上」提醒 |
| 权限 | 账号、角色、菜单可见性、动作权限（`R_SUPER` / `R_GUEST`） |
| 运维工具 | 状态监控、抖音扫码登录、礼物价格修正、手动补录礼物 |

---

## 架构

```text
浏览器 ──HTTP 9871──► web-dashboard.js
                       ├─ REST /api/*            lib/routes/*
                       ├─ 静态前端               frontend/dist
                       └─ 内嵌 worker            monitor.js + lib/worker/*
                             ├─ WebSocket 1088 ──► douyinLive（Go 代理）
                             ├─ SQLite             db/douyin.db
                             └─ 下播 / 事件 ──────► 报告图片 · 通知（lib/notify）
```

- **一个进程**同时跑看板和采集；`DASHBOARD_EMBED_WORKER=0` 可退回独立
  `node monitor.js --daemon` 模式（同一份 cookie 已在别处录制时必须这么做，否则会抢连接）。
- **Go 代理是独立进程**（默认 1088），负责与抖音建连、签名、消息解码。
- 前端只走 `/api/*`；构建产物 `frontend/dist` 由后端直接托管。

---

## 快速开始

### 方式一：1Panel（生产在用）

完整步骤见 [docs/DEPLOY.md](docs/DEPLOY.md)。核心三步：

```bash
# 1) 代码放到服务器
cd /opt && git clone https://github.com/haoanlan/douyin-live-monitor.git douyinlive-monitor

# 2) 配置
cd douyinlive-monitor
cp config.example.yaml config.yaml      # 填 cookie、改初始账号密码
# 把 douyinLive-linux-amd64 放进项目根目录并 chmod +x

# 3) 1Panel「Node 运行环境」启动命令填：
bash /opt/douyinlive-monitor/deploy/container-entry.sh
```

看板端口 **9871**。首次启动入口脚本会补齐 Xvfb、Chromium、字体，之后每次秒起。

### 方式二：Docker Compose

```bash
cp config.example.yaml config.yaml
mkdir -p db logs && sudo chown -R 1000:1000 db logs
docker compose up -d --build
```

| 端口 | 用途 |
| --- | --- |
| 9871 | 看板 |
| 1088 | Go 代理（只建议内网） |

不需要截图能力时：`WITH_PLAYWRIGHT=0 docker compose up -d --build`。

### 方式三：源码运行

```bash
npm install                                   # 后端依赖
cd frontend && npm install && npm run build && cd ..
node web-dashboard.js                         # → http://127.0.0.1:9871
```

默认账号 `admin` / `123456`，登录后立刻在「个人中心」改密。

### 方式四：Windows 发布包

`node scripts/build-release.js` 会打出 `dist-release/` 下的 win/linux 压缩包，自带
`frontend/dist`、`node_modules` 和代理二进制。

```text
1. 解压 douyin-live-<版本>-win.zip
2. 复制 config.example.yaml → config.yaml，填 cookie
3. 双击 start.bat（会先检查 Node 版本）
```

> Windows 包里的 `better-sqlite3` 是原生模块，与打包所用 Node 大版本绑定（当前 22.x）。
> 报 `NODE_MODULE_VERSION` 不匹配时：`nvm use 22`，或在包目录 `npm rebuild better-sqlite3`。

### 依赖

| 依赖 | 必须 | 说明 |
| --- | :---: | --- |
| Node.js | ✅ | ≥ 20.19，推荐 22.x（`better-sqlite3` 按 Node 大版本绑定） |
| Go 代理二进制 | ✅ | `douyinLive-linux-amd64` 放项目根目录，监听 1088 |
| 抖音 cookie | ⭕ | 不配也能采集公开数据；配了才能拿昵称/头像/部分资料 |
| Chromium | ⭕ | 只有出图（报告/榜单）需要；1Panel 入口脚本会自动装 |

---

## 页面

| 页面 | 路径 | 主要内容 |
| --- | --- | --- |
| 总览 | `/douyin/dashboard` | 累计数字卡 + 热门礼物、送礼榜、弹幕活跃、主播贡献、最近场次 |
| 房间管理 | `/douyin/rooms` | 直播间增删改、暂停/恢复、进详情 |
| 场次历史 | `/douyin/sessions` | 按房间筛选的历史场次（隐藏页，从房间进入） |
| 场次详情 | `/douyin/detail/:id` | 统计卡、礼物排行、团播排名、弹幕排行、词云、下载榜单图 |
| 趋势分析 | `/douyin/trends` | 多主播、时间范围、按天/场次/周/月、环比 |
| 数据合并查看 | `/douyin/combined` | 多场合并、总报告、按主播下载感谢榜 |
| 礼物修改 | `/douyin/gift-prices` | 修正钻石单价、预览、批量修复 |
| 信息查询 | `/douyin/search` | 昵称模糊搜索，弹幕/礼物/场次 |
| 用户画像 | `/douyin/profile/:secUid` | 按 sec_uid 聚合送礼历史、活跃时段、常用昵称 |
| 状态监控 | `/douyin/status` | 守护进程、Go 代理、WebSocket、录制中、日志、扫码登录 |
| 通知管理 | `/douyin/notify` | 事件规则、推送渠道、模板、发送记录 |
| 个人中心 | `/douyin/account` | 账号信息、改密、头像 |
| 系统管理 | `/system/{user,role,menu}` | 用户、角色、菜单权限（仅 `R_SUPER`） |

「下载榜单图片」：场次详情 → 团播主播排名 → 点主播 → 标题栏 ⤓ → 选模板。
模板清单由后端从 `thanks-rank.js` 读取（`GET /api/rank-image/themes`），不硬编码。

---

## 配置

`config.yaml` 已在 `.gitignore`，**不要提交**。

```yaml
cookie:
  douyin: "你的抖音登录 cookie"     # 空则匿名采集
  rooms:                             # 可选：按房间单独 cookie
    "516466932480": "ttwid=...; sessionid=..."

port: "1088"                         # Go 代理端口
monitor:
  poll_interval: "15s"               # 代理由的房间状态轮询间隔
  notify_interval: "30s"

dashboard:
  host: "127.0.0.1"                  # 对外访问改 0.0.0.0（容器内必须）
  port: "9871"
```

环境变量覆盖：`DASHBOARD_HOST` / `DASHBOARD_PORT` / `DB_SQLITE_PATH` / `DASHBOARD_EMBED_WORKER`。

**账号不走 config.yaml**：首次启动会在 `dashboard_users` 表里建两个账号——
`admin`（`R_SUPER`）和 `guest`（`R_GUEST`），初始密码都是 `123456`。
登录后在「用户管理」或「个人中心」改密码（库里存 scrypt + 盐）。

- 房间列表在 `runtime-config.json`，可在「房间管理」热改。
- 通知渠道与规则存在库里，在「通知管理」配。
- 飞书自建应用推送（可选）：`FEISHU_APP_ID` / `FEISHU_APP_SECRET`。

---

## 数据与文件

| 路径 | 内容 | 入库 |
| --- | --- | :---: |
| `db/douyin.db` | 主库（WAL），32 张表：明细、场次、预聚合、通知、上场、权限 | ❌ |
| `config.yaml` | cookie 与端口 | ❌ |
| `proxy-config.yaml` | 代理配置（含 cookie），由 `lib/proxy-binary.js` 生成 | ❌ |
| `runtime-config.json` | 房间列表 | ❌ |
| `reports/` | 生成的报告与榜单图片 | ❌ |
| `logs/` | 运行日志 | ❌ |
| `frontend/dist/` | 前端构建产物 | ❌ |

---

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/DEPLOY.md](docs/DEPLOY.md) | 四种部署方式、升级、验证清单、排障 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 环境、构建、测试、目录、数据口径、发布 |
| [docs/API.md](docs/API.md) | REST 接口清单与鉴权 |
| [docs/group-live-rank-api.md](docs/group-live-rank-api.md) | 团播「团员榜/表演榜」接口实测（4 个接口、字段、坑） |
| [docs/go-proxy-add-oncam.md](docs/go-proxy-add-oncam.md) | 给 Go 代理补一条消息的完整做法 |
| [docs/websocket-fields-ref.md](docs/websocket-fields-ref.md) | WS 消息字段参考（用户等级、粉丝团、礼物、进场） |

---

## 常见问题

**看板能打开但没数据**
先看「状态监控」：Go 代理是否在 1088 监听、WebSocket 是否连上。代理二进制缺失时看板能起但采不到数据。

**采集到了但金额不对**
先跑 `npm test`。连击去重是项目里最容易错的地方，16 个用例覆盖了历史真实 bug。

**图片里中文是方框**
缺中文字体。1Panel 走 `container-entry.sh` 会自动装；Docker 镜像已含；裸机装 `fonts-noto-cjk`。

**重启后要重新登录**
登录令牌按进程签发，重启即失效，这是刻意设计。账号密码存在库里，不会丢。

**cookie 失效**
状态页连接异常、采不到新数据。重新复制 cookie 更新 `config.yaml`，重启看板。

**Docker 报 `/app/config.yaml` 是目录**
宿主机没有 `config.yaml`，Docker 自动建了同名目录。先 `cp config.example.yaml config.yaml`。

**Docker 里 db/logs 不可写**
容器内以 uid 1000 运行：`sudo chown -R 1000:1000 db logs`，或用 `APP_UID=$(id -u) APP_GID=$(id -g)`。

**npm install 在 better-sqlite3 处报 gyp 错**
当前 Node 没有预编译包：换 Node 20/22 LTS、装编译工具链（Windows VS Build Tools，Linux `python3 make g++`），或直接用 Docker。

---

## 升级

- 数据在 `db/douyin.db`，升级代码不会动它；升级前建议备份。
- `frontend/dist` 是构建产物，拉代码后要重新 `npm install && npm run build`。
- 预聚合表在**场次结束时**写入，旧场次不会自动重算。

---

## Docker 镜像：构建 / 导出 / 验证

```bash
cp config.example.yaml config.yaml
mkdir -p db logs && sudo chown -R 1000:1000 db logs
docker compose up -d --build
docker compose ps                      # Up (healthy)，健康检查 90s 后开始
```

验证四条：

```bash
docker compose ps
curl -sI  http://127.0.0.1:9871 | head -1                      # HTTP/1.1 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9871/api/overview   # 401
docker exec douyinlive node -e "require('playwright').chromium.launch().then(b=>{console.log('chromium OK');return b.close()})"
```

离线导出：

```bash
# 构建机
docker save douyinlive:<tag> | gzip > douyin-live-image.tar.gz
# 目标机
docker load -i douyin-live-image.tar.gz && docker compose up -d
```

| 构建参数 | 约计 | 用途 |
| --- | --- | --- |
| 默认 `WITH_PLAYWRIGHT=1` | ~1.2GB | 出图开箱可用 |
| `WITH_PLAYWRIGHT=0` | ~800MB | 不需要截图时更小 |

---

## 致谢

[douyinLive](https://github.com/jwwsjlm/douyinLive) — WebSocket 抓取代理 ·
前端基于 [art-design-pro](https://github.com/Daymychen/art-design-pro) 二次开发 ·
[MIT License](./LICENSE)
