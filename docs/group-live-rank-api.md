# 抖音团播「团员榜 / 表演榜」接口文档

> 整理时间：2026-11-14 · 实测机型：本机（洛杉矶，IP 已被 live.douyin.com 降级）+ 港机 154.36.163.242（干净出口，登录 cookie 有效）
> 所有数据均为实测返回，标注「未验证」的项不要当结论用。

---

## 0. 一页速查

| 想要什么 | 接口 | 要不要登录 | 实测状态 |
|---|---|---|---|
| 普通团员榜（分数 + 段位 + 名次） | `webcast/anchor/group_live/get_group_rank_list/` | **不要** | 普通团播房可用；**考核房返回空骨架** |
| 团员名单 + 表演分（整数）+ 状态标签 | `webcast/anchor/group_live/query_group_member_infos/?scene=1` | **要** | 可用（16 人） |
| 本场成员 + 段位 / 段位分 / 荣誉名次 | `webcast/anchor/together_live/query_push_member_by_room/` | 不要 | 可用（15 人，95KB） |
| 团播榜 / 跨团主播榜（考核、冲刺） | `webcast/anchor/group_live/get_group_live_rank/?rank_type=1\|2` | **要** | 可用（各 100 条，**无分数**） |
| 每人「谁给他添了分」（`audience_info_list`） | 普通团员榜字段 | — | 实测恒为空数组，**未拿到过人名** |

---

## 1. 两个 ID，别搞混

| | 长什么样 | 用途 |
|---|---|---|
| `web_rid`（短号） | 11~12 位，如 `65209552987`、`327732218436` | `web/enter` 只认它；`sessions.room_id` 存的是它 |
| `room_id`（内部 ID） | 19 位、7 开头，如 `7707918504602635059` | 榜单类、团员类接口只认它 |

- **内部 room_id 每场都变**（同一房间今天 7704…、明天另一个），必须现取，不能写死。
- 取法：`web/enter` → `data.data[0].id_str`。
- **19 位 id 反查 web_rid**：走手机分享页（唯一可用的一条路），见 §5。

```bash
# web_rid → 内部 room_id（带登录 cookie 更稳；匿名常 0 字节）
GET https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1
    &device_platform=web&language=zh-CN&enter_from=web_live&cookie_enabled=true
    &webcast_sdk_version=2450&web_rid=<web_rid>
→ data.data[0].id_str / .title / .status(2=直播中, 4=未播)
```

---

## 2. 接口详解

### 2.1 `get_group_rank_list` — 普通团员榜（匿名）

```bash
GET https://live.douyin.com/webcast/anchor/group_live/get_group_rank_list/
  ?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN
  &enter_from=web_live&cookie_enabled=true&screen_width=1536&screen_height=864
  &browser_language=zh-CN&browser_platform=Win32&browser_name=Edge&browser_version=156.0.0.0
  &room_id=<内部 19 位 room_id>
```

**唯一必填是 `room_id`**，其余是浏览器指纹样子货。零 cookie、无 `a_bogus` 可通。

| 返回 | 含义 |
|---|---|
| `status_code=0` + `rank_list_users` 非空 | 正常，直接用 |
| `status_code=0` + **744B 空骨架** + `rank_list_users=[]` | 榜单没开／非团播／**参加考核的房间**／未开播 |
| `status_code=10011`（118B，`Request params error`） | room_id 无效（传成 web_rid 就会这样） |

空骨架长这样（`extra.now` 是实时的，**只证明请求到了服务端，不代表房间在播**）：

```json
{"data":{"rank_list_users":[],"rank_list_is_open":false,"tl_pk_is_open":false,
"stl_pk_is_open":false,"background_img":"","show_member_info":{"target_score":0,...},
"top_rank_bar":{...},"group_ranks":[],"is_enable_intra_group_week_rank":false},
"extra":{"now":1794642529007},"status_code":0}
```

**字段解析**

