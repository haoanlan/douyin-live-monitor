/**
 * 状态轮询器（走 Go 代理的 HTTP API，不为每个房间常挂 WebSocket）
 *
 * 背景
 * ----
 * worker 原先对每个启用的房间都常挂一条 `ws://127.0.0.1:1088/ws/<room_id>`。
 * Go 代理为了让这条连接可用，每 `monitor.poll_interval`（15 秒）就要「准备一次
 * 上游上下文」：先 GET 直播页（正常约 950 KB），再打 `web/enter`。
 * 未开播的房间也在拉 —— 实测 6 个房间约 30 GB/天；而且直播页一旦被换成验证码
 * 中间页，随后的 `web/enter` 也会被判空，状态永远「无法确认」。
 *
 * 现在
 * ----
 * 每 `status_poll_interval_seconds`（默认 60 秒）批量查一次状态，
 * 一个请求查全部房间（每个房间约 1.3 KB 响应），只有 `online` 的房间才建 WebSocket。
 *
 * 接口见 docs/http-api.md：
 *   POST /api/v1/rooms/status:batch    {"live_ids": [...]}   最多 50 个
 *   状态值：online / offline / account_no_room / unknown / not_found
 *   online、offline、account_no_room 返回 200；明确不存在 404；无法验证 503（带 Retry-After: 5）
 *
 * 回退：runtime-config.json 里设 `status_poll_enabled: false`，行为回到「每房间常挂 WS」。
 */
const http = require('http');
const ctx = require('./context');

const { rooms } = ctx;

const DEFAULT_INTERVAL_SECONDS = 60;
const MIN_INTERVAL_SECONDS = 15;
const MAX_UNKNOWN_BACKOFF_MS = 15 * 60 * 1000;

let timer = null;
let running = false;
let inFlight = false;
let unknownRounds = 0;     // 连续「全部 unknown」的轮数，用来退避
let lastRoundAt = 0;
let lastSummary = null;

function enabled(config) {
  return !config || config.status_poll_enabled !== false;
}

function intervalMs(config) {
  const sec = Number(config && config.status_poll_interval_seconds) || DEFAULT_INTERVAL_SECONDS;
  return Math.max(MIN_INTERVAL_SECONDS, sec) * 1000;
}

