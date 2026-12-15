#!/bin/bash
# 简易启动（没有 systemd / 1Panel 时用）：worker 与看板两个进程
# 生产推荐用 deploy/ 里的 systemd 单元或 1Panel 的 container-entry.sh
cd "$(dirname "$0")" || exit 1
pkill -f "node monitor.js --daemon" 2>/dev/null
pkill -f "node web-dashboard.js" 2>/dev/null
sleep 2
nohup node monitor.js --daemon > /dev/null 2>&1 &
echo "monitor started, pid=$!"
DASHBOARD_EMBED_WORKER=0 nohup node web-dashboard.js > /dev/null 2>&1 &
echo "dashboard started, pid=$!"