| 字段 | 含义 |
|---|---|
| `rank_list_users[]` | 团员数组。**顺序不是名次**，要排名自己按分数排 |
| `[].user_info` | `id` / `nickname` / `avatar_thumb`；顶层 `sec_uid` 恒为空串，**真 sec_uid 在 `[].tier_rank_info.user_info.sec_uid`** |
| `[].score` | 榜单累计分（整数），和段位分不同源 |
| `[].online_status` | `1` 在场 / `2` 离席 |
| `[].tier_rank_info.score` | 段位分原始浮点（如 `49817.1`） |
| `[].tier_rank_info.score_str` | **段位分展示值 —— 页面徽章旁显示的就是这个** |
| `tier_str` / `tier_node` | 段位名与档位（钻石2 / 黄金5 / 白银1） |
| `next_tier_node_diff(_str)` | 距下一档还差多少 |
| `medal_url` | 段位徽章图 |
| `rank_list_is_open` | 团员榜是否开启（考核/公会赛房间为 `false`） |
| `tl_pk_is_open` / `stl_pk_is_open` | 团播 PK 开关；`false` 时 WS 一条 PK 消息都不会来 |
| `top_rank_bar` / `group_ranks` | 团内周榜 / 分组榜（常为空） |
| `[].audience_info_list` | **理论上是「这个团员的送礼人列表」，实测恒为空数组** |

---

### 2.2 `query_group_member_infos` — 团员名单 + 表演分（**要登录**）

```bash
GET https://live.douyin.com/webcast/anchor/group_live/query_group_member_infos/
  ?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN
  &enter_from=web_live&cookie_enabled=true&room_id=<内部 room_id>&scene=1
  Cookie: <已登录网页 cookie>
```

- 匿名 / 死 cookie：`status_code=20003`，`"User doesn't login"`（113B）。
- 有效登录：`status_code=0`，47KB，`data.members[]`。

**字段**

| 字段 | 含义 |
|---|---|
| `members[].user` | `id` / `id_str` / `short_id` / `nickname` / `avatar_thumb|medium` / **`sec_uid`**（这里是真的） |
| `members[].score` | **表演分，整数**（例：草莓 `9921`、萱萱 `15025`） |
| `members[].show_score` | 是否公开展示分数（`true`） |
| `members[].extra_info.label` | 状态标签：`竞争中` / `冲刺中` / 空串（= 未参与） |

实测 16 人（2026-11-14 15:5x，房间 `7707918504602635059` / Fire苏江001）：

| 表演分 | 主播 | 标签 |
|---:|---|---|
| 15025 | 萱萱🍋🍋‍🟩🍒🧸🛌林语巷 | 未参与 |
| 9921 | 🍓草莓 | 竞争中 |
| 5333 | 叮当🔔（Fire001） | 未参与 |
| 3861 | 韩一战💰 | 未参与 |
| 3252 | 月牙兔🥕 | 竞争中 |
| 1843 | 西子🫧云栖亭 | 未参与 |
| 1708 | 羽羽🪶Fire093 | 未参与 |
| 1478 | 晚意🧚‍♀️ 云栖亭 | 未参与 |
| 1104 | 小茹🧚‍♀（天宗宗） | 竞争中 |
| 1087 | 灵杉🫧 | 未参与 |
| 403 | 晗晗子🍔 | 未参与 |
| 284 | 糯糯（Fire001）🍙 | 未参与 |
| 276 | 玥玥🌙 🌙 | 未参与 |
| 161 | 香香🐷(Fire001) | 未参与 |
| 66 | Fire苏江001 | 未参与 |
| 33 | 泡泡🫧•͈ᴗ⁃͈★ | 未参与 |

> **精度**：手机页面显示带一位小数（草莓 **9921.9**），本接口只给整数 `9921`，小数位在 HTTP 层被截断。换 `aid=1128/2329`、换 iPhone UA、换 host（`webcast.amemv.com`）结果都是整数。要小数只能再找数据源。

---

### 2.3 `query_push_member_by_room` — 本场成员 + 段位（匿名）

```bash
GET https://live.douyin.com/webcast/anchor/together_live/query_push_member_by_room/
  ?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN
  &enter_from=web_live&cookie_enabled=true&room_id=<内部 room_id>&version=0
```

- 匿名可通，95KB，`data.title` = `本场成员`。
- 只在团播房间有人（`group_live_data.is_group_live=1`），普通单播返回空数组。

