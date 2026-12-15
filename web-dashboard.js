#!/usr/bin/env node
/**
 * 抖音直播监控 - Web 仪表板
 * 端口: 9871
 * 功能: 场次管理、礼物排行、弹幕记录、用户画像、趋势分析、CSV导出、图片报告
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const db = require('./db-sqlite.js');
const reportImg = require('./report-image.js');
const { comboDedupGifts } = require('./lib/gift-utils.js');
const { getAvatarBySecUid, getAvatarByNickname } = require('./lib/avatar-utils');
const { getCookie, getDashboardHost, getDashboardPort } = require('./lib/config-reader');
// 监控 worker：嵌入本进程运行（房间增删改查 = 同进程函数调用，不再需要 monitor.sock）
const monitor = require('./monitor.js');

const routeHandlers = [
  require('./lib/routes/auth'),
  require('./lib/routes/overview'),
  require('./lib/routes/rooms'),
  require('./lib/routes/sessions'),
  require('./lib/routes/detail'),
  require('./lib/routes/manual-gifts'),
  require('./lib/routes/admin-permissions'),
  require('./lib/routes/users'),
  require('./lib/routes/status'),
  require('./lib/routes/douyin-login'),
  require('./lib/routes/gift-prices'),
  require('./lib/routes/misc'),
  require('./lib/routes/notify'),
  require('./lib/routes/upstage'),
];

// ====== 连击去重（使用共享模块 lib/gift-utils.js）======

const PORT = getDashboardPort();
const HOST = getDashboardHost();
const DATA_DIR = __dirname;

// 是否把监控 worker 嵌入本进程（默认开启）。
// 关掉（DASHBOARD_EMBED_WORKER=0）就退回"两个进程 + 控制 socket"的老模式，
// 那种模式需要你自己跑 node monitor.js --daemon。
const EMBED_WORKER = process.env.DASHBOARD_EMBED_WORKER !== '0';

// ====== 仪表盘认证 Token（使用共享模块 lib/config-reader.js）======

/*
 * 登录令牌按**进程**签发：secret 每次启动随机生成，只存在内存里。
 * 于是重启仪表盘后旧令牌全部失效 → 前端下一次请求收到 401 → 自动回登录页。
 * 这就是"每次启动都要登录"的实现方式（详见 lib/auth-token.js 顶部说明）。
 */
const authToken = require('./lib/auth-token');
authToken.init();

// ====== 认证中间件 ======
function checkAuth(req, res) {
  const { pathname } = parseQuery(req.url);
  // 只有登录入口免认证；用户列表现在也要登录（原来免认证，会把账号列表暴露出去）
  if (pathname === '/api/auth/login') return true;

  /*
   * 上场提醒的帧入口：外部采集进程（旁路 dump 解码 OnCamRecognition）没有登录态，
   * 这里放行，由 lib/routes/upstage.js 用 X-Upstage-Token 做服务令牌校验。
   * 注意只放行这一个路径，其它 /api/upstage/* 仍要登录。
   */
  if (pathname === '/api/upstage/frames' && req.method === 'POST') return true;

  const session = authToken.fromRequest(req);
  const user = session
    ? db.getDb().prepare('SELECT id, username, enabled FROM dashboard_users WHERE username = ?').get(session.userName)
    : null;
  if (!user || user.enabled !== 1) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: session ? '登录已失效，请重新登录' : '未授权，请先登录' }));
    return false;
  }
  return true;
}

// ====== 读取抖音Cookie（使用共享模块 lib/config-reader.js）======

// ====== 工具函数 ======
async function sendJSON(res, data, status = 200) {
  if (res.headersSent) return true;
  const json = JSON.stringify(data);
  const accept = res.req?.headers?.['accept-encoding'] || '';
  if (accept.includes('gzip') && json.length > 1024) {
    const buf = Buffer.from(json);
    const compressed = await new Promise((resolve, reject) => {
      zlib.gzip(buf, (err, result) => err ? reject(err) : resolve(result));
    });
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Encoding': 'gzip',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
    }
    res.end(compressed);
  } else {
    if (!res.headersSent) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      });
    }
    res.end(json);
  }
  return true;
}

