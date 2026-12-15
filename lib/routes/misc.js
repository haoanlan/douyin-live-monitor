const workerControl = require('../worker-control.js');

module.exports = async function(pathname, query, req, res, ctx) {
  const { sendJSON } = ctx;

  /*
   * GET /api/trends（旧的全站趋势接口）已删除（2026-12-15）：
   *   · 前端早已改用 /api/hosts/trends（按主播逐场），这个口零调用
   *   · 它是全库最慢的接口：range=all 实测 28.3s（90d 11s / 30d 3.9s / 7d 1s）——
   *     WHERE 里对 create_time 做 CAST，idx_gifts_create_time 用不上，扫全表后
   *     再把几十万行礼物拉进 JS 做连击去重，期间 worker 收不到消息
   */

  /*
   * GET /api/danmaku/search（全局弹幕搜索）已删除（2026-12-15）：
   *   · 前端从来没调过它 —— 搜索页搜人走 /api/anonymous-lookup，
   *     详情页搜弹幕走 /api/sessions/:id/danmaku?q=（那条走 session_id 索引，3~34ms）
   *   · 它的实现是对 95.6 万行 danmaku 做 LIKE 全表扫，一次请求扫两遍（rows + COUNT），
   *     实测 0.9s + 0.3s（冷缓存 4.3s + 0.4s）；而且 % / _ 没转义，?q=% 直接命中全表
   *   · 真要做全局弹幕搜索得走 FTS5，不是把 LIKE 挂着
   */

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
