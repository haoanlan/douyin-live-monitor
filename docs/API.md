# API

所有接口由 `web-dashboard.js` 统一分发，处理器在 `lib/routes/*.js`。

## 鉴权

- 除登录和 `POST /api/upstage/frames` 外，全部需要：
  ```
  Authorization: Bearer <token>
  ```
- `POST /api/auth/login` 用 `{ userName, password }` 换 token。默认账号 `admin`（`R_SUPER`）
  和 `guest`（`R_GUEST`），初始密码 `123456`。
- token 存在进程内存里，**重启即失效**。
- 登录失败按「用户名 + 来源 IP」限速：5 次失败封 2 分钟。
- 角色权限：`R_SUPER` 可进系统管理；接口内的写操作走 `authGuard.requireAction(...)`，
  动作 key 在「系统管理 → 角色管理」里配。

## 约定

- 请求/响应都是 JSON（`Content-Type: application/json`），响应大于 1KB 且客户端支持时 gzip。
- 错误统一 `{ "error": "说明" }`，状态码 4xx/5xx。
- 页面类接口默认 `Cache-Control: no-store`。

## 认证与账号

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` | 登录，返回 token 与用户信息 |
| GET | `/api/auth/permissions` | 当前账号的菜单/动作权限 |
| GET | `/api/user/info` | 当前用户信息（含头像） |
| POST | `/api/user/password` | 改自己的密码 |
| POST | `/api/user/avatar` | 上传头像（data URL，≤300KB） |
| GET | `/api/user/list` | 用户列表（管理员） |
| POST | `/api/user/create` | 新建用户 |
| POST | `/api/user/update` | 改用户（角色/启用） |
| POST | `/api/user/reset-password` | 重置密码 |
| POST | `/api/user/delete` | 删除用户 |

## 房间

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/rooms` | 房间列表与状态 |
| GET | `/api/rooms/lookup?input=` | 按房间号/链接查主播信息 |
| POST | `/api/rooms/add` | 新增 |
| POST | `/api/rooms/remove` | 删除 |
| POST | `/api/rooms/pause` | 暂停监控（保留配置） |
| POST | `/api/rooms/resume` | 恢复 |

## 场次与详情

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/streamers` | 主播列表 |
| GET | `/api/sessions?streamerId=&limit=&offset=` | 场次列表 |
| GET | `/api/sessions/:id/detail` | 场次详情（含最新 200 条明细） |
| GET | `/api/sessions/:id/gift-details` | 全量礼物明细（分页） |
| GET | `/api/sessions/:id/gifts` | 礼物记录 |
| GET | `/api/sessions/:id/danmaku` | 弹幕记录 |
| GET | `/api/sessions/:id/online` | 在线人数曲线 |
| GET | `/api/sessions/:id/anchor-gifts` | 某主播收到的礼物（按人） |
| POST | `/api/sessions/:id/delete` | 删除场次（级联删明细） |
| GET | `/api/sessions/:id/report` | 生成并返回场次报告 JPEG |
| GET | `/api/sessions/:id/rank-image?theme=&to=` | 单场送礼榜图片 |
| GET | `/api/sessions/:id/rank-image.zip?theme=&to=` | 多页打包下载 |

## 合并与趋势

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/combined/sessions` | 可合并的场次清单 |
| GET | `/api/sessions/combined?ids=1,2,3` | 合并统计 |
| GET | `/api/sessions/combined/anchor-people` | 合并后的主播/送礼人 |
| GET | `/api/sessions/combined/report` | 合并报告图片 |
| GET | `/api/sessions/combined/rank-image` | 合并榜单图片 |
| GET | `/api/sessions/combined/rank-image.zip` | 合并榜单打包 |
| GET | `/api/rank-image/themes` | 可用模板清单（来自 `thanks-rank.js`） |
| GET | `/api/hosts` | 主播维度汇总 |
| GET | `/api/hosts/:id/sessions` | 某主播的场次 |
| GET | `/api/hosts/trends?hostIds=..&range=30d&granularity=day` | 趋势 |
| GET | `/api/trends` | 趋势（旧入口，保留） |