| 字段 | 含义 |
|---|---|
| `member_list[].user` | `id_str` / `sec_uid` / `nickname` / `short_id` / 头像三档 |
| `member_list[].tier_rank_info.score` | 段位分原始浮点（`49817.1`） |
| `member_list[].tier_rank_info.score_str` | 段位分展示值（`1117`） |
| `tier_str` / `tier_node` / `group_live_tier` / `next_tier_node_diff_str` | 段位、档位、层级、距下一档 |
| `tier_rank_info.season` | `{year:"2026", month:"11"}` —— 段位分按自然月赛季重置 |
| `honor_wall.latest_honor_rank_index` | **名次**，且**稀疏**（实测 15 人：1,2,4,5,6,7,8,9,14,19,24,26,31,31,47）—— 接口只返回一批人，别拿数组下标当名次 |
| `member_type` / `can_send_gift` / `poster_img_url` | 成员类型、能否送礼、海报图 |

实测 15 人（段位分）：萱萱 钻石2/1117 · 韩一战 钻石2/1388 · 羽羽 钻石1/2122 · 糯糯 黄金5/3768 · 西子 黄金5/2678 · 月牙兔 黄金4/2854 · 晗晗子 黄金4/748 · 香香 黄金3/3156 · 叮当 黄金3/1918 · 小茹 黄金3/1476 · 玥玥 黄金3/262 · 晚意 黄金3/31 · 泡泡 黄金2/1522 · 草莓 黄金2/291 · 灵杉 白银5/3554。

同一页面的另一个接口（跨团合作成员，未深挖）：

```
GET /webcast/anchor/group_live/query_collaborate_member/?activity_id=&page=&size=
```

---

### 2.4 `get_group_live_rank` — 考核 / 冲刺榜（**要登录**）

```bash
GET https://live.douyin.com/webcast/anchor/group_live/get_group_live_rank/
  ?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN
  &enter_from=web_live&cookie_enabled=true&room_id=<本活动任一房间>&rank_type=1|2
  Cookie: <已登录网页 cookie>
```

- 匿名/死 cookie：`20003`；有效登录：`status_code=0` + 100 条。
- **榜单是活动级的**：传活动里任意房间 id，返回同一张榜。
- `rank_type=1` = **团播榜**（单位是直播间/团）：`tags` 形如 `8人上场`、`冲刺中`、`单人闯关中`。
- `rank_type=2` = **跨团主播榜**：`tags` 形如 `@心汐湾`（所属团）。
- 其它 rank_type（0、3~30）返回空数组。

| 字段 | 含义 |
|---|---|
| `ranks[].index` | 名次（可以是 -1 = 已退出） |
| `ranks[].user` | `id` / `nickname` / `avatar_medium` |
| `ranks[].score_str` | **实测恒为空串 —— 这张榜没有分数** |
| `ranks[].tags[]` | 状态标签 |
| `owner_rank_info` | 本房间的排名：团榜里是主播本人（实测 Fire苏江001 `index=300`，即未进前 100）；主播榜里是**当前上麦的主播**（实测草莓 `index=-1`） |
| `owner_rank_extra.gap_desc` | 如「主播已退出榜单排名」 |
| `advance_info.detail` | `desc="上小时前10名"` + `to_ranks[]`（晋级名单） |
| `final_result_timestamp` | 本轮结算时间戳 |

> 这张榜和团员名单**没有 uid 交集**（实测 16 人 ∩ 100 人 = 0），不要把它当团员榜用。

---

## 3. 四套数字，混用必错

| 数字 | 来源字段 | 量级示例（同一个人） | 说明 |
|---|---|---|---|
| 表演分 | `query_group_member_infos.members[].score` | 9921 | 整数，考核期的主榜数 |
| 榜单累计分 | `get_group_rank_list.rank_list_users[].score` | 35832 | 与段位分不同源，不成比例 |
| 段位分（展示） | `tier_rank_info.score_str` | 1117 | **页面徽章旁那个数** |
| 段位分（原始） | `tier_rank_info.score` | 49817.1 | 浮点，按赛季重置 |

段位分每升一档从 0 重算，跨时间比较无意义 → 存三元组 `tier_str + tier_node + score_str`。

---

## 4. 注意事项（踩过的坑）

