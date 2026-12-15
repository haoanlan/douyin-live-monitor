const { isAnonymousName, pickDisplayUser } = require('../user-display');
const { comboDedupGifts } = require('../gift-utils.js');

let cache = null; // 最终响应（已结束 + 直播中），给不带 ?fresh=1 的请求用
let cacheTime = 0;
let refreshing = false;

/*
 * 已结束场次的聚合结果（不含直播中部分）—— 这部分数据只有"新场次开播/结束/删除/补录"
 * 才会变，所以长期缓存；用 sessions 表的指纹判断是否变了（见 endedFingerprint）。
 * 直播中那部分每次请求实时算（通常 1~2 场），再和这里的候选合并。
 */
let endedCache = null;
let endedKey = '';

const CACHE_TTL = 60000; // 1 分钟（原来 5 分钟：改名/换头像后总览会长时间显示旧名字）

/**
 * 榜单候选数：SQL 里 SUM + 排序后只取这么多行回来。
 * 直播中的场次单独实时算，再把它们的用户全部并进来（见 mergeCandidates），
 * 所以"只在直播里才冒出来的大额用户"也不会漏。
 * 身份键与后端 sessionUserKey 同序：有 sec_uid 用 sec_uid，再 webcast_uid，最后昵称。
 */
const ENDED_CANDIDATES = 200;

/**
 * 已结束数据的指纹：场次增删、场次结束（agg_* 回填）、归档、点赞数变化都会让这些值变。
 * 补录礼物 / 改礼物价不改 sessions 表，由 clearCache() 显式失效。
 */
function endedFingerprint(d) {
  const r = d
    .prepare(
      `SELECT COUNT(*) c, COALESCE(MAX(id),0) m, COUNT(end_time) fin,
              COALESCE(SUM(agg_gifts),0) g,
              COALESCE(SUM(agg_diamonds),0) dm,
              COALESCE(SUM(agg_danmaku),0) dn,
              COALESCE(SUM(stats_like),0) lk,
              COALESCE(SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END),0) ar
       FROM sessions WHERE end_time IS NOT NULL`
    )
    .get();
  return [r.c, r.m, r.fin, r.g, r.dm, r.dn, r.lk, r.ar].join(':');
}

/**
 * 已结束场次的聚合（贵，只在指纹变了或 clearCache 之后算一次）。
 *
 * 性能背景（实测）：
 *   1. 最初读整张 gifts 明细表在 JS 里做连击去重（41.7 万行 → 4.54 秒）
 *   2. 改成读按场次汇总表，但仍是整表读进 JS 逐行累加：
 *      session_user_gift_totals 15.7 万行 847ms + session_user_danmaku_totals
 *      12.2 万行 357ms，合计仍要 2 秒多
 *   3. 现在：汇总求和在 SQL 里做（覆盖索引 + GROUP BY + ORDER BY + LIMIT 200），只读回候选行
 * 口径与场次列表/画像/详情一致（连击去重按场次分组，见 lib/gift-utils.js）。
 */