function sendError(res, msg, status = 500) {
  sendJSON(res, { error: msg }, status);
}

/**
 * 输出 CSV。
 *
 * 原来是一路 `res.write(...)` 不管返回值：res.write 返回 false 表示内核缓冲已满，
 * 继续写会把整份数据堆在内存里（实测 46 万行弹幕会出现数百 MB 峰值）。
 * 现在逐行等待 'drain'，尊重 socket 背压；行数上限由调用方控制（见 lib/routes/misc.js）。
 */
async function sendCSV(res, filename, rows, headers, extraHeaders = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
    'Access-Control-Allow-Origin': '*',
    ...extraHeaders
  });
  const write = (chunk) =>
    new Promise((resolve) => {
      if (res.write(chunk)) return resolve();
      res.once('drain', resolve);
    });
  // BOM for Excel
  await write('\uFEFF');
  await write(headers.join(',') + '\n');
  for (const row of rows) {
    await write(row.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',') + '\n');
  }
  res.end();
}

function parseQuery(reqUrl) {
  const u = new URL(reqUrl, 'http://localhost');
  const q = {};
  for (const [k, v] of u.searchParams) q[k] = v;
  return { pathname: u.pathname, query: q };
}

function bodyParse(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve) => {
    let body = '';
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) { tooLarge = true; body = ''; return; }
      body += chunk;
    });
    req.on('end', () => {
      if (tooLarge) { resolve({ _error: 'body too large' }); return; }
      try { resolve(JSON.parse(body)); } catch { resolve({}); }
    });
  });
}

// ====== API 路由 ======
async function handleAPI(req, res) {
  const { pathname, query } = parseQuery(req.url);
  const dbInstance = db.getDb();
  const ctx = { dbInstance, sendJSON, sendError, sendCSV, parseQuery, bodyParse, comboDedupGifts, getAvatarBySecUid, getAvatarByNickname, DATA_DIR, reportImg, getCookie };
  try {
    for (const handler of routeHandlers) {
      if (await handler(pathname, query, req, res, ctx)) return;
    }
    // 防御：有的 handler 直接 pipe 响应体却返回 undefined（例如报告图片接口），
    // 会被当成"路由未命中"走到这里。此时响应已经发出，绝不能再追加 404/500，
    // 否则客户端收到的是一个被污染的响应（报告能生成但下载永远 404）。
    if (res.headersSent || res.writableEnded) return;
    sendError(res, 'API 不存在', 404);
  } catch (e) {
    console.error('[API]', e.message);
    if (res.headersSent || res.writableEnded) return;
    sendError(res, e.message);
  }
}

/**
 * 在进程内"自己请求一次" /api/gift-prices，把结果灌进 response-cache。
 * 用 authToken.issue('admin') 造一个合法的内部令牌，不依赖任何人在线。
 */
async function warmGiftPrices() {
  try {
    const authToken = require('./lib/auth-token');
    const token = authToken.issue('admin', 10 * 60 * 1000);
    const t0 = Date.now();
    const fakeReq = { method: 'GET', url: '/api/gift-prices', headers: { authorization: 'Bearer ' + token }, on() {}, resume() {} };
    let payload = null;
    const fakeRes = {
      _status: 200,
      setHeader() {},
      writeHead() {},
      end(body) {
        try { payload = JSON.parse(String(body)); } catch { /* ignore */ }
      }
    };
    await handleAPI(fakeReq, fakeRes);
    const ms = Date.now() - t0;
    if (payload && Array.isArray(payload.items)) {
      console.log(`[warm] 礼物价格缓存已预热：${payload.items.length} 条 / ${ms}ms`);
    }
  } catch (e) {
    console.warn('[warm] 预热礼物价格失败（不影响使用）:', e.message);
  }
}