1. **`rank_list_is_open` 不是门槛**：实测正在播的场次里 `open=false` 也可能返回 8 人；判有没有数据只看 `rank_list_users` 是否为空。
2. **744B 空骨架**是「这个房间没有数据」，不是接口坏、不是签名问题、不是 IP 问题 —— 我用两台机器（本机 IP 被风控 / 港机干净）验过，结果完全一样。
3. **`10011` 才是参数错**（典型：把 12 位 web_rid 当 room_id 传）。
4. **`20003` 才是缺登录**：`query_group_member_infos`、`get_group_live_rank`、`get_sprint_challenge_records` 三个都要登录；换平台参数（`aid=1128/2329`）绕不过去。
5. **cookie 是分机器的**：本机这份已降级（同一 cookie 打 `live.douyin.com/<rid>` 返回 **6297 字节验证码中间页**，正常应 1.2MB），港机那份有效（`notice/count` 返回真实 JSON）。**别拿「接口需要登录」当借口去换 cookie**，先用 `notice/count` 判活。
6. **同一 cookie 别高频探测**：抖音会直接作废会话；换完 cookie 只做一次只读验证。
7. **内部 room_id 每场变**：写死就第二天失效。
8. **数组顺序不是名次**：团员榜、本场成员、考核榜都不是按名次排的。
9. **名次可能稀疏**：`honor_wall.latest_honor_rank_index` 出现 1,2,4,5…47 —— 说明榜上还有没返回的人。
10. **PC 端团员榜是 H5 容器页**：网页 bundle 里只有 `get_group_rank_list` 和 `query_group_member_infos` 两条调用，`audience_info_list` 的渲染在容器 H5 里，抓不到 H5 地址就看不到那段逻辑。
11. **WS 里没有整张榜**：`GroupLiveMemberChange` 是单人增量、事件驱动（抓 10 分钟 0 条很常见），团员名单初始化走 HTTP。
12. **不要重启监控去修「榜单空」**：空榜单与进程无关，重启只会丢一场数据。

---

## 5. 19 位内部 id 反查房间身份：手机分享页

`web/enter` 只认短号、reflow/room_info 都不认 19 位 id，但**手机分享页认**，且不弹验证码：

```bash
GET https://www.iesdouyin.com/share/live/<19位room_id>   # iPhone UA，约 75KB
```

页内一次给全（正则可直接抠）：`idStr` / `status`(2=在播) / `ownerUserId` / `title` / `userCount` / `createTime` / `finishTime`，以及 **`webRid`（短号）** 和主播 `secUid`。

顺带能判断是不是团播：

- `group_live_data` = `{is_group_live:1, group_live_mode:1, group_live_type:2}` → 团播
- `anchor_together_live.user_list[]` → 本场成员名录（含昵称/头像）
- `schema_url` 里的 lynx 页面 = 「本场成员」弹窗（`webcast_group_live_member_entry_douyin/pages/group_live_members/template.js`）

---

## 6. 苏江「月中考核」的表演榜：现状（未解）

| 项 | 结论 |
|---|---|
| 手机端那个榜 | 位置同团员榜、内容同团员榜，但叫「表演榜」；**PC 上没有** |
| 普通房间的团员榜 | 手机/PC 都有（走 `get_group_rank_list`） |
| 这间房（Fire苏江001）的团员榜 | PC 侧 `get_group_rank_list` **固定 744B 空骨架**（参加考核的房间都被关掉了） |
| 手机表演榜的数据源 | 已确认 = `query_group_member_infos`（16 人 + 整数表演分 + 状态标签） |
| 表演分小数位 | ❌ 拿不到（接口整数；换平台/UA/host 都一样） |
| 每个主播的送礼人名单 | ❌ 没找到接口。`audience_info_list` 恒空；`get_group_live_rank` 两张榜与本房 16 人 uid 交集为 0；WS 10 分钟 0 条 `GroupLive*` |
| 还要什么才能继续 | ①那台手机上表演榜请求的 F12/抓包 URL；②或一个「团员榜手机电脑都正常」的房间号，用来验证 `audience_info_list` 在普通榜里到底有没有值 |

---

## 7. 现成脚本

> 下列 `group_rank.py` / `together_members.py` / `group_live_rank.py` 在作者的 Hermes 技能目录
> （`/opt/data/skills/douyin-live-protocol/scripts/`）里，**不在本仓库**；本仓库的等价实现见
> `lib/upstage/rank-list.js`。`fansclub.py`（粉丝团等级）已随本仓库发布，见 `scripts/fansclub.py`。

```bash
# 团员榜（匿名）：19 位 room_id 直接打；11~12 位先 web/enter 换 id
python3 /opt/data/skills/douyin-live-protocol/scripts/group_rank.py <room_id|web_rid> [out.json]

# 本场成员 + 段位（匿名）
python3 /opt/data/skills/douyin-live-protocol/scripts/together_members.py <19位room_id> [out.json]

# 考核榜（要登录 cookie）
python3 /opt/data/skills/douyin-live-protocol/scripts/group_live_rank.py <19位room_id> 1|2 [out.json] \
  [--cookie-file /opt/douyinlive-monitor/config.yaml]
```