function computeEnded(d) {
  const t0 = Date.now();
  const ended = d.prepare(`
    SELECT
      COUNT(*) as total_sessions,
      COALESCE(SUM(agg_gifts),0) as gifts,
      COALESCE(SUM(agg_diamonds),0) as diamonds,
      COALESCE(SUM(agg_danmaku),0) as danmaku,
      COALESCE(SUM(stats_like),0) as likes
    FROM sessions WHERE end_time IS NOT NULL
  `).get();
  const offline = d.prepare('SELECT COUNT(*) c FROM sessions WHERE end_time IS NOT NULL AND archived = 1').get().c;

  // 已结束场次的礼物类型（SQL 里 SUM，读回来的行数 ≈ 礼物种类数）
  const giftTypes = [];
  for (const r of d.prepare('SELECT gift_name, SUM(gift_count) c, SUM(diamonds) d FROM session_gift_type_totals GROUP BY 1').all()) {
    if (r.gift_name) giftTypes.push([r.gift_name, r.c || 0, r.d || 0]);
  }

  /*
   * 用户榜候选（SQL 里分组求和 + 排序，只读回 Top 200 行）。
   * 分两段 UNION 是为了能用覆盖索引：
   *   · 有 sec_uid 的行按 (user_sec_uid, webcast_uid) 分组 —— 走覆盖索引不用回表
   *   · 没有 sec_uid 的行（505/3044 行）按身份键分组 —— 小，随便扫
   * 两段都算完再按身份键合并（同一身份在两种 uid 下要并起来）。
   * 踩过的坑：一开始只按 (user_sec_uid, webcast_uid) 分组，把 3044 行
   * 「没有 sec_uid、只有昵称」的弹幕全并成一个人（42,103 条），弹幕榜第一直接错了。
   */
  const candSql = (tbl, sumCol, cntCol, orderCol) => `
    SELECT k, MAX(nick) nick, SUM(dia) dia, SUM(cnt) cnt FROM (
      SELECT 's:' || user_sec_uid k, MAX(nickname) nick, SUM(${sumCol}) dia, SUM(${cntCol}) cnt
      FROM ${tbl} WHERE IFNULL(user_sec_uid,'') <> ''
      GROUP BY user_sec_uid, webcast_uid
      UNION ALL
      SELECT CASE WHEN IFNULL(webcast_uid,'') <> '' THEN 'w:' || webcast_uid ELSE 'n:' || IFNULL(nickname,'') END k,
             MAX(nickname) nick, SUM(${sumCol}) dia, SUM(${cntCol}) cnt
      FROM ${tbl} WHERE IFNULL(user_sec_uid,'') = '' AND NOT (IFNULL(webcast_uid,'')='' AND IFNULL(nickname,'')='')
      GROUP BY 1
    ) GROUP BY k ORDER BY ${orderCol} DESC LIMIT ${ENDED_CANDIDATES}`;
  const giftCands = d.prepare(candSql('session_user_gift_totals', 'total_diamonds', 'gift_count', 'dia')).all();
  const dmCands = d.prepare(candSql('session_user_danmaku_totals', 'msg_count', 'msg_count', 'cnt')).all();

  /*
   * 全站独立送礼人数（已结束部分）：SQL 里 COUNT(DISTINCT)。
   * 直播中的 sec_uid 在 computeOverview 里逐个判断是否已经在已结束场次里。
   */
  const endedUnique = d.prepare("SELECT COUNT(DISTINCT user_sec_uid) c FROM session_user_gift_totals WHERE IFNULL(user_sec_uid,'')<>''").get().c;

  // 主播贡献排行（按钻石）
  const streamers = d.prepare(`
    SELECT st.id, st.name, st.avatar,
      COUNT(s.id) as sessions,
      COALESCE(SUM(s.agg_diamonds),0) as diamonds,
      COALESCE(SUM(s.agg_danmaku),0) as danmaku,
      COALESCE(MAX(s.online_peak),0) as peak_online
    FROM streamers st LEFT JOIN sessions s ON s.streamer_id = st.id AND s.end_time IS NOT NULL
    GROUP BY st.id ORDER BY diamonds DESC
  `).all();

  // 在线峰值场次 Top5
  const peakSessions = d.prepare(`
    SELECT s.id, s.room_title, s.online_peak, s.start_time, st.name as streamer, st.avatar as streamer_avatar
    FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id
    WHERE s.end_time IS NOT NULL AND s.online_peak IS NOT NULL AND s.online_peak > 0
    ORDER BY s.online_peak DESC LIMIT 5
  `).all();

  // 最近场次 8 条（带上 end_time：下面要判断哪些还在直播）
  const recentSessions = d.prepare(`
    SELECT s.id, s.room_title, st.name as streamer, st.avatar as streamer_avatar, s.start_time, s.end_time, s.online_peak,
      COALESCE(s.agg_diamonds,0) as diamonds, COALESCE(s.agg_danmaku,0) as danmaku,
      COALESCE(s.agg_users,0) as users
    FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id
    WHERE s.end_time IS NOT NULL
    ORDER BY s.start_time DESC LIMIT 8
  `).all();

  console.log(`[overview] 已结束场次聚合完成 ${Date.now() - t0}ms（${ended.total_sessions} 场）`);

  return {
    summary: {
      total_sessions: ended.total_sessions,
      offline_count: offline,
      likes: ended.likes,
      gifts: ended.gifts,
      diamonds: ended.diamonds,
      danmaku: ended.danmaku
    },
    giftTypes,
    giftCands,
    dmCands,
    endedUnique,
    streamers,
    peakSessions,
    recentSessions
  };
}

