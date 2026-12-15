const workerControl = require('../worker-control.js');
const { intParam } = require('../http-params');

module.exports = async function(pathname, query, req, res, ctx) {
  const { dbInstance, sendJSON, sendError } = ctx;

  /*
   * GET /api/trends（旧的全站趋势接口）已删除（2026-12-15）：
   *   · 前端早已改用 /api/hosts/trends（按主播逐场），这个口零调用
   *   · 它是全库最慢的接口：range=all 实测 28.3s（90d 11s / 30d 3.9s / 7d 1s）——
   *     WHERE 里对 create_time 做 CAST，idx_gifts_create_time 用不上，扫全表后
   *     再把几十万行礼物拉进 JS 做连击去重，期间 worker 收不到消息
   */

  // --- 弹幕搜索 ---
  if (pathname === '/api/danmaku/search') {
    const keyword = query.q;
    if (!keyword) return sendError(res, '缺少搜索关键词', 400);
    // 这里原来完全没有上限（`parseInt(limit) || 50`）→ ?limit=100000 会拉全表；
    // 且 ?limit=abc → NaN 绑进 SQL 抛错变 500。统一走 intParam 夹紧 + 非法值回 400。
    const pg = intParam(query.page, { def: 1, min: 1, max: 100000 });
    const lim = intParam(query.limit, { def: 50, min: 1, max: 500 });
    if (pg.invalid || lim.invalid) return sendError(res, 'page / limit 必须是正整数', 400);
    const page = pg.value;
    const limit = lim.value;
    const offset = (page - 1) * limit;

    const rows = dbInstance.prepare(`
      SELECT d.*, s.start_time as session_time, st.name as streamer_name
      FROM danmaku d
      LEFT JOIN sessions s ON d.session_id = s.id
      LEFT JOIN streamers st ON s.streamer_id = st.id
      WHERE d.content LIKE ? ORDER BY d.create_time DESC LIMIT ? OFFSET ?
    `).all(`%${keyword}%`, limit, offset);

    const total = dbInstance.prepare(`
      SELECT COUNT(*) as c FROM danmaku WHERE content LIKE ?
    `).get(`%${keyword}%`).c;

    return sendJSON(res, { data: rows, total, page, limit });
  }

  // --- 实时监控状态 ---
  if (pathname === '/api/status') {
    // 同进程直接调用 worker（原来是走 monitor.sock）；
    // worker 没在跑时返回 503 并说明原因，而不是含糊的"解析失败"
    const result = await workerControl.sendControlCommand('status');
    /*
     * 顺带做一次**轻量**代理探活。
     * 总览页原来只有守护进程这一份数据，于是「Go 代理」那格只能拿
     * daemonRunning 顶替 —— 代理挂了它照样显示绿色「正常」（用户反馈）。
     * 这里只做 TCP + /health，不读日志/配置，开销可以接受。
     */
    let proxy = null;
    try {
      proxy = await require('../proxy-probe.js').probeProxyLight();
    } catch (e) {
      proxy = { port: 1088, reachable: false, healthy: false, tag: null, error: String(e.message || e) };
    }
    return sendJSON(res, { ...result, proxy }, workerControl.controlStatus(result));
  }

  /*
   * 导出 CSV 的三个接口（/api/export/gifts、/export/danmaku、/export/sessions）已删除
   * （2026-11-11）：
   *   · 前端从来没有入口，仓库里也没有任何调用方
   *   · 不带 session_id 时是 SELECT * 全表，实测 415k 行要 15 秒，
   *     而 worker 与 HTTP 同进程 —— 这段时间会直接丢弹幕/礼物
   *   · 按场次导出的需求，等真正要的时候再做（带权限、带分页/流式）
   */
  /*
   * 旧的「生成图片报告 / 取报告图片」两个接口已删除（2026-11-11 自检）：
   *   · 前端从来没有调用过（全仓库搜 report/generate、report/image 均无引用）
   *   · 功能已被 /api/sessions/:id/report 取代（按场次生成 + 返回图片）
   *   · 其中 POST /api/report/generate 还没有任何权限校验，任何登录用户都能触发
   *     一次无头浏览器渲染 —— 既费资源又没有意义
   */

  return false;
};