## 总览与查询

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/overview` | 总览聚合（5 分钟缓存） |
| GET | `/api/overview/warmup` | 预热缓存 |
| GET | `/api/status` | 采集状态 + 代理健康 |
| GET | `/api/danmaku/search?q=` | 弹幕搜索 |
| GET | `/api/users/search?q=` | 昵称模糊搜索 |
| GET | `/api/users/:secUid` | 用户画像 |
| GET | `/api/anonymous-lookup?q=` | 匿名用户跨主播查询 |

## 礼物价格与补录

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/gift-prices?q=` | 礼物单价列表与统计 |
| GET | `/api/gift-prices/preview` | 修正预览 |
| POST | `/api/gift-prices` | 新增/修改单价覆盖 |
| DELETE | `/api/gift-prices?name=` | 删除覆盖 |
| POST | `/api/gift-prices/repair` | 按覆盖值批量修复历史金额 |
| GET | `/api/gift-prices/unit-sync/preview` | 单价同步预览 |
| POST | `/api/gift-prices/unit-sync` | 执行单价同步 |
| GET | `/api/sessions/:id/gifts/manual` | 某场补录记录 |
| POST | `/api/sessions/:id/gifts/manual` | 补录一条礼物 |
| DELETE | `/api/gifts/manual/:id` | 撤销补录 |
| GET | `/api/manual/users` | 虚拟用户列表 |
| POST | `/api/manual/merge` | 把 `manual:x` 合并到真实 uid |

## 通知

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/notify/meta` | 事件与渠道类型清单 |
| GET/POST | `/api/notify/channels` | 渠道列表 / 新建 |
| POST | `/api/notify/channels/delete` | 删除渠道 |
| POST | `/api/notify/channels/test` | 测试发送 |
| GET/POST | `/api/notify/rules` | 规则列表 / 新建 |
| POST | `/api/notify/rules/delete` | 删除规则 |
| POST | `/api/notify/rules/test` | 测试规则 |
| GET | `/api/notify/logs` | 发送记录 |

事件：`live_start` 开播、`live_end_report` 下播战报、`anchor_on_stage` 主播上场、
`live_offline` 断播、`online_drop` 在线骤降、`diamond_burst` 钻石爆发、`keyword_hit` 关键词。
渠道：`wecom` 企业微信机器人、`feishu` 飞书、`dingtalk` 钉钉、`webhook` 自定义。

## 上场提醒

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/api/upstage/watch` | 关注的人 |
| POST | `/api/upstage/watch/delete` | 取消关注 |
| GET | `/api/upstage/members` | 团员 |
| GET | `/api/upstage/seen` | 最近出现 |
| GET | `/api/upstage/people` | 人物库 |
| GET | `/api/upstage/status` | 引擎状态 |
| GET | `/api/upstage/events` | 事件流 |
| POST | `/api/upstage/frames` | 外部采集进程上报人脸帧（`X-Upstage-Token`，免登录） |
| POST | `/api/upstage/reset` | 重置状态 |

## 运维

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/service/status` | 进程/代理/worker 状态 |
| GET | `/api/service/proxy-config` | 读代理配置 |
| POST | `/api/service/proxy-config` | 写代理配置 |
| POST | `/api/service/action` | 启动/停止/重启 worker、代理 |
| POST | `/api/douyin/qrlogin/start` | 扫码登录：启动 |
| GET | `/api/douyin/qrlogin/status` | 扫码状态 |
| POST | `/api/douyin/qrlogin/cancel` | 取消 |

## 系统管理

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/menus` | 菜单树 |
| POST | `/api/admin/menus` | 新建菜单 |
| PUT/DELETE | `/api/admin/menus/:key` | 修改/删除 |
| POST | `/api/admin/menus/reorder` | 排序 |
| GET | `/api/admin/roles` | 角色列表 |
| POST | `/api/admin/roles` | 新建角色 |
| PUT/DELETE | `/api/admin/roles/:key` | 修改/删除 |
| GET | `/api/admin/actions` | 动作权限清单 |

## 示例

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:9871/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"userName":"admin","password":"123456"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:9871/api/overview | head -c 500
```