/**
 * 总览聚合数据 = 已结束场次（长期缓存）+ 直播中场次（每次实时补算，通常 1~2 场）。
 *
 * worker 与 HTTP 同进程 —— 这段同步计算期间事件循环被占住，直播间消息处理停摆，
 * 所以"贵的部分"必须缓存、请求里只做轻的部分。
 */
function computeOverview(d) {
  const t0 = Date.now();
  const key = endedFingerprint(d);
  if (!endedCache || endedKey !== key) {
    endedCache = computeEnded(d);
    endedKey = key;
  }
  const ended = endedCache;

  // ===== 直播中场次：实时补算 =====
  // 必须把它们的礼物/弹幕也算进**榜单**，不只是汇总数字 ——
  // 否则直播期间的"热门礼物/送礼榜"会少掉正在涨的那部分（实测抖音1号差 2 万钻石）。
  const liveSessions = d.prepare('SELECT id, streamer_id, COALESCE(stats_like,0) likes FROM sessions WHERE end_time IS NULL ORDER BY id').all();
  let liveGifts = 0,
    liveDiamonds = 0,
    liveDanmaku = 0,
    liveLikes = 0;
  const liveUserIds = new Set();

  const giftTypes = new Map(); // gift_name -> {count, diamonds}
  for (const [name, c, dia] of ended.giftTypes) giftTypes.set(name, { count: c, diamonds: dia });
  const liveUserGifts = new Map(); // 直播中场次的送礼累加器（key -> 同旧结构）
  const liveUserDanmaku = new Map(); // 直播中场次的弹幕累加器

  const addGiftType = (name, count, diamonds) => {
    if (!name) return;
    const e = giftTypes.get(name) || { count: 0, diamonds: 0 };
    e.count += count;
    e.diamonds += diamonds;
    giftTypes.set(name, e);
  };
  const addUserGift = (secUid, nickname, avatar, diamonds, count, wid) => {
    /* 身份键与后端 sessionUserKey 同序：secUid → webcastUid（场次级）→ 昵称 */
    const k = secUid ? 's:' + secUid : wid ? 'w:' + wid : 'n:' + (nickname || '');
    if (k === 'n:') return;
    const e = liveUserGifts.get(k) || { sec_uid: secUid || '', nickname: '', avatar: '', diamonds: 0, count: 0, best: -1 };
    e.diamonds += diamonds;
    e.count += count;
    /*
     * 昵称/头像规则（与 live-aggregates 一致）：
     *   · 昵称：非「神秘人」优先
     *   · 头像：**只取非神秘人那条记录的头像** —— 神秘人的头像是 webcast/m... 占位图，
     *     同一个人先匿名送礼、后来用真名送礼时，按贡献最大挑会把占位图选出来
     *     （用户反馈："汇总了但是头像是神秘人的头像"）。
     */
    const anonymous = !nickname || /^\s*(神秘人|神\*+)/.test(String(nickname));
    if (!anonymous) {
      if (!e._realName) e._realName = nickname;
      if (avatar && !e._realAvatar) e._realAvatar = avatar;
    }
    const better = diamonds > e.best || (e.best < 0 && !anonymous) || (!anonymous && isAnonymousName(e.nickname));
    if (better && nickname) {
      e.nickname = nickname;
      if (avatar) e.avatar = avatar;
      e.best = Math.max(e.best, diamonds);
    } else if (!e.nickname && nickname) {
      e.nickname = nickname;
    }
    if (!e.avatar && avatar) e.avatar = avatar;
    liveUserGifts.set(k, e);
  };
  const addUserDanmaku = (secUid, nickname, avatar, count, wid) => {
    const k = secUid ? 's:' + secUid : wid ? 'w:' + wid : 'n:' + (nickname || '');
    if (k === 'n:') return;
    const e = liveUserDanmaku.get(k) || { sec_uid: secUid || '', nickname: '', avatar: '', count: 0, best: -1 };
    e.count += count;
    const anonymous = isAnonymousName(nickname);
    if ((count > e.best || (e.best < 0 && !anonymous)) && nickname) {
      e.nickname = nickname;
      if (avatar) e.avatar = avatar;
      e.best = Math.max(e.best, count);
    } else if (!e.nickname && nickname) {
      e.nickname = nickname;
    }
    if (!e.avatar && avatar) e.avatar = avatar;
    liveUserDanmaku.set(k, e);
  };

  // 直播中场次：实时去重后并入同一套累加器
  for (const ls of liveSessions) {
    liveLikes += ls.likes || 0;
    const rawGifts = d.prepare('SELECT * FROM gifts WHERE session_id = ? ORDER BY id').all(ls.id);
    const deduped = comboDedupGifts(rawGifts);
    for (const g of deduped) {
      const c = g.repeat_count || 1;
      const dia = g.total_diamonds || 0;
      liveGifts += c;
      liveDiamonds += dia;
      addGiftType(g.gift_name, c, dia);
      addUserGift(g.user_sec_uid, g.nickname, g.avatar_url || g.avatar, dia, c, g.webcast_uid);
      if (g.user_sec_uid) liveUserIds.add(g.user_sec_uid);
    }
    const dmRows = d
      .prepare(
        `SELECT COALESCE(user_sec_uid,'') user_sec_uid, COALESCE(NULLIF(webcast_uid,''),'') webcast_uid,
                COALESCE(nickname,'') nickname,
                MAX(avatar) avatar, COUNT(*) msg_count
         FROM danmaku WHERE session_id = ? GROUP BY user_sec_uid, nickname, COALESCE(NULLIF(webcast_uid,''),'')`
      )
      .all(ls.id);
    for (const r of dmRows) {
      liveDanmaku += r.msg_count || 0;
      addUserDanmaku(r.user_sec_uid, r.nickname, r.avatar, r.msg_count || 0, r.webcast_uid);
    }
  }

  /*
   * 用**数据库里最新的记录**决定这个名字显示什么名字、什么头像。
   *
   * 总览的榜单原来读的是预聚合表（session_user_gift_totals 等），里面的昵称/头像是
   * 场次结束那一刻写进去的 —— 之后用户改名/换头像就不会更新，于是总览显示的是旧名字旧头像
   * （用户反馈："总览送礼榜/弹幕榜的名字和头像不是数据库里最新的"）。
   * 这里按 create_time 倒序取这个人最近的多条记录，再用 pickDisplayUser 配对。
   *
   * 只按 sec_uid 查（走 (user_sec_uid, create_time) 复合索引，实测 0.4ms/人）；
   * 没有 sec_uid 的（只有昵称）不查 —— 按 nickname 查三张表没有索引，
   * 实测一次 1.7 秒，会把事件循环卡住。这种就用汇总表里的昵称兜底。
   */
  const latestGiftStmt = d.prepare(
    "SELECT nickname, avatar, create_time FROM gifts WHERE user_sec_uid = ? AND IFNULL(nickname,'') <> '' ORDER BY create_time DESC LIMIT 20"
  );
  const latestDanmakuStmt = d.prepare(
    "SELECT nickname, avatar, create_time FROM danmaku WHERE user_sec_uid = ? AND IFNULL(nickname,'') <> '' ORDER BY create_time DESC LIMIT 20"
  );
  const latestMemberStmt = d.prepare(
    "SELECT nickname, avatar, create_time FROM members WHERE user_sec_uid = ? AND IFNULL(nickname,'') <> '' ORDER BY create_time DESC LIMIT 20"
  );
  const latestIdentity = (secUid) => {
    try {
      /* 三张表各取最近 20 条，再在 JS 里并成最近 20 条。
         原来是一句 UNION ALL + 外层 ORDER BY —— 没有复合索引，要把这个人的全部记录拉出来排序
         （弹幕榜 Top 用户 20 万条 → 每人 30~70ms）。 */
      const rows = [...latestGiftStmt.all(secUid), ...latestDanmakuStmt.all(secUid), ...latestMemberStmt.all(secUid)].sort(
        (a, b) => (b.create_time || 0) - (a.create_time || 0)
      );
      if (!rows.length) return null;
      return pickDisplayUser(rows.slice(0, 20).map((r) => ({ nickname: r.nickname, avatar_url: r.avatar })));
    } catch {
      return null;
    }
  };

  /*
   * 已结束候选 + 直播中累加器 → Top5。
   * 只按身份键合并，求和；昵称/头像最后会被 latestIdentity 覆盖（那才是数据库里最新的）。
   */
  const mergeCandidates = (cands, liveMap, field) => {
    const m = new Map();
    for (const c of cands) {
      const secUid = c.k.startsWith('s:') ? c.k.slice(2) : '';
      m.set(c.k, { sec_uid: secUid, nickname: c.nick || '', avatar: '', diamonds: c.dia || 0, count: c.cnt || 0 });
    }
    for (const [k, e] of liveMap) {
      const cur = m.get(k);
      if (!cur) {
        m.set(k, { sec_uid: e.sec_uid || '', nickname: e.nickname || '', avatar: e.avatar || '', diamonds: e.diamonds || 0, count: e.count || 0 });
        continue;
      }
      cur.diamonds += e.diamonds || 0;
      cur.count += e.count || 0;
      if (!cur.nickname) cur.nickname = e.nickname || '';
      if (!cur.avatar) cur.avatar = e.avatar || '';
    }
    return [...m.values()].sort((a, b) => b[field] - a[field]).slice(0, 5);
  };

  // 全站独立送礼人数：已结束部分（缓存）+ 直播中独有的 sec_uid 逐个用 idx_sugt_user 判断
  const endedHasUser = d.prepare('SELECT 1 FROM session_user_gift_totals WHERE user_sec_uid = ? LIMIT 1');
  let extraUnique = 0;
  for (const uid of liveUserIds) {
    if (!endedHasUser.get(uid)) extraUnique++;
  }
  const uniqueUsers = ended.endedUnique + extraUnique;

  /*
   * 采集新鲜度：最近一次真正写进库的时间。
   *
   * 为什么需要：用户看到"数据已过期"时无法区分两种情况 ——
   *   ① 前端没刷新（数字旧了，但采集在正常写）
   *   ② **采集停了**（数字当然不变，刷新也没用）
   * 加上这两个时间戳后，页面能直接说"采集最后写入：X 分钟前"，
   * 一眼看出是前端问题还是采集问题（实测用户就是因为采集停了才以为前端坏）。
   */
  let lastGiftAt = 0;
  let lastDanmakuAt = 0;
  try {
    lastGiftAt = d.prepare('SELECT COALESCE(MAX(create_time),0) t FROM gifts').get().t || 0;
  } catch {
    lastGiftAt = 0;
  }
  try {
    lastDanmakuAt = d.prepare('SELECT COALESCE(MAX(create_time),0) t FROM danmaku').get().t || 0;
  } catch {
    lastDanmakuAt = 0;
  }

  const summary = {
    total_sessions: ended.summary.total_sessions,
    offline_count: ended.summary.offline_count,
    // 点赞是"全表"口径（含直播中正在涨的），别只算已结束场次
    total_likes: ended.summary.likes + liveLikes,
    total_danmaku: ended.summary.danmaku + liveDanmaku,
    unique_users: uniqueUsers,
    peak_online: d.prepare('SELECT COALESCE(MAX(online_peak),0) c FROM sessions').get().c,
    total_gifts: ended.summary.gifts + liveGifts,
    total_diamonds: ended.summary.diamonds + liveDiamonds,
    /** 直播中的场次数（>0 时汇总里已经包含它们的实时数据） */
    live_sessions: liveSessions.length,
    /** 最近一条礼物/弹幕的写入时间（epoch ms，0 表示库里没有） */
    last_gift_at: lastGiftAt,
    last_danmaku_at: lastDanmakuAt
  };

  // 热门礼物 Top8（累加器里已含直播中场次）；图标单独查
  const topGifts = [...giftTypes.entries()]
    .map(([name, v]) => ({ name, count: v.count, diamonds: v.diamonds }))
    .sort((a, b) => b.diamonds - a.diamonds)
    .slice(0, 8);
  for (const g of topGifts) {
    // 顺序与画像页统一：礼物行自带的 icon 优先（且必须非空 ——
    // 同一礼物名有部分行的 icon 是空串，`icon IS NOT NULL` 拦不住），名称表兜底
    const gl = d.prepare("SELECT icon FROM gifts WHERE gift_name = ? AND icon IS NOT NULL AND icon != '' LIMIT 1").get(g.name);
    const gi = d.prepare('SELECT icon_url FROM gift_icons WHERE name = ?').get(g.name);
    g.icon = gl?.icon || gi?.icon_url || '';
  }

  // 用户送礼榜 Top5 —— 名字/头像一律取"数据库里最新的一条"，不再用场次结束时的快照
  const topUsers = mergeCandidates(ended.giftCands, liveUserGifts, 'diamonds').map((u) => {
    const latest = u.sec_uid ? latestIdentity(u.sec_uid) : null;
    return {
      sec_uid: u.sec_uid,
      nickname: latest?.nickname || u.nickname,
      avatar: latest?.avatar_url || u.avatar || '',
      diamonds: u.diamonds,
      count: u.count
    };
  });

  // 弹幕活跃 Top5
  const topDanmaku = mergeCandidates(ended.dmCands, liveUserDanmaku, 'count').map((u) => {
    const latest = u.sec_uid ? latestIdentity(u.sec_uid) : null;
    return {
      sec_uid: u.sec_uid,
      nickname: latest?.nickname || u.nickname,
      avatar: latest?.avatar_url || u.avatar || '',
      count: u.count
    };
  });

  /*
   * 直播中的场次：agg_* 是"场次结束"才写的，所以这里永远是 0 —— 总览卡片显示 0/0/0 的根因。
   * 用与场次列表 / 详情 / 合并页**同一个** liveAggregates() 实时算，保证四处口径一致。
   */
  /*
   * ended 部分只含已结束场次（指纹才稳定，直播中点赞数每分钟都在变，不能让它把缓存冲掉）。
   * 直播中场次在这里实时并回来：主播场次数 +1、在线峰值 Top5、最近场次 Top8。
   */
  const liveRow = d.prepare(`
    SELECT s.id, s.streamer_id, s.room_title, st.name as streamer, st.avatar as streamer_avatar,
      s.start_time, s.end_time, s.online_peak
    FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id
    WHERE s.end_time IS NULL
  `).all();
  const streamers = ended.streamers.map((s) => ({ ...s }));
  for (const lr of liveRow) {
    const st = streamers.find((x) => x.id === lr.streamer_id);
    if (st) st.sessions += 1;
  }
  const peakSessions = [...ended.peakSessions, ...liveRow.filter((r) => r.online_peak > 0)]
    .sort((a, b) => (b.online_peak || 0) - (a.online_peak || 0))
    .slice(0, 5);
  const liveRecent = liveRow.map((r) => ({
    id: r.id, room_title: r.room_title, streamer: r.streamer, streamer_avatar: r.streamer_avatar,
    start_time: r.start_time, end_time: r.end_time, online_peak: r.online_peak,
    diamonds: 0, danmaku: 0, users: 0
  }));
  const recentSessions = [...ended.recentSessions, ...liveRecent]
    .sort((a, b) => String(b.start_time || '').localeCompare(String(a.start_time || '')))
    .slice(0, 8);
  {
    const { liveAggregates } = require('../live-aggregates');
    for (const r of recentSessions) {
      if (r.end_time == null) {
        try {
          const a = liveAggregates(d, comboDedupGifts, r.id);
          r.diamonds = a.diamonds;
          r.danmaku = a.danmaku;
          r.users = a.users;
        } catch {
          /* 算不出来就保留原值，不影响其他卡片 */
        }
      }
    }
  }

  console.log(`[overview] 聚合完成 ${Date.now() - t0}ms（已结束命中缓存 + 直播中 ${liveSessions.length} 场实时补算）`);

  return {
    summary,
    streamers,
    topGifts,
    topUsers,
    topDanmaku,
    peakSessions,
    recentSessions
  };
}
/**
 * 后台异步刷新缓存（不阻塞请求）
 *
 * 注意：computeOverview 自己是同步的，setImmediate 只是把它挪到下一个 tick 执行，
 * 轮到它时事件循环照样会停 —— 所以这里只能算"延后"，不能算"不阻塞"。
 * 目前只有启动预热会走这条路。
 */
