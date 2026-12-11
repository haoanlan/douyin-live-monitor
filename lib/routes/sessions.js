const { isAnonymousName, isPlaceholderAvatar } = require('../user-display');
const path = require('path');
const { liveAggregates, liveAggregatesBatch } = require('../live-aggregates');
// 身份键唯一实现（secUid → webcastUid → 昵称）：合并页/人数去重必须与榜单同口径
const { sessionUserKey } = require('../gift-utils.js');
const fs = require('fs');
const { intParam } = require('../http-params');
const { bustOverview } = require('../cache-bust');

/**
 * 调 thanks-rank.js 渲染榜单（分页图片），并把产物改名成带哈希的 prefix。
 *
 * 抽成函数是给"下载打包(zip)"用的：原来每个 rank-image 路由里都内联了一份
 * 渲染 + 改名 + 数页数的逻辑，zip 版本需要**同一份产物**，不能再抄一遍。
 *
 * @returns {Promise<{pagePath:(n:number)=>string, totalPages:number, reportsDir:string}>}
 */
async function renderRankPages({ DATA_DIR, ids, theme, to, avatar, prefix, label }) {
  const reportsDir = path.join(DATA_DIR, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const pagePath = (n) => path.join(reportsDir, `${prefix}${n}.jpg`);
  const scriptPath = path.join(DATA_DIR, 'thanks-rank.js');

  /*
   * 缓存失效：模板脚本 `thanks-rank.js` 改过之后，之前渲染的图必须作废。
   * 之前只判断"第 1 页存在就复用"，于是改了排版/标题后用户下载到的还是旧图
   * （用户反馈："把已经下载的榜单清理掉不然还是那样"）。
   */
  let scriptMtime = 0;
  try {
    scriptMtime = fs.statSync(scriptPath).mtimeMs;
  } catch (e) { /* 脚本不存在时按不失效处理 */ }
  const clearOldPages = () => {
    for (let n = 1; n <= 50; n++) {
      const p = pagePath(n);
      if (!fs.existsSync(p)) continue;
      try { fs.unlinkSync(p); } catch (e) { /* ignore */ }
    }
  };
  if (scriptMtime && fs.existsSync(pagePath(1))) {
    let pageMtime = 0;
    try { pageMtime = fs.statSync(pagePath(1)).mtimeMs; } catch (e) {}
    if (pageMtime && pageMtime < scriptMtime) {
      console.log(`[rank-image] ${label}模板已更新，作废旧图重新渲染`);
      clearOldPages();
    }
  }

  if (!fs.existsSync(pagePath(1))) {
    const { execFile } = require('child_process');
    const args = [scriptPath, ...ids.map(String), '--to', to, `--theme=${theme}`];
    if (avatar) args.push('--avatar', avatar);
    console.log(`[rank-image] ${label}渲染中：${ids.join(',')} · 模板 ${theme} · ${to}`);
    await new Promise((resolve) => {
      execFile(
        process.execPath,
        args,
        { timeout: 180000, maxBuffer: 16 * 1024 * 1024, cwd: DATA_DIR },
        (err, _stdout, stderr) => {
          if (err) {
            console.error(`[rank-image] ${label}渲染失败:`, err.message);
            if (stderr) console.error(String(stderr).slice(-600));
          }
          resolve();
        }
      );
    });
    /*
     * 脚本按 `thanks_rank_<ids 用 - 连起来>_<theme>_pN.jpg` 自己命名，
     * 它不认识"收礼人哈希"，所以渲染完要改名成本路由使用的带哈希名，否则永远找不到。
     */
    const scriptPrefix = path.join(reportsDir, `thanks_rank_${ids.join('-')}_${theme}_p`);
    for (let n = 1; n <= 50; n++) {
      const src = `${scriptPrefix}${n}.jpg`;
      if (!fs.existsSync(src)) break;
      try {
        fs.renameSync(src, pagePath(n));
      } catch (e) {
        console.error(`[rank-image] ${label}产物改名失败:`, e.message);
      }
    }
  }

  let totalPages = 0;
  for (let n = 1; n <= 50; n++) {
    if (fs.existsSync(pagePath(n))) totalPages = n;
    else break;
  }
  return { pagePath, totalPages, reportsDir };
}

module.exports = async function(pathname, query, req, res, ctx) {
  const { dbInstance, sendJSON, sendError, bodyParse, comboDedupGifts, DATA_DIR, reportImg, getAvatarBySecUid } = ctx;

  // --- 流主播列表 ---
  if (pathname === '/api/streamers') {
    const rows = dbInstance.prepare(`
      SELECT s.*, 
        (SELECT COUNT(*) FROM sessions WHERE streamer_id = s.id) as session_count,
        (SELECT COUNT(*) FROM danmaku d JOIN sessions se ON d.session_id=se.id WHERE se.streamer_id = s.id) as total_danmaku
      FROM streamers s ORDER BY s.name
    `).all();
    return sendJSON(res, rows);
  }

  // --- 场次列表 ---
  if (pathname === '/api/sessions') {
    const streamerId = query.streamer_id;
    let sql = `SELECT s.*, st.name as streamer_name, st.avatar as streamer_avatar
      FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id`;
    const params = [];
    if (streamerId) { sql += ' WHERE s.streamer_id = ?'; params.push(streamerId); }
    sql += ' ORDER BY s.start_time DESC';
    if (query.limit) {
      const lim = intParam(query.limit, { def: 0, min: 1, max: 5000 });
      if (lim.invalid) return sendError(res, 'limit 必须是正整数', 400);
      sql += ' LIMIT ?';
      params.push(lim.value);
    }
    const rows = dbInstance.prepare(sql).all(...params);
    // 对直播中（end_time IS NULL）的场次，用**唯一的实时聚合**重算。
    // 与场次详情、合并页共用 liveAggregates()；原来这里只在"有礼物"时才算，
    // 纯弹幕场次的弹幕数不刷新、用户数恒为 0。
    /*
     * 直播中的场次一次批量补，别一个个来：
     * 逐个调是 4×N 次查询（gifts 全量 / 弹幕计数 / 用户数），批量后固定 2 次。
     */
    const liveIdsA = rows.filter((r) => r.end_time == null).map((r) => r.id);
    if (liveIdsA.length) {
      try {
        const aggMapA = liveAggregatesBatch(dbInstance, comboDedupGifts, liveIdsA);
        for (const row of rows) {
          if (row.end_time != null) continue;
          const a = aggMapA.get(Number(row.id));
          if (!a) continue;
          row.agg_gifts = a.gifts;
          row.agg_diamonds = a.diamonds;
          row.agg_danmaku = a.danmaku;
          row.user_count = a.users;
        }
      } catch (e) { /* 实时聚合失败不影响列表 */ }
    }
    return sendJSON(res, rows);
  }

  /*
   * --- 数据合并查看页：分页场次列表 ---
   * GET /api/combined/sessions?page=1&size=20&streamers=1,2&from=2026-11-01&to=2026-12-01
   *
   * 为什么单独做一个接口：
   *   合并页原来对每个主播各发一次 /api/hosts/:id/sessions —— 17 个主播就是 17 个并发请求，
   *   一次拿回全部 467 场，前端再 v-for 全量渲染（每行 8 个组件 ≈ 四五千个实例），
   *   首屏慢、切走页面也迟钝。这里按页返回，聚合值直接读 sessions 表的 agg_* 预聚合列，
   *   29 万条礼物明细不参与查询。
   *
   * 返回 { total, page, size, items: [...] }，items 按开始时间倒序。
   */
  if (pathname === '/api/combined/sessions') {
    const page = intParam(query.page, { def: 1, min: 1, max: 100000 });
    const size = intParam(query.size, { def: 20, min: 1, max: 100 });
    if (page.invalid || size.invalid) return sendError(res, 'page/size 必须是正整数', 400);

    const hostIds = String(query.streamers || '')
      .split(',')
      .map((x) => parseInt(x, 10))
      .filter((x) => Number.isFinite(x));

    const where = [];
    const params = [];
    if (hostIds.length) {
      where.push(`s.streamer_id IN (${hostIds.map(() => '?').join(',')})`);
      params.push(...hostIds);
    }
    /* start_time 是 ISO 字符串，日期范围用前缀比较即可；
       to 补到当天 23:59:59，否则「今天」这一天整段都会被漏掉。 */
    if (query.from) {
      where.push('s.start_time >= ?');
      params.push(String(query.from));
    }
    if (query.to) {
      where.push('s.start_time <= ?');
      params.push(`${String(query.to)} 23:59:59`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = dbInstance
      .prepare(`SELECT COUNT(*) AS c FROM sessions s ${whereSql}`)
      .get(...params).c;

    const rows = dbInstance
      .prepare(
        `SELECT s.id, s.streamer_id, s.start_time, s.end_time, s.duration_seconds,
                s.agg_diamonds, s.agg_gifts, s.agg_danmaku, s.archived,
                st.name AS streamer_name, st.avatar AS streamer_avatar
           FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id
           ${whereSql}
          ORDER BY s.start_time DESC
          LIMIT ? OFFSET ?`
      )
      .all(...params, size.value, (page.value - 1) * size.value);

    /* 直播中的场次（end_time IS NULL）agg_* 还没落库，用实时聚合补 —— 与 /api/sessions 同口径 */
    const liveIdsB = rows.filter((r) => r.end_time == null).map((r) => r.id);
    if (liveIdsB.length) {
      try {
        const aggMapB = liveAggregatesBatch(dbInstance, comboDedupGifts, liveIdsB);
        for (const r of rows) {
          if (r.end_time != null) continue;
          const a = aggMapB.get(Number(r.id));
          if (!a) continue;
          r.agg_gifts = a.gifts;
          r.agg_diamonds = a.diamonds;
          r.agg_danmaku = a.danmaku;
        }
      } catch (e) { /* 实时聚合失败不影响列表 */ }
    }

    return sendJSON(res, { total, page: page.value, size: size.value, items: rows });
  }

  // --- 场次详情 ---
  if (/^\/api\/sessions\/\d+$/.test(pathname)) {
    const sid = parseInt(pathname.split('/')[3]);
    const session = dbInstance.prepare(`
      SELECT s.*, st.name as streamer_name, st.avatar as streamer_avatar
      FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id WHERE s.id = ?
    `).get(sid);
    if (!session) return sendError(res, '场次不存在', 404);
    return sendJSON(res, session);
  }

  // --- 场次礼物 ---
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/gifts')) {
    const sid = parseInt(pathname.split('/')[3]);
    // 与弹幕端点同一套收口：上限 2000、下限 1（LIMIT -1 在 SQLite 里等于不限行数）
    const pg = intParam(query.page, { def: 1, min: 1, max: 100000 });
    const lim = intParam(query.limit, { def: 50, min: 1, max: 2000 });
    if (pg.invalid || lim.invalid) return sendError(res, 'page / limit 必须是正整数', 400);
    const page = pg.value;
    const limit = lim.value;
    const offset = (page - 1) * limit;
    const rows = dbInstance.prepare(`
      SELECT * FROM gifts WHERE session_id = ? ORDER BY create_time DESC LIMIT ? OFFSET ?
    `).all(sid, limit, offset);
    const total = dbInstance.prepare('SELECT COUNT(*) as c FROM gifts WHERE session_id = ?').get(sid).c;
    return sendJSON(res, { data: rows, total, page, limit });
  }

  // --- 场次弹幕 ---
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/danmaku')) {
    const sid = parseInt(pathname.split('/')[3]);
    /*
     * limit 上限收口（原来是 5 万，实测场次 153 拉 5 万条要 19 秒 / 22MB，
     * 主线程还要同步 map + 排序 5 万条，直接卡死页面）。
     * 现在单次最多 2000 条，前端"最新动态"也按 2000 展示；
     * 要看更早的内容走 q 关键字由**服务端**检索，不再靠前端拉全量。
     */
    const MAX_LIMIT = 2000;
    /*
     * 上下限都要夹：原来只有 Math.min(parseInt(limit)||50, 2000)，
     * `?limit=-1` 会算出 -1，而 SQLite 里 **LIMIT 为负 = 不限行数** ——
     * 实测一次性拉回整场 464,568 行，正好绕过 2000 的上限。
     * 解析不出来（?limit=abc）时回 400，不要把 NaN 绑进 SQL（会抛 datatype mismatch → 500）。
     */
    const lim = intParam(query.limit, { def: 50, min: 1, max: MAX_LIMIT });
    const pg = intParam(query.page, { def: 1, min: 1, max: 100000 });
    if (lim.invalid || pg.invalid) return sendError(res, 'page / limit 必须是正整数', 400);    const limit = lim.value;
    const page = pg.value;
    const offset = (page - 1) * limit;
    const user = query.user;
    // q：同时匹配弹幕内容和昵称，供"在所有弹幕里搜"用
    const q = String(query.q || '').trim();
    let sql = 'SELECT * FROM danmaku WHERE session_id = ?';
    const params = [sid];
    if (user) { sql += ' AND nickname LIKE ?'; params.push(`%${user}%`); }
    if (q) { sql += ' AND (content LIKE ? OR nickname LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
    sql += ' ORDER BY create_time DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);
    const rows = dbInstance.prepare(sql).all(...params);
    const where = ['session_id = ?'];
    const countParams = [sid];
    if (user) { where.push('nickname LIKE ?'); countParams.push(`%${user}%`); }
    if (q) { where.push('(content LIKE ? OR nickname LIKE ?)'); countParams.push(`%${q}%`, `%${q}%`); }
    const total = dbInstance
      .prepare(`SELECT COUNT(*) as c FROM danmaku WHERE ${where.join(' AND ')}`)
      .get(...countParams).c;
    return sendJSON(res, { data: rows, total, page, limit, maxLimit: MAX_LIMIT });
  }

  // --- 场次在线人数 ---
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/online')) {
    const sid = parseInt(pathname.split('/')[3]);
    const rows = dbInstance.prepare(`
      SELECT count, recorded_at FROM online_records WHERE session_id = ? ORDER BY recorded_at
    `).all(sid);
    return sendJSON(res, rows);
  }

  // --- 主播列表 ---
  if (pathname === '/api/hosts') {
    const rows = dbInstance.prepare(`
      SELECT s.*,
        (SELECT COUNT(*) FROM sessions WHERE streamer_id = s.id) as session_count,
        (SELECT end_time FROM sessions WHERE streamer_id = s.id ORDER BY start_time DESC LIMIT 1) as last_end_time,
        (SELECT archived FROM sessions WHERE streamer_id = s.id ORDER BY start_time DESC LIMIT 1) as last_archived
      FROM streamers s ORDER BY s.name
    `).all();
    return sendJSON(res, rows.map(r => ({
      sec_uid: String(r.id),
      nickname: r.name,
      avatar_url: r.avatar,
      session_count: r.session_count,
      is_live: r.last_end_time === null && r.last_archived === 0
    })));
  }

  /*
   * --- 单房间/主播的**跨场次**趋势 ---
   *
   * 为什么重做：原来的 /api/trends 只有「时间范围」一个维度，SQL 形如
   * `WHERE create_time >= ...`，把**所有房间**的礼物/弹幕按日期加总 ——
   * 那是"全站总和的日曲线"，对单个直播间的经营判断没有任何意义
   * （几个房间基线差几十倍，加总后的波动只反映"今天开了几场"）。
   *
   * 现在按**直播间的每一场**给出数据点：同一房间自己和自己比，
   * 才看得出"这次比上次好还是差"。同一主播一天多场也能分开（按日聚合会把它们压成一个点）。
   *
   * 数据源用 sessions 上的预聚合列（agg_* / stats_* / online_peak）：
   * 已核对过与 gifts/danmaku 明细完全一致，且不必扫 27 万行。
   *
   * 参数：
   *   hosts  = 逗号分隔的主播 id（1~4 个）。多选即"多房间对比"，各自作为一条独立序列。
   *   range  = 7d / 30d / 90d / all（默认 30d）
   */
  if (pathname === '/api/hosts/trends') {
    const validRanges = ['7d', '30d', '90d', 'all'];
    const range = validRanges.includes(query.range) ? query.range : '30d';
    const hostIds = String(query.hosts || '')
      .split(',')
      .map((x) => parseInt(x))
      .filter((x) => Number.isFinite(x))
      .slice(0, 4);
    if (!hostIds.length) return sendJSON(res, { series: [], range });

    const now = Date.now();
    const spanMs = range === '7d' ? 7 * 864e5 : range === '30d' ? 30 * 864e5 : range === '90d' ? 90 * 864e5 : null;
    const since = spanMs ? now - spanMs : null;
    // 上一周期（等长，仅在有确定范围时才有意义）
    const prevSince = spanMs ? now - spanMs * 2 : null;

    /** 把一行 session 归一化成趋势点（派生指标也算好，前端不再重复算） */
    function toPoint(r) {
      const hours = (r.duration_seconds || 0) / 3600;
      const peak = r.online_peak || 0;
      const diamonds = r.agg_diamonds || 0;
      return {
        sessionId: r.id,
        // 开播时间：X 轴与"一天多场"的区分都靠它
        startAt: r.start_time,
        ended: r.end_time != null,
        durationMinutes: Math.round((r.duration_seconds || 0) / 60),
        // 原始量
        peakOnline: peak,
        diamonds,
        danmaku: r.agg_danmaku || 0,
        gifts: r.agg_gifts || 0,
        users: r.agg_users || 0,
        likes: r.stats_like || 0,
        members: r.stats_member || 0,
        // 派生量：跨场次/跨房间比"效率"时比原始量更有意义
        diamondsPerHour: hours > 0 ? Math.round(diamonds / hours) : 0,
        danmakuPerThousand: peak > 0 ? Math.round(((r.agg_danmaku || 0) / peak) * 1000) : 0,
        // 数据质量：这一场的预聚合是否可信（用来在图上标记，而不是假装是 0）
        hasData: Boolean(r.duration_seconds) && (diamonds > 0 || (r.agg_danmaku || 0) > 0)
      };
    }

    const sum = (arr, key) => arr.reduce((s, x) => s + (x[key] || 0), 0);

    const series = [];
    for (const hostId of hostIds) {
      const st = dbInstance.prepare('SELECT * FROM streamers WHERE id = ?').get(hostId);
      if (!st) continue;

      const all = dbInstance
        .prepare(
          `SELECT * FROM sessions WHERE streamer_id = ?
           ORDER BY start_time ASC`
        )
        .all(hostId);

      const inRange = (r) => {
        if (!since) return true;
        const t = r.start_time ? new Date(String(r.start_time).replace(' ', 'T')).getTime() : 0;
        return t >= since;
      };
      const raw = all.filter(inRange);
      // 场次太多时取最近 N 场，避免图上挤成一团
      const MAX_POINTS = 120;
      const points = (raw.length > MAX_POINTS ? raw.slice(raw.length - MAX_POINTS) : raw).map(toPoint);

      const inPrev = prevSince
        ? all.filter((r) => {
            const t = r.start_time ? new Date(String(r.start_time).replace(' ', 'T')).getTime() : 0;
            return t >= prevSince && t < since;
          })
        : [];

      // 汇总（"平均每场"比总和更适合跨房间对比：场次多的不该因为播得多就赢）
      const usable = points.filter((p) => p.hasData);
      const n = usable.length || 1;
      const summary = {
        sessions: points.length,
        sessionsWithData: usable.length,
        avgPeakOnline: Math.round(sum(usable, 'peakOnline') / n),
        maxPeakOnline: usable.reduce((m, p) => Math.max(m, p.peakOnline), 0),
        avgDiamonds: Math.round(sum(usable, 'diamonds') / n),
        totalDiamonds: sum(usable, 'diamonds'),
        avgDanmaku: Math.round(sum(usable, 'danmaku') / n),
        totalDanmaku: sum(usable, 'danmaku'),
        avgDurationMinutes: Math.round(sum(usable, 'durationMinutes') / n),
        avgDiamondsPerHour: Math.round(sum(usable, 'diamondsPerHour') / n),
        avgUsers: Math.round(sum(usable, 'users') / n)
      };

      /*
       * Top10 用户钻石集中度（%）：判断"靠大哥还是靠人多"。
       * 这条指标从 points 里推不出来（points 只有每场的 users 人数，没有按用户的钻石），
       * 所以在这里做一次跨场次的按用户聚合：
       *   分母 = 周期内所有场次的钻石总和；分子 = 前 10 名用户的钻石之和。
       * 只在会话数>0 且总额>0 时给值，否则 null（前端显示"—"，不显示 0%）。
       */
      let top10Share = null;
      try {
        const sidsForShare = usable.map((p) => p.sessionId).filter(Boolean);
        if (sidsForShare.length) {
          const phShare = sidsForShare.map(() => '?').join(',');
          const top10 = dbInstance
            .prepare(
              `SELECT SUM(total_diamonds) AS d FROM (
                 SELECT COALESCE(NULLIF(user_sec_uid, ''), NULLIF(webcast_uid, ''), nickname) AS k,
                        SUM(total_diamonds) AS total_diamonds
                   FROM session_user_gift_totals
                  WHERE session_id IN (${phShare})
                  GROUP BY k
                  ORDER BY total_diamonds DESC
                  LIMIT 10)`
            )
            .get(...sidsForShare);
          const allSum = dbInstance
            .prepare(`SELECT SUM(total_diamonds) AS t FROM session_user_gift_totals WHERE session_id IN (${phShare})`)
            .get(...sidsForShare);
          const total = (allSum && allSum.t) || 0;
          if (total > 0) top10Share = Math.round((((top10 && top10.d) || 0) / total) * 1000) / 10;
        }
      } catch (e) {
        console.error('[trends] 计算 top10Share 失败:', e.message);
      }
      summary.top10Share = top10Share;

      // 与上一周期对比（仅同长度周期），用于"是涨还是跌"
      let prevSummary = null;
      if (prevSince) {
        const pp = inPrev.map(toPoint).filter((p) => p.hasData);
        if (pp.length) {
          const pn = pp.length;
          prevSummary = {
            sessions: inPrev.length,
            avgPeakOnline: Math.round(sum(pp, 'peakOnline') / pn),
            avgDiamonds: Math.round(sum(pp, 'diamonds') / pn),
            avgDanmaku: Math.round(sum(pp, 'danmaku') / pn),
            avgDurationMinutes: Math.round(sum(pp, 'durationMinutes') / pn)
          };
        }
      }

      series.push({
        hostId: st.id,
        roomId: st.room_id,
        name: st.name,
        avatar: st.avatar,
        points,
        summary,
        prevSummary
      });
    }

    return sendJSON(res, { range, series });
  }

  // --- 主播场次列表（用预聚合数据） ---
  if (pathname.startsWith('/api/hosts/') && pathname.endsWith('/sessions')) {
    const hostId = pathname.split('/')[3];
    const streamer = dbInstance.prepare('SELECT id FROM streamers WHERE room_id = ? OR id = ?').get(hostId, parseInt(hostId));
    if (!streamer) return sendJSON(res, []);
    const rows = dbInstance.prepare(
      'SELECT s.*, st.avatar as streamer_avatar, st.name as streamer_name FROM sessions s LEFT JOIN streamers st ON s.streamer_id = st.id WHERE s.streamer_id = ? ORDER BY s.start_time DESC'
    ).all(streamer.id);
    // 对直播中（end_time IS NULL）的场次，实时计算 agg 字段
    for (const r of rows) {
      if (r.end_time == null) {
        try {
          const rawGifts = dbInstance.prepare('SELECT * FROM gifts WHERE session_id = ? ORDER BY id').all(r.id);
          if (rawGifts.length > 0) {
            const deduped = comboDedupGifts(rawGifts);
            r.agg_gifts = deduped.reduce((s, g) => s + (g.repeat_count || 1), 0);
            r.agg_diamonds = deduped.reduce((s, g) => s + (g.total_diamonds || 0), 0);
            const dmRow = dbInstance.prepare('SELECT COUNT(*) as cnt FROM danmaku WHERE session_id = ?').get(r.id);
            r.agg_danmaku = dmRow.cnt;
            /* 用户数按 sec_uid 去重；没有 sec_uid 的匿名用户不计入。
             * 返回给前端的字段名是 user_count（不是 agg_users）。 */
            r.agg_users = dbInstance.prepare("SELECT COUNT(DISTINCT CASE WHEN user_sec_uid IS NOT NULL AND user_sec_uid <> '' AND user_sec_uid <> '111111' THEN 's:' || user_sec_uid WHEN webcast_uid IS NOT NULL AND webcast_uid <> '' AND webcast_uid <> '111111' THEN 'w:' || webcast_uid END) AS c FROM gifts WHERE session_id = ?").get(r.id).c || 0;
          }
        } catch (e) { /* ignore */ }
      }
    }
    return sendJSON(res, rows.map(r => ({
      id: r.id,
      title: `场次 #${r.id}`,
      streamer_avatar: r.streamer_avatar || '',
      streamer_name: r.streamer_name || '',
      is_live: r.end_time === null && r.archived === 0,
      started_at: r.start_time,
      ended_at: r.end_time,
      duration_min: r.duration_seconds ? Math.round(r.duration_seconds / 60) : null,
      gift_count: r.agg_gifts || 0,
      total_diamonds: r.agg_diamonds || 0,
      danmaku_count: r.agg_danmaku || 0,
      user_count: r.agg_users || 0,
      stats_like: r.stats_like || 0
    })));
  }

  // --- 主播礼物详情（用已去重的dedupedGifts） ---
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/anchor-gifts')) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const sid = parseInt(pathname.split('/')[3]);
    const anchor = url.searchParams.get('anchor');
    if (!anchor) return sendError(res, '缺少 anchor 参数', 400);
    // 读取该场次的礼物，去重后按用户聚合
    /*
     * SQL 单独拿出来：内联字符串在这段代码历史编辑里被写坏过一次，
     * 表现是运行时 prepare 收到非字符串（TypeError: Expected first argument to be a string），
     * 而源码肉眼看是正常的。拆成变量 + 类型断言，坏了一眼能看出来。
     */
    /*
     * 下载榜单必须和主播榜/弹窗用同一套归属（lib/anchor-gifters.js）：
     * 先按共享聚合找到这个主播的 secUid，再用「secUid 命中 OR 名字 LIKE」取行。
     * 只按名字 LIKE 会漏掉改名/带后缀（"清子🍟"）的记录。
     */
    const { computeAnchorGifters } = require('../anchor-gifters');
    const allAnchors = computeAnchorGifters(dbInstance, sid);
    const matchedAnchor =
      allAnchors.find((a) => a.anchor_sec_uid && a.anchor_sec_uid === anchor) ||
      allAnchors.find((a) => (a.anchor_name || '').trim() === String(anchor).trim()) ||
      null;
    const anchorSec = matchedAnchor ? matchedAnchor.anchor_sec_uid : '';
    const anchorGiftSql =
      'SELECT id, nickname, avatar as avatar_url, user_sec_uid, user_display_id, gift_name, ' +
      'to_user_sec_uid, to_user_display_id, to_nickname, repeat_count, total_diamonds, ' +
      'combo_count, repeat_end, group_count FROM gifts WHERE session_id = ? ' +
      (anchorSec
        ? "AND (to_user_sec_uid = ? OR to_nickname LIKE '%' || ? || '%') "
        : "AND to_nickname LIKE '%' || ? || '%' ") +
      'ORDER BY id';
    if (typeof anchorGiftSql !== 'string') throw new Error('anchorGiftSql 不是字符串');
    const rawGifts = anchorSec
      ? dbInstance.prepare(anchorGiftSql).all(sid, anchorSec, anchor)
      : dbInstance.prepare(anchorGiftSql).all(sid, anchor);
    const dedupedAnchorGifts = comboDedupGifts(rawGifts);
    /*
     * 按身份（user_sec_uid）聚合；没有 sec_uid 的才退化成"按昵称"。
     * 关键：同一个人可能既有真名记录、又有「神秘人」记录，
     * 所以这里先把这个人所有的 (昵称, 头像) 收起来，
     * 最后用 pickDisplayUser 统一决定显示哪一对 —— 绝不能拿匿名头像配真名。
     */
    const userMap = new Map();
    for (const g of dedupedAnchorGifts) {
      const uid = g.user_sec_uid || '';
      const name = g.nickname || '';
      const key = uid || ('n:' + name);
      if (!key) continue;
      const avatar = g.avatar_url || g.avatar || '';
      if (!userMap.has(key)) {
        userMap.set(key, {
          nickname: name,
          avatar_url: avatar || null,
          user_sec_uid: uid,
          total_diamonds: 0,
          gift_count: 0,
          _rows: []
        });
      }
      const e = userMap.get(key);
      e._rows.push({ nickname: name, avatar_url: avatar });
      e.total_diamonds += g.total_diamonds || 0;
      e.gift_count += g.repeat_count || 1;
    }

    // 昵称和头像必须来自同一条记录（真名优先；真名那条没头像就留空，不拿匿名的凑）
    const { pickDisplayUser } = require('../user-display');
    const { getAvatarBySecUid } = require('../avatar-utils');
    for (const e of userMap.values()) {
      const d = pickDisplayUser(e._rows);
      if (d.nickname) e.nickname = d.nickname;
      e.avatar_url = d.avatar_url || null;
      // 还是没有头像时，去本场弹幕/进场记录里找一张（真名优先，其次任意一张）
      if (!e.avatar_url && e.user_sec_uid) {
        const other = getAvatarBySecUid(dbInstance, sid, e.user_sec_uid, { nickname: e.nickname });
        if (other) e.avatar_url = other;
      }
      delete e._rows;
    }

    const gifts = [...userMap.values()].sort((a, b) => b.total_diamonds - a.total_diamonds).slice(0, 500);
    return sendJSON(res, { anchor, gifts });
  }

  // --- 删除场次 ---
  if (pathname.startsWith('/api/sessions/') && pathname.endsWith('/delete') && req.method === 'POST') {
    /*
     * 删除场次不可逆，按 action 校验（2026-11-09 补）。
     *
     * 原来这里**没有任何鉴权**，而前端删除按钮是 isAdmin 才显示 —— 两端口径不一致，
     * 等于只有 UI 在拦：任何登录用户（含访客）直接 POST 就能删掉场次和报告图。
     * 现在统一走 role_actions 的 session.delete（超管恒通过，其它角色按勾选）。
     */
    const authGuard = require('../auth-guard');
    const meDel = authGuard.requireAction(req, res, dbInstance, sendError, 'session.delete');
    if (!meDel) return true;
    const sid = parseInt(pathname.split('/')[3]);
    const session = dbInstance.prepare('SELECT id FROM sessions WHERE id = ?').get(sid);
    if (!session) return sendError(res, '场次不存在', 404);
    // CASCADE 会自动删除 gifts/danmaku/members/online_records
    dbInstance.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
    // 场次没了 → 总览/合并报表的数字都变了，清掉 5 分钟的 overview 缓存
    bustOverview();
    // 同时删除报告图片
    const reportPath = path.join(DATA_DIR, 'reports', `report_${sid}.jpg`);
    if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);
    return sendJSON(res, { ok: true, message: `场次 ${sid} 已删除` });
  }

  // --- 榜单模板清单（给前端下拉用；清单以脚本为唯一来源，不在这里硬编码） ---
  if (pathname === '/api/rank-image/themes') {
    /*
     * 不在菜单里出现的模板（用户 2026-10-16 看过全部 key 后指定去掉这 6 个）。
     * 只是**从清单里过滤**，脚本一个字没改 —— 老链接用这些模板仍能正常渲染，
     * 想恢复只需把这个集合改小/清空。
     */
    const HIDDEN_THEMES = new Set([
      'energy',
      'cute-journal',
      'cute-candy',
      'cute-story',
      'cute-chibi',
      'monolith'
    ]);
    let names = [];
    try {
      const src = fs.readFileSync(path.join(DATA_DIR, 'thanks-rank.js'), 'utf8');
      const m = src.match(/MAG_THEME_NAMES\s*=\s*\[([^\]]+)\]/);
      if (m) {
        names = m[1]
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
      }
    } catch (e) {
      console.error('[rank-image] 读取模板清单失败:', e.message);
    }
    const def = (() => {
      try {
        const src = fs.readFileSync(path.join(DATA_DIR, 'thanks-rank.js'), 'utf8');
        const m = src.match(/DEFAULT_THEME\s*=\s*'([^']+)'/);
        return m ? m[1] : 'depth-glass';
      } catch {
        return 'depth-glass';
      }
    })();
    const themes = ['classic', ...names].filter((t) => !HIDDEN_THEMES.has(t));
    return sendJSON(res, { ok: true, default: def, themes, hidden: [...HIDDEN_THEMES] });
  }

  // --- 榜单图片（主播排名弹窗的"下载榜单图片"，可选模板） ---
  //
  // 与上面 /report 的区别：那张是固定版式的"场次报告"，这张按模板渲染送礼榜
  // （园区充电榜），模板由前端下拉选择。
  //
  // 实现方式：thanks-rank.js 是**自带 argv 解析的 CLI**，所以在子进程里跑它
  // （不是 require —— 它在模块顶层就解析 process.argv 并可能 process.exit）。
  // 一次渲染会输出全部页（每页 10 人，实测 36 人 → p1 + p2），
  // 这里返回请求的那一页，并用 X-Total-Pages 告诉前端共有几页。
  /*
   * 只认「单个数字 id」：/api/sessions/<数字>/rank-image。
   * 原来用 startsWith+endsWith，会把合并版的 /api/sessions/combined/rank-image
   * 也吃进来（parseInt('combined') = NaN → 400「无效的场次 ID」）。
   */
  /*
   * --- 榜单图片打包下载（单个场次）---
   *
   * /api/sessions/<id>/rank-image.zip?theme=&to=&avatar=
   *
   * 为什么需要：榜单分页（每页 10 人），原来前端逐页触发下载，
   * **手机浏览器只允许第一次下载**（iOS Safari / Android Chrome 都会拦），
   * 于是"只能下一张 / 下不全"。打成 zip 后只有一个文件，手机也能存。
   */
  const rankZipMatch = pathname.match(/^\/api\/sessions\/(\d+)\/rank-image\.zip$/);
  if (rankZipMatch) {
    const sid = Number(rankZipMatch[1]);
    if (!sid) return sendError(res, '无效的场次 ID', 400);
    const theme = String(query.theme || 'depth-glass').replace(/[^a-zA-Z0-9-]/g, '') || 'depth-glass';
    const row = dbInstance
      .prepare('SELECT st.name AS streamer FROM sessions s LEFT JOIN streamers st ON st.id = s.streamer_id WHERE s.id = ?')
      .get(sid);
    if (!row) return sendError(res, '场次不存在', 404);
    const to = String(query.to || row.streamer || '').slice(0, 60);
    if (!to) return sendError(res, '缺少收礼人（主播名），无法生成榜单', 400);
    const avatar = String(query.avatar || '').slice(0, 500);
    const toTag = require('crypto').createHash('sha1').update(`${to}|${avatar}`).digest('hex').slice(0, 8);
    const prefix = `thanks_rank_${sid}_${theme}_${toTag}_p`;

    const { pagePath, totalPages } = await renderRankPages({
      DATA_DIR,
      ids: [sid],
      theme,
      to,
      avatar,
      prefix,
      label: ''
    });
    if (!totalPages) return sendError(res, `榜单图片生成失败（场次 ${sid} · 模板 ${theme}）`, 500);

    const { buildZip } = require('../zip-store');
    const entries = [];
    for (let n = 1; n <= totalPages; n++) {
      entries.push({ name: `榜单_${sid}_第${n}页.jpg`, data: fs.readFileSync(pagePath(n)) });
    }
    const zip = buildZip(entries);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zip.length,
      'Content-Disposition': `attachment; filename="rank-${sid}.zip"`,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    res.end(zip);
    return true;
  }

  /*
   * --- 榜单图片打包下载（合并场次）---
   * /api/sessions/combined/rank-image.zip?ids=1,2,3&theme=&to=&avatar=
   */
  if (pathname === '/api/sessions/combined/rank-image.zip') {
    const ids = [...new Set((query.ids || '').split(',').map(Number).filter(Boolean))];
    if (ids.length < 2) return sendError(res, '至少选择2个场次', 400);
    if (ids.length > 20) return sendError(res, '合并感谢榜单最多支持 20 场，请减少选择的场次', 400);
    const theme = String(query.theme || 'depth-glass').replace(/[^a-zA-Z0-9-]/g, '') || 'depth-glass';
    const to = String(query.to || '').slice(0, 60);
    if (!to) return sendError(res, '缺少收礼人（主播名），无法生成榜单', 400);
    const avatar = String(query.avatar || '').slice(0, 500);
    const tag = require('crypto').createHash('sha1').update(`${ids.join(',')}|${to}|${avatar}`).digest('hex').slice(0, 10);
    const prefix = `thanks_rank_c${tag}_${theme}_p`;

    const { pagePath, totalPages } = await renderRankPages({
      DATA_DIR,
      ids,
      theme,
      to,
      avatar,
      prefix,
      label: '合并'
    });
    if (!totalPages) return sendError(res, `感谢榜单生成失败（${ids.length} 场 · 模板 ${theme}）`, 500);

    const { buildZip } = require('../zip-store');
    const entries = [];
    for (let n = 1; n <= totalPages; n++) {
      entries.push({ name: `合并榜_第${n}页.jpg`, data: fs.readFileSync(pagePath(n)) });
    }
    const zip = buildZip(entries);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': zip.length,
      'Content-Disposition': `attachment; filename="rank-combined-${ids.length}.zip"`,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store'
    });
    res.end(zip);
    return true;
  }

  const rankImageMatch = pathname.match(/^\/api\/sessions\/(\d+)\/rank-image$/);
  if (rankImageMatch) {
    const sid = Number(rankImageMatch[1]);
    if (!sid) return sendError(res, '无效的场次 ID', 400);

    // 模板名只允许字母数字和短横（会被拼进文件名与命令行参数）
    const theme = String(query.theme || 'depth-glass').replace(/[^a-zA-Z0-9-]/g, '') || 'depth-glass';
    const page = Math.max(1, parseInt(query.page) || 1);

    const row = dbInstance
      .prepare('SELECT st.name AS streamer FROM sessions s LEFT JOIN streamers st ON st.id = s.streamer_id WHERE s.id = ?')
      .get(sid);
    if (!row) return sendError(res, '场次不存在', 404);
    /*
     * --to 是"收礼人"（榜单标题里的那个人）。
     * 默认取该场次的主播，但**团播场次里有多个主播**，用户是在弹窗里点某个主播看的榜，
     * 所以前端会把弹窗里那个主播名传进来（query.to）；头像同理（query.avatar）。
     */
    const to = String(query.to || row.streamer || '').slice(0, 60);
    if (!to) return sendError(res, '缺少收礼人（主播名），无法生成榜单', 400);
    const avatar = String(query.avatar || '').slice(0, 500);

    const reportsDir = path.join(DATA_DIR, 'reports');
    if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });

    /*
     * 文件名要带上"收礼人"的短哈希：团播一场里有多个主播，
     * 榜单是**按主播**渲染的（--to 不同，内容完全不同），
     * 只用 sid+theme 命名会让两个主播的榜互相覆盖（后渲染的把前面的冲掉）。
     */
    const toTag = require('crypto').createHash('sha1').update(`${to}|${avatar}`).digest('hex').slice(0, 8);
    const prefix = `thanks_rank_${sid}_${theme}_${toTag}_p`;
    const pagePath = (n) => path.join(reportsDir, `${prefix}${n}.jpg`);
    const scriptPath = path.join(DATA_DIR, 'thanks-rank.js');

    // 还没有该模板的产物 → 现渲染一次
    if (!fs.existsSync(pagePath(1))) {
      const { execFile } = require('child_process');
      const args = [scriptPath, String(sid), '--to', to, `--theme=${theme}`];
      if (avatar) args.push('--avatar', avatar);
      console.log(`[rank-image] 渲染中：场次 ${sid} · 模板 ${theme} · ${to}`);
      await new Promise((resolve) => {
        execFile(
          process.execPath,
          args,
          { timeout: 180000, maxBuffer: 16 * 1024 * 1024, cwd: DATA_DIR },
          (err, _stdout, stderr) => {
            if (err) {
              console.error('[rank-image] 渲染失败:', err.message);
              if (stderr) console.error(String(stderr).slice(-600));
            }
            resolve();
          }
        );
      });
      /*
       * 脚本自己按 `thanks_rank_<sids>_<theme>_p<N>.jpg` 命名（它不认识我们的"收礼人哈希"），
       * 所以渲染完要把产物**改名**成本路由使用的带哈希名，否则永远找不到文件 → 500。
       */
      const scriptPrefix = path.join(reportsDir, `thanks_rank_${sid}_${theme}_p`);
      for (let n = 1; n <= 50; n++) {
        const src = `${scriptPrefix}${n}.jpg`;
        if (!fs.existsSync(src)) break;
        try {
          fs.renameSync(src, pagePath(n));
        } catch (e) {
          console.error('[rank-image] 重命名产物失败:', e.message);
        }
      }
    }

    if (!fs.existsSync(pagePath(page))) {
      return sendError(res, `榜单图片生成失败（场次 ${sid} · 模板 ${theme}）`, 500);
    }

    // 统计一共几页（脚本一次把全部页写出来）
    let totalPages = 0;
    for (let n = 1; n <= 50; n++) {
      if (fs.existsSync(pagePath(n))) totalPages = n;
      else if (n > totalPages) break;
    }

    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Access-Control-Allow-Origin': '*',
      'X-Total-Pages': String(totalPages || 1),
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(pagePath(page)).pipe(res);
    return true;
  }

  // --- 场次报告图片（自动生成） ---
  /*
   * 只认「单个数字 id」：/api/sessions/<数字>/report。
   * 原来用 startsWith+endsWith，会把合并版的 /api/sessions/combined/report 也吃进来
   * （parseInt('combined') = NaN → loadFromDb(NaN) 返回 null → 404「场次数据不存在」）。
   */
  const reportMatch = pathname.match(/^\/api\/sessions\/(\d+)\/report$/);
  if (reportMatch) {
    const sid = Number(reportMatch[1]);
    if (!sid) return sendError(res, '无效的场次 ID', 400);
    const reportsDir = path.join(DATA_DIR, 'reports');
    if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });
    let reportPath = path.join(reportsDir, `report_${sid}.jpg`);
    if (!fs.existsSync(reportPath)) {
      // 自动生成（generateImage 固定输出 report_image.jpg，需重命名）
      try {
        const data = await reportImg.loadFromDb(sid);
        if (!data) return sendError(res, '场次数据不存在', 404);
        const tmpPath = await reportImg.generateImage(data);
        if (tmpPath && fs.existsSync(tmpPath)) {
          fs.copyFileSync(tmpPath, reportPath);
        }
      } catch (e) {
        console.error('报告生成失败:', e.message);
        return sendError(res, '报告生成失败: ' + e.message, 500);
      }
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*' });
    fs.createReadStream(reportPath).pipe(res);
    // 必须返回 true 表示"本请求已处理完毕"。
    // 原来这里是裸 `return;`（返回 undefined），而 web-dashboard.js 的 handleAPI
    // 靠返回值判断路由是否命中 —— undefined 会被当成"没命中"，继续往后走，
    // 最终在响应已经发出之后又追加一个 404 {"error":"API 不存在"}。
    // 表现就是：报告能生成，但「下载报告」永远拿到 404（P0-1）。
    return true;
  }

  // --- 合并场次数据 ---
  if (pathname === '/api/sessions/combined') {
    /*
     * ids 先**去重**：同一个 id 传两次会把该场次的数据算两遍（实测 ids=13,13 时
     * 总钻石正好翻倍）。UI 用 Set 选择不会传重复，但接口要自己兜住。
     */
    const ids = [...new Set((query.ids || '').split(',').map(Number).filter(Boolean))];
    if (ids.length < 2) return sendError(res, '至少选择2个场次', 400);

    const allGifts = [];
    const allDanmakuRanking = [];
    /** 真正参与合并的场次（不存在的 id 会被跳过，回显也只回显这些） */
    const usedIds = [];
    let totalGifts = 0, totalDiamonds = 0, totalDanmaku = 0, totalUsers = 0;
    /** 跨场次去重用的用户键集合（送礼人 + 发言者；sec_uid 优先，没有就退化成昵称） */
    const userKeys = new Set();
    /** 直播中场次已算好的去重结果：下面「主播榜」循环直接复用，不再读第二遍 gifts */
    const liveDeduped = new Map();

    for (const sid of ids) {
      const session = dbInstance.prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
      if (!session) continue;
      usedIds.push(sid);
      const isEnded = session.end_time != null;

      if (isEnded) {
        /*
         * 已结束场次：读**全量按人**表，而不是 Top20/Top30 快照。
         *
         * 这两张表（session_user_gift_totals / session_user_danmaku_totals）是场次结束时
         * 用同一份「连击去重后」的礼物行算出来的，行数 = 该场全部送礼人 / 全部发言者
         * （实测场次 13：1,428 人 / 5,739,359 钻，与 agg_diamonds 一分不差；
         * 而 session_gift_ranking 只有 20 行，仅覆盖该场 56.7% 的钻石）。
         * 用快照合并的话，某场排 20 名之外的送礼人在合并结果里会整条丢失
         * （实测：12 场里送了 11 钻、10 钻的几个人，合并后显示 0）。
         *
         * 老场次可能没有这两张表 → 退回快照，保证不出空榜。
         */
        const fullGifts = dbInstance
          .prepare(
            'SELECT nickname, avatar_url, user_sec_uid, webcast_uid, total_diamonds, gift_count FROM session_user_gift_totals WHERE session_id = ?'
          )
          .all(sid);
        const gifts = fullGifts.length
          ? fullGifts
          : dbInstance
              .prepare(
                'SELECT nickname, avatar_url, user_sec_uid, webcast_uid, total_diamonds, gift_count FROM session_gift_ranking WHERE session_id = ?'
              )
              .all(sid);
        allGifts.push(...gifts);
        // 真实人数：送礼人（secUid 优先，匿名退到场次级 wid，最后才是昵称）
        for (const g of gifts) userKeys.add(sessionUserKey(g));

        const fullDanmaku = dbInstance
          .prepare(
            'SELECT nickname, avatar, user_sec_uid, webcast_uid, msg_count FROM session_user_danmaku_totals WHERE session_id = ?'
          )
          .all(sid);
        const dr = fullDanmaku.length
          ? fullDanmaku
          : dbInstance
              .prepare(
                'SELECT nickname, avatar, user_sec_uid, webcast_uid, msg_count FROM session_danmaku_ranking WHERE session_id = ?'
              )
              .all(sid);
        allDanmakuRanking.push(...dr);
        // 真实人数：发言者
        for (const r of dr) userKeys.add(sessionUserKey(r));
        totalGifts += session.agg_gifts || 0;
        totalDiamonds += session.agg_diamonds || 0;
        totalDanmaku += session.agg_danmaku || 0;
        totalUsers += session.agg_users || 0;
      } else {
        // 直播中：实时算
        const rawGifts = dbInstance.prepare('SELECT * FROM gifts WHERE session_id = ? ORDER BY id').all(sid);
        const deduped = comboDedupGifts(rawGifts);
        const giftUserMap = {};
        for (const g of deduped) {
          const uid = sessionUserKey(g);
          const av = g.avatar_url || g.avatar || null;
          if (!giftUserMap[uid]) giftUserMap[uid] = { nickname: g.nickname, avatar_url: av, user_sec_uid: g.user_sec_uid, webcast_uid: g.webcast_uid || null, total_diamonds: 0, gift_count: 0 };
          if (!giftUserMap[uid].webcast_uid && g.webcast_uid) giftUserMap[uid].webcast_uid = g.webcast_uid;
          if (g.nickname && !isAnonymousName(g.nickname)) { giftUserMap[uid].nickname = g.nickname; if (av) giftUserMap[uid].avatar_url = av; }
          giftUserMap[uid].total_diamonds += g.total_diamonds || 0;
          giftUserMap[uid].gift_count += g.repeat_count || 1;
        }
        allGifts.push(...Object.values(giftUserMap));
        for (const uid of Object.keys(giftUserMap)) userKeys.add(uid);
        /*
         * 弹幕也取全量（原来 LIMIT 30 只留 Top30，和"已结束走全量表"口径不一致）。
         * 分组键用 COALESCE(user_sec_uid, nickname)：只按 user_sec_uid 分组时，
         * 所有没 sec_uid 的匿名用户会被并成一行，条数虚高。
         */
        const dr = dbInstance
          .prepare(
            `SELECT nickname, avatar, user_sec_uid, COALESCE(NULLIF(webcast_uid,''),'') webcast_uid, COUNT(*) as msg_count
             FROM danmaku
             WHERE session_id = ? AND nickname IS NOT NULL
             GROUP BY COALESCE(NULLIF(user_sec_uid, ''), NULLIF(webcast_uid,''), nickname)`
          )
          .all(sid);
        allDanmakuRanking.push(...dr);
        // 真实人数：发言者
        for (const r of dr) userKeys.add(sessionUserKey(r));
        const sGifts = deduped.reduce((s, g) => s + (g.repeat_count || 1), 0);
        const sDiamonds = deduped.reduce((s, g) => s + (g.total_diamonds || 0), 0);
        const sDanmaku = dbInstance.prepare('SELECT COUNT(*) as cnt FROM danmaku WHERE session_id = ?').get(sid).cnt;
        liveDeduped.set(sid, { deduped, danmaku: sDanmaku });
        totalGifts += sGifts;
        totalDiamonds += sDiamonds;
        totalDanmaku += sDanmaku;
        const sUsers = new Set(deduped.map((g) => sessionUserKey(g)).filter((k) => k !== 'n:')).size;
        totalUsers += sUsers;
      }
    }

    // 合并礼物排行：按用户聚合
    const giftUserMap = {};
    for (const g of allGifts) {
      const uid = sessionUserKey(g);
      // 同上：raw gifts 行的头像列叫 avatar，兼容两种写法
      const av = g.avatar_url || g.avatar || null;
      if (!giftUserMap[uid]) {
        giftUserMap[uid] = {
          nickname: g.nickname,
          avatar_url: av,
          user_sec_uid: g.user_sec_uid,
          total_diamonds: 0,
          gift_count: 0
        };
      }
      if (g.nickname && !isAnonymousName(g.nickname)) {
        giftUserMap[uid].nickname = g.nickname;
        if (av) giftUserMap[uid].avatar_url = av;
      }
      giftUserMap[uid].total_diamonds += g.total_diamonds || 0;
      giftUserMap[uid].gift_count += g.gift_count || 0;
    }
    const combinedGifts = Object.values(giftUserMap).sort((a, b) => b.total_diamonds - a.total_diamonds).slice(0, 20);

    // 合并弹幕排行：按用户聚合，取 Top 20（和场次详情页一致，弹窗三张卡等高）
    const danmakuUserMap = {};
    for (const d of allDanmakuRanking) {
      const uid = sessionUserKey(d);
      if (!danmakuUserMap[uid]) danmakuUserMap[uid] = { nickname: d.nickname, avatar: d.avatar, user_sec_uid: d.user_sec_uid, msg_count: 0 };
      if (d.nickname) danmakuUserMap[uid].nickname = d.nickname;
      if (d.avatar) danmakuUserMap[uid].avatar = d.avatar;
      danmakuUserMap[uid].msg_count += d.msg_count || 0;
    }
    const combinedDanmaku = Object.values(danmakuUserMap).sort((a, b) => b.msg_count - a.msg_count).slice(0, 20);

    // 主播排名：从每个场次的预聚合表读取并合并
    /*
     * 头像兜底表：session_anchor_ranking.anchor_avatar 是**懒回填**的（只有打开过该场次详情页
     * 才会补上并写回），实测 1250 行里 813 行是空 ✗、128 个主播里 84 个完全没有 ✗。
     * 这里用 gifts.to_avatar（收礼人=主播的头像，抓取礼物时就有）兜一次，
     * 一次查询建表，避免"同一个主播有的场次有头像、有的场次没有"。
     */
    const anchorAvatarMap = {};
    try {
      const phA = usedIds.map(() => '?').join(',');
      const rowsA = dbInstance
        .prepare(
          `SELECT COALESCE(NULLIF(to_user_sec_uid, ''), to_nickname) AS k,
                  MAX(NULLIF(to_avatar, '')) AS av
             FROM gifts
            WHERE session_id IN (${phA}) AND to_avatar IS NOT NULL AND to_avatar <> ''
            GROUP BY k`
        )
        .all(...usedIds);
      for (const r of rowsA) if (r.av) anchorAvatarMap[r.k] = r.av;
    } catch (e) {
      console.error('[combined] 主播头像兜底查询失败:', e.message);
    }

    const anchorMap = {};
    for (const sid of usedIds) {
      // 已结束场次读 session_anchor_ranking 快照；
      // 直播中的场次实时聚合（复用上面算好的 deduped，见 liveDeduped）。

      const liveRow = dbInstance.prepare('SELECT end_time FROM sessions WHERE id = ?').get(sid);

      const anchors = liveRow && liveRow.end_time == null

        ? liveAggregates(dbInstance, comboDedupGifts, sid, liveDeduped.get(sid)).anchors

        : dbInstance.prepare('SELECT anchor_sec_uid, anchor_name, anchor_avatar, total_diamonds, gift_count, user_count FROM session_anchor_ranking WHERE session_id = ?').all(sid);
      /*
       * 补头像：与「场次详情」页**完全相同**的三步（detail.js L55-72）——
       *   ① 本地缓存 getAvatarBySecUid（同步）
       *   ② 仍缺 → fetchUserBySecUid 在线抓（Promise.all 并行）
       *   ③ 抓到写回 gifts.to_avatar 与 session_anchor_ranking.anchor_avatar（下次直接命中）
       */
      for (const a of anchors) {
        if (!a.anchor_avatar && a.anchor_sec_uid && typeof getAvatarBySecUid === 'function') {
          a.anchor_avatar = getAvatarBySecUid(dbInstance, sid, a.anchor_sec_uid);
        }
      }
      const missingAnchors = anchors.filter((a) => !a.anchor_avatar && a.anchor_sec_uid);
      if (missingAnchors.length > 0) {
        const { fetchUserBySecUid } = require('../../douyin-user');
        await Promise.all(
          missingAnchors.map(async (a) => {
            try {
              const info = await fetchUserBySecUid(a.anchor_sec_uid);
              if (info && info.avatar) {
                a.anchor_avatar = info.avatar;
                dbInstance.prepare('UPDATE gifts SET to_avatar = ? WHERE session_id = ? AND to_user_sec_uid = ? AND to_avatar IS NULL').run(info.avatar, sid, a.anchor_sec_uid);
                dbInstance.prepare('UPDATE session_anchor_ranking SET anchor_avatar = ? WHERE session_id = ? AND anchor_sec_uid = ?').run(info.avatar, sid, a.anchor_sec_uid);
              }
            } catch (e) {
              // 原来空 catch 会静默吞掉失败（画面像"没有数据"），至少留一行日志
              console.warn('[api] 已忽略的次要错误:', e && e.message ? e.message : e);
            }
          })
        );
      }
      for (const a of anchors) {
        /*
         * 累加器必须从 0 开始建：原来写的是 `{ ...a }` 再 `+= a.total_diamonds`，
         * 第一次遇到某个主播就把它的数值算了两遍（实测 13+12 两场，主播榜每一项都正好是 2 倍）。
         * 名字取第一次出现的那行；头像**优先取非空**（见上方兜底表说明）。
         */
        const av = a.anchor_avatar || anchorAvatarMap[a.anchor_sec_uid] || null;
        if (!anchorMap[a.anchor_sec_uid]) {
          anchorMap[a.anchor_sec_uid] = {
            anchor_sec_uid: a.anchor_sec_uid,
            anchor_name: a.anchor_name,
            anchor_avatar: av,
            total_diamonds: 0,
            gift_count: 0,
            user_count: 0
          };
        } else if (!anchorMap[a.anchor_sec_uid].anchor_avatar && av) {
          anchorMap[a.anchor_sec_uid].anchor_avatar = av;
        }
        anchorMap[a.anchor_sec_uid].total_diamonds += a.total_diamonds;
        anchorMap[a.anchor_sec_uid].gift_count += a.gift_count;
        anchorMap[a.anchor_sec_uid].user_count += a.user_count;
      }
    }
    const combinedAnchors = Object.values(anchorMap).sort((a, b) => b.total_diamonds - a.total_diamonds);

    return sendJSON(res, {
      session_ids: usedIds,
      summary: {
        total_gifts: totalGifts,
        total_diamonds: totalDiamonds,
        total_danmaku: totalDanmaku,
        /*
         * user_count 改成**跨场次去重后的真实人数**：把所选场次的送礼人、发言者按
         * sec_uid（没有就昵称）求并集。user_count_sum 保留旧口径（各场 agg_users 相加），
         * 方便对照 —— 同一人看两场，前者算 1 个、后者算 2 个。
         */
        user_count: userKeys.size,
        user_count_sum: totalUsers
      },
      gifts: combinedGifts,
      anchorRanking: combinedAnchors,
      danmakuRanking: combinedDanmaku
    });
  }

  // --- 合并场次：总数据报告图（合并弹窗右上角的下载键） ---
  if (pathname === '/api/sessions/combined/report') {
    const ids = [...new Set((query.ids || '').split(',').map(Number).filter(Boolean))];
    if (ids.length < 2) return sendError(res, '至少选择2个场次', 400);
    /*
     * 报告图要把各场的弹幕/礼物明细全查出来再合并渲染，场次越多越慢（204 场 ≈ 49 万条弹幕）。
     * 先限 10 场（用户日常合并 3 场左右），超过就明确提示，之后再按需改造。
     */
    if (ids.length > 10) {
      return sendError(res, '总数据报告最多支持 10 场合并，请减少选择的场次', 400);
    }

    const reportsDir = path.join(DATA_DIR, 'reports');
    if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });
    const tag = require('crypto').createHash('sha1').update(ids.join(',')).digest('hex').slice(0, 10);
    const outPath = path.join(reportsDir, `report_combined_${tag}.jpg`);

    if (!fs.existsSync(outPath)) {
      try {
        const data = await reportImg.loadMergedFromDb(ids);
        if (!data) return sendError(res, '场次数据不存在', 404);
        // generateImage 固定写 reports/report_image.jpg → 再拷成带哈希的名字
        const tmpPath = await reportImg.generateImage(data);
        if (tmpPath && fs.existsSync(tmpPath)) fs.copyFileSync(tmpPath, outPath);
      } catch (e) {
        console.error('[combined-report] 生成失败:', e.message);
        return sendError(res, '报告生成失败: ' + e.message, 500);
      }
    }
    if (!fs.existsSync(outPath)) return sendError(res, '报告生成失败', 500);

    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    fs.createReadStream(outPath).pipe(res);
    return true;
  }

  // --- 合并场次：某个主播的送礼人员（弹窗里点主播那一行，列出"谁给我送了礼"） ---
  if (pathname === '/api/sessions/combined/anchor-people') {
    const ids = [...new Set((query.ids || '').split(',').map(Number).filter(Boolean))];
    if (!ids.length) return sendError(res, '缺少场次', 400);
    const anchor = String(query.anchor || '').slice(0, 60);
    if (!anchor) return sendError(res, '缺少主播名', 400);

    /*
     * 数据源用 session_gift_details：它已经是「各场连击去重后」的明细（含 to_nickname），
     * 按人合并后与 thanks-rank.js 的榜单口径一致（都是先按场次去重再跨场累加）。
     * 按 COALESCE(sec_uid, nickname) 分组：没有 sec_uid 的匿名用户按昵称算一个人。
     */
    const ph = ids.map(() => '?').join(',');
    /*
     * 这里**仍然读 gifts 原始行**，不是 session_gift_details：
     *   · 团播筛选要按 to_nickname 模糊匹配，明细表没有这个筛选维度；
     *   · thanks-rank.js 也是从 gifts 原始行算的，两边同源才好对数；
     *   · 拿到的 raw 是**未去重**的原始行，下面按场次分组后逐场 comboDedupGifts。
     */
    const raw = dbInstance
      .prepare(`SELECT * FROM gifts WHERE session_id IN (${ph}) AND to_nickname LIKE '%' || ? || '%' ORDER BY id`)
      .all(...ids, anchor);
    const bySession = new Map();
    for (const g of raw) {
      if (!bySession.has(g.session_id)) bySession.set(g.session_id, []);
      bySession.get(g.session_id).push(g);
    }
    const peopleMap = new Map();
    for (const list of bySession.values()) {
      for (const g of comboDedupGifts(list)) {
        const k = sessionUserKey(g);
        if (k === 'n:') continue;
        if (!peopleMap.has(k)) {
          peopleMap.set(k, { nickname: g.nickname, avatar_url: g.avatar_url || g.avatar || null, user_sec_uid: g.user_sec_uid, total_diamonds: 0, gift_count: 0 });
        }
        const p = peopleMap.get(k);
        p.total_diamonds += g.total_diamonds || 0;
        p.gift_count += g.repeat_count || 1;
      }
    }
    const rows = [...peopleMap.values()].sort((x, y) => y.total_diamonds - x.total_diamonds).slice(0, 100);

    return sendJSON(res, {
      anchor,
      count: rows.length,
      people: rows.map((r) => ({
        nickname: r.nickname,
        avatar_url: r.avatar_url,
        user_sec_uid: r.user_sec_uid,
        total_diamonds: r.total_diamonds || 0,
        gift_count: r.gift_count || 0
      }))
    });
  }

  // --- 合并场次：感谢榜单图片（多场次直接喂给 thanks-rank.js，脚本本身支持多个 sid） ---
  if (pathname === '/api/sessions/combined/rank-image') {
    const ids = [...new Set((query.ids || '').split(',').map(Number).filter(Boolean))];
    if (ids.length < 2) return sendError(res, '至少选择2个场次', 400);
    /*
     * 脚本按 `thanks_rank_<ids 用 - 连起来>_<模板>_pN.jpg` 命名，场次一多文件名会超过
     * Windows 的路径上限（260 字符）→ 这里限 20 场，超了就明确提示。
     */
    if (ids.length > 20) {
      return sendError(res, '合并感谢榜单最多支持 20 场，请减少选择的场次', 400);
    }

    const theme = String(query.theme || 'depth-glass').replace(/[^a-zA-Z0-9-]/g, '') || 'depth-glass';
    const page = Math.max(1, parseInt(query.page) || 1);
    const to = String(query.to || '').slice(0, 60);
    if (!to) return sendError(res, '缺少收礼人（主播名），无法生成榜单', 400);
    const avatar = String(query.avatar || '').slice(0, 500);

    const reportsDir = path.join(DATA_DIR, 'reports');
    if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });

    // 产物名用「场次集合 + 收礼人」的哈希，避免把 20 个 id 拼进文件名
    const tag = require('crypto')
      .createHash('sha1')
      .update(`${ids.join(',')}|${to}|${avatar}`)
      .digest('hex')
      .slice(0, 10);
    const prefix = `thanks_rank_c${tag}_${theme}_p`;
    const pagePath = (n) => path.join(reportsDir, `${prefix}${n}.jpg`);
    const scriptPath = path.join(DATA_DIR, 'thanks-rank.js');

    if (!fs.existsSync(pagePath(1))) {
      const { execFile } = require('child_process');
      const args = [scriptPath, ...ids.map(String), '--to', to, `--theme=${theme}`];
      if (avatar) args.push('--avatar', avatar);
      console.log(`[rank-image] 合并渲染中：${ids.length} 场 · 模板 ${theme} · ${to}`);
      await new Promise((resolve) => {
        execFile(
          process.execPath,
          args,
          { timeout: 180000, maxBuffer: 16 * 1024 * 1024, cwd: DATA_DIR },
          (err, _stdout, stderr) => {
            if (err) {
              console.error('[rank-image] 合并渲染失败:', err.message);
              if (stderr) console.error(String(stderr).slice(-600));
            }
            resolve();
          }
        );
      });
      // 脚本自己按 thanks_rank_<ids>-... 命名，改成带哈希的名字（脚本不认识哈希）
      const scriptPrefix = path.join(reportsDir, `thanks_rank_${ids.join('-')}_${theme}_p`);
      for (let n = 1; n <= 50; n++) {
        const src = `${scriptPrefix}${n}.jpg`;
        if (!fs.existsSync(src)) break;
        try {
          fs.renameSync(src, pagePath(n));
        } catch (e) {
          console.error('[rank-image] 合并产物改名失败:', e.message);
        }
      }
    }

    if (!fs.existsSync(pagePath(page))) {
      return sendError(res, `感谢榜单生成失败（${ids.length} 场 · 模板 ${theme}）`, 500);
    }

    let totalPages = 0;
    for (let n = 1; n <= 50; n++) {
      if (fs.existsSync(pagePath(n))) totalPages = n;
      else if (n > totalPages) break;
    }

    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Access-Control-Allow-Origin': '*',
      'X-Total-Pages': String(totalPages || 1),
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(pagePath(page)).pipe(res);
    return true;
  }

  return false;
};
