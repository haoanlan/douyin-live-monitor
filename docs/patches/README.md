# Go 代理补丁

## 0001-skip-live-page-before-websocket-prepare.patch

**作用**：`prepareWebSocketContextLocked` 改为「先用 web/enter 确认状态，确认成功就不拉直播页」。

**为什么需要**

代理建 WebSocket 前的准备流程原来是：

```
① request_context
② fetchLivePageState()          ← 无条件拉整页 https://live.douyin.com/<id>
③ refreshRoomEnterDataAfterLivePage()   ← 打 web/enter
```

抖音的直播页对 Cookies/指纹的要求比 web/enter 高。当整页被换成「验证码中间页」（约 6 KB）或者返回 200 空 body 之后：

- `room_info.go` 的重试规则会把 web/enter 的尝试次数降到 **1 次**（注释：「200 验证页没有可重试的业务数据」）
- 更要紧的是：**同一个实例拉过一次页面之后，后续 web/enter 也返回 200 空 body**
- 结果是 `ROOM_STATUS_UNKNOWN`，WS 永远建不起来，一个弹幕、一个礼物都收不到

而 `/api/v1/rooms/{id}/status` 走的是另一条路（先 web/enter，成功就不拉页），一直能返回 `online`。
上游 issue #71 修的就是这个思路，但只修在 `CheckLiveStatus()`，WS 准备路径没有修。

**实测证据（2026-12-03）**

| 条件 | 结果 |
|---|---|
| 香港 IP + 生产 cookie 拉直播页 | 6297 B 验证码中间页 |
| 美国 IP + 同一 cookie 拉直播页 | 1,314,980 B 真页面 |
| 同一代理进程 `/status` | `online` ✅ |
| 同一代理进程 WS 准备 | `live_page body_len=0` + `web/enter 空响应` ❌ |
| 打补丁后 WS 准备 | `WebSocket 连接成功`，40 秒收 179 条消息 ✅ |

**编译方式**

```bash
git clone --depth 1 --branch v2.3.3 https://github.com/jwwsjlm/douyinLive /tmp/dl_src
cd /tmp/dl_src && patch -p1 < 0001-skip-live-page-before-websocket-prepare.patch
docker run --rm -v /tmp/dl_src:/src -w /src golang:1.27.4-alpine3.24 \
  sh -c 'CGO_ENABLED=0 go build -buildvcs=false -trimpath -ldflags="-s -w -X main.buildTag=v2.3.3-p1" -o /src/douyinLive-p1 ./cmd/main'
```

**回退**：把上游 v2.3.3 的 release 二进制换回 `douyinLive-linux-amd64`，重启容器。