---

## 8. 常用参数速查

```
aid=6383  app_name=douyin_web  live_id=1  device_platform=web
language=zh-CN  enter_from=web_live  cookie_enabled=true
screen_width=1536  screen_height=864
browser_language=zh-CN  browser_platform=Win32
browser_name=Edge  browser_version=156.0.0.0
webcast_sdk_version=2450     # 仅 web/enter 用
```

---

## 附录：单接口版字段与代码示例（2026-11-12 实测）

> 以下内容来自早期的单接口调研，保留作为字段速查与最小示例；
> 接口清单与坑以上文为准。

### 3. 响应结构（只列有用的）

```jsonc
{
  "status_code": 0,
  "data": {
    "rank_list_users": [
      {
        "user_info": {
          "id": 67232674905,
          "id_str": "67232674905",       // 优先用这个（见 §5）
          "nickname": "西柠",             // ← 短名
          "avatar_thumb": { "url_list": ["https://..."] },
          "sec_uid": "MS4wLjABAAAA...",
          "mystery_man": 1
        },
        "score": 1059493,                // ← 本场贡献分（榜单排序依据，整数）
        "tier_rank_info": {
          "user_info": {
            "id": 67232674905,
            "id_str": "67232674905",
            "nickname": "🧊西柠🦋¹²²⁰林语巷"   // ← 全名（带后缀/emoji）
          },
          "score": 27434.2,              // ← 段位积分（浮点，与 score 不是一个量纲）
          "score_str": "234",            // 段位积分的展示缩写
          "tier_str": "黄金",             // 段位名
          "tier_node": 2,                // 段位小级
          "group_live_tier": 3,
          "medal_url": "https://...webp",
          "next_tier_node_diff": 3865.8, // 距下一级还差多少
          "season": { "year": "2026", "month": "11" }
        }
      }
    ],
    "rank_list_is_open": true,
    "tier_rank_activity_status": 0
  }
}
```

#### 字段对照（本项目实测 7 条数据）

| 外层 `user_info.nickname` | `tier_rank_info.user_info.nickname` |
| --- | --- |
| 西柠 | 🧊西柠🦋¹²²⁰林语巷 |
| 假头 | 一颗假头👽林语巷 |
| 萱萱 | 萱萱🍋🍋‍🟩🍒🧸🛌林语巷 |
| 小爻 | 刀门太上老祖·爻🐸✖️✖️Ⱄⱄᐝ |
| 孔雀晓晓 | 晓晓🎀林语巷 |
| 沐洛 | ʚ沐洛洛ɞ 🍊🐟 |
| Vv | 陈Vv💎 |

- 要**短名**用 `user_info.nickname`；
- 要**完整昵称（带后缀/emoji）**用 `tier_rank_info.user_info.nickname`；
- 某些用户可能没有 `tier_rank_info`，需要回退到外层。

---

### 4. 两种「分数」不是一回事

| 字段 | 含义 | 量纲 | 用途 |
| --- | --- | --- | --- |
| `score` | **本场团播贡献分** | 整数，1 ~ 百万级 | **榜单排序依据**（谁第一看这个） |
| `tier_rank_info.score` | **段位积分**（黄金/白银累计分） | 浮点，1 万 ~ 4 万级 | 段位/勋章相关 |
| `tier_rank_info.score_str` | 段位积分展示串 | 如 `234` 表示 2.34 万 | UI 显示 |

实测样例（林语巷，按 `score` 排序）：

| 排名 | 昵称 | `score` | 段位 | `tier.score` |
| --- | --- | ---: | --- | ---: |
| 1 | 🧊西柠🦋¹²²⁰林语巷 | 1,059,493 | 黄金2 | 27,434.2 |
| 2 | 一颗假头👽林语巷 | 185,132 | 黄金1 | 23,402.2 |
| 3 | 萱萱🍋🍋‍🟩🍒🧸🛌林语巷 | 2,946 | 黄金5 | 42,108 |
| 4 | 刀门太上老祖·爻🐸✖️✖️Ⱄⱄᐝ | 2,398 | 白银4 | 17,879.9 |
| 5 | 晓晓🎀林语巷 | 150 | 白银5 | 22,206.6 |
| 6 | ʚ沐洛洛ɞ 🍊🐟 | 56 | 黄金1 | 26,316.1 |
| 7 | 陈Vv💎 | 14 | 白银3 | 14,593.3 |

