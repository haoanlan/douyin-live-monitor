/**
 * 控制 socket 客户端（monitor.sock）—— 唯一实现。
 *
 * 用在哪：控制通道只在「两进程模式」下存在 ——
 *   · 仪表盘带 DASHBOARD_EMBED_WORKER=0 启动时，经 monitor.sock 向独立守护进程发命令
 *   · monitor.js 的命令行子命令（status / add / pause …）
 * 默认的嵌入模式（worker 与仪表盘同进程）不经过这里，直接走 lib/worker-control.js 的函数调用。
 *
 * 合并前有两份几乎一样的实现（lib/routes/status.js、lib/room-status.js 的 askDaemon），
 * 行为还不一致：一份返回 null，一份 resolve {ok:false}。这里统一成后者。
 * （lib/worker/commands.js 的 sendCommand 是 CLI 那一侧的老包装，仍是 reject 风格，暂时没动。）
 *
 * 约定：**永不 reject**。
 *   · 传输层失败（socket 不存在 / 连不上 / 超时 / 响应不是 JSON）→ { ok:false, transport:true, error }
 *   · 业务失败（守护进程回了 ok:false）→ 原样返回守护进程的响应
 */
const crypto = require('crypto');
const net = require('net');
const path = require('path');

/**
 * 控制通道地址 —— 平台差异就集中在这一个函数里。
 *
 *   · Linux / macOS：Unix domain socket 文件 DATA_DIR/monitor.sock
 *     （listen 后 chmod 0600，只有同用户可连）
 *   · Windows：命名管道。Node 要求 path 必须以 `\\\\.\\pipe\\` 开头 ——
 *     传 C:\...\monitor.sock 会 listen 失败（两进程模式在 Windows 上一直没跑起来，
 *     就是因为这个）。名字带 DATA_DIR 的哈希，避免同机多个实例撞管道名。
 */
function controlSocketPath(dataDir) {
  if (process.platform === 'win32') {
    const h = crypto.createHash('sha1').update(path.resolve(dataDir)).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\douyin-monitor-${h}`;
  }
  return path.join(dataDir, 'monitor.sock');
}

/**
 * @param {string} socketPath  控制 socket 路径（DATA_DIR/monitor.sock）
 * @param {object} payload     命令，例如 { cmd:'status' } / { cmd:'stop' }
 * @param {number} [timeout]   毫秒
 */
function askDaemon(socketPath, payload, timeout = 3000) {
  return new Promise((resolve) => {
    let buf = '';
    let settled = false;
    const done = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify(payload));
    });
    client.on('data', (c) => {
      buf += c.toString();
    });
    client.on('end', () => {
      try {
        client.destroy();
      } catch {
        /* ignore */
      }
      try {
        done(JSON.parse(buf));
      } catch {
        done({ ok: false, transport: true, error: '解析响应失败' });
      }
    });
    client.on('error', (e) => done({ ok: false, transport: true, error: e.message }));
    setTimeout(() => {
      try {
        client.destroy();
      } catch {
        /* ignore */
      }
      done({ ok: false, transport: true, error: '超时' });
    }, timeout);
  });
}

module.exports = { askDaemon, controlSocketPath };