function refreshCache(d) {
  if (refreshing) return;
  refreshing = true;
  setImmediate(() => {
    try {
      cache = computeOverview(d);
      cacheTime = Date.now();
    } catch (e) {
      console.error('[overview] 后台刷新失败:', e.message);
    } finally {
      refreshing = false;
    }
  });
}

module.exports = async function (pathname, query, req, res, ctx) {
  const { dbInstance, sendJSON, sendError } = ctx;

  // --- 总览聚合数据（dashboard 首页） ---
  if (pathname === '/api/overview') {
    const now = Date.now();
    /*
     * 以前是：有过期缓存就直接返回旧 cache，过期只在后台异步重算 ——
     * 于是用户看到「数据不是最新」后点「立即刷新」或整页 F5，拿到的还是同一份旧 JSON，
     * 数字一点变化都没有（用户反馈的『说过期了但我刷新页面数据也没变化』就是这个）。
     *
     * 现在：
     *   · 缓存有效 → 直接返回（毫秒级）
     *   · 缓存过期 / 首次 / ?fresh=1 → 重算一次再返回
     *     （已结束场次部分命中长期缓存，只有直播中场次要实时算 —— 直播中前端每 30 秒
     *     会带 fresh=1 来一次，所以这条必须便宜）
     * 响应始终带 generated_at / cache_age_ms，前端据此判断新鲜度，不靠猜。
     */
    const forceFresh = String(query.fresh || '') === '1';
    if (cache && !forceFresh && now - cacheTime < CACHE_TTL) {
      return sendJSON(res, { ...cache, generated_at: cacheTime, cache_age_ms: now - cacheTime });
    }
    try {
      cache = computeOverview(dbInstance);
      cacheTime = Date.now();
    } catch (e) {
      console.error('[overview] 重算失败:', e.message);
      if (!cache) return sendError(res, '总览计算失败：' + e.message, 500);
    }
    return sendJSON(res, { ...cache, generated_at: cacheTime, cache_age_ms: Date.now() - cacheTime });
  }

  // --- 缓存预热（供启动时调用） ---
  if (pathname === '/api/overview/warmup') {
    refreshCache(dbInstance);
    return sendJSON(res, { ok: true });
  }

  return false;
};

/**
 * 启动时预热缓存（后台异步，不阻塞服务启动）
 */
module.exports.warmup = function (dbInstance) {
  refreshCache(dbInstance);
};

/**
 * 清掉总览的模块缓存（已结束那部分也一起清）。
 * 补录礼物 / 改礼物价 / 删场次 之后要调用 —— 否则总览还是旧数字。
 */
module.exports.clearCache = function clearCache() {
  cache = null;
  cacheTime = 0;
  endedCache = null;
  endedKey = '';
  console.log('[overview] 缓存已清理（数据有写入）');
};
