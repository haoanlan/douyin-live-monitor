/**
 * 礼物价格聚合预计算表
 *
 * 为什么要有这张表
 * ----------------
 * /api/gift-prices 原来每次请求都扫 gifts 全表（96 万行）做 GROUP BY gift_name，
 * 实测 1.5~4 秒。SQLite 是**同步**的，那几秒会把 Node 事件循环整个堵住 ——
 * 期间所有接口一起排队，用户看到的不只是「礼物价格转圈」，别的页面也跟着卡。
 *
 * 礼物价格是历史统计，10 分钟内的延迟没有任何业务影响，所以：
 *   后台每 10 分钟把聚合结果写进 gift_price_stats（862 行），接口只读这张表（3~5ms）。
 *
 * 表结构对应原来那条 SQL 的每一列，另外多两列：
 *   · max_row_id   —— 该礼物名最新一行的 id（用来取「最近一次采集到的单价」）
 *   · latest_price —— 最新单价，由 max_row_id 走主键回填（862 次主键查找约 4ms，
 *                     比原来 JOIN 子查询再扫一遍全表快 40 倍）
 */

const TABLE = 'gift_price_stats'

/** 建表（幂等）。db-sqlite.js 的 init 里也会建，这里兜底，免得老库升级后缺表。 */
function ensureTable(db) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${TABLE} (
       gift_name   TEXT PRIMARY KEY,
       rows        INTEGER NOT NULL DEFAULT 0,
       gift_count  INTEGER NOT NULL DEFAULT 0,
       diamonds    INTEGER NOT NULL DEFAULT 0,
       min_unit    INTEGER,
       max_unit    INTEGER,
       eff_min     INTEGER,
       eff_max     INTEGER,
       sessions    INTEGER NOT NULL DEFAULT 0,
       last_time   TEXT,
       max_row_id  INTEGER,
       latest_price INTEGER,
       icon_url    TEXT,
       updated_at  TEXT
     )`
  )
  /*
   * 老库升级：CREATE TABLE IF NOT EXISTS 不会补列，这里显式 ALTER 一次。
   * 预计算表随时可重建，缺列直接加上即可。
   */
  const cols = db.prepare(`PRAGMA table_info(${TABLE})`).all().map((c) => c.name)
  if (!cols.includes('icon_url')) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN icon_url TEXT`)
}

/**
 * 重算全表。约 1.5 秒（扫 96 万行），只在后台定时器里调用。
 * @returns {{count:number, ms:number}}
 */
function refresh(db) {
  ensureTable(db)
  const t0 = Date.now()
  const run = db.transaction(() => {
    db.exec(`DELETE FROM ${TABLE}`)
    db.exec(`
      INSERT INTO ${TABLE}
        (gift_name, rows, gift_count, diamonds, min_unit, max_unit, eff_min, eff_max,
         sessions, last_time, max_row_id, icon_url, updated_at)
      SELECT gift_name,
             COUNT(*),
             SUM(COALESCE(repeat_count, 1)),
             SUM(COALESCE(total_diamonds, 0)),
             MIN(diamond_count),
             MAX(diamond_count),
             /*
              * 实际单价 = total_diamonds / repeat_count。
              * 不用 diamond_count 判断「价格是否不一致」：老数据里有 diamond_count=1200
              * 但 total_diamonds=36000 的行（金额按 36000 记的），用 diamond_count 会误报。
              */
             MIN(CASE WHEN COALESCE(repeat_count, 0) > 0
                      THEN CAST(ROUND(1.0 * COALESCE(total_diamonds, 0) / repeat_count) AS INTEGER) END),
             MAX(CASE WHEN COALESCE(repeat_count, 0) > 0
                      THEN CAST(ROUND(1.0 * COALESCE(total_diamonds, 0) / repeat_count) AS INTEGER) END),
             COUNT(DISTINCT session_id),
             MAX(create_time),
             MAX(id),
             /*
              * 礼物图标 URL 一起算进来。
              * 原来由 gift-utils.getGiftIconLookup 另跑一条「全表 GROUP BY gift_name 取 MAX(icon)」，
              * 实测 1.3 秒 —— 藏在上面的主聚合里看不出来，主聚合改表后才暴露。
              */
             MAX(CASE WHEN icon IS NOT NULL AND icon <> '' THEN icon END),
             datetime('now')
        FROM gifts
       WHERE gift_name IS NOT NULL AND gift_name <> ''
       GROUP BY gift_name
    `)
    // 最新价：862 次主键查找，实测 4ms
    db.exec(`
      UPDATE ${TABLE}
         SET latest_price = (SELECT diamond_count FROM gifts WHERE gifts.id = ${TABLE}.max_row_id)
    `)
  })
  run()
  const count = db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE}`).get().c
  return { count, ms: Date.now() - t0 }
}

/**
 * 读全表。表空时（首次部署 / 老库）同步算一次，避免第一屏是空的。
 */
function all(db) {
  ensureTable(db)
  let rows = db.prepare(`SELECT * FROM ${TABLE}`).all()
  if (!rows.length) {
    const r = refresh(db)
    console.log(`[gift-price-stats] 表为空，首次同步重算：${r.count} 条 / ${r.ms}ms`)
    rows = db.prepare(`SELECT * FROM ${TABLE}`).all()
  }
  return rows
}

function isEmpty(db) {
  ensureTable(db)
  return db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE}`).get().c === 0
}

module.exports = { refresh, all, isEmpty, ensureTable, TABLE }

