/**
 * 礼物连击去重工具函数
 * 按 (uid, gift_name, 收礼人, **场次**) 四分组，识别连续连击序列，取每序列最高 combo_count 的帧
 */

/**
 * 单场次内的用户归并键（匿名兜底）。
 *
 * 背景：抖音从 2026-12-03 起对匿名用户（mysteryMan=2）不再下发 secUid，
 * id / displayId 一律是 '111111'。现有代码用 displayId 或 nickname 当键，
 * 于是所有匿名用户被压成同一个「111111」，彼此的连击/礼物会被错误合并。
 *
 * webcastUid 是「账号 × 直播间」级的加密值：同一场内对同一个人恒定、不同人不同，
 * 跨场次会变（实测同一账号在两个直播间是两个值）。所以它只能做**场内**归并键，
 * 调用方必须已经按场次切好数据；跨场次聚合只能用 secUid。
 *
 * 优先级：secUid → webcastUid → nickname（老数据没有 webcastUid 时退回去）。
 * 前缀（s:/w:/n:）用来防止不同来源的值撞键。
 *
 * @param {object} row 含 user_sec_uid / webcast_uid / nickname 任意字段的记录
 * @returns {string}
 */
function sessionUserKey(row) {
  const sec = String((row && row.user_sec_uid) || '').trim();
  if (sec && sec !== '111111') return 's:' + sec;
  const wid = String((row && row.webcast_uid) || '').trim();
  if (wid && wid !== '111111') return 'w:' + wid;
  return 'n:' + String((row && row.nickname) || '').trim();
}

/**
 * sessionUserKey 的 SQL 版 —— 必须与上面 JS 版逐字对应（优先级、'111111' 的排除都一致）。
 *
 * 为什么要有 SQL 版：同场聚合原来各写各的 COALESCE(user_sec_uid, webcast_uid, nickname)，
 * 都没把 '111111' 当空处理，于是匿名行会被并成一个叫「111111」的假用户；而 JS 版是排除掉的。
 * 两边口径不一致时，榜单人数和明细人数就会对不上。
 *
 * 注意：webcastUid 是「账号 × 直播间」级的，跨场会变，只能用于**同场**聚合。
 *
 * @param {string} [prefix] 表别名（如 'g' → g.user_sec_uid）
 * @returns {string} 可直接拼进 SQL 的表达式
 */
function sessionUserKeySql(prefix = '') {
  const p = prefix ? `${prefix}.` : '';
  return `COALESCE(NULLIF(NULLIF(${p}user_sec_uid,''),'111111'), NULLIF(NULLIF(${p}webcast_uid,''),'111111'), ${p}nickname)`;
}