// ====== 静态文件服务 ======
async function serveStatic(req, res) {
  const { pathname } = parseQuery(req.url);
  let filePath;
  const VUE_DIST = path.join(DATA_DIR, 'frontend', 'dist');
  if (pathname === '/' || pathname === '/index.html') {
    filePath = path.join(VUE_DIST, 'index.html');
  } else {
    filePath = path.join(VUE_DIST, pathname);
    // fallback to DATA_DIR for API assets etc
    if (!await fs.promises.access(filePath).then(() => true).catch(() => false)) {
      filePath = path.join(DATA_DIR, pathname);
    }
  }

  // 安全检查：防止目录遍历（使用 path.resolve 确保规范化路径）
  const resolvedPath = path.resolve(filePath);
  const resolvedDataDir = path.resolve(DATA_DIR) + path.sep;
  if (!resolvedPath.startsWith(resolvedDataDir)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  /*
   * 静态文件只放行"白名单扩展名"，不再用黑名单。
   *
   * 原实现是黑名单（.yaml/.yml/.bak/.db/.db-journal/.jsonl/.log + basename 以点开头），
   * 实测有三个洞（未认证即可访问，均已复现）：
   *   GET /db/douyin.db-wal        → 200  （黑名单漏了 -wal / -shm，5.26MB 最近写入的原始页）
   *   GET /db/douyin.DB            → 200  （endsWith 区分大小写，Windows 不区分 → 1.04GB 主库）
   *   GET /.git/config、/.git/HEAD → 200  （basename 判断只看最后一段，嵌套点目录没拦住）
   *   GET /.qrlogin-profile/...    → 200  （同上；扫码登录用的浏览器配置/历史）
   * 白名单 + "路径任一段以点开头即拒绝" 可以一次性覆盖这三类。
   *
   * 注意执行顺序：白名单只能对**实际存在的文件**生效。
   * 无扩展名的路径（如 /douyin/dashboard）是 SPA 路由，要放它走到下面的 index.html 回退，
   * 否则前端构建产物打开时会 403。
   */
  const ALLOWED_EXT = new Set([
    '.html', '.htm', '.css', '.js', '.mjs', '.json', '.map',
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico',
    '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.webm'
  ]);
  const dotSegment = pathname.split('/').some((seg) => seg.startsWith('.'));
  const inDbDir = pathname === '/db' || pathname.startsWith('/db/');
  if (dotSegment || inDbDir) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  const fileExists = await fs.promises.access(filePath).then(() => true).catch(() => false);
  if (fileExists && !ALLOWED_EXT.has(path.extname(filePath).toLowerCase())) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  if (!fileExists) {
    // SPA fallback: 非 API 路由返回 index.html
    if (!pathname.startsWith('/api/')) {
      filePath = path.join(VUE_DIST, 'index.html');
    } else {
      res.writeHead(404); res.end('Not Found'); return;
    }
  }

  // 兜底：前端未构建（开发态没有 frontend/dist）时，index.html 同样不存在，
  // 这里必须显式 404，否则 createReadStream 会抛出未捕获的 ENOENT 把进程带崩。
  if (!await fs.promises.access(filePath).then(() => true).catch(() => false)) {
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('前端未构建：请先 cd frontend && npm run build，开发时请改用 Vite 开发服务器（npm run dev）');
      return;
    }
    res.writeHead(404); res.end('Not Found'); return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript',
    '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
  };
  const contentType = mimeTypes[ext] || 'application/octet-stream';
  const accept = req.headers?.['accept-encoding'] || '';
  // gzip 压缩文本文件（>1KB）
  if (accept.includes('gzip') && (ext === '.html' || ext === '.css' || ext === '.js' || ext === '.json')) {
    try {
      const buf = await fs.promises.readFile(filePath);
      if (buf.length > 1024) {
        const compressed = await new Promise((resolve, reject) => {
          zlib.gzip(buf, (err, result) => err ? reject(err) : resolve(result));
        });
        // 带 hash 的静态资源长期缓存，index.html 不缓存
        const isHashed = /\-[A-Za-z0-9]{8}\.(css|js)$/.test(pathname);
        /*
         * index.html 必须 no-store：它决定加载哪个 hash 的 JS。
         * 只写 no-cache 时，个别浏览器会按启发式缓存直接复用旧 html —— 重新构建后
         * 用户刷新还是老界面（实测过：截图和用户屏幕不一致）。
         */
        const cacheControl = pathname === '/' || pathname === '/index.html'
          ? 'no-store, no-cache, must-revalidate'
          : isHashed ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Encoding': 'gzip',
          'Cache-Control': cacheControl
        });
        res.end(compressed);
        return;
      }
    } catch (e) {
      // 读取失败，fallback 到非压缩
    }
  }
  // 非压缩响应也加缓存头
  const isHashed = /\-[A-Za-z0-9]{8}\.(css|js)$/.test(pathname);
  const cacheControl = pathname === '/' || pathname === '/index.html'
    ? 'no-store, no-cache, must-revalidate'
    : isHashed ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cacheControl });
  // 流式读取失败（文件被删除/权限变化）时兜底，避免未捕获的 error 事件导致进程退出
  const stream = fs.createReadStream(filePath);
  stream.on('error', (err) => {
    console.error('[static] 读取文件失败:', filePath, err.message);
    if (!res.headersSent) res.writeHead(404); 
    res.end('Not Found');
  });
  stream.pipe(res);
}

