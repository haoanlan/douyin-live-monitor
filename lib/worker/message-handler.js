/**
 * WebSocket 消息处理：弹幕/礼物/进场/点赞/直播状态
 *
 * 由 monitor.js 拆分而来（逐字搬运，未改动逻辑）。
 */
const fs = require('fs');
const path = require('path');
const db = require('../../db-sqlite.js');
const { sessionUserKey } = require('../gift-utils.js');
const api = require('../douyin-api.js');
const { getCookie } = require('../config-reader');
const { DATA_DIR } = require('./context');
const { cstISO } = require('./time');
const { setStreamerDir } = require('./session');
const { getBuiltinPrice } = require('../gift-price-builtin');
const { getPrice: getPriceOverride } = require('../gift-price-overrides');

// ====== 用户提取 ======
function extractUser(data) {
  const user = data.user || data.userValue?.user || {};
  return {
    id: user.id || '',
    nickname: user.nickname || '匿名',
    avatar: (user.avatarThumb?.urlList?.[0]) || '',
  };
}

const _anchorNameCache = {};

/*
 * uid → (secUid, nickname) 的增量收集。
 * 每条 WS 消息都带 user 三元组，内存按 uid 去重、攒够 200 条或满 60 秒批量落库，
 * 避免每条消息都写一次 DB（members 表已经 277 万行，不能每条都打）。
 */
const _uidPending = new Map();
let _uidFlushAt = 0;

function flushUserIdMap() {
  if (!_uidPending.size) return;
  const rows = [..._uidPending.entries()].map(([uid, v]) => ({ uid, ...v }));
  _uidPending.clear();
  _uidFlushAt = Date.now();
  try {
    const d = db.getDb();
    const stmt = d.prepare(
      'INSERT INTO user_id_map (uid, sec_uid, nickname, web_rid, updated_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(uid) DO UPDATE SET sec_uid=excluded.sec_uid, nickname=excluded.nickname, ' +
      'web_rid=excluded.web_rid, updated_at=excluded.updated_at'
    );
    const now = Date.now();
    const tx = d.transaction((list) => {
      for (const r of list) stmt.run(r.uid, r.secUid || '', r.nickname || '', r.webRid || '', now);
    });
    tx(rows);
  } catch (e) {
    /* 旧库没有这张表：静默降级 */
  }
}

function recordUserId(data, webRid) {
  const u = data.user || data.userValue?.user || {};
  const uid = String(u.id || '');
  const sec = String(u.secUid || '');
  if (!uid || !sec) return;
  if (_uidPending.has(uid)) return;
  _uidPending.set(uid, { secUid: sec, nickname: u.nickname || '', webRid: webRid || '' });
  if (_uidPending.size >= 200 || Date.now() - _uidFlushAt > 60000) flushUserIdMap();
}

/**
 * 星守护收礼主播解析（本地优先）。
 *
 * 星守护消息里只有一个数字 anchorId，没有主播昵称/secUid。
 * 本地 upstage_people 存着团员榜（uid → 昵称），命中就直接用；
 * 没命中说明这个房间还没沉淀过数据，此时按需拉一次本房间团员榜
 * （零 cookie、零签名，实测 ~700ms），补进表再查一次。
 *
 * 只读取地使用，不参与上场提醒的预热：既不依赖 lastFrameAt，也不改它的状态。
 */
