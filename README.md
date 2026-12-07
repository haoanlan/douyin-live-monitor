<div align="center">

# 抖音直播监控

**自托管的抖音多房间直播数据采集与复盘面板**

采集弹幕、礼物、进场、在线人数 · 场次复盘 · 榜单出图 · 趋势对比 · 实时通知

[![Node](https://img.shields.io/badge/Node-%E2%89%A520.19-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Vue](https://img.shields.io/badge/Vue-3-42b883?logo=vuedotjs&logoColor=white)](https://vuejs.org)
[![SQLite](https://img.shields.io/badge/SQLite-WAL-003B57?logo=sqlite&logoColor=white)](https://sqlite.org)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

</div>

---

## 简介

抖音直播监控是一个自托管服务：盯着你配置的直播间，开播自动开始采集，把弹幕、礼物、
进场、在线人数写入本地 SQLite；下播后归档成场次，供你在 Web 面板里复盘、对比、出图。

数据全部留在本机，不上传任何第三方。适合需要长期留存直播数据、做场次复盘或榜单出图的场景。

> 仅供学习与研究。请遵守抖音平台规则与所在地法律法规，不要用于商业或非法用途。

---

## 功能

| 模块 | 能力 |
| --- | --- |
| **采集** | 轮询房间状态，开播自动建连；弹幕、礼物、进场、点赞、在线人数落库 |
| **场次** | 下播确认后归档，计算预聚合（榜单、汇总、时间线）；支持手动补录礼物 |
| **复盘** | 统计卡、礼物排行、团播主播排名、弹幕排行、词云、最新动态 |
| **趋势** | 多主播多选，按天 / 场次 / 周 / 月对比，量类柱状、人数与比率折线，带环比 |
| **合并** | 跨主播、跨场次合并数据，输出总报告与三张榜单 |
| **出图** | 送礼榜 10 套模板（含钻石榜）、场次报告、合并报告，Chromium 截图为 JPEG |
| **通知** | 开播、下播战报、断播告警、在线骤降、钻石爆发、关键词命中；企业微信 / 飞书 / 钉钉 / Webhook |
| **团播** | 接手人脸消息（OnCamRecognition），按人、按房间配置「谁在麦上」提醒 |
| **权限** | 账号、角色、菜单可见性、动作权限 |
| **运维** | 状态监控、抖音扫码登录、礼物价格修正、用户画像、昵称搜索 |

---

## 架构

```mermaid
flowchart LR
    U[浏览器] -->|HTTP :9871| W[web-dashboard.js]
    W --> API[REST /api/*]
    W --> FE[静态前端 frontend/dist]
    W --> WK[内嵌 worker]
    WK -->|WebSocket :1088| P[douyinLive Go 代理]
    WK --> DB[(SQLite<br/>db/douyin.db)]
    WK --> N[通知渠道]
    P --> DY[抖音直播]
```

- **单进程**：看板与采集跑在同一个 Node 进程里，房间增删改是进程内函数调用。
- **代理独立**：Go 代理负责与抖音建连、签名、消息解码，只监听本机 1088。
- **本地存储**：SQLite（WAL），预聚合表让总览与合并页不必扫全量明细。

---

## 技术栈

| 层 | 选型 |
| --- | --- |
| 服务端 | Node.js 20/22 · 原生 `http` · `better-sqlite3` |
| 前端 | Vue 3 · TypeScript · Vite · [art-design-pro](https://github.com/Daymychen/art-design-pro) · ECharts |
| 采集代理 | [douyinLive](https://github.com/jwwsjlm/douyinLive)（Go，WebSocket 客户端） |
| 出图 | Playwright + Chromium · 自研 HTML 模板（`thanks-rank.js` / `report-image.js`） |
| 存储 | SQLite（WAL 模式） |

---

## 快速开始

### 环境要求

- Node.js **≥ 20.19**（推荐 22.x）
- Linux / macOS / Windows 均可；服务器部署建议 Debian / Ubuntu
- 出图需要 Chromium（Playwright 可自动安装）

### 源码运行

```bash
git clone https://github.com/haoanlan/douyin-live-monitor.git
cd douyin-live-monitor

# 采集代理：下载对应平台的 douyinLive 二进制，放到项目根目录
node scripts/fetch-proxy-binary.js linux   # 或 both

npm install
cd frontend && npm install && npm run build && cd ..

cp config.example.yaml config.yaml          # 按需填写 cookie
node web-dashboard.js                       # → http://127.0.0.1:9871
```

首次启动会在 `dashboard_users` 表里创建初始管理员账号，登录后请立即修改密码。

### Docker

```bash
cp config.example.yaml config.yaml
mkdir -p db logs && sudo chown -R 1000:1000 db logs
docker compose up -d --build
```

不需要截图能力时：`WITH_PLAYWRIGHT=0 docker compose up -d --build`。

### 生产部署

1Panel、systemd、Windows 发布包的完整步骤、升级与排障，见 **[docs/DEPLOY.md](docs/DEPLOY.md)**。

---

## 配置

配置文件是 `config.yaml`（从 `config.example.yaml` 复制）：

```yaml
port: "1088"                    # Go 代理端口

cookie:
  douyin: ""                    # 默认 cookie；留空则匿名采集
  rooms:                        # 可选：按房间单独 cookie（键是房间号）
    "516466932480": "ttwid=...; sessionid=..."

monitor:
  poll_interval: "15s"          # 代理检查开播的间隔
  notify_interval: "30s"

dashboard:
  host: "127.0.0.1"             # 容器内需改为 0.0.0.0
  port: "9871"
```

- **房间列表**不在 `config.yaml`，由面板的「房间管理」维护（`runtime-config.json`）。
- 通知渠道与规则在「通知管理」页面配置，存于数据库。
- 环境变量可覆盖：`DASHBOARD_HOST` / `DASHBOARD_PORT` / `DB_SQLITE_PATH` / `DASHBOARD_EMBED_WORKER`。

---

## 页面

| 页面 | 说明 |
| --- | --- |
| 总览 | 累计数据、热门礼物、送礼榜、弹幕活跃、主播贡献、最近场次 |
| 房间管理 | 直播间增删改、暂停 / 恢复、进入详情 |
| 场次详情 | 统计卡、礼物排行、团播排名、弹幕排行、词云、榜单图下载 |
| 趋势分析 | 多主播、多时间粒度对比，含环比 |
| 数据合并 | 跨主播、跨场次合并与报告 |
| 礼物修改 | 修正钻石单价、批量修复历史金额 |
| 信息查询 | 昵称模糊搜索，弹幕 / 礼物 / 场次 |
| 用户画像 | 按用户聚合送礼历史、活跃时段、常用昵称 |
| 状态监控 | 代理、WebSocket、录制中、日志、扫码登录 |
| 通知管理 | 事件规则、推送渠道、模板、发送记录 |
| 系统管理 | 用户、角色、菜单权限 |

---

## 目录结构

```text
.
├── web-dashboard.js        # 服务入口：认证、静态资源、API 分发
├── monitor.js              # 采集 worker 入口
├── lib/
│   ├── routes/             # REST 接口，按域拆分
│   ├── worker/             # 连接、消息处理、场次、生命周期
│   ├── upstage/            # 团播上场提醒
│   ├── notify/             # 通知规则、渠道、发送
│   └── gift-utils.js       # 连击去重（核心口径）
├── frontend/               # Vue 3 前端
├── deploy/                 # 1Panel 入口、systemd 单元、部署脚本
├── docs/                   # 架构、部署、接口文档
├── thanks-rank.js          # 榜单渲染 CLI
├── report-image.js         # 场次报告渲染
└── test/                   # 单元测试（node:test）
```

---

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/DEPLOY.md](docs/DEPLOY.md) | 四种部署方式、升级、验证、排障 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 环境、构建、测试、数据口径、扩展指南 |
| [docs/API.md](docs/API.md) | REST 接口清单与鉴权 |
| [docs/group-live-rank-api.md](docs/group-live-rank-api.md) | 团播团员榜 / 表演榜接口实测 |
| [docs/websocket-fields-ref.md](docs/websocket-fields-ref.md) | WebSocket 消息字段参考 |
| [docs/go-proxy-add-oncam.md](docs/go-proxy-add-oncam.md) | 扩展 Go 代理消息的完整做法 |

---

## 常见问题

**面板能打开但没有数据**  
看「状态监控」：Go 代理是否在 1088 监听、WebSocket 是否连上。代理二进制缺失时面板能起，但采不到数据。

**图片里的中文是方框**  
缺中文字体。安装 `fonts-noto-cjk fonts-noto-color-emoji`，或使用自带字体的 Docker 镜像。

**采集正常但金额不对**  
`comboDedupGifts` 的口径问题，先跑 `npm test`，参考 `test/gift-utils.test.js` 的用例。

**cookie 失效**  
状态页显示连接异常、没有新数据。重新从浏览器复制 cookie 更新 `config.yaml` 后重启。

---

## 贡献

欢迎 Issue 与 Pull Request。提交前请确保 `npm test` 通过，前端 `npm run build` 无类型错误。

## 许可

[MIT License](./LICENSE)

## 致谢

- [douyinLive](https://github.com/jwwsjlm/douyinLive) — WebSocket 抓取代理
- [art-design-pro](https://github.com/Daymychen/art-design-pro) — 前端模板基础
