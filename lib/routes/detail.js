const path = require('path');
const { liveAggregates } = require('../live-aggregates');
const fs = require('fs');
const { getGiftIconLookup } = require('../gift-utils.js');
// 礼物明细的聚合/规整/富化只允许有一份实现（两个接口共用，避免口径分叉）
const {
  aggregateGiftDetails,
  normalizeStoredDetails,
  enrichGiftDetails
} = require('../session-gift-details.js');
// 主播榜的唯一聚合实现（主播榜 / 弹窗 / 下载三处共用，见 lib/anchor-gifters.js）
const { computeAnchorGifters } = require('../anchor-gifters.js');
const { getAvatarsBySecUids } = require('../avatar-utils.js');

/**
 * 主详情接口里"最新动态"需要的礼物条数。
 * 动态列表只展示时间线（弹幕 + 礼物），不需要全量；全量走 /gift-details。
 */
const GIFT_FEED_LIMIT = 200;

/**
 * 直播中场次的主播头像缓存（key: `${sessionId}:${secUid}`）。
 *
 * 直播中详情页每 15 秒轮询一次，而 computeAnchorGifters() 返回的 anchor_avatar 恒为 null
 * （它只做聚合，不查头像）—— 每轮都把同一个主播当"缺头像"重查一遍，查到的结果又只放进
 * 响应里、不落库。这里查过一次就记住，下一轮不再查；新出现的主播才补查。
 * 头像在直播中极少变；场次结束走快照，进程重启后缓存自然清空。
 */
const anchorAvatarCache = new Map();