/**
 * 连击去重：同一用户对同一收礼人送同一礼物的连续连击帧只保留最高 count 的一条
 *
 * 分组键里**必须带 session_id**（实测修正）：
 *   原来只用 (uid, gift_name, 收礼人) 三分组，跨场次合并同一粉丝给同一主播送同一礼物的记录。
 *   而序列切分规则里有一条 `cc < pc && cc > 1`（本意是处理"combo 4 比 3 先到"的帧序错乱），
 *   于是新场次从 1 重新计数时，只要首帧 combo_count > 1，就会被判成"同一段连击"而合并掉，
 *   整条礼物少算一帧。实测：全表去重比逐场次去重少 1,630 件礼物 / 106,701 钻石（约 0.057%），
 *   且 12,892 / 70,066 组（18%）是跨场次出现的 —— 影响面并不罕见。
 *   加上 session_id 后两种口径完全一致（实测 2,942,202 vs 2,942,190，差 12 条即期间新写入的行），
 *   总览页从此与场次列表/画像/详情（都按场次口径）自洽。
 *
 * 切段判据（相邻两帧，判是不是同一笔）：
 *   ⓪ 上一帧 repeat_end=1            → 切（上一笔已收尾；新的一笔起点件数不一定比上一笔小）
 *   ① combo_count 递增               → 同一笔
 *   ② combo_count 没变 + 当前帧终结  → 同一笔
 *   ③ combo_count 回落               → 同一笔（回落但 >1 是帧序错乱如 3→2；
 *                                        回落到 1 是抖音把连击计数重置了，此时看件数是否还在涨）
 *   ④ combo_count 没变 + 累计件数在涨 → 同一笔（一次发多件时序号停住不动，如 2→4）
 *   其余                             → 切
 * 每笔取 repeat_count 最大的帧（金额 = 单价 × 累计件数），同件数优先终结帧。
 *
 * 为什么要有 ⓪ 和 ④（实测）：
 *   ④ 修的是「一次发多件，combo_count 不涨」——场次387 微微/为你闪耀 原来 23 件，
 *     真实 20 件（9 + 11），多出来的 2 就是 2→2 那处被切出来的。
 *   ⓪ 修的是「新的一笔起点件数更大」——只把 combo 换成 repeat 不行：
 *     上一笔连到 9，下一笔一次发 11，件数 9→11 是涨，会被并成一笔，
 *     微微那笔就变成 12 件。唯一的信号是上一帧 repeat_end=1。
 *
 *   ③④ 用 cr !== gc（repeat !== group）而不是 cr > pr —— 判「是不是新的一笔」要看
 *     **这一笔是不是刚开始**，而不是「件数有没有涨」：
 *       repeat_count === group_count  ⇒ 本笔只有一批 ⇒ 新的一笔
 *       repeat_count !== group_count  ⇒ 本笔已有多批 ⇒ 同一笔的延续
 *     场次451 硅基生物（combo 3→1、group 3→11、件数 10→21）：
 *       rep=1 g=1 → rep=4 g=3 → rep=7 g=3 → rep=10 g=3 → rep=21 g=11 (end)
 *     combo 回落是 group 变了导致的，仍是同一笔（21 件）；旧的 cr > pr 会漏判。
 *     跨笔误合并的反例：同一人 3.5 小时后送同一个礼物，rep 1→2、g=2，2 === 2 → 正确切开；
 *     12 帧 rep=1 g=1 的独立送礼，每帧都 1 === 1 → 每一帧都正确切开。
 *
 * ⚠ 调用方注意：**跨场次**查询必须在 SELECT 里带上 `session_id`，
 *   否则这里拿到的全是 undefined、分组退化成旧的跨场次合并（踩过一次：
 *   overview.js 的 SELECT 漏了这列，改完分组键数字却纹丝不动）。
 *   按单场次查询（WHERE session_id = ?）带不带都不影响结果。
 *
 * @param {Array} gifts 礼物列表
 * @returns {Array} 去重后的礼物列表
 */
function comboDedupGifts(gifts) {
  const rawGroups = {};
  for (const g of gifts) {
    const uid = sessionUserKey(g);
    const toKey = g.to_user_sec_uid || g.to_user_display_id || g.to_nickname || '';
    const key = (g.session_id ?? '') + '\x00' + uid + '\x00' + (g.gift_name || '') + '\x00' + toKey;
    if (!rawGroups[key]) rawGroups[key] = [];
    rawGroups[key].push(g);
  }
  const deduped = [];
  for (const [, items] of Object.entries(rawGroups)) {
    if (items.length === 1) { deduped.push(items[0]); continue; }
    items.sort((a, b) => (a.id || 0) - (b.id || 0));

    let seq = [items[0]];
    const sequences = [];
    for (let i = 1; i < items.length; i++) {
      const prev = seq[seq.length - 1];
      const curr = items[i];
      const pc = parseInt(String(prev.combo_count || 1), 10);
      const cc = parseInt(String(curr.combo_count || 1), 10);
      const cr = parseInt(String(curr.repeat_count || 1), 10);
      // 本帧这一批送了几件。repeat_count 是「本笔累计件数」，group_count 是「本批件数」，
      // 两者相等 ⇒ 这一笔只送了一批 ⇒ 是新的一笔的第一帧。
      const gc = parseInt(String(curr.group_count || 1), 10);
      // ⓪ 上一帧是终结帧 → 上一笔收尾了，这一帧一定新起一笔
      // ① 递增 / ② 同值+终结帧 / ③ 回落（>1 是帧序错乱；回落到 1 看件数是否还涨）/ ④ 同值但件数在涨
      if (prev.repeat_end === 1) {
        sequences.push(seq);
        seq = [curr];
      } else if (cc > pc
        || (cc === pc && curr.repeat_end === 1)
        || (cc < pc && (cc > 1 || cr !== gc))
        || (cc === pc && cr !== gc)) {
        seq.push(curr);
      } else {
        sequences.push(seq);
        seq = [curr];
      }
    }
    sequences.push(seq);

    for (const s of sequences) {
      if (s.length === 1) {
        deduped.push(s[0]);
      } else {
        // 取累计件数最大的一帧：成组帧序号低但件数高，按序号取会拿到中间那个件数
        s.sort((a, b) => {
          const ac = parseInt(String(a.repeat_count || 1), 10);
          const bc = parseInt(String(b.repeat_count || 1), 10);
          if (bc !== ac) return bc - ac;
          return (b.repeat_end === 1 ? 1 : 0) - (a.repeat_end === 1 ? 1 : 0);
        });
        deduped.push(s[0]);
      }
    }
  }
  return deduped;
}

