#!/usr/bin/env node
/**
 * 控制通道自检：在本机起一个监听 → 用 askDaemon 发一条命令 → 看应答。
 *
 * 验证的是 controlSocketPath() 在当前平台是否可用：
 *   · Linux / macOS：Unix domain socket 文件（DATA_DIR/monitor.sock）
 *   · Windows：命名管道 \\.\pipe\douyin-monitor-<hash>
 * 不需要启动 worker / 仪表盘，也不会碰数据库。
 *
 * 用法：node scripts/smoke-control-channel.js
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const { askDaemon, controlSocketPath } = require('../lib/control-socket');

const DATA_DIR = path.join(__dirname, '..');
const sock = controlSocketPath(DATA_DIR);
console.log('platform =', process.platform);
console.log('socket   =', sock);

if (process.platform !== 'win32') {
  try { fs.unlinkSync(sock); } catch (e) { /* ignore */ }
}

let failed = 0;
const server = net.createServer((conn) => {
  let buf = '';
  conn.on('data', (c) => {
    buf += c;
    try {
      const req = JSON.parse(buf);
      conn.end(JSON.stringify({ ok: true, echo: req }));
    } catch (e) {
      conn.end(JSON.stringify({ ok: false, error: 'bad json' }));
    }
  });
  conn.on('error', () => { /* ignore */ });
});
server.on('error', (e) => {
  console.error('listen FAIL:', e.message);
  process.exit(1);
});
server.listen(sock, async () => {
  if (process.platform !== 'win32') {
    try { fs.chmodSync(sock, 0o600); } catch (e) { /* ignore */ }
  }
  const r = await askDaemon(sock, { cmd: 'ping' }, 3000);
  console.log('askDaemon ->', JSON.stringify(r));
  if (!r || !r.ok || !r.echo || r.echo.cmd !== 'ping') failed = 1;
  server.close(() => {
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(sock); } catch (e) { /* ignore */ }
    }
    // 不存在的地址：应返回 transport 失败（永不 reject、不抛异常）
    askDaemon(sock + '-nope', { cmd: 'ping' }, 1500).then((r2) => {
      console.log('missing  ->', JSON.stringify(r2));
      if (!r2 || !r2.transport) failed = 1;
      console.log(failed ? 'FAIL' : 'PASS');
      process.exit(failed);
    });
  });
});