async function resolveAnchorForGuard(anchorId, webRid) {
  const aid = String(anchorId || '');
  if (!aid) return { nickname: '', secUid: '', displayId: '' };

  const readLocal = () => {
    try {
      const row = db
        .getDb()
        .prepare('SELECT nickname FROM upstage_people WHERE uid = ?')
        .get(aid);
      return row && row.nickname ? { nickname: row.nickname, secUid: '', displayId: '' } : null;
    } catch (e) {
      return null;
    }
  };

  const local = readLocal();
  if (local) return local;

  /* 全库 uid 映射（所有 WS 消息积累的 uid → secUid），比团员榜更全 */
  try {
    const row = db
      .getDb()
      .prepare('SELECT sec_uid, nickname FROM user_id_map WHERE uid = ?')
      .get(aid);
    if (row && (row.sec_uid || row.nickname)) {
      return { nickname: row.nickname || '', secUid: row.sec_uid || '', displayId: '' };
    }
  } catch (e) {
    /* 表不存在：继续往下走 */
  }

  try {
    const rankList = require('../upstage/rank-list.js');
    const upstageStore = require('../upstage/store.js');
    const map = await rankList.getUidNameMap(webRid, { force: true });
    if (map && map.size) {
      const d = db.getDb();
      for (const [uid, nickname] of map) {
        upstageStore.upsertPerson(d, { uid, nickname, webRid });
      }
      const after = readLocal();
      if (after) return after;
    }
  } catch (e) {
    console.warn('[fansclub] 按需拉团员榜失败:', e.message);
  }

  /*
   * 第四步：房间主播。直播页 HTML 里直接带 anchor_id 和 sec_uid（零签名，~1s），
   * 拿到 secUid 就够了 —— 归属只看 sec_uid，不需要昵称。
   * 这一步覆盖单播房间（主播本人就是房间 owner，团员榜拉不到）。
   */
  try {
    const info = await api.getLiveInfo(webRid);
    if (info && String(info.anchor_id || '') === aid && info.sec_uid) {
      return { nickname: info.nickname || '', secUid: info.sec_uid, displayId: '' };
    }
  } catch (e) {
    console.warn('[fansclub] 解析房间主播失败:', e.message);
  }

  /* 最后兜底：抖音 profile 接口（a_bogus 是假签名，实测 0 成功，基本不会命中） */
  return resolveAnchorName(aid, '');
}

async function resolveAnchorName(anchorId, fallbackName) {
  if (_anchorNameCache[anchorId]) return { ..._anchorNameCache[anchorId] };

  const SYMB = 'Dkdpgh4ZKsQB80/Mfvw36XI1R25+WUAlEi7NLboqYTOPuzmFjJnryx9HVGcaStCe=';
  function randomABogus() {
    let s = 'AG';
    for (let i = 0; i < 25; i++) s += SYMB[Math.floor(Math.random() * 64)];
    return s;
  }

  try {
    const cookie = getCookie();

    const ab = randomABogus();
    const url = 'https://www.douyin.com/aweme/v1/web/user/profile/other/?user_id=' + anchorId + '&a_bogus=' + ab;
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Referer': 'https://www.douyin.com/',
        'Cookie': cookie,
      }
    });
    const data = await resp.json();
    if (data.status_code === 0 && data.user?.nickname) {
      const info = {
        nickname: data.user.nickname,
        secUid: data.user.sec_uid || '',
        displayId: data.user.unique_id || '',
      };
      _anchorNameCache[anchorId] = info;
      return { ...info };
    }
  } catch(e) {}
  /* 兜底返回空昵称：宁可不归属，也不要填错名字（原为 fallbackName || '主播'） */
  return { nickname: fallbackName || '', secUid: '', displayId: '' };
}

// ====== 消息处理（按房间） ======
/**
 * 从任意一条 WS 消息里记下 web_rid → 内部 room_id。
 * 每条消息都带 common.roomId；按房间 10 分钟写一次库，避免每条都写。
 * 为什么需要：拉团员榜必须用内部 room_id，而它平时靠 HTTP 解析直播页（依赖 cookie），
 * cookie 一失效就解析不出来 —— 用 WS 里现成的 roomId 存下来最稳。
 */
const roomIdRememberedAt = new Map();
function rememberRoomId(webRid, data) {
  try {
    const inner = String(data?.common?.roomId || data?.common?.room_id || "");
    if (!inner || !webRid) return;
    const key = String(webRid);
    const last = roomIdRememberedAt.get(key) || 0;
    if (Date.now() - last < 10 * 60 * 1000) return;
    roomIdRememberedAt.set(key, Date.now());
    const db = require("../../db-sqlite").getDb();
    if (!db) return;
    const store = require("../upstage/store");
    store.ensureAll(db);
    store.saveRoomId(db, key, inner);
  } catch {
    /* 记不下来不影响消息处理 */
  }
}

