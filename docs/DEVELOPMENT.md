# 开发

## 环境

- Node **20.19+**，推荐 22.x（`better-sqlite3` 是原生模块，按 Node 大版本绑定）
- 可选 Chromium：出图用。`npx playwright install chromium` 或系统 Chrome
- 可选 Python 3：只有 `scripts/*.py` 的小工具用

## 常用命令

```bash
npm install                                   # 后端依赖
cd frontend && npm install && npm run build   # 前端构建（含 vue-tsc 类型检查）
npm test                                      # node:test，32 个用例，约 130ms
node web-dashboard.js                         # 单进程启动（内嵌 worker，默认）
node monitor.js --daemon                      # 独立 worker（配合下一行 = 两进程，生产用）
DASHBOARD_EMBED_WORKER=0 node web-dashboard.js  # 只跑面板；控制命令走 monitor.sock，worker 需另行启动
node scripts/build-release.js                 # 打 win/linux 发布包

# 批量查粉丝团等级（从库里取送礼粉丝，匿名 ttwid，风控空响应自动换 ttwid）
python3 scripts/fansclub.py --room <room_id> --top 20
python3 scripts/fansclub.py --room <room_id> --top 50 --json /tmp/fc.json
python3 scripts/fansclub.py --room <room_id> --top 50 --write   # 写入 fansclub 表（先自动备份 db）
```

## 目录

| 路径 | 职责 |
| --- | --- |
| `web-dashboard.js` | HTTP 服务入口：认证、静态资源、路由分发 |
| `monitor.js` | worker 入口：房间生命周期、连接、状态回报 |
| `lib/routes/` | 14 个接口模块，按域拆（auth / rooms / sessions / detail / overview / users / status / notify / upstage / gift-prices / admin-permissions / douyin-login / manual-gifts / misc） |
| `lib/worker/` | 采集：`connection`（WS）、`message-handler`（消息分发）、`session`（场次收发）、`lifecycle`、`room-state`、`commands`、`logger` |
| `lib/upstage/` | 团播上场提醒：引擎、人脸消息入库、榜单、uid 解析 |
| `lib/notify/` | 通知：规则存储、渠道发送、事件分发 |
| `lib/gift-utils.js` | **连击去重核心**，改之前先看 `test/gift-utils.test.js` |
| `lib/live-aggregates.js` | 场次结束时的预聚合 |
| `lib/db*` / `db-sqlite.js` | SQLite 访问与建表/补列/种子数据 |
| `frontend/src/` | Vue 3 + art-design-pro；业务页面在 `views/douyin/` |
| `thanks-rank.js` | 榜单渲染 CLI（HTML → JPEG），模板清单 `MAG_THEME_NAMES` |
| `report-image.js` | 场次报告渲染 |
| `deploy/` | 1Panel 入口、systemd 单元、部署脚本 |
| `test/` | 单元测试 |

## 数据口径（改代码前必读）

1. **连击去重**
   - 分组键是 `(user_display_id, gift_name, to_user_sec_uid)`，缺 `user_display_id` 时退回昵称。
   - 连击帧只保留累计件数最高的一帧，不按序号取。
   - **分段**看：上一帧 `repeat_end=1` 必切；`repeat_count` 从 1 重新开始必切；
     `combo_count` 递增或累计件数在涨 → 同一笔（哪怕 combo 被抖音重置回 1）。
   - 隔几小时再送同礼物（`repeat_count === group_count`）是**新的一笔**，不能合并。
   - 跨场次：**每场先各自去重，再按人累加**。不要把所有场次的原始帧放一起跑。

2. **汇总读预聚合**
   总览、合并页读 `session_*` 表，不扫全量明细（明细 40 万行级）。
   预聚合在**场次结束**时写入；旧场次不会自动重算。

3. **明细走独立接口**
   全量礼物明细在 `GET /api/sessions/:id/gift-details`；详情接口只带最新 200 条。

4. **两个金额字段**
   `diamond_count` 是单价，`total_diamonds` 是金额（单价 × 次数）。
   补录/修正礼物时两个都要给对。

## 测试

```bash
npm test
```

两个文件、32 个用例：

- `test/config-reader.test.js`：手写 YAML 解析（引号、空值、行尾注释、嵌套定位）
- `test/gift-utils.test.js`：连击去重，16 个用例全部对应真实场次 bug
  （场次 387 一次发多件、153 整批发、451 combo 回落、456 隔几小时再送）

**改 `lib/gift-utils.js` 必须跑测试**；新增口径先加用例再改代码。

## 加一个接口

1. 在 `lib/routes/<域>.js` 里加 `pathname === '/api/xxx'` 分支，用 `ctx.bodyParse` / `sendJSON`。
2. 需要权限的用 `authGuard.requireAction(req, res, db, sendError, 'action.key')`。
3. 在 `web-dashboard.js` 的 `routeHandlers` 里注册（新文件时）。
4. 前端在 `frontend/src/api/douyin.ts` 加调用，页面用 `useTable` / `request`。

## 加一个页面

1. `frontend/src/views/douyin/<name>/index.vue`
2. `frontend/src/router/modules/douyin.ts` 加路由（`component: '/douyin/<name>'`）
3. 需要权限控制的在「系统管理 → 菜单管理」里配 key
4. 侧边栏文案在 `frontend/src/locales/langs/` 或直接用中文 title

## 按房间 cookie / 出网代理

| 配置 | 位置 | 作用 |
| --- | --- | --- |
| `cookie.douyin` | config.yaml | 默认 cookie |
| `cookie.rooms` | config.yaml | 按房间号（web_rid）单独 cookie |
| `proxy.rooms` | config.yaml | 按房间指定出网代理 |
| `rooms:`（顶层） | — | **已废弃**，房间列表只看 runtime-config.json |

这些字段会被 `lib/proxy-binary.js` 生成到 `proxy-config.yaml` 给 Go 代理，
**不要手改 proxy-config.yaml**，每次启动会覆盖。

## 调试

- **只跑面板**：`DASHBOARD_EMBED_WORKER=0`，避免和线上抢直播间连接（同一 cookie 只能一处录制）。
- **看链路**：状态监控页 → Go 代理 / WebSocket / 录制中 / 日志。
- **看库**：
  ```bash
  node -e "const db=require('./db-sqlite');console.log(db.getDb().prepare('select count(*) c from gifts').get())"
  ```
- **代理消息**：`unknown: true` 会把未识别消息打到日志；要新增消息类型看
  [go-proxy-add-oncam.md](go-proxy-add-oncam.md)。

## 不要提交

`db/` · `logs/` · `reports/` · `config.yaml` · `proxy-config.yaml` · `runtime-config.json` ·
`frontend/dist/` · `*.bak-*` · 代理二进制 · `streamers.json`。

`.gitignore` 已覆盖；`git status` 里出现这些说明 ignore 规则漏了。

## 发布

```bash
node scripts/build-release.js
```

产物在 `dist-release/`。发布前确认：

1. `frontend/dist` 是当前代码构建的
2. `npm test` 全过
3. `package.json` 版本号已改
4. 没有把 `config.yaml` / `db/` 打进包
