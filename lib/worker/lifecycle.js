/**
 * worker 生命周期：启动 / 停止 / PID / 状态查询
 *
 * 由 monitor.js 拆分而来（逐字搬运，未改动逻辑）。
 */
const fs = require('fs');
const path = require('path');
const { WebSocket } = require('ws');
const db = require('../../db-sqlite.js');
const ctx = require('./context');
const { DATA_DIR, PID_FILE, LOG_FILE, CONTROL_SOCKET, logsDir, rooms } = ctx;
const { loadConfig, getTargetRooms } = require('./config');
const { createRoomState, getDisplayName, loadRoomName } = require('./room-state');
const { snapshotSession, dbFlush, finalizeSession, generateAndSendReport } = require('./session');
const { checkPort, ensureBinaryRunning, killBinaryProcess } = require('./proxy-process');
const { startConnection } = require('./connection');
const { rotateLogFile } = require('./logger');

let daemonLoopInterval = null;
let flushInterval = null;    // 每 5 秒刷库
let rotateInterval = null;   // 每 5 分钟日志轮转
let upstageTickInterval = null;   // 上场提醒：10 秒判离场 / 补发
let upstageWarmInterval = null;   // 上场提醒：60 秒预热团员榜

// ====== 守护进程管理 ======
/*
 * PID 文件带心跳（JSON），读写统一走 lib/pid-file.js。
 *
 * 起因（实测踩到）：嵌入模式的 worker 会把**宿主 dashboard 的 PID** 写进 monitor.pid，
 * 而启动时判断"是否已有 worker 在跑"只看 `process.kill(pid, 0)` 是否成功。
 * PID 一旦被系统复用、或上一次的宿主异常退出而 PID 恰好仍被别的进程占用，
 * 新起的 dashboard 就会认为"已有守护进程"→ **拒绝启动 worker** →
 * 采集静默停止、/api/status 一直 503，直到有人手动点「重启」。
 *
 * 心跳可区分"真的还有 worker 在写库"与"残留/被复用的 PID"：
 *   - 活着的 worker 每 5 秒更新一次 heartbeatAt（见 flushInterval）；
 *   - 超过 PID_STALE_MS 没更新，就当作残留，清理后接管。
 * 文件格式兼容旧的裸数字，避免升级后旧文件解析失败。
 */
const PID_STALE_MS = 45000;
const pidFileLib = require('../pid-file');

function writePid() {
  try {
    // embedded 只是给人看的信息字段（没有逻辑读它），独立进程模式下别写错
    pidFileLib.writePidFile(PID_FILE, process.pid, { embedded: !ctx.isStandalone });
  } catch (e) {
    console.error('[daemon] 写 PID 文件失败:', e.message);
  }
}

/** 刷新心跳（worker 运行期间定期调用） */
function touchPid() {
  try {
    pidFileLib.touchPidFile(PID_FILE, process.pid);
  } catch (e) {
    /* 心跳失败不致命 */
  }
}

/** 解析 PID 文件（兼容裸数字与带心跳的 JSON） */
function readPidInfo() {
  return pidFileLib.readPidInfo(PID_FILE);
}

function readPid() {
  const info = readPidInfo();
  return info ? info.pid : null;
}

/** 是否真的还有 worker 在写库（进程活着 + 心跳新鲜） */
function isPidFileActive() {
  const info = readPidInfo();
  if (!info || info.pid === process.pid) return false;
  return pidFileLib.isActive(PID_FILE, PID_STALE_MS);
}


/**
 * 停止 worker：刷新并保存所有房间、断开连接、清理定时器。
 * 默认**不关闭数据库、不退出进程** —— 嵌入模式下仪表盘还要继续用 DB。
 * 可重复调用；调用后可以再次 startDaemon()。
 */