function handleMessage(room, data) {
  const method = data.common?.method || data.method || data.type || '';
  recordUserId(data, room && room.roomId);
  const session = room.session;

  // 收到数据 → 取消延迟停播
  if (room.liveStopTimer && method) {
    clearTimeout(room.liveStopTimer);
    room.liveStopTimer = null;
  }
  if (method) room.lastDataTime = Date.now();

  // 顺手记 web_rid → 内部 room_id（团员榜要用，且不能依赖 cookie 解析）
  if (method) rememberRoomId(room.roomId, data);

  switch (method) {
    case 'WebcastChatMessage': {
      session.stats.danmaku++;
      const user = extractUser(data);
      const rawUser = data.user || data.userValue?.user || {};
      const userDispId = rawUser.displayId || rawUser.id || user.id || '';
      const userSec = rawUser.secUid || '';
      const content = extractTextContent(data) || data.content || '';
      if (content) {
        session.danmaku.push({
          time: cstISO(), uid: user.id, nickname: user.nickname, avatar: user.avatar,
          user_display_id: userDispId, user_sec_uid: userSec, content,
          webcast_uid: rawUser.webcastUid || '',
        });
        room.stats.danmakuUsers[user.nickname] = (room.stats.danmakuUsers[user.nickname] || 0) + 1;
      }
      break;
    }

    case 'WebcastGiftMessage': {
      room.lastDataTime = Date.now();
      const user = extractUser(data);
      let displayName = '';
      if (data.common?.displayText?.pieces) {
        const pieces = data.common.displayText.pieces;
        const pattern = data.common.displayText.defaultPattern || '';
        if (pattern.includes('送给') && pieces.length > 3) {
          const giftPiece = pieces[3];
          if (giftPiece && giftPiece.type === 1 && giftPiece.stringValue) displayName = giftPiece.stringValue;
        } else if (pattern.includes('送出') && pieces.length > 1) {
          const giftPiece = pieces[1];
          if (giftPiece && giftPiece.type === 1 && giftPiece.stringValue) displayName = giftPiece.stringValue;
        }
      }
      const baseName = data.gift?.name || data.giftName || '礼物';
      const IGNORE_DISPLAY_NAMES = ['主播照片'];
      const GIFT_NAME_REWRITE = {'甄爱皮肤': '甄爱跑车'};
      const effectiveDisplayName = IGNORE_DISPLAY_NAMES.includes(displayName) ? '' : (GIFT_NAME_REWRITE[displayName] || displayName);
      let giftName = effectiveDisplayName || baseName;
      let diamondPerUnit = parseInt(String(data.gift?.diamondCount || 0), 10);
      // ===== 融合礼物价格匹配 =====
      const FUSION_KEYWORDS = {
        '气球': '热气球', '兔兔': '比心兔兔', '小心心': '小心心',
        '烟花': '万象烟花', '礼花': '礼花筒', '玫瑰': '真爱玫瑰',
        '跑车': '跑车', '飞机': '私人飞机', '邮轮': '豪华邮轮',
      };
      const FUSION_RULES = [
        { k: ['邮轮','飞机'], t: 4 },
        { k: ['邮轮','兔兔','气球','跑车'], t: 4 },
        { k: ['邮轮','兔兔','气球'], t: 4 },
        { k: ['邮轮','兔兔','跑车'], t: 4 },
        { k: ['邮轮','气球','跑车'], t: 4 },
        { k: ['邮轮','兔兔'], t: 4 },
        { k: ['邮轮','气球'], t: 4 },
        { k: ['邮轮','跑车'], t: 4 },
        { k: ['邮轮'], t: 4 },
        { k: ['飞机','兔兔','气球','跑车'], t: 3 },
        { k: ['飞机','兔兔','气球'], t: 3 },
        { k: ['飞机','兔兔','跑车'], t: 3 },
        { k: ['飞机','气球','跑车'], t: 3 },
        { k: ['飞机','兔兔'], t: 3 },
        { k: ['飞机','气球'], t: 3 },
        { k: ['飞机','跑车'], t: 3 },
        { k: ['兔兔','气球','跑车'], t: 2 },
        { k: ['兔兔','跑车'], t: 2 },
        { k: ['气球','跑车'], t: 2 },
        { k: ['兔兔','小心心'], t: 2 },
        { k: ['兔兔','烟花'], t: 2 },
        { k: ['兔兔','礼花'], t: 2 },
        { k: ['兔兔','玫瑰'], t: 2 },
        { k: ['气球','小心心'], t: 2 },
        { k: ['气球','烟花'], t: 2 },
        { k: ['气球','礼花'], t: 2 },
        { k: ['气球','玫瑰'], t: 2 },
        { k: ['跑车','小心心'], t: 2 },
        { k: ['跑车','烟花'], t: 2 },
        { k: ['跑车','礼花'], t: 2 },
        { k: ['跑车','玫瑰'], t: 2 },
        { k: ['小心心','烟花'], t: 2 },
        { k: ['小心心','礼花'], t: 2 },
        { k: ['小心心','玫瑰'], t: 2 },
        { k: ['烟花','礼花'], t: 2 },
        { k: ['烟花','玫瑰'], t: 2 },
        { k: ['礼花','玫瑰'], t: 2 },
        { k: ['兔兔','礼花','玫瑰'], t: 1 },
        { k: ['气球','兔兔'], t: 1 },
        { k: ['气球','礼花'], t: 1 },
        { k: ['气球','玫瑰'], t: 1 },
        { k: ['兔兔','小心心'], t: 1 },
        { k: ['兔兔','烟花'], t: 1 },
        { k: ['兔兔','礼花'], t: 1 },
        { k: ['兔兔','玫瑰'], t: 1 },
        { k: ['小心心','礼花'], t: 1 },
        { k: ['小心心','玫瑰'], t: 1 },
        { k: ['烟花','礼花'], t: 1 },
        { k: ['礼花','玫瑰'], t: 1 },
      ];
      const FUSION_PRICES = {
        1: { 2:819, 3:864 },
        2: { 2:1239, 3:1539, 4:1719, 5:1886 },
        3: { 2:3199, 3:3499, 4:3679, 5:3846, 6:3879 },
        4: { 2:6199, 3:7199, 4:8199, 5:9199, 6:10200 },
      };
      if (giftName && displayName && giftName.includes('工坊宝箱')) {
        const found = [];
        for (const [kw, base] of Object.entries(FUSION_KEYWORDS)) {
          if (giftName.includes(kw)) found.push({ kw, base });
        }
        if (found.length > 0) {
          const matched = FUSION_RULES.find(r => r.k.every(k => found.some(f => f.kw === k)));
          if (matched) {
            const tier = FUSION_PRICES[matched.t];
            const price = tier[Math.min(found.length, Object.keys(tier).length)];
            if (price !== undefined) diamondPerUnit = price;
          }
        }
      }
      /*
       * 价格优先级（从低到高）：
       *   消息里的 gift.diamondCount < 工坊宝箱融合计价 < 内置表 < 页面覆盖表
       * 内置表在 lib/gift-price-builtin.js；覆盖表在数据库里（页面 /douyin/gift-prices 维护），
       * 这样"某个礼物价格不对"不用改代码、不用发版，页面上改完最多 10 秒生效。
       */
      const fixedPrice = getBuiltinPrice(giftName);
      if (fixedPrice !== undefined) diamondPerUnit = fixedPrice;
      try {
        const dbHandle = db.getDb();
        const override = dbHandle ? getPriceOverride(dbHandle, giftName) : undefined;
        if (override !== undefined) diamondPerUnit = override;
      } catch (e) {
        // 覆盖表读不到不能影响采集：保持内置价/消息价继续走
      }
      const repeatCount = parseInt(String(data.repeatCount || '1'), 10);
      session.stats.gift++;
      const giftCount = repeatCount;
      const totalDiamonds = diamondPerUnit * giftCount;
      const toUser = data.toUser;
      const to_nickname = toUser && toUser.nickname ? toUser.nickname : '';
      const to_avatar = toUser?.avatarThumb?.urlList?.[0] || '';
      const toUserDisplayId = toUser?.displayId || '';
      const toUserSecUid = toUser?.secUid || '';
      const rawUser = data.user || data.userValue?.user || {};
      const userDisplayId = rawUser.displayId || rawUser.id || user.id || '';
      const userSecUid = rawUser.secUid || '';
      session.gifts.push({
        time: cstISO(), uid: user.id, nickname: user.nickname, avatar: user.avatar,
        user_display_id: userDisplayId, user_sec_uid: userSecUid,
        webcast_uid: rawUser.webcastUid || '',
        gift_name: giftName, count: giftCount, diamond_per_unit: diamondPerUnit,
        total_diamonds: totalDiamonds, to_nickname, to_avatar,
        to_user_display_id: toUserDisplayId, to_user_sec_uid: toUserSecUid,
        traceId: data.traceId || null,
        comboCount: parseInt(String(data.comboCount || '1'), 10),
        repeatEnd: data.repeatEnd !== undefined ? data.repeatEnd : null,
        groupCount: parseInt(String(data.groupCount || '1'), 10),
        sendType: data.sendType !== undefined ? parseInt(data.sendType, 10) : null,
        icon: data.gift?.icon?.urlList?.[0] || null,
      });
      // gift_debug.json 已禁用（调试代码，同步写入阻塞事件循环）
      // try {
      //   const debugPath = path.join(DATA_DIR, 'gift_debug.json');
      //   let existing = [];
      //   try { existing = JSON.parse(fs.readFileSync(debugPath, 'utf8')); } catch(e) {}
      //   existing.push({
      //     time: cstISO(),
      //     giftId: data.giftId || data.gift?.id || null,
      //     giftName, baseName, displayName,
      //     diamondCount: data.gift?.diamondCount || null,
      //     diamondPerUnit, count: giftCount, totalDiamonds,
      //     icon: data.gift?.icon?.urlList || null,
      //     iconType: data.gift?.iconType || null,
      //     image: data.gift?.image?.urlList || null,
      //     webpImage: data.gift?.webpImage?.urlList || null,
      //     uid: user.id, nickname: user.nickname, avatar: user.avatar,
      //     user_display_id: userDisplayId, user_sec_uid: userSecUid,
      //     to_nickname, to_avatar,
      //     to_user_display_id: toUserDisplayId, to_user_sec_uid: toUserSecUid,
      //     traceId: data.traceId || null,
      //     comboCount: parseInt(String(data.comboCount || '1'), 10),
      //     repeatEnd: data.repeatEnd !== undefined ? data.repeatEnd : null,
      //     groupCount: parseInt(String(data.groupCount || '1'), 10),
      //     sendType: data.sendType !== undefined ? parseInt(data.sendType, 10) : null,
      //     giftRaw: JSON.parse(JSON.stringify(data.gift || {})),
      //     giftKeys: data.gift ? Object.keys(data.gift) : [],
      //   });
      //   const jsonStr = JSON.stringify(existing, null, 2);
      //   if (Buffer.byteLength(jsonStr, 'utf8') > 20 * 1024 * 1024) {
      //     existing = existing.slice(Math.floor(existing.length / 2));
      //   }
      //   fs.writeFileSync(debugPath, JSON.stringify(existing, null, 2));
      // } catch(e) {}
      if (!room.stats.giftUsers[user.nickname]) {
        room.stats.giftUsers[user.nickname] = { count: 0, totalDiamonds: 0, giftNames: [] };
      }
      room.stats.giftUsers[user.nickname].count += giftCount;
      room.stats.giftUsers[user.nickname].totalDiamonds += totalDiamonds;
      if (!room.stats.giftUsers[user.nickname].giftNames.includes(giftName)) {
        room.stats.giftUsers[user.nickname].giftNames.push(giftName);
      }
      break;
    }

    case 'WebcastLikeMessage': {
      const total = parseInt(String(data.total || '0'), 10);
      const prev = session._totalLikes || 0;
      if (total > prev) { session.stats.like += (total - prev); session._totalLikes = total; }
      break;
    }

    case 'WebcastMemberMessage': {
      const user = extractUser(data);
      const rawUser = data.user || data.userValue?.user || {};
      const userDispId = rawUser.displayId || rawUser.id || user.id || '';
      const userSec = rawUser.secUid || rawUser.sec_uid || data.user?.secUid || data.user?.sec_uid || '';
      const userAvatar = rawUser.avatarThumb?.urlList?.[0] || user.avatar || '';
      // 进场去重：匿名用户昵称不可靠（同名不同人 / 同人换名），改用场内归并键
      const key = sessionUserKey({ user_sec_uid: userSec, webcast_uid: rawUser.webcastUid, nickname: user.nickname });
      if (key && !session._seenMembers.has(key)) {
        session._seenMembers.add(key);
        session.stats.member++;
        session.members.push({
          time: new Date().toISOString(), uid: user.id, nickname: user.nickname,
          avatar: userAvatar, user_display_id: userDispId, user_sec_uid: userSec,
          webcast_uid: rawUser.webcastUid || '',
        });
      }
      break;
    }

    case 'WebcastFansclubMessage': {
      room.lastDataTime = Date.now();
      if (data.action !== 7) break;
      const fcGuard = data.user?.fansClub?.data || {};
      const anchorId = fcGuard.anchorId;
      const guardExpired = parseInt(String(fcGuard.guardExpiredTime || '0'), 10);
      if (!anchorId) break;
      const nowSec = Math.floor(Date.now() / 1000);
      const diffDays = guardExpired ? (guardExpired - nowSec) / 86400 : 0;
      const is12Month = guardExpired && diffDays >= 365;
      const giftName = is12Month ? '星守护(12个月)' : '星守护(1个月)';
      const diamondPrice = is12Month ? 1280 * 12 : 1280;
      /*
       * 解析失败时不要用 livename 兜底：那是房间名/主主播名，
       * 星守护会被错归到主直播间（场次 510 实测：萱萱的守护记成了林语巷）。
       * 这里失败就留空，同时把 anchorId 原样存下来。
       */
      resolveAnchorForGuard(anchorId, room.roomId).then(anchor => {
        const rawUser = data.user || {};
        session.gifts.push({
          time: cstISO(), uid: rawUser.id || '', nickname: rawUser.nickname || '匿名',
          avatar: (rawUser.avatarThumb?.urlList?.[0]) || '',
          user_display_id: rawUser.displayId || rawUser.id || '',
          user_sec_uid: rawUser.secUid || '', webcast_uid: rawUser.webcastUid || '',
          gift_name: giftName, count: 1, diamond_per_unit: diamondPrice,
          total_diamonds: diamondPrice, to_nickname: anchor.nickname || '', to_avatar: '',
          to_user_display_id: anchor.displayId || '', to_user_sec_uid: anchor.secUid || '',
          to_anchor_id: anchorId,
          traceId: data.common?.msgId || null, comboCount: 1, repeatEnd: 1,
          groupCount: 1, sendType: 5,
        });
        session.stats.gift++;
        if (!room.stats.giftUsers[rawUser.nickname]) {
          room.stats.giftUsers[rawUser.nickname] = { count: 0, totalDiamonds: 0, giftNames: [] };
        }
        room.stats.giftUsers[rawUser.nickname].count += 1;
        room.stats.giftUsers[rawUser.nickname].totalDiamonds += diamondPrice;
        if (!room.stats.giftUsers[rawUser.nickname].giftNames.includes(giftName)) {
          room.stats.giftUsers[rawUser.nickname].giftNames.push(giftName);
        }
      }).catch(() => {});
      break;
    }

    case 'WebcastScreenChatMessage':
    case 'WebcastPrivilegeScreenChatMessage': {
      room.lastDataTime = Date.now();
      session.stats.danmaku++;
      const scrUser = extractUser(data);
      const scrContent = extractTextContent(data) || data.content || '';
      if (scrContent) {
        session.danmaku.push({
          time: cstISO(), uid: scrUser.id, nickname: scrUser.nickname, avatar: scrUser.avatar,
          user_display_id: scrUser.displayId || data.user?.displayId || '',
          user_sec_uid: data.user?.secUid || scrUser.secUid || '', webcast_uid: data.user?.webcastUid || scrUser.webcastUid || '',
          content: '[飘屏] ' + scrContent,
        });
      }
      break;
    }

    case 'WebcastSocialMessage': {
      session.stats.follow++;
      break;
    }

    case 'WebcastRoomStatsMessage': {
      const count = parseInt(data.total || data.displayValue || 0, 10);
      session.online.push({ time: cstISO(), count });
      break;
    }

    case 'WebcastResidentGuestMessage': {
      const updateRoom = (sid) => {
        if (data.title && session.room_title !== data.title) {
          session.room_title = data.title;
          if (sid) db.getPool().query('UPDATE sessions SET room_title = ? WHERE id = ? AND (room_title IS NULL OR room_title = "")', [data.title, sid]).catch(e => console.error(`[session] 更新标题失败:`, e.message));
        }
        if (data.livename && !session.room_author) {
          session.room_author = data.livename;
          setStreamerDir(room, data.livename);
          if (sid) db.updateStreamerName(sid, data.livename, data.avatarThumb || '').catch(e => console.error(`[session] 更新主播名失败:`, e.message));
          console.log(`[${room.roomId}] 🔴 主播名确认: ` + data.livename);
        }
        if (data.avatarThumb && !session.room_avatar) {
          session.room_avatar = data.avatarThumb;
          if (sid) db.updateStreamerAvatar(sid, data.avatarThumb).catch(e => console.error(`[session] 更新头像失败:`, e.message));
        }
      };
      updateRoom(room.dbSessionId);
      if (!room.dbSessionId) room.pendingDbUpdates.push(updateRoom);
      break;
    }

    case 'WebcastCommonCardAreaMessage':
    case 'WebcastGroupLiveContainerChangeMessage': {
      try {
        const container = data.data;
        if (container && Array.isArray(container)) {
          for (const item of container) {
            if (item.containerPayload) {
              const payload = JSON.parse(item.containerPayload);
              const users = payload.rl_user_base_info || [];
              for (const u of users) {
                if (u.nick_name && u.avatar && !session.toUserAvatars[u.nick_name]) {
                  session.toUserAvatars[u.nick_name] = u.avatar;
                }
              }
              const v2 = payload.rl_user_base_info_v2 || [];
              for (const team of v2) {
                const teamUsers = team.rl_user_base_info || [];
                for (const u of teamUsers) {
                  if (u.nick_name && u.avatar && !session.toUserAvatars[u.nick_name]) {
                    session.toUserAvatars[u.nick_name] = u.avatar;
                  }
                }
              }
              /*
               * 3 人 PK 容器（type=3）：rl_user_base_info[] 就是当前这一轮台上的人。
               * 以前这里只把昵称/头像塞进 toUserAvatars（给礼物消息补收礼人图），
               * 从没喂给上场引擎 —— PK 期间台上的人一帧都进不来。
               * type=9（冲刺挑战）的 payload 没有这个键，用 hasChallenge 兜一层，
               * 防止将来上游改结构时把观众/团员误当台上。
               */
              const hasChallenge =
                Array.isArray(payload.challenge_user_infos) && payload.challenge_user_infos.length > 0;
              if (!hasChallenge && Array.isArray(users) && users.length) {
                const { asUid: asUidPk } = require('../upstage/uid');
                const pkFrames = users
                  .map((u) => ({
                    uid: asUidPk(u),
                    nickname: String(u.nick_name || u.nickname || ''),
                    conf: 1
                  }))
                  .filter((f) => f.uid);
                if (pkFrames.length) {
                  const { feedContainerFrames } = require('../upstage/ingest');
                  feedContainerFrames(room.roomId, pkFrames);
                }
              }

              /*
               * 进度条通道（公会赛房间唯一可用的"上场"信号，见方法文档 2.3 / 坑 17）：
               * challenge_user_infos[] 里是当前在挑战位上的主播。
               * 人脸识别通道（OnCamRecognition）在我们的 Go 代理里没有 proto，
               * 只能靠外部采集进程 POST /api/upstage/frames 送进来。
               *
               * 这里用 fire-and-forget：识别是旁路功能，绝不能拖慢消息处理主链路。
               */
              const challenges = payload.challenge_user_infos || [];
              if (Array.isArray(challenges) && challenges.length) {
                const { asUid } = require('../upstage/uid');
                const frames = challenges
                  .map((u) => ({
                    // 优先 id_str：19 位 id 用 number 会丢末位，这就是"uid 会变化"的来源
                    uid: asUid(u?.user || u?.user_info || u),
                    nickname: String(u?.nick_name || u?.nickname || u?.user?.nickname || ''),
                    conf: 1
                  }))
                  .filter((f) => f.uid);
                if (frames.length) {
                  const { feedContainerFrames } = require('../upstage/ingest');
                  feedContainerFrames(room.roomId, frames);
                }
              }

              /*
               * 道具卡 1v1 PK（data[].type=5）：台上的人只在 pk_user 里，
               * 既不在 rl_user_base_info 也不在 challenge_user_infos，
               * 上面两段都不会触发，1v1 期间一帧都进不来。
               * pk_user 的 webcast_uid / sec_uid / user_open_id 全是空串，
               * 只有 id_str 可靠（asUid 第一位候选就是它，19 位也不丢）。
               */
              const pkUser = item.type === 5 && payload.pk_user ? payload.pk_user : null;
              if (pkUser && !hasChallenge && !(Array.isArray(users) && users.length)) {
                const { asUid: asUid1v1 } = require('../upstage/uid');
                const uid1v1 = asUid1v1(pkUser);
                if (uid1v1) {
                  const { feedContainerFrames } = require('../upstage/ingest');
                  feedContainerFrames(room.roomId, [
                    { uid: uid1v1, nickname: String(pkUser.nickname || ''), conf: 1 }
                  ]);
                }
              }
            }
          }
        }
      } catch(e) {}
      break;
    }

    /*
     * 团播人脸识别（Go 代理补丁把未注册 method 的原始 payload 以 payloadB64 转出来）。
     * 把 uid + 置信度交给上场引擎，和进度条通道同一个出口。
     */
    case 'WebcastGroupLiveOnCamRecognitionMessage': {
      try {
        const { parseOnCam, parseImMessage } = require('../upstage/oncam');
        const { feedFrames } = require('../upstage/ingest');
        /*
         * 优先解整条 Im_Message（messageB64）：能顺便拿到 msgId；
         * 老版本代理只给 payloadB64 时退化成只解业务体。
         */
        const msgBuf = data.messageB64 ? Buffer.from(String(data.messageB64), 'base64') : null;
        const im = msgBuf ? parseImMessage(msgBuf) : null;
        const buf = (im && im.payload) || (data.payloadB64 ? Buffer.from(String(data.payloadB64), 'base64') : null);
        const parsed = buf ? parseOnCam(buf) : { items: [] };
        const frames = (parsed.items || [])
          .map((it) => ({ uid: it.uid, conf: it.confidence, box: it.box }))
          .filter((f) => f.uid);
        if (frames.length) {
          feedFrames(room.roomId, frames, 'face');
          if (!session._oncamLogged) {
            session._oncamLogged = true;
            const one = frames[0];
            console.log(
              `[${room.roomId}] 👤 人脸通道已接入：` +
                `uid=${one.uid} conf=${one.conf} box=${JSON.stringify(one.box)} ` +
                `ts=${parsed.timestamp || '-'} msgId=${im ? im.msgId : '-'} category=${parsed.category}`
            );
          }
        } else if (buf && !session._oncamBadLogged) {
          /*
           * items 为空是**正常**的：实测 84B 的帧只有 category + 时间戳，
           * 表示"这一刻没识别到人"。只有连时间戳都没有才可能是结构变了，才记一次日志。
           */
          session._oncamBadLogged = true;
          if (!parsed.timestamp) {
            console.warn(`[${room.roomId}] 人脸消息结构异常（无 person 也无时间戳），payload ${buf.length}B`);
          }
        }
      } catch (e) {
        console.warn('人脸消息处理失败:', e.message);
      }
      break;
    }

    default: {
      if (!session.room_avatar && data.avatarThumb) session.room_avatar = data.avatarThumb;
      if (!session._unseenMethods) session._unseenMethods = {};
      if (!session._unseenMethods[method]) {
        session._unseenMethods[method] = true;
        console.log(`[${room.roomId}] ❓ 未处理消息类型:`, method);
      }
      const uniq = method + (data.common?.msgId ? '_' + data.common.msgId.slice(-6) : '');
      if (!session.rawMessages.has(uniq)) {
        session.rawMessages.set(uniq, { method, data });
        // 限制 Map 大小，删除最早的条目
        if (session.rawMessages.size > 50) {
          const firstKey = session.rawMessages.keys().next().value;
          session.rawMessages.delete(firstKey);
        }
      }
    }
  }
}

function extractTextContent(data) {
  if (data.displayText?.defaultPattern) {
    let text = data.displayText.defaultPattern;
    if (data.displayText.pieces) {
      data.displayText.pieces.forEach(p => {
        if (p.type === 11) {
          const name = p.userValue?.user?.nickname || '';
          text = text.replace('{0:user}', name);
        } else if (p.type === 1) {
          text = text.replace('{1:string}', p.stringValue || '');
        }
      });
    }
    text = text.replace(/\{[^}]+\}/g, '');
    return text;
  }
  return data.content || data.text || '';
}

module.exports = {
  handleMessage,
  extractUser,
  resolveAnchorName,
  resolveAnchorForGuard,
  flushUserIdMap,
  extractTextContent,
};
