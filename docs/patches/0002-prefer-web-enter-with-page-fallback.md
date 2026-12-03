# 补丁 0002：web/enter 优先 + 页面兜底（v2.3.3-p2）

## 问题

v2.3.3 的 WS 建连准备（`http_context.go`）先无条件拉直播页（每次约 1.2 MB、耗时 15~38 秒），
拿到「未开播」之后还要再打一次 `web/enter` 二次确认；而离线房间的 `web/enter` 返回 200 空 body，
于是判成 `ROOM_STATUS_UNKNOWN` → 15 秒后重试 → 日志刷屏、流量 28 GB/天。

v2.2.1 的行为相反：页面确认未开播就立刻返回，不建 WS、不打接口。日志干净，但每轮仍拉 1.2 MB。

## 改法（两处，共 3 个改点）

1. `verifyStatusViaRoomEnter` 的返回值提升为 `enterVerified`，确认过的状态直接用于判定。
2. 页面兜底分支：拉完页面若已确认未开播，立即 `return ErrLiveNotStarted`，不再打 `web/enter`。
3. `enterVerified == true` 时跳过 `refreshRoomEnterDataAfterLivePage`（同一份 enter 数据已缓存），
   避免每轮重复请求。

效果：正常情况下每房间每 15 秒只有一次 1 KB 的 `web/enter`；只有接口失败时才回落到页面。

## 实测（103 生产，6 个房间）

| 版本 | 流量/天 | 日志 |
|---|---|---|
| v2.3.3 | ~28 GB | `请求直播间信息失败` 刷屏 |
| v2.2.1 | ~27.9 GB | 干净 |
| v2.3.3-p2 | **5.6 GB** | 仅个别房间偶发空响应 |

剩余流量几乎全部来自单个房间（`45561697017`）：它的房间实例 `web/enter` 持续返空，
每轮都回落拉 1.2 MB 页面。其余 5 个房间已完全走接口，流量接近零。

## 编译

```bash
docker run --rm -v /opt/dl_build:/src -w /src -e CGO_ENABLED=0 golang:1.27.4-alpine3.24 \
  sh -c "go build -trimpath -ldflags '-s -w -X main.buildTag=v2.3.3-p2' -o /src/douyinLive-linux-amd64 ./cmd/main"
```

源码改动只在 `http_context.go`，`/opt/dl_build/http_context.go` 为打补丁后的工作副本
（`/tmp/http_context.p1.bak` 是 p1 版本备份）。