async function stopWorker({ closeDb = false } = {}) {
  ctx.isShuttingDown = true;
  if (daemonLoopInterval) { clearInterval(daemonLoopInterval); daemonLoopInterval = null; }
  if (flushInterval) { clearInterval(flushInterval); flushInterval = null; }
  if (rotateInterval) { clearInterval(rotateInterval); rotateInterval = null; }
  if (upstageTickInterval) { clearInterval(upstageTickInterval); upstageTickInterval = null; }
  if (upstageWarmInterval) { clearInterval(upstageWarmInterval); upstageWarmInterval = null; }
  killBinaryProcess();
  // 刷新所有房间
  for (const [roomId, room] of rooms) {
    try { await dbFlush(room); } catch(e) {}
    snapshotSession(room);  // 停止前做最后一次快照
    if (room.isRecording && room.session) {
      room.isRecording = false;
      finalizeSession(room);
      console.log(`[stop][${getDisplayName(room)}] session 已保存`);
      await generateAndSendReport(room);
    }
    // 清理快照文件
    try { fs.unlinkSync(path.join(DATA_DIR, `snapshot_${roomId}.json`)) } catch(e) {}
    if (room.ws) {
      try { room.ws.close(); } catch (e) {}
    }
    rooms.delete(roomId);
  }
  try { fs.unlinkSync(PID_FILE); } catch (e) {}
  if (closeDb) { try { await db.close(); } catch(e) {} }
  ctx.workerRunning = false;
  ctx.isShuttingDown = false;  // 收敛完成，允许再次 startDaemon()
}

/** 独立守护进程的优雅停止：停 worker + 关库 + 清理控制 socket */
async function stopDaemon() {
  await stopWorker({ closeDb: true });
  try { fs.unlinkSync(CONTROL_SOCKET); } catch (e) {}
  console.log('[stop] 守护进程已停止');
}

/** worker 是否正在运行（嵌入模式下路由用它判断"监控脚本是否在跑"） */
function isWorkerRunning() {
  return ctx.workerRunning;
}

/**
 * 直接读内存的房间运行状态，供 /api/rooms 与 /api/service/status 使用。
 * 嵌入模式下房间状态就在同一进程的内存里，不需要走 socket、也不需要解析日志。
 * 返回结构与 lib/room-status.js 的 getRoomStates() 对齐。
 */
function getRoomStateList() {
  const list = [];
  for (const [roomId, room] of rooms) {
    const connected = Boolean(room.ws && room.ws.readyState === WebSocket.OPEN);
    const pollStatus = room.pollStatus || null;
    // 常驻连接模式：connected 只表示"WS 是否连着"，界面上的「监控中」按 enabled 判断，
    // 所以这里不再拿 pollStatus 兜底 —— 否则会拿轮询器残留的旧结论冒充已连接。
    const monitored = connected;
    const st = room.session?.stats || {};
    list.push({
      roomId: String(roomId),
      name: getDisplayName(room),
      connected: monitored,
      wsConnected: connected,
      pollStatus,
      pollCheckedAt: room.pollCheckedAt || null,
      recording: Boolean(room.isRecording),
      liveStatus: room.session?._liveStatus ?? null,
      statusCode: room.lastStatusCode ?? null,
      title: room.lastTitle || room.session?.room_title || '',
      danmaku: st.danmaku ?? null,
      gift: st.gift ?? null,
      ageMs: 0,
      stale: false,
      active: true,
    });
  }
  return list;
}

function daemonStatus() {
  const roomsStatus = {};
  for (const [roomId, room] of rooms) {
    roomsStatus[roomId] = {
      connected: room.ws && room.ws.readyState === WebSocket.OPEN,
      recording: room.isRecording,
      liveStatus: room.session?._liveStatus ?? null,
      stats: room.session?.stats || null,
    };
  }
  return {
    running: process.pid === readPid(),
    pid: process.pid,
    rooms: roomsStatus,
  };
}

// ====== Worker 启动（独立模式 / 嵌入仪表盘共用）======
/**
 * 启动监控 worker。
 *
 * @param {object}  opts
 * @param {string}  [opts.cliRoomId] 只监控指定房间（命令行参数）
 * @param {boolean} [opts.embedded]  true = 被 web-dashboard.js require 进同一进程：
 *   - 不启动控制 socket（同进程直接函数调用，不需要 IPC）
 *   - 房间未配置时只告警，不退出进程
 *   - 不注册 SIGINT/SIGTERM 与全局异常兜底（由宿主进程统一负责）
 * @returns {Promise<{ok:boolean, pid?:number, rooms?:number, alreadyRunning?:boolean, error?:string}>}
 */