// ====== 主服务器 ======
const server = http.createServer(async (req, res) => {
  // CORS 预检（使用白名单，不反射 Origin）
  if (req.method === 'OPTIONS') {
    const origin = req.headers.origin || '';
    const allowed = origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`;
    res.writeHead(204, {
      'Access-Control-Allow-Origin': allowed ? origin : '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    return res.end();
  }

  const { pathname } = parseQuery(req.url);

  if (pathname.startsWith('/api/')) {
    // API 路由需要认证
    if (!checkAuth(req, res)) return;
    await handleAPI(req, res);
  } else {
    serveStatic(req, res);
  }
});

// 启动
async function start() {
  await db.init();
  /*
   * 菜单路径一致性自检：库里的 menu_items.path 必须指向真实的前端路由，
   * 否则页面权限（role_menus）勾了也不生效，表现为"点进去被弹回首页"。
   * 只打日志、不改数据（见 lib/route-paths.js 的说明）。
   */
  try {
    require('./lib/route-paths').checkMenuPaths(db.getDb());
  } catch (e) {
    console.warn('[menu-check] 自检失败（不影响启动）:', e.message);
  }
  // 预热总览聚合缓存（后台异步，避免首个用户等待全表扫描）
  try {
    const overviewRoute = require('./lib/routes/overview');
    if (overviewRoute.warmup) overviewRoute.warmup(db.getDb());
  } catch (e) {
    console.warn('[dashboard] overview 预热失败:', e.message);
  }

  // 监控 worker 与 HTTP 服务同进程运行：
  // 房间增删改查变成同进程函数调用，不再依赖 monitor.sock（命名管道）
  if (EMBED_WORKER) {
    try {
      const r = await monitor.startDaemon({ embedded: true });
      if (r.ok) {
        console.log(`[dashboard] 监控 worker 已嵌入启动（PID ${r.pid}，房间 ${r.rooms} 个）`);
      } else {
        console.warn(`[dashboard] 监控 worker 未启动: ${r.error || '未知原因'}`);
      }
    } catch (e) {
      console.error('[dashboard] 监控 worker 启动异常:', e.message);
    }
  } else {
    console.log('[dashboard] 已关闭内嵌 worker（DASHBOARD_EMBED_WORKER=0），需自行运行 node monitor.js --daemon');
  }

  server.listen(PORT, HOST, () => {
    console.log(`[dashboard] 仪表板已启动: http://${HOST}:${PORT}`);
    if (HOST === '0.0.0.0') {
      console.warn('[dashboard] ⚠️ 警告: 绑定 0.0.0.0，仪表盘可被外部网络访问');
    }
    /*
     * 预热礼物价格缓存。
     *
     * 这个接口要扫 45 万行做聚合（冷算 3~4 秒）。模板演示页是 mock 数据所以"秒开"，
     * 我们这边如果等用户点进去才算，第一屏必然要转几秒。
     * 启动时后台先算一次，之后每 5 分钟刷一次（缓存 TTL 10 分钟，基本永远命中）——
     * 用户打开页面拿到的是已经算好的结果。
     */
    // 通知表在这里建一次，路由里就不用每次判存在
    try { require('./lib/notify/store').ensure(db.getDb()); } catch (e) { console.warn('[notify] 建表失败:', e.message); }
    try {
      require('./lib/upstage/store').ensureAll(db.getDb());
      require('./lib/upstage/ingest').setDb(db.getDb());
    } catch (e) {
      console.warn('[upstage] 建表失败:', e.message);
    }
    /*
     * 上场提醒的心跳：10 秒一次，判离场 + 补发挂起项。
     * 用 unref 让进程能正常退出。
     */
    try {
      const upstageEngine = require('./lib/upstage/engine');
      const upstageTimer = setInterval(() => {
        try { upstageEngine.tick(db.getDb()); } catch (e) { console.warn('[upstage] tick 失败:', e.message); }
      }, 10000);
      if (typeof upstageTimer.unref === 'function') upstageTimer.unref();

      /*
       * 自动模式：每 60 秒把「关注名单里的房间」的团员榜预热一遍。
       * 用户明确说过「不需要每次自己去拉接口 —— 只要是开启状态就自动推送」，
       * 所以映射在后台维护，命中时直接有名字，不用等。
       */
      const warmTimer = setInterval(() => {
        try { upstageEngine.warmRankMaps(db.getDb()); } catch (e) { console.warn('[upstage] 预热失败:', e.message); }
      }, 60 * 1000);
      if (typeof warmTimer.unref === 'function') warmTimer.unref();
    } catch (e) {
      console.warn('[upstage] 启动心跳失败:', e.message);
    }
    /*
     * 礼物价格聚合表：启动先算一次（约 1.5 秒，扫 96 万行），之后每 10 分钟一次。
     *
     * 接口改成只读这张表（3~5ms）后，就不再需要靠 responseCache 顶着 ——
     * 原来缓存每 10 分钟过期一次，过期后第一个请求要等 4 秒，而 SQLite 同步查询
     * 会把事件循环整个堵住，那 4 秒里所有接口一起卡。
     */
    try {
      const giftPriceStats = require('./lib/gift-price-stats.js');
      const r0 = giftPriceStats.refresh(db.getDb());
      console.log(`[gift-price-stats] 启动重算：${r0.count} 条 / ${r0.ms}ms`);
      const statsTimer = setInterval(() => {
        try {
          const r = giftPriceStats.refresh(db.getDb());
          console.log(`[gift-price-stats] 已刷新：${r.count} 条 / ${r.ms}ms`);
        } catch (e) {
          console.warn('[gift-price-stats] 刷新失败:', e.message);
        }
      }, 10 * 60 * 1000);
      if (typeof statsTimer.unref === 'function') statsTimer.unref();
    } catch (e) {
      console.warn('[gift-price-stats] 初始化失败:', e.message);
    }

    warmGiftPrices();
    const warmTimer = setInterval(warmGiftPrices, 5 * 60 * 1000);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();
  });
}

// ====== 进程级兜底 ======
// worker 与 HTTP 服务同进程，任何一侧抛出未捕获异常都不能让整个服务静默死掉
process.on('unhandledRejection', (reason) => {
  console.error('[dashboard] 未处理的 Promise 拒绝:', reason?.message || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[dashboard] 未捕获异常:', err.message, err.stack);
});

// 优雅退出：先停 worker（刷库 + 保存场次 + 生成报告），再关 HTTP 服务
let _shuttingDown = false;
async function shutdown(signal) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  console.log(`[dashboard] 收到 ${signal}，正在退出...`);
  try {
    // 嵌入模式：worker 在本进程里，必须刷库 + 收尾场次再退。
    // 独立模式（DASHBOARD_EMBED_WORKER=0）：worker 是另一个进程，这里碰它会误删它的
    // monitor.pid（stopWorker 会 unlink PID_FILE）、还会清掉它还没收尾的状态 —— 别动它。
    if (EMBED_WORKER) await monitor.stopWorker({ closeDb: false });
  } catch (e) {
    console.error('[dashboard] 停止 worker 异常:', e.message);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();  // 兜底，避免卡住不退
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

start().catch(e => {
  console.error('[dashboard] 启动失败:', e.message);
  process.exit(1);
});