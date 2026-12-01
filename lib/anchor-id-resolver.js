/**
 * 星守护类礼物的收礼主播解析（本地优先，不打抖音接口）。
 *
 * 背景：星守护走 WebcastFansclubMessage，消息里只有一个数字 anchorId
 * （主播的 user_id），没有 secUid。原实现拿它去调
 * /aweme/v1/web/user/profile/other/，而 a_bogus 是随机拼的假签名，
 * 接口时过时不过；失败后用 livename（房间名）兜底 ——
 * 于是场次 510 里用户给「萱萱」开的星守护被记到了「林语巷」名下。
 *
 * 本地其实有权威映射：upstage_people 存着同一套数字 uid → 主播短名
 * （团播容器变化消息自动积累）。短名和本场长昵称靠"核心名包含"对齐：
 *   萱萱  →  萱萱🍋🍋‍🟩🍒🧸🛌林语巷
 *
 * 只在**唯一命中**时采用，同名歧义就放弃（宁可漏，不可错）。
 */

/** 归一化：去掉空白、emoji、变体选择符 —— 与 anchor-gifters 的 normName 同口径 */
const normCore = (s) =>
  String(s || '')
    .replace(/[\s\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
    .trim();

/**
 * @param {object} dbInstance better-sqlite3 实例
 * @param {number|string} sessionId 场次 id
 * @param {Map<string,string>} coreToSec 归一化昵称 → 主播 secUid（调用方已有）
 * @returns {Map<string,string>} anchorId → 主播 secUid
 */
function buildAnchorIdToSec(dbInstance, sessionId, coreToSec) {
  const out = new Map();
  if (!dbInstance || !coreToSec || coreToSec.size === 0) return out;
  let pairs = [];
  try {
    pairs = dbInstance
      .prepare(
        `SELECT DISTINCT g.to_anchor_id AS aid, p.nickname AS up_name
           FROM gifts g JOIN upstage_people p ON p.uid = g.to_anchor_id
          WHERE g.session_id = ? AND IFNULL(g.to_anchor_id,'') <> ''`
      )
      .all(sessionId);
  } catch (e) {
    /* 旧库没有 to_anchor_id 列，或没有 upstage_people 表 —— 静默降级 */
    return out;
  }
  for (const pr of pairs) {
    const aid = String(pr.aid || '');
    const upCore = normCore(pr.up_name);
    if (!aid || !upCore) continue;
    let hit = '';
    let hits = 0;
    for (const [core, sec] of coreToSec) {
      if (core === upCore) { hit = sec; hits = 1; break; }
      if (core.includes(upCore)) { if (!hit) hit = sec; hits += 1; }
    }
    if (hits === 1 && hit) out.set(aid, hit);
  }
  return out;
}

module.exports = { buildAnchorIdToSec, normCore };