module.exports = async function(pathname, query, req, res, ctx) {
  const { dbInstance, sendJSON, sendError, comboDedupGifts, getAvatarBySecUid, DATA_DIR } = ctx;
  const { sessionUserKeySql } = require('../gift-utils.js');
  // 礼物图标全库查表（带缓存）：场次内没抓到图标时用它兜底
  const giftIconOf = getGiftIconLookup(dbInstance);

  // --- 场次完整详情 ---
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/detail')) {
    const sid = parseInt(pathname.split('/')[3]);
    const session = dbInstance.prepare(`
      SELECT s.*, st.name as streamer_name, st.avatar as streamer_avatar
      FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id WHERE s.id = ?
    `).get(sid);
    if (!session) return sendError(res, '场次不存在', 404);

    const isEnded = session.end_time != null;
    let gifts, giftDetails, anchorRanking, danmakuRanking, timeline;
    /* 直播中弹窗用的全量明细（已结束场次仍走 /gift-details 按需拉） */
    let giftDialogDetails = null;
    /* 直播中的唯一一次取数+去重结果，后面排行/明细/主播榜/汇总全部复用它 */
    let la = null;

    if (isEnded) {
      // 已结束场次：直接读预聚合表
      gifts = dbInstance.prepare('SELECT nickname, avatar_url, user_sec_uid, webcast_uid, total_diamonds, gift_count FROM session_gift_ranking WHERE session_id = ? ORDER BY rank').all(sid);
      /*
       * 老快照没有 webcast_uid：同场两个同名的匿名用户（神秘人X阶）在榜单里会被并成一行，
       * 点开弹窗却是两人礼物混在一起 —— 场次 589 就是这么错的。
       * 只要 raw gifts 里存了 wid（2026-12-08 起采集），就现场按直播中同一套口径重算榜单。
       */
      if (!gifts.some((g) => g && g.webcast_uid)) {
        const rawHasWid = dbInstance
          .prepare("SELECT 1 FROM gifts WHERE session_id = ? AND webcast_uid IS NOT NULL AND webcast_uid <> '' AND webcast_uid <> '111111' LIMIT 1")
          .get(sid);
        if (rawHasWid) gifts = liveAggregates(dbInstance, comboDedupGifts, sid).giftUsers.slice(0, 20);
      }
      /*
       * 礼物明细只取「最新 200 条」——这里**只为喂"最新动态"的时间线**。
       *
       * 注意 canonicalize: false —— 动态是**时间线**，每条应保留当时记录到的原始昵称，
       * 不该被"同一 sec_uid 统一昵称"改写（用户明确："排行榜统一就行，动态里不用"）。
       * 排行榜与弹窗走 /gift-details，那里保持统一。
       */
      giftDetails = normalizeStoredDetails(
        dbInstance
          .prepare(
            'SELECT nickname, user_sec_uid, webcast_uid, gift_name, to_nickname, total_diamonds, count, avatar_url, gift_icon, create_time FROM session_gift_details WHERE session_id = ? ORDER BY create_time DESC LIMIT ?'
          )
          .all(sid, GIFT_FEED_LIMIT),
        { canonicalize: false }
      );
      // 主播榜不再读快照表（快照按昵称计数，同一个人改昵称会被算两次），统一走共享聚合
      anchorRanking = computeAnchorGifters(dbInstance, sid).map(({ gifters: _gifters, ...a }) => a);
      danmakuRanking = dbInstance.prepare('SELECT nickname, avatar, user_sec_uid, msg_count FROM session_danmaku_ranking WHERE session_id = ? ORDER BY rank').all(sid);
      timeline = dbInstance.prepare('SELECT time, gifts, diamonds, danmaku FROM session_timeline WHERE session_id = ? ORDER BY time').all(sid);
      /*
       * 主播头像：每次都批量重查一遍（gifts/danmaku 各一条 IN 查询；31 人 68ms，
       * 原来逐个查 31 × 24ms ≈ 734ms）。**不能直接用快照里的 anchor_avatar**：
       * 实测 204 场 31 个主播里 11 个在**本场** gifts/danmaku 里没有带头像的行，
       * 查询落到 members 兜底（全库、按 create_time 倒序），拿到的其实是后来场次
       * （585~598 场）的新头像 —— 与 8 月落快照时那张不一样。要显示"最新"就得重查。
       * 查到和快照不同就写回，`sessions.js` 的场次页也读这张表。
       */
      const snapAvatars = new Map(
        dbInstance
          .prepare('SELECT anchor_sec_uid, anchor_avatar FROM session_anchor_ranking WHERE session_id = ?')
          .all(sid)
          .map((r) => [r.anchor_sec_uid, r.anchor_avatar])
      );
      const anchorSecs = anchorRanking.filter((a) => a.anchor_sec_uid).map((a) => a.anchor_sec_uid);
      const gotAvatars = anchorSecs.length ? getAvatarsBySecUids(dbInstance, sid, anchorSecs) : new Map();
      const setAnchorAvatar = dbInstance.prepare(
        'UPDATE session_anchor_ranking SET anchor_avatar = ? WHERE session_id = ? AND anchor_sec_uid = ?'
      );
      for (const a of anchorRanking) {
        if (!a.anchor_sec_uid) continue;
        const av = gotAvatars.get(a.anchor_sec_uid) || snapAvatars.get(a.anchor_sec_uid) || null;
        if (!av) continue;
        a.anchor_avatar = av;
        if (av !== snapAvatars.get(a.anchor_sec_uid)) {
          try {
            setAnchorAvatar.run(av, sid, a.anchor_sec_uid);
          } catch (e) {
            console.warn('[api] 已忽略的次要错误:', e && e.message ? e.message : e);
          }
        }
      }
      // 本场查不到才去接口补（极少见），且静默失败
      const missingAnchors = anchorRanking.filter(a => !a.anchor_avatar && a.anchor_sec_uid);
      if (missingAnchors.length > 0) {
        const { fetchUserBySecUid } = require('../../douyin-user');
        await Promise.all(missingAnchors.map(async a => {
          try {
            const info = await fetchUserBySecUid(a.anchor_sec_uid);
            if (info && info.avatar) {
              a.anchor_avatar = info.avatar;
              dbInstance.prepare('UPDATE session_anchor_ranking SET anchor_avatar = ? WHERE session_id = ? AND anchor_sec_uid = ?').run(info.avatar, sid, a.anchor_sec_uid);
            }
          } catch (e) {
            console.warn('[api] 已忽略的次要错误:', e && e.message ? e.message : e);
          }
        }));
      }
    } else {
      // 直播中：实时计算
      /*
       * 全项目唯一一次取数 + 去重。liveAggregates 内部就是
       * SELECT * FROM gifts -> comboDedupGifts(raw)，并把 deduped / rawGifts /
       * diamonds / giftUsers 一起返回。下面的礼物排行、礼物明细、主播榜、汇总
       * 全部复用它，不再各自查库 —— 原来同一份数据查 4 次、去重 4 次（实测 363ms）。
       */
      la = liveAggregates(dbInstance, comboDedupGifts, sid);
      const dedupedGifts = la.deduped;

      // 礼物排行
      gifts = la.giftUsers.slice(0, 20);

      /*
       * 礼物明细：走 lib/session-gift-details.js 的**同一份实现**。
       * 这里原来又内联写了一遍聚合 + 昵称规整 + 头像/图标兜底，和 /gift-details 分叉后
       * 出现了"同一 sec_uid 的多行明细带不同昵称 → 弹窗按昵称筛选时整行消失"的问题
       * （实测场次 301 的 闪烁星河）。
       *
       * canonicalize: false —— 这份只喂"最新动态"时间线，保留原始昵称（见上方注释）；
       * 排行榜/弹窗用的那份在 /gift-details 里统一昵称。
       */
      giftDetails = aggregateGiftDetails(dedupedGifts, { canonicalize: false });
      /*
       * 弹窗用的全量明细：canonicalize: true，与 /gift-details 同一口径。
       * 直播中数据量小（实测 195~758 条 / 81~302KB），随 /detail 一起发出去，
       * 弹窗就不必再单独请求 —— 榜单与弹窗出自同一次响应，数字不可能对不上。
       */
      giftDialogDetails = aggregateGiftDetails(dedupedGifts, { canonicalize: true });

      // 主播排名
      // 传入 giftDialogDetails（canonicalize:true），与 loadDetailRows 内部口径一致，
      // 避免再查一次库、再聚合一次；两套主播榜的「排除主账号」规则不受影响。
      anchorRanking = computeAnchorGifters(dbInstance, sid, { rows: giftDialogDetails }).map(({ gifters: _gifters, ...a }) => a);
      /*
       * 主播头像：computeAnchorGifters 不查头像（anchor_avatar 恒为 null），所以这里补。
       * 直播中每 15 秒轮询一次 —— 先看进程内缓存（anchorAvatarCache），命中的直接给；
       * 只有从没查过的主播才走批量查询，查完写回缓存。避免每轮对同一批主播重复查库。
       */
      const animAvatars = [];
      for (const a of anchorRanking) {
        if (!a.anchor_sec_uid || a.anchor_avatar) continue;
        const hit = anchorAvatarCache.get(`${sid}:${a.anchor_sec_uid}`);
        if (hit) a.anchor_avatar = hit;
        else animAvatars.push(a);
      }
      if (animAvatars.length) {
        const got = getAvatarsBySecUids(dbInstance, sid, animAvatars.map((a) => a.anchor_sec_uid));
        for (const a of animAvatars) {
          const av = got.get(a.anchor_sec_uid);
          if (av) {
            a.anchor_avatar = av;
            if (anchorAvatarCache.size > 5000) anchorAvatarCache.clear();
            anchorAvatarCache.set(`${sid}:${a.anchor_sec_uid}`, av);
          }
        }
      }
      const { fetchUserBySecUid } = require('../../douyin-user');
      const avatarPromises = anchorRanking.filter(a => !a.anchor_avatar && a.anchor_sec_uid).map(async a => {
        try {
          const info = await fetchUserBySecUid(a.anchor_sec_uid);
          if (info && info.avatar) {
            a.anchor_avatar = info.avatar;
            if (anchorAvatarCache.size > 5000) anchorAvatarCache.clear();
            anchorAvatarCache.set(`${sid}:${a.anchor_sec_uid}`, info.avatar);
            dbInstance.prepare('UPDATE gifts SET to_avatar = ? WHERE session_id = ? AND to_user_sec_uid = ? AND to_avatar IS NULL').run(info.avatar, sid, a.anchor_sec_uid);
          }
        } catch (e) {
          // 原来空 catch 会静默吞掉失败（画面像"没有数据"），至少留一行日志
          console.warn('[api] 已忽略的次要错误:', e && e.message ? e.message : e);
        }
      });
      await Promise.all(avatarPromises);

      // 弹幕排行
      danmakuRanking = dbInstance.prepare(`SELECT COALESCE(NULLIF(MAX(avatar),''),'') AS avatar, COALESCE(MAX(CASE WHEN user_sec_uid NOT IN ('','111111') THEN user_sec_uid END),'') AS user_sec_uid, COALESCE(NULLIF(MAX(CASE WHEN user_sec_uid NOT IN ('','111111') THEN nickname END),''), MAX(nickname)) AS nickname, COUNT(*) as msg_count FROM danmaku WHERE session_id = ? AND nickname IS NOT NULL GROUP BY ${sessionUserKeySql()} ORDER BY msg_count DESC LIMIT 30`).all(sid);

      // 时间线
      const timeLineMap = {};
      for (const g of dedupedGifts) {
        const ts = g.create_time; if (!ts) continue;
        let timeKey;
        if (typeof ts === 'number') {
          const d = new Date(ts > 1e12 ? ts : ts * 1000);
          timeKey = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:00`;
        } else { timeKey = String(ts).slice(0, 16) + ':00'; }
        if (!timeLineMap[timeKey]) timeLineMap[timeKey] = { time: timeKey, gifts: 0, diamonds: 0 };
        timeLineMap[timeKey].gifts += g.repeat_count || 1;
        timeLineMap[timeKey].diamonds += g.total_diamonds || 0;
      }
      const danmakuTimeline = dbInstance.prepare(`SELECT strftime('%Y-%m-%d %H:%M:00', create_time, 'unixepoch', 'localtime') as time, COUNT(*) as danmaku FROM danmaku WHERE session_id = ? GROUP BY time ORDER BY time`).all(sid);
      const timeMap = {};
      Object.values(timeLineMap).forEach(t => { timeMap[t.time] = { time: t.time, gifts: t.gifts, diamonds: t.diamonds, danmaku: 0 }; });
      danmakuTimeline.forEach(t => { if (!timeMap[t.time]) timeMap[t.time] = { time: t.time, gifts: 0, diamonds: 0, danmaku: 0 }; timeMap[t.time].danmaku = t.danmaku; });
      timeline = Object.values(timeMap).sort((a, b) => (a.time || '').localeCompare(b.time || ''));
    }

    /*
     * 这里原来整场读弹幕（无 LIMIT）只干两件事：拿数组长度当弹幕总数、把前 200 条
     * 塞进响应的 danmaku 字段。2026-12-15 查实 danmaku 字段前端零引用（"最新动态"
     * 走 GET /api/sessions/:id/danmaku?limit=2000），整段删掉：
     * 场次 204（6.5 万条弹幕）原来每次详情请求要读 19.3MB 进 JS / 328ms，
     * 而详情页直播中还每 15 秒轮询一次。总数改由下面的分支各自取值，
     * 兜底才走 COUNT(*)。
     */
    let danmakuCountCache = null;
    const countDanmaku = () => {
      if (danmakuCountCache === null) {
        danmakuCountCache =
          dbInstance.prepare('SELECT COUNT(*) as c FROM danmaku WHERE session_id = ?').get(sid).c || 0;
      }
      return danmakuCountCache;
    };

    // 弹幕词频
    const danmakuWords = dbInstance.prepare(`
      SELECT content, COUNT(*) as cnt
      FROM danmaku WHERE session_id = ? AND content IS NOT NULL AND content != ''
      GROUP BY content ORDER BY cnt DESC LIMIT 100
    `).all(sid);

    // summary
    const summary = {};
    if (isEnded && session.agg_gifts != null) {
      summary.total_diamonds = session.agg_diamonds || 0;
      summary.total_gifts = session.agg_gifts || 0;
      summary.total_danmaku = session.agg_danmaku || countDanmaku();
      summary.danmaku_count = session.agg_danmaku || countDanmaku();
      summary.user_count = session.agg_users || 0;
    } else {
      /*
       * 原来这三个数字算的是「礼物排行 Top20」，不是全场：
       * 上面的 rawGifts 实际是 gifts（= la.giftUsers.slice(0,20)），于是
       *   件数少算 —— 482 场显示 4,806 / 实际 10,361（漏 54%）
       *   人数偏小 —— 487 场显示 204   / 实际 321
       * 现在一律取 liveAggregates 的全场聚合值（与场次列表、总览同口径）。
       *
       * 注意：这个 else 分支也会兜到「已结束但 agg_gifts 仍为 NULL」的场次
       * （预聚合没跑完/写失败），那时 la 是 null，必须现算，否则 la.diamonds 抛异常。
       */
      const agg = la || liveAggregates(dbInstance, comboDedupGifts, sid);
      summary.total_diamonds = agg.diamonds;
      summary.total_gifts = agg.gifts;
      summary.total_danmaku = agg.danmaku;
      summary.danmaku_count = agg.danmaku;
      summary.user_count = agg.users;
    }
    summary.timeline = timeline;

    // 检查报告
    const reportPath = path.join(DATA_DIR, 'reports', `report_${sid}.jpg`);
    const hasReport = fs.existsSync(reportPath);

    /*
     * 礼物图标与头像补全（统一收口，直播中 / 已结束两条路径都覆盖）。
     *
     * 已结束场次直接从预聚合表 session_gift_details 读 gift_icon / avatar_url，
     * 那是**录制当时**写进去的；早期录制的场次整场都没抓到图标
     * （实测场次 13 的「钻石跑车」12 行、「定制跑车」13 行、「烈焰跑车」23 行、
     * 「玫瑰星瀚」20 行 icon 全是空串），而 gift_icons 名称表里也没有这些名字 ——
     * 于是详情页这几类礼物永远没有图标。礼物图标跟场次无关，全库能查到就补上。
     *
     * 走共享的 enrichGiftDetails（与 /gift-details 同一份实现），不再各写一遍。
     */
    enrichGiftDetails(dbInstance, sid, giftDetails || [], { giftIconOf, getAvatarBySecUid });

    /*
     * 主响应里**不放全量礼物明细**（用户实测：单 giftDetails 一个字段就 3299KB / 7024 条，
     * 整个接口 3.2MB / 1.9 秒，而首屏其实只要排名）。
     * 这里只给「最新 200 条」，供"最新动态"把弹幕与礼物按时间线合并；
     * 全量明细（送礼人员弹窗、团播主播弹窗要按人筛选/汇总）走
     * GET /api/sessions/:id/gift-details 按需拉取。
     */
    const giftFeed = [...(giftDetails || [])]
      .sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0))
      .slice(0, GIFT_FEED_LIMIT);

    return sendJSON(res, {
      session: {
        id: session.id,
        streamer_id: session.streamer_id,
        room_id: session.room_id,
        title: session.room_title || session.streamer_name,
        is_live: session.end_time === null && session.archived === 0,
        start_time: session.start_time,
        end_time: session.end_time,
        duration_min: session.duration_seconds ? Math.round(session.duration_seconds / 60) : null,
        streamer_name: session.streamer_name,
        streamer_avatar: session.streamer_avatar,
        online_peak: session.online_peak || 0,
        stats_like: session.stats_like || 0
      },
      gifts, giftFeed, giftDetails: giftDialogDetails, giftDetailsTotal: isEnded
        ? dbInstance.prepare('SELECT COUNT(*) c FROM session_gift_details WHERE session_id = ?').get(sid).c
        : dbInstance.prepare('SELECT COUNT(*) c FROM gifts WHERE session_id = ?').get(sid).c,
      anchorRanking, danmakuWords, danmakuRanking, summary, hasReport
    });
  }

  /*
   * --- 场次的全量礼物明细（按需）---
   *
   * 从 /detail 拆出来的原因：这一份就有 3299KB / 7024 条（实测），
   * 而首屏只需要排名；明细是"礼物排行点开某人的送礼明细""团播主播点开某主播的送礼人"
   * 两个弹窗用的，用户点开时再拉即可。
   *
   * 聚合走 lib/session-gift-details.js 的**同一份实现**（原来这里自己又写了一遍，
   * 漏了昵称规整 → 同一 sec_uid 的多行明细带不同昵称 → 弹窗按昵称筛选时整行消失，
   * 实测场次 301 的 闪烁星河 就是这么丢的）。
   */
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/gift-details')) {
    const sid = parseInt(pathname.split('/')[3]);
    const session = dbInstance.prepare('SELECT id, end_time FROM sessions WHERE id = ?').get(sid);
    if (!session) return sendError(res, '场次不存在', 404);

    /*
     * q：按礼物名 / 送礼人 / 收礼人搜**全场**礼物明细。
     *
     * 为什么必须加在服务端：动态里的礼物原来只来自主详情接口的最近 200 条（giftFeed），
     * 前端在这 200 条里过滤 —— 搜礼物时服务端弹幕命中 0，标题就写「全量命中 0 条」，
     * 而列表里其实有礼物行（用户反馈"搜索礼物时全量命中都显示 0"）。
     * 放到服务端后：命中数是全场口径，返回的也只有命中的那几条（不会把 7000 条全拉回来）。
     */
    const q = String(query.q || '').trim();
    const like = `%${q}%`;
    const giftWhere = '(gift_name LIKE ? OR nickname LIKE ? OR IFNULL(to_nickname, \'\') LIKE ?)';

    let list;
    if (session.end_time != null) {
      const sql =
        `SELECT nickname, user_sec_uid, webcast_uid, to_user_sec_uid, gift_name, to_nickname, total_diamonds, count,
                avatar_url, gift_icon, create_time
         FROM session_gift_details WHERE session_id = ?` + (q ? ` AND ${giftWhere}` : '');
      const stored = dbInstance.prepare(sql).all(...(q ? [sid, like, like, like] : [sid]));
      /*
       * 老快照没有 to_user_sec_uid 列值 —— 弹窗按它认人，用老快照会漏掉
       * 「改名/匿名导致 to_nickname 不一致」的收礼人（实测 358 场：榜单 133 人、弹窗 128 人）。
       * 老快照同样没有 webcast_uid —— 同场两个「神秘人四阶」会被合成一个人（场次 589）。
       * 两种情况都改用实时聚合（数据量就是这一场的礼物行，可接受）。
       */
      const storedHasAnchor = stored.some((r) => r && r.to_user_sec_uid);
      const storedHasWid = stored.some((r) => r && r.webcast_uid);
      const hasWid = storedHasWid || !dbInstance
        .prepare("SELECT 1 FROM gifts WHERE session_id = ? AND webcast_uid IS NOT NULL AND webcast_uid <> '' AND webcast_uid <> '111111' LIMIT 1")
        .get(sid);
      if (!q && stored.length && (!storedHasAnchor || !hasWid)) {
        /*
         * 老快照没有 to_user_sec_uid（列是后加的），弹窗按它认人 ——
         * 用老快照会漏掉「改名/匿名导致 to_nickname 对不上」的收礼人
         * （实测 358 场：榜单 133 人、弹窗 128 人）。这种情况改用实时聚合。
         */
        const liveSql = `SELECT id, nickname, avatar as avatar_url, user_sec_uid, webcast_uid, user_display_id,
                gift_name, to_nickname, to_user_sec_uid, to_user_display_id,
                diamond_count, repeat_count, total_diamonds,
                combo_count, repeat_end, group_count, create_time
         FROM gifts WHERE session_id = ? ORDER BY id`;
        const rawLive = dbInstance.prepare(liveSql).all(sid);
        list = aggregateGiftDetails(ctx.comboDedupGifts(rawLive));
      } else {
        list = normalizeStoredDetails(stored);
      }
    } else {
      const sql =
        `SELECT id, nickname, avatar as avatar_url, user_sec_uid, webcast_uid, user_display_id,
                gift_name, to_nickname, to_user_sec_uid, to_user_display_id,
                diamond_count, repeat_count, total_diamonds,
                combo_count, repeat_end, group_count, create_time
         FROM gifts WHERE session_id = ?` + (q ? ` AND ${giftWhere}` : '') + ' ORDER BY id';
      const raw = dbInstance.prepare(sql).all(...(q ? [sid, like, like, like] : [sid]));
      list = aggregateGiftDetails(ctx.comboDedupGifts(raw));
    }

    /*
     * 补齐收礼主播 secUid：老礼物行（手动补录/早期采集）只有 to_nickname、没有 to_user_sec_uid。
     * 主播榜是按 secUid 聚合的（会把"同名变体"归并），弹窗若只认 secUid 就会漏人
     * （实测 358 场：榜单 133 人、弹窗 128 人）。这里用本场"名字 → secUid"的映射回填，
     * 名字比较前先做归一化（去 emoji/空格/标点），避免「萱萱」和「萱萱🍋…林语巷」对不上。
     */
    const norm = (s) => String(s || '').replace(/[\s\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').trim();
    if (list.some((r) => !r.to_user_sec_uid)) {
      const pairs = dbInstance
        .prepare("SELECT DISTINCT to_nickname, to_user_sec_uid FROM gifts WHERE session_id = ? AND IFNULL(to_user_sec_uid,'') <> ''")
        .all(sid);
      const byExact = new Map();
      const byCore = new Map();
      for (const p of pairs) {
        byExact.set(p.to_nickname, p.to_user_sec_uid);
        const core = norm(p.to_nickname);
        if (core && !byCore.has(core)) byCore.set(core, p.to_user_sec_uid);
      }
      for (const r of list) {
        if (r.to_user_sec_uid) continue;
        const hit = byExact.get(r.to_nickname) || byCore.get(norm(r.to_nickname));
        if (hit) r.to_user_sec_uid = hit;
      }
    }
    enrichGiftDetails(dbInstance, sid, list, { giftIconOf, getAvatarBySecUid });
    list.sort((a, b) => (b.total_diamonds || 0) - (a.total_diamonds || 0));

    return sendJSON(res, { giftDetails: list, total: list.length });
  }

  return false;
};