/** 一次批量状态查询；不抛异常，返回 { statusCode, json } 或抛出供上层记录 */
function postStatusBatch(liveIds) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ live_ids: liveIds });
    const req = http.request({
      host: '127.0.0.1',
      port: 1088,
      path: '/api/v1/rooms/status:batch',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 30000,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode, json: raw ? JSON.parse(raw) : {} });
        } catch (e) {
          reject(new Error(`状态接口返回非 JSON（HTTP ${res.statusCode}）`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('状态接口超时')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** 单房间状态查询（批量里 unknown 时补查用） */
function getRoomStatus(liveId) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: 1088,
      path: `/api/v1/rooms/${encodeURIComponent(liveId)}/status`,
      method: 'GET',
      timeout: 25000,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          const j = raw ? JSON.parse(raw) : {};
          resolve((j && j.data) || null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function wsOpen(room) {
  return !!(room && room.ws && room.ws.readyState === 1); // 1 = WebSocket.OPEN
}

function closeRoomSocket(room, reason) {
  if (!room || !room.ws) return;
  room.suppressReconnect = true;
  try {
    room.ws.removeAllListeners();
    room.ws.close();
  } catch (e) { /* ignore */ }
  room.ws = null;
  console.log(`[poll][${room.roomId}] 关闭连接（${reason}）`);
}

function markOnline(room, config) {
  room.pollStatus = 'online';
  room.pollCheckedAt = Date.now();
  if (wsOpen(room)) return;
  // 交给 connection.js 的连接状态机；它自己会清理旧 ws、处理异常
  console.log(`[poll][${room.roomId}] 状态 online，建立 WebSocket`);
  try {
    require('./connection').startConnection(room.roomId, config);
  } catch (e) {
    console.error(`[poll][${room.roomId}] 建连异常:`, e.message);
  }
}

function markOffline(room, status, invalid) {
  room.pollStatus = status;
  room.pollCheckedAt = Date.now();
  if (invalid) room.invalid = true;
  if (room.isRecording) return;          // 正在录制就不动，交给 WS 下播逻辑
  if (wsOpen(room)) closeRoomSocket(room, `状态 ${status}`);
}

async function pollOnce() {
  if (inFlight) return;
  const config = require('./config').loadConfig();
  if (!enabled(config)) return;

  // 暂停（enabled=false）的房间不查：pause 只关连接、保留 room 对象，
  // 若这里不跳过，轮询会把暂停的房间当成"离线/在线"继续处理，等于暂停失效。
  const cfgEnabled = new Map();
  for (const r of config.rooms || []) {
    if (r && r.id) cfgEnabled.set(String(r.id), r.enabled !== false);
  }

  const ids = [];
  for (const [roomId, room] of rooms) {
    if (!room || room.removed) continue;
    if (room.invalid) continue;
    if (cfgEnabled.get(String(roomId)) === false) continue;
    ids.push(String(roomId));
  }
  if (ids.length === 0) return;

  inFlight = true;
  try {
    const { statusCode, json } = await postStatusBatch(ids);
    const data = (json && json.data) || {};
    const items = Array.isArray(data.items) ? data.items : [];

    if (!items.length) {
      console.warn(`[poll] 状态接口无有效数据（HTTP ${statusCode}）${json && json.error ? '：' + (json.error.message || json.error.code) : ''}`);
      unknownRounds += 1;
      return;
    }

    let unknown = 0;
    for (const item of items) {
      const room = rooms.get(item.live_id);
      if (!room) continue;
      switch (item.status) {
        case 'online':
          markOnline(room, config);
          break;
        case 'offline':
        case 'account_no_room':
          markOffline(room, item.status, false);
          break;
        case 'not_found':
          markOffline(room, 'not_found', true);
          break;
        default:
          room.pollStatus = 'unknown';
          room.pollCheckedAt = Date.now();
          unknown += 1;
          break;
      }
    }

    // 批量里「无法确认」的房间逐个补查：代理每次探测都会新建实例（等于换一次会话指纹），
    // 实测同一个房间单独查经常能拿到明确结论。
    const pending = items.filter(i => !['online', 'offline', 'account_no_room', 'not_found'].includes(i.status));
    for (const item of pending) {
      const room = rooms.get(item.live_id);
      if (!room) continue;
      let resolved = null;
      for (let attempt = 0; attempt < 2 && !resolved; attempt += 1) {
        await sleep(1200);
        const st = await getRoomStatus(item.live_id);
        if (st && ['online', 'offline', 'account_no_room', 'not_found'].includes(st.status)) resolved = st;
      }
      if (resolved) {
        unknown -= 1;
        if (resolved.status === 'online') markOnline(room, config);
        else markOffline(room, resolved.status, resolved.status === 'not_found');
      }
    }

    unknownRounds = unknown === items.length ? unknownRounds + 1 : 0;
    lastSummary = {
      at: Date.now(),
      http: statusCode,
      total: items.length,
      online: items.filter(i => i.status === 'online').length,
      unknown,
    };
    lastRoundAt = Date.now();

    console.log(`[poll] 本轮完成 HTTP ${statusCode}：共 ${items.length}，online=${lastSummary.online}，unknown=${unknown}${unknownRounds ? `（连续 ${unknownRounds} 轮）` : ''}`);
    if (unknownRounds > 0) {
      console.warn(`[poll] 本轮 ${unknown}/${items.length} 个房间「无法确认」，连续第 ${unknownRounds} 轮（将退避）`);
    }
  } catch (e) {
    unknownRounds += 1;
    console.error('[poll] 状态查询失败:', e.message);
  } finally {
    inFlight = false;
  }
}

function nextDelayMs(config) {
  const base = intervalMs(config);
  if (unknownRounds <= 0) return base;
  // unknown 连续出现时逐步退避：2、4、8 … 最多 15 分钟
  return Math.min(base * Math.pow(2, Math.min(unknownRounds, 5)), MAX_UNKNOWN_BACKOFF_MS);
}

function scheduleNext(config) {
  if (!running) return;
  const delay = nextDelayMs(config);
  timer = setTimeout(async () => {
    timer = null;
    await pollOnce();
    scheduleNext(require('./config').loadConfig());
  }, delay);
  if (timer.unref) timer.unref();
}

function start(config) {
  if (running) return;
  running = true;
  unknownRounds = 0;
  console.log(`[poll] 状态轮询启动：每 ${intervalMs(config) / 1000} 秒批量查询 ${rooms.size} 个房间（不建立长期 WebSocket）`);
  // 首轮立刻执行，避免启动后干等一个周期
  pollOnce().then(() => scheduleNext(config)).catch(() => scheduleNext(config));
}

function stop() {
  running = false;
  if (timer) { clearTimeout(timer); timer = null; }
  console.log('[poll] 状态轮询已停止');
}

function status() {
  return {
    running,
    intervalSeconds: running ? null : undefined,
    unknownRounds,
    lastRoundAt,
    lastSummary,
  };
}

module.exports = {
  enabled,
  start,
  stop,
  status,
  pollOnce,
};