> 注意：段位积分最高的不是第 1 名（萱萱 42,108 排第 3），两者别混用。

---

### 5. 坑

1. **19 位 id 精度**：`user_info.id` 是 JSON number，超过 2^53 会被舍入。
   实测 `陈Vv💎`：`id = 7450866781424895000`，而 `id_str = 7450866781424895034`。
   **任何地方取 uid 都用 `id_str`**（没有再用 `id`），别用 number 解析。
2. **`room_id` 必须是内部 ID**，传页面房间号返回 `status_code=10011`。
3. **不带 cookie 也能调**，但 room_id 的获取可能需要 cookie（见 §2）。
4. **每个用户可能有多条 tier 信息**，只有 `tier_rank_info` 才是"当前段位/全名/分数"的来源。
5. **频控**：本项目对同一房间做 60 秒缓存，不要高频轮询（尤其多房间时）。
6. **房间未开播时也可能返回数据**（服务端保留榜单），不代表"正在直播"。

---

### 6. 代码示例

### Node.js（无依赖）

```js
async function fetchGroupRank(roomId) {
  const url =
    'https://live.douyin.com/webcast/anchor/group_live/get_group_rank_list/' +
    `?aid=6383&room_id=${encodeURIComponent(roomId)}`;
  const json = await fetch(url).then((r) => r.json());
  if (json?.status_code !== 0) throw new Error(`status_code=${json?.status_code}`);
  return (json.data?.rank_list_users || []).map((it) => {
    const outer = it.user_info || {};
    const tier = it.tier_rank_info || {};
    const inner = tier.user_info || {};
    return {
      uid: String(inner.id_str || outer.id_str || outer.id || ''),
      shortName: outer.nickname || '',
      fullName: inner.nickname || outer.nickname || '',
      score: it.score ?? 0,                       // 本场贡献分
      tierScore: tier.score ?? 0,                 // 段位积分
      tier: tier.tier_str ? `${tier.tier_str}${tier.tier_node || ''}` : '',
      avatar: outer.avatar_thumb?.url_list?.[0] || '',
      secUid: outer.sec_uid || ''
    };
  });
}

const list = await fetchGroupRank('7707179014414158619');
console.log(list);
```

### Python

```python
import requests

def fetch_group_rank(room_id: str):
    url = "https://live.douyin.com/webcast/anchor/group_live/get_group_rank_list/"
    j = requests.get(url, params={"aid": 6383, "room_id": room_id}, timeout=10).json()
    if j.get("status_code") != 0:
        raise RuntimeError(f"status_code={j.get('status_code')}")
    out = []
    for it in j.get("data", {}).get("rank_list_users", []):
        outer = it.get("user_info") or {}
        tier = it.get("tier_rank_info") or {}
        inner = tier.get("user_info") or {}
        out.append({
            "uid": str(inner.get("id_str") or outer.get("id_str") or outer.get("id") or ""),
            "short_name": outer.get("nickname", ""),
            "full_name": inner.get("nickname") or outer.get("nickname", ""),
            "score": it.get("score", 0),
            "tier_score": tier.get("score", 0),
            "tier": f"{tier.get('tier_str','')}{tier.get('tier_node','')}",
        })
    return out

print(fetch_group_rank("7707179014414158619"))
```

---

### 7. 本项目里的对应实现

| 文件 | 作用 |
| --- | --- |
| `lib/upstage/rank-list.js` | `fetchRankList(roomId)` 拉榜、`resolveRoomId(webRid)` 解析 room_id、60s 缓存、`getUidNameMap()` 只保留 uid→短名 |
| `lib/upstage/uid.js` | `asUid()`，统一走 `id_str` 防精度丢失 |
| `lib/routes/upstage.js` | `GET /api/upstage/members?webRid=...`，给前端下拉用（**目前只返回 uid + 短名，没带分数**） |

如果要在本项目里显示分数/全名，需要改 `rank-list.js` 的 `normalize()`（取 `tier_rank_info.user_info.nickname` + `score`），并把字段透传到 `/api/upstage/members`。