async function startDaemon({ cliRoomId = null, embedded = false } = {}) {
  if (ctx.workerRunning) {
    console.log('[daemon] worker 已在运行，忽略重复启动');
    return { ok: true, alreadyRunning: true, pid: process.pid };
  }

  const config = loadConfig();
  const targetRooms = getTargetRooms(config, cliRoomId);

  if (targetRooms.length === 0) {
    console.error('[daemon] 没有配置要监控的房间');
    console.error('用法: node monitor.js --daemon [room_id]');
    console.error('或在 runtime-config.json 中配置 rooms 数组');
    if (!embedded) process.exit(1);
    return { ok: false, error: '没有配置要监控的房间' };
  }

  await db.init().catch(e => console.error('[db] 初始化失败:', e.message));

  // 检查已有 worker：避免两个 worker 同时写同一个库。
  // 用"进程活着 + 心跳新鲜"判断，而不是只看 PID 存活 —— PID 会被系统复用，
  // 上一次宿主异常退出时残留的 PID 会让新进程误判并**拒绝启动 worker**（采集静默停止）。
  const existingPid = readPid();
  if (isPidFileActive()) {
    console.error(`[daemon] 已有守护进程在运行 (PID ${existingPid})`);
    if (!embedded) {
      console.error('运行 "node monitor.js stop" 先停止');
      process.exit(1);
    }
    console.error('[daemon] 嵌入模式不启动 worker：请先停止它，否则两个 worker 会同时写库');
    return { ok: false, error: `已有独立守护进程在运行 (PID ${existingPid})` };
  }
  if (existingPid) {
    console.log(`[daemon] 清理残留 PID 文件（PID ${existingPid} 已退出或心跳过期），接管 worker`);
  }

  writePid();  // 写入宿主进程 PID，独立模式据此检测冲突
  ctx.workerRunning = true;
  ctx.isShuttingDown = false;

  const roomIds = targetRooms.map(r => r.id).join(', ');
  console.log(`[daemon] 启动，PID=${process.pid}，监控房间=${roomIds}，模式=${embedded ? '嵌入仪表盘' : '独立进程'}`);

  // 控制 socket：仅独立模式需要（嵌入模式同进程直接调用函数，不再走 IPC）
  if (!embedded) {
    const handler = getCommandHandler();
    if (handler) require('./commands').startControlSocket(handler);
    else console.warn('[daemon] 未注入控制命令处理器，跳过控制 socket（嵌入模式不需要它）');
  }

  // 定期 DB 刷写 + 内存快照（顺带刷新 PID 心跳，见 isPidFileActive 的说明）
  flushInterval = setInterval(() => {
    touchPid();
    for (const [, room] of rooms) {
      if (room.isRecording && room.session) {
        dbFlush(room).catch(e => console.error(`[dbFlush][${room.roomId}] 异常:`, e.message));
        snapshotSession(room);  // 每次刷写时也做快照，防异常退出丢数据
      }
    }
  }, 5000);

  // 定期日志轮转（每 5 分钟检查一次）
  rotateInterval = setInterval(() => {
    rotateLogFile(LOG_FILE);
    rotateLogFile(path.join(logsDir, 'binary_output.log'));
  }, 5 * 60 * 1000);

  /*
   * 上场提醒心跳 + 团员榜预热。
   *
   * 必须跑在「收帧的进程」里：人脸（OnCamRecognition）和 PK / 冲刺容器帧都在
   * message-handler 里喂给 engine，而 engine 的「最近一帧时间」是进程内 Map。
   * 原来这段挂在 web-dashboard.js，拆成两进程后 dashboard 收不到帧，
   * tick 第一道闸（全局断流 > 60 秒）永远成立 → 直接跳过 →
   * present 永不复位、挂起项也不补发（2026-12-15 拆分上线后一条上场提醒都没发）。
   */
  try {
    const upstageDb = db.getDb();
    require('../upstage/store').ensureAll(upstageDb);
    require('../upstage/ingest').setDb(upstageDb);
    const upstageEngine = require('../upstage/engine');
    upstageTickInterval = setInterval(() => {
      Promise.resolve(upstageEngine.tick(upstageDb)).catch((e) => console.warn('[upstage] tick 失败:', e.message));
    }, 10000);
    if (typeof upstageTickInterval.unref === 'function') upstageTickInterval.unref();

    // 每 60 秒把「关注名单里的房间」的团员榜预热一遍（命中时零等待拿到名字）
    upstageWarmInterval = setInterval(() => {
      Promise.resolve(upstageEngine.warmRankMaps(upstageDb)).catch((e) => console.warn('[upstage] 预热失败:', e.message));
    }, 60 * 1000);
    if (typeof upstageWarmInterval.unref === 'function') upstageWarmInterval.unref();
  } catch (e) {
    console.warn('[upstage] 启动心跳失败:', e.message);
  }

  try {
    await ensureBinaryRunning();
  } catch (e) {
    console.error('[daemon] 二进制启动失败，仍尝试连接:', e.message);
  }

  for (const r of targetRooms) {
    if (rooms.has(r.id)) continue;
    const room = createRoomState(r.id);
    rooms.set(r.id, room);
    await loadRoomName(room);
    console.log(`[daemon] ${room.displayName} (${r.id}) 已加载`);
  }

  // 常驻 WebSocket：每个启用的房间直接建连，开播判定交给代理房间实例
  // （proxy-config.yaml 的 monitor.poll_interval，12 秒一拍）。
  // 离线房间由代理内部轮询，Node 侧不再做 HTTP 轮询，避免两条链互相打架。
  for (const r of targetRooms) {
    if (r.enabled === false) continue;
    startConnection(r.id, config);
  }

  if (!embedded) {
    process.on('unhandledRejection', (reason) => {
      console.error('[daemon] 未处理的 Promise 拒绝:', reason?.message || reason);
    });
    process.on('uncaughtException', (err) => {
      console.error('[daemon] 未捕获异常:', err.message, err.stack);
    });
    process.on('SIGINT', async () => { console.log('\n[daemon] 收到 SIGINT'); await stopDaemon(); process.exit(0); });
    process.on('SIGTERM', async () => { console.log('[daemon] 收到 SIGTERM'); await stopDaemon(); process.exit(0); });
  }

  // 定期心跳
  daemonLoopInterval = setInterval(async () => {
    // 每 30 秒检查一次 Go 代理健康状态
    const portOpen = await checkPort(1088).catch(() => false);
    if (!portOpen) {
      console.log('[daemon] Go 代理端口不可达，尝试重启...');
      await ensureBinaryRunning().catch(e => console.error(`[daemon] ensureBinary 异常:`, e.message));
    }

    for (const [_roomId, room] of rooms) {
      const st = room.session?.stats || {};
      const connected = room.ws && room.ws.readyState === WebSocket.OPEN;
      console.log(`[${getDisplayName(room)}] [heartbeat] 录制=${room.isRecording} 连接=${connected} 弹幕=${st.danmaku||0} 礼物=${st.gift||0}`);
      if (!connected) ensureBinaryRunning().catch(e => console.error(`[daemon] ensureBinary 异常:`, e.message));
    }
  }, 30000);

  return { ok: true, pid: process.pid, rooms: targetRooms.length };
}


// ====== 控制 socket 的依赖注入 ======
// startControlSocket 依赖 handleControlCommand，而 handleControlCommand 又要调用
// startDaemon/stopWorker —— 直接互相 require 会形成循环依赖。
// 所以由入口（monitor.js）把命令处理器注入进来，lifecycle 不反向依赖 commands。
let _commandHandler = null;
function setCommandHandler(fn) { _commandHandler = fn; }
function getCommandHandler() { return _commandHandler; }

module.exports = {
  writePid,
  readPid,
  readPidInfo,
  stopWorker,
  stopDaemon,
  isWorkerRunning,
  getRoomStateList,
  daemonStatus,
  startDaemon,
  setCommandHandler,
};