/**
 * 礼物图标查表（礼物名 → 图标 URL）。
 *
 * 历史包袱：原来为了兜「同一个礼物名有些行 icon 是空的」，做了进程级单例 + 10 分钟 TTL 的
 * 全表聚合 `SELECT gift_name, MAX(icon) FROM gifts WHERE icon != '' GROUP BY gift_name`。
 * 但实测空 icon 只是老数据遗留：102.8 万行里 1664 行（0.16%），1575 行集中在 2026-06，
 * 8 月之后只剩 11 月偶发 7 行（同场 200 多条里缺 1 条，抖音某次推送没带字段）。
 * 为 0.16% 的老行每次重建都扫 103 万行（1.6~2.4s、同步阻塞 dashboard 事件循环），代价太大。
 *
 * 现在：按名字点查（走 idx_gifts_gift_name，毫秒级）——
 *   · 查到图标：顺手把同名缺图标的行 UPDATE 补上（正常 0 行，只有 6 月那批 / 偶发命中），
 *     之后同一行自带图标，重进进程也不用再查；进程内再 memo 一份。
 *   · 查不到（12 个从来没图标的旧礼物名）：只返回 null，不写库。
 * db 只有一个实例，进程级单例即可。
 */
let _sharedIconLookup = null;

function buildIconLookup(db) {
  const memo = new Map(); // gift_name -> icon url（只缓存查到的；没查到的最多几十行，点查也快）
  let stmtGet = null;
  let stmtFill = null;
  return function lookupIcon(name) {
    if (!name) return null;
    if (memo.has(name)) return memo.get(name);
    let url = null;
    try {
      if (!stmtGet) {
        stmtGet = db.prepare(
          "SELECT icon FROM gifts WHERE gift_name = ? AND icon IS NOT NULL AND icon != '' LIMIT 1"
        );
      }
      const r = stmtGet.get(name);
      if (r && r.icon) url = r.icon;
    } catch (e) {
      // 表结构异常时不让接口挂掉，退化成"没有图标"（前端会显示通用礼物图标）
    }
    if (url) {
      try {
        if (!stmtFill) {
          stmtFill = db.prepare(
            "UPDATE gifts SET icon = ? WHERE gift_name = ? AND (icon IS NULL OR icon = '')"
          );
        }
        stmtFill.run(url, name);
      } catch (e) {
        // 只读连接 / 写失败都不影响返回
      }
      memo.set(name, url);
    }
    return url;
  };
}

/** 进程内共享的图标查询器（按名字懒查，查到的缓存住） */
function getGiftIconLookup(db) {
  if (!_sharedIconLookup) _sharedIconLookup = buildIconLookup(db);
  return _sharedIconLookup;
}

module.exports = { comboDedupGifts, getGiftIconLookup, sessionUserKey, sessionUserKeySql };
