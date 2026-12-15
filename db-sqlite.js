/**
 * douyin-live SQLite 数据库模块
 * 兼容 db-mysql.js 接口，零依赖（better-sqlite3 同步 API，包装为 async）
 */

const Database = require('better-sqlite3');
const { sessionUserKey } = require('./lib/gift-utils.js');
const { pickDisplayUser } = require('./lib/user-display.js');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_SQLITE_PATH || path.join(__dirname, 'db', 'douyin.db');

let db = null;
/** init() 是否已执行过（见 init() 里的说明：避免建表与聚合回填跑两遍） */
let initDone = false;

/** 获取数据库实例 */
function getDb() {
  if (!db) {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    /*
     * 排序/聚合的临时空间放内存，不落盘。
     * 踩过的坑：后端若继承了指向已删除目录的 TEMP，SQLite 建临时文件会失败，
     * 报 "unable to open database file" —— 只有「礼物价格」这种大 GROUP BY 的接口 500，
     * 其它接口都正常，极难排查。改成 MEMORY 后不再依赖 TEMP 目录。
     */
    db.pragma('temp_store = MEMORY');
    // 添加查询索引（忽略已存在的）
    const idxs = [
      'CREATE INDEX IF NOT EXISTS idx_gifts_session ON gifts(session_id)',
      'CREATE INDEX IF NOT EXISTS idx_gifts_session_time ON gifts(session_id, create_time)',
      'CREATE INDEX IF NOT EXISTS idx_gifts_session_nickname ON gifts(session_id, nickname)',
      'CREATE INDEX IF NOT EXISTS idx_gifts_to_nickname ON gifts(session_id, to_nickname)',
      'CREATE INDEX IF NOT EXISTS idx_danmaku_session ON danmaku(session_id)',
      'CREATE INDEX IF NOT EXISTS idx_danmaku_session_time ON danmaku(session_id, create_time)',
      'CREATE INDEX IF NOT EXISTS idx_members_session ON members(session_id)',
      'CREATE INDEX IF NOT EXISTS idx_sessions_streamer ON sessions(streamer_id)',
      'CREATE INDEX IF NOT EXISTS idx_gifts_user_sec_uid ON gifts(user_sec_uid)',
      'CREATE INDEX IF NOT EXISTS idx_danmaku_user_sec_uid ON danmaku(user_sec_uid)',
      // members（进场记录）也要按 sec_uid 查：匿名查询现在按 sec_uid 做全库聚合，
      // 没这个索引就得对 members 全表扫
      'CREATE INDEX IF NOT EXISTS idx_members_user_sec_uid ON members(user_sec_uid)',
      'CREATE INDEX IF NOT EXISTS idx_gifts_create_time ON gifts(create_time)',
    ];
    for (const sql of idxs) { try { db.prepare(sql).run(); } catch (e) { /* ignore */ } }
  }
  return db;
}

/** 兼容 getPool().query(sql, params) 接口 */
function getPool() {
  return {
    query: async (sql, params = []) => {
      const d = getDb();
      // 判断是 SELECT 还是 INSERT/UPDATE/DELETE
      const trimmed = sql.trim().toUpperCase();
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('SHOW')) {
        const rows = d.prepare(sql).all(...params);
        return [rows, []];
      } else if (trimmed.startsWith('INSERT')) {
        const info = d.prepare(sql).run(...params);
        return [{ insertId: info.lastInsertRowid, affectedRows: info.changes }, []];
      } else {
        const info = d.prepare(sql).run(...params);
        return [{ affectedRows: info.changes }, []];
      }
    },
    end: async () => {} // no-op for SQLite
  };
}

/** 初始化建表 */
async function init() {
  /*
   * 只跑一次。
   * 仪表盘启动时的顺序是 db.init()（web-dashboard.js:318）→ 再 startDaemon()，
   * 而 startDaemon 内部又调了一次 db.init()（lib/worker/lifecycle.js:157），
   * 于是建表 + **聚合回填**各跑两遍（实测启动日志里"[db] 回填 N 个场次的聚合数据"出现两次，
   * 每遍都要扫场次做聚合，纯属浪费）。
   */
  if (initDone) return;
  const d = getDb();
  const sqls = [
    `CREATE TABLE IF NOT EXISTS streamers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      room_id TEXT DEFAULT NULL,
      avatar TEXT DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      sec_uid TEXT DEFAULT ""
    )`,

    /*
     * gift_icons：礼物名 → 图标 URL 的本地缓存（insertGifts 会读它补图标，缺表就写不进礼物）。
     * 以前 init() 里**没有**这条 CREATE TABLE —— 现网库里的这张表是历史手工建的，
     * 于是"删库/换机重建"后 insertGifts 直接抛 `no such table: gift_icons`，
     * 礼物数据静默丢失。这里补上，DDL 与现网一致。
     */
    `CREATE TABLE IF NOT EXISTS gift_icons (
      gift_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      icon_url TEXT,
      diamond_count INTEGER DEFAULT 0
    )`,

    /*
     * gift_price_overrides：礼物单价覆盖表（页面 /douyin/gift-prices 维护）。
     * 采集时优先级最高，用来修正"原始消息 diamondCount 不准"或内置表没收录的礼物。
     * 写入模块见 lib/gift-price-overrides.js（那边也会 CREATE IF NOT EXISTS 兜底）。
     */
    `CREATE TABLE IF NOT EXISTS gift_price_overrides (
      gift_name TEXT PRIMARY KEY,
      diamond_per_unit INTEGER NOT NULL,
      note TEXT,
      updated_at TEXT
    )`,

    `CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      streamer_id INTEGER NOT NULL,
      room_title TEXT DEFAULT NULL,
      room_id TEXT DEFAULT NULL,
      start_time TEXT DEFAULT NULL,
      end_time TEXT DEFAULT NULL,
      duration_seconds INTEGER DEFAULT 0,
      stats_danmaku INTEGER DEFAULT 0,
      stats_gift INTEGER DEFAULT 0,
      stats_like INTEGER DEFAULT 0,
      stats_member INTEGER DEFAULT 0,
      stats_follow INTEGER DEFAULT 0,
      stats_social INTEGER DEFAULT 0,
      online_peak INTEGER DEFAULT 0,
      raw_messages_count INTEGER DEFAULT 0,
      archived INTEGER DEFAULT 0,
      file_path TEXT DEFAULT NULL,
      updated_at TEXT DEFAULT (datetime('now','localtime')),
      FOREIGN KEY (streamer_id) REFERENCES streamers(id)
    )`,

    `CREATE TABLE IF NOT EXISTS danmaku (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      msg_id TEXT DEFAULT NULL,
      nickname TEXT DEFAULT NULL,
      avatar TEXT DEFAULT NULL,
      content TEXT DEFAULT NULL,
      user_display_id TEXT DEFAULT NULL,
      user_sec_uid TEXT DEFAULT NULL,
      create_time INTEGER DEFAULT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,

    `CREATE TABLE IF NOT EXISTS gifts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      msg_id TEXT DEFAULT NULL,
      nickname TEXT DEFAULT NULL,
      avatar TEXT DEFAULT NULL,
      to_nickname TEXT DEFAULT NULL,
      to_avatar TEXT DEFAULT NULL,
      to_user_display_id TEXT DEFAULT NULL,
      to_user_sec_uid TEXT DEFAULT NULL,
      to_anchor_id TEXT DEFAULT NULL,
      gift_name TEXT DEFAULT NULL,
      diamond_count INTEGER DEFAULT 0,
      repeat_count INTEGER DEFAULT 1,
      total_diamonds INTEGER DEFAULT 0,
      create_time INTEGER DEFAULT NULL,
      user_display_id TEXT DEFAULT NULL,
      user_sec_uid TEXT DEFAULT NULL,
      trace_id TEXT DEFAULT NULL,
      combo_count INTEGER DEFAULT 0,
      repeat_end INTEGER DEFAULT NULL,
      group_count INTEGER DEFAULT 1,
      send_type INTEGER DEFAULT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,

    `CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      msg_id TEXT DEFAULT NULL,
      nickname TEXT DEFAULT NULL,
      avatar TEXT DEFAULT NULL,
      user_display_id TEXT DEFAULT NULL,
      user_sec_uid TEXT DEFAULT NULL,
      create_time INTEGER DEFAULT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,

    `CREATE TABLE IF NOT EXISTS online_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      recorded_at INTEGER DEFAULT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,

    `CREATE INDEX IF NOT EXISTS idx_danmaku_session ON danmaku(session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_danmaku_user ON danmaku(nickname)`,
    `CREATE INDEX IF NOT EXISTS idx_gifts_session ON gifts(session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_gifts_user ON gifts(nickname)`,
    `CREATE INDEX IF NOT EXISTS idx_gifts_session_trace ON gifts(session_id, trace_id)`,
    `CREATE INDEX IF NOT EXISTS idx_members_session ON members(session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_online_session_time ON online_records(session_id, recorded_at)`,
    `CREATE INDEX IF NOT EXISTS idx_gifts_user_sec_uid ON gifts(user_sec_uid)`,
    `CREATE INDEX IF NOT EXISTS idx_danmaku_user_sec_uid ON danmaku(user_sec_uid)`,
    `CREATE INDEX IF NOT EXISTS idx_gifts_create_time ON gifts(create_time)`,
    `CREATE TABLE IF NOT EXISTS session_gift_ranking (
      session_id INTEGER NOT NULL, rank INTEGER NOT NULL,
      nickname TEXT, avatar_url TEXT, user_sec_uid TEXT, webcast_uid TEXT,
      total_diamonds INTEGER DEFAULT 0, gift_count INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, rank), FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS session_anchor_ranking (
      session_id INTEGER NOT NULL, anchor_sec_uid TEXT NOT NULL,
      anchor_name TEXT, anchor_avatar TEXT,
      total_diamonds INTEGER DEFAULT 0, gift_count INTEGER DEFAULT 0, user_count INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, anchor_sec_uid), FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS session_danmaku_ranking (
      session_id INTEGER NOT NULL, rank INTEGER NOT NULL,
      nickname TEXT, avatar TEXT, user_sec_uid TEXT, msg_count INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, rank), FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS session_gift_details (
      session_id INTEGER NOT NULL, id INTEGER PRIMARY KEY AUTOINCREMENT,
      nickname TEXT, user_sec_uid TEXT, webcast_uid TEXT, gift_name TEXT, to_nickname TEXT,
      total_diamonds INTEGER DEFAULT 0, count INTEGER DEFAULT 0,
      avatar_url TEXT, gift_icon TEXT, create_time INTEGER DEFAULT 0,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_session_gift_details_sid ON session_gift_details(session_id)`,
    /* 匿名身份桥接审计：只记录被改动过的行，任何时候都能精确回退 */
    `CREATE TABLE IF NOT EXISTS anon_bridge_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id INTEGER NOT NULL,
      tbl TEXT NOT NULL,
      row_id INTEGER NOT NULL,
      old_sec_uid TEXT,
      old_display_id TEXT,
      new_sec_uid TEXT,
      new_display_id TEXT,
      created_at INTEGER DEFAULT (strftime('%s','now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_anon_bridge_log_sid ON anon_bridge_log(session_id)`,
    `CREATE TABLE IF NOT EXISTS session_timeline (
      session_id INTEGER NOT NULL, time TEXT NOT NULL,
      gifts INTEGER DEFAULT 0, diamonds INTEGER DEFAULT 0, danmaku INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, time), FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    /*
     * 总览页用的按场次汇总表（**不截断**）。
     *
     * 为什么不能直接复用 session_gift_ranking / session_danmaku_ranking：
     * 那两张是"每场 top20 / top30"的榜单，会截断 —— 跨场次求和会漏掉排在后面的用户，
     * 总览的"送礼榜/弹幕榜"数值就会偏低（顺序可能还对，数字不对）。
     * 所以另建三张**全量**的按场次汇总：用户礼物、用户弹幕、礼物种类。
     * 有了它们，总览的 5 个数字和 4 个榜单都能 O(小表) 读出来，
     * 不必再每次扫 41 万行明细（原来 5.5 秒 + 322MB）。
     */
    `CREATE TABLE IF NOT EXISTS session_user_gift_totals (
      session_id INTEGER NOT NULL, user_sec_uid TEXT, webcast_uid TEXT, nickname TEXT, avatar_url TEXT,
      total_diamonds INTEGER DEFAULT 0, gift_count INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, user_sec_uid, webcast_uid, nickname),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sugt_user ON session_user_gift_totals(user_sec_uid)`,
    `CREATE TABLE IF NOT EXISTS session_user_danmaku_totals (
      session_id INTEGER NOT NULL, user_sec_uid TEXT, webcast_uid TEXT, nickname TEXT, avatar TEXT,
      msg_count INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, user_sec_uid, webcast_uid, nickname),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sudt_user ON session_user_danmaku_totals(user_sec_uid)`,
    `CREATE TABLE IF NOT EXISTS session_gift_type_totals (
      session_id INTEGER NOT NULL, gift_name TEXT NOT NULL,
      gift_count INTEGER DEFAULT 0, diamonds INTEGER DEFAULT 0,
      PRIMARY KEY (session_id, gift_name),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sgtt_name ON session_gift_type_totals(gift_name)`,
    `CREATE TABLE IF NOT EXISTS dashboard_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'R_GUEST',
      enabled INTEGER NOT NULL DEFAULT 1,
      create_time TEXT DEFAULT (datetime('now','localtime')),
      last_login_time TEXT DEFAULT NULL,
      avatar TEXT DEFAULT NULL
    )`
  ];

  for (const sql of sqls) {
    d.exec(sql);
  }

  /*
   * 复合索引：查询页/画像页会按 (user_sec_uid, session_id, create_time) 精确点查，
   * 实测 300 次点查 31ms → 4ms（7.7 倍）。放这里而不是 SQL 模板里，避免动那段大字符串。
   */
    /*
   * source: 'live' = 抓到的（默认，老行自动是这个值），'manual' = 手动补录。
   * 实测 43 万行 ALTER ADD COLUMN 只要 4ms（SQLite 只改元数据，不重建表）。
   */
  try {
    const cols = d.prepare('PRAGMA table_info(gifts)').all().map((c) => c.name);
    if (!cols.includes('source')) {
      d.exec("ALTER TABLE gifts ADD COLUMN source TEXT DEFAULT 'live'");
      console.log("[db] gifts 已补 source 列（live/manual）");
    }
  } catch (e) {
    console.warn('[db] 补 source 列失败（不影响使用）:', e.message);
  }

  try {
    d.exec('CREATE INDEX IF NOT EXISTS idx_danmaku_uid_sess_time ON danmaku(user_sec_uid, session_id, create_time)');
  } catch (e) {
    console.warn('[db] 复合索引创建失败（不影响使用）:', e.message);
  }
  /*
   * 总览榜单提速用的索引（2026-12-15）：
   *   · session_user_*_totals 覆盖索引：总览 GROUP BY 求和要读的列全在索引里，
   *     不用回表（实测 gift 316ms → 94ms、danmaku 214ms → 85ms）
   *   · gifts/danmaku/members (user_sec_uid, create_time)：总览取"这个人最近一条昵称/头像"
   *     是按 create_time 倒序 LIMIT 20；没有复合索引时要把这个人全部记录排序
   *     （弹幕榜 Top 用户每人 30~70ms × 10 人 = 240ms）
   * 放在 init() 里（这几张表也在这里建）；老库首次启动会各建一次，之后 IF NOT EXISTS 秒过。
   */
  for (const sql of [
    'CREATE INDEX IF NOT EXISTS idx_sugt_totals ON session_user_gift_totals(user_sec_uid, webcast_uid, total_diamonds, gift_count, nickname)',
    'CREATE INDEX IF NOT EXISTS idx_sudt_totals ON session_user_danmaku_totals(user_sec_uid, webcast_uid, msg_count, nickname)',
    'CREATE INDEX IF NOT EXISTS idx_gifts_user_time ON gifts(user_sec_uid, create_time)',
    'CREATE INDEX IF NOT EXISTS idx_danmaku_user_time ON danmaku(user_sec_uid, create_time)',
    'CREATE INDEX IF NOT EXISTS idx_members_user_time ON members(user_sec_uid, create_time)',
  ]) {
    try {
      d.exec(sql);
    } catch (e) {
      console.warn('[db] 索引创建失败（不影响使用）:', e.message);
    }
  }
  // 旧库补列（个人中心要显示"上次登录"）
  try { d.exec(`ALTER TABLE dashboard_users ADD COLUMN last_login_time TEXT DEFAULT NULL`); } catch (e) { /* 已存在 */ }
  /*
   * 旧库补列：dashboard_users.avatar（个人中心可改头像）。
   * 照抄上面 last_login_time / online_peak 的做法：CREATE TABLE 里加了列，
   * 但**现网库是早就建好的**，CREATE TABLE IF NOT EXISTS 不会给已有表补列 ——
   * 没有这条幂等 ALTER，老库上 POST /api/user/avatar 会抛
   * `no such column: avatar`，而 /api/user/info 会退化成 500。
   * 存的是 data URL 原串（前端已缩到 256×256 的 JPEG），不是文件路径。
   */
  try { d.exec(`ALTER TABLE dashboard_users ADD COLUMN avatar TEXT DEFAULT NULL`); } catch (e) { /* 已存在 */ }
  // 旧库补列：streamers.sec_uid（upsertStreamer 会写入它，缺列会让场次/主播写入失败）
  try { d.exec(`ALTER TABLE streamers ADD COLUMN sec_uid TEXT DEFAULT ""`); } catch (e) { /* 已存在 */ }
  // 添加 agg 聚合字段（兼容旧库）
  const aggCols = ['agg_gifts', 'agg_diamonds', 'agg_danmaku', 'agg_users'];
  for (const col of aggCols) {
    try { d.exec(`ALTER TABLE sessions ADD COLUMN ${col} INTEGER DEFAULT NULL`); } catch (e) { /* 已存在 */ }
  }
  /*
   * 旧库补列：sessions.online_peak（在线峰值）。
   * 这列长期只在现网库里存在（历史 ALTER 的产物），CREATE TABLE 里一直没有它，
   * 于是新建库/换机重建后：
   *   - /api/overview 直接 500（no such column: online_peak），总览页打不开
   *   - worker 的场次在线峰值写入（lib/worker/session.js）静默失败
   *   - report-image.js / 场次详情的在线峰值恒为 0
   * 与 agg_* 一起在这里补齐，让"新建库"和"现网库"结构一致。
   */
  try { d.exec(`ALTER TABLE sessions ADD COLUMN online_peak INTEGER DEFAULT 0`); } catch (e) { /* 已存在 */ }

  /*
   * 旧库补列：session_gift_details.to_user_sec_uid（收礼主播的 secUid）。
   * 弹窗榜单按它认人：只按 to_nickname 比对时，改名/匿名/名字带后缀的
   * 收礼记录会漏掉（实测 358 场：榜单 133 人、弹窗只有 128 人）。
   * 老库没有这列，接口 SELECT 会直接 500（前端拿到 0 条明细），必须在建库阶段补齐。
   */
  try { d.exec(`ALTER TABLE session_gift_details ADD COLUMN to_user_sec_uid TEXT DEFAULT NULL`); } catch (e) { /* 已存在 */ }

  /*
   * 旧库补列：两张快照表的 webcast_uid（场次级身份键）。
   *
   * 为什么照片要存：同一场里两个「神秘人四阶」都没有 secUid，快照按昵称聚合会并成一个人。
   * 榜单按 sessionUserKey（s: → w: → n:）分得开，明细/弹窗却只有昵称可比 ——
   * 场次 589 就是「榜单两行各 30,000 / 28,908，点开弹窗 7 条礼物混在一起」。
   * 明细和榜单各存一份 wid，前端才能按同一身份筛出各自的礼物。
   */
  try { d.exec(`ALTER TABLE session_gift_details ADD COLUMN webcast_uid TEXT DEFAULT NULL`); } catch (e) { /* 已存在 */ }
  try { d.exec(`ALTER TABLE session_gift_ranking ADD COLUMN webcast_uid TEXT DEFAULT NULL`); } catch (e) { /* 已存在 */ }

  /*
   * 旧库补列：gifts.icon（礼物图标 URL）。
   * 原来这条 ALTER 只写在 insertGifts() 里，要等到"第一条礼物写入"才补上；
   * 在那之前任何 `SELECT icon FROM gifts`（总览页的礼物图标、session-gift-details 的图标兜底）
   * 都会 500（no such column: icon）。空库/刚重建的库尤其明显。
   * 挪到 init() 里，保证建库后结构就是完整的。
   */
  try { d.exec('ALTER TABLE gifts ADD COLUMN icon TEXT'); } catch (e) { /* 已存在 */ }
  /*
   * webcast_uid：**账号 × 场次级** ID（同一场内恒定，换场次必变，实测见 skill
   * douyin-monitor/references/douyin-id-model.md）。匿名用户（mystery_man=2）没有 secUid，
   * 场内拆分/桥接只能靠它；**跨场次不可复用**，聚合键必须带 session_id。
   * ADD COLUMN 只改元数据，300 万行的表也是毫秒级。
   */
  for (const t of ['gifts', 'danmaku', 'members']) {
    try { d.exec(`ALTER TABLE ${t} ADD COLUMN webcast_uid TEXT`); } catch (e) { /* 已存在 */ }
  }
  try { d.exec('ALTER TABLE user_id_map ADD COLUMN webcast_uid TEXT'); } catch (e) { /* 已存在 */ }

  /*
   * 旧库迁移：两张「按人全量统计表」的主键补 webcast_uid（2026-12-11）
   *
   * 原来主键是 (session_id, user_sec_uid, nickname)，而同场两个同名匿名用户
   * （user_sec_uid 都为空、昵称都是「神秘人四阶」）这三列完全一样 → INSERT 报
   * UNIQUE 冲突。后果不是少一行：下播聚合 buildOverviewTotals 是「先 DELETE 再逐行 INSERT」，
   * 撞在主键上就整段中断 —— 实测场次 589 三张表被删空后只写进去 603 行，
   * session_gift_type_totals / session_user_danmaku_totals 直接变 0 行。
   *
   * 补 webcast_uid（场次级 ID）进主键后，同类用户能存成两行；老数据没有 wid，
   * 迁移时一律写 NULL —— (uid 空 + 同名) 依旧只有一行，行为和迁移前一致，不会丢行。
   */
  const hasCol = (t, col) => {
    try {
      return d.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === col);
    } catch (e) {
      return true;
    }
  };
  if (!hasCol('session_user_gift_totals', 'webcast_uid')) {
    try {
      d.exec(`CREATE TABLE session_user_gift_totals__new (
        session_id INTEGER NOT NULL, user_sec_uid TEXT, webcast_uid TEXT, nickname TEXT, avatar_url TEXT,
        total_diamonds INTEGER DEFAULT 0, gift_count INTEGER DEFAULT 0,
        PRIMARY KEY (session_id, user_sec_uid, webcast_uid, nickname),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      )`);
      d.exec(`INSERT INTO session_user_gift_totals__new
        (session_id, user_sec_uid, webcast_uid, nickname, avatar_url, total_diamonds, gift_count)
        SELECT session_id, user_sec_uid, NULL, nickname, avatar_url, total_diamonds, gift_count
          FROM session_user_gift_totals
         WHERE session_id IN (SELECT id FROM sessions)`);
      d.exec('DROP TABLE session_user_gift_totals');
      d.exec('ALTER TABLE session_user_gift_totals__new RENAME TO session_user_gift_totals');
      d.exec('CREATE INDEX IF NOT EXISTS idx_sugt_user ON session_user_gift_totals(user_sec_uid)');
      console.log('[migrate] session_user_gift_totals 主键已补 webcast_uid');
    } catch (e) {
      console.error('[migrate] session_user_gift_totals 迁移失败（保留原表）:', e.message);
    }
  }
  if (!hasCol('session_user_danmaku_totals', 'webcast_uid')) {
    try {
      d.exec(`CREATE TABLE session_user_danmaku_totals__new (
        session_id INTEGER NOT NULL, user_sec_uid TEXT, webcast_uid TEXT, nickname TEXT, avatar TEXT,
        msg_count INTEGER DEFAULT 0,
        PRIMARY KEY (session_id, user_sec_uid, webcast_uid, nickname),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      )`);
      d.exec(`INSERT INTO session_user_danmaku_totals__new
        (session_id, user_sec_uid, webcast_uid, nickname, avatar, msg_count)
        SELECT session_id, user_sec_uid, NULL, nickname, avatar, msg_count
          FROM session_user_danmaku_totals
         WHERE session_id IN (SELECT id FROM sessions)`);
      d.exec('DROP TABLE session_user_danmaku_totals');
      d.exec('ALTER TABLE session_user_danmaku_totals__new RENAME TO session_user_danmaku_totals');
      d.exec('CREATE INDEX IF NOT EXISTS idx_sudt_user ON session_user_danmaku_totals(user_sec_uid)');
      console.log('[migrate] session_user_danmaku_totals 主键已补 webcast_uid');
    } catch (e) {
      console.error('[migrate] session_user_danmaku_totals 迁移失败（保留原表）:', e.message);
    }
  }

  /*
   * 启动自检：把"缺表/缺列"从静默失败升级为显式告警。
   * 这两处曾经只在现网库里存在（历史 ALTER 的产物），init() 建不出它们，
   * 换机/重建库后 insertGifts 与 upsertStreamer 会抛错，而调用方的 catch 只打一行日志，
   * 结果是礼物与场次数据静默丢失、界面上看不出来。
   */
  try {
    const required = [
      { table: 'gift_icons', sql: `SELECT 1 FROM gift_icons LIMIT 1` },
      { table: 'gift_icons', sql: `SELECT icon_url FROM gift_icons LIMIT 1` },
      { table: 'streamers', sql: `SELECT sec_uid FROM streamers LIMIT 1` },
      { table: 'sessions', sql: `SELECT online_peak FROM sessions LIMIT 1` },
      // 头像列：缺了会让个人中心读/写头像直接报错（POST /api/user/avatar、GET /api/user/info）
      { table: 'dashboard_users', sql: `SELECT avatar FROM dashboard_users LIMIT 1` }
    ];
    for (const chk of required) {
      try { d.prepare(chk.sql).get(); } catch (e) {
        console.error(`[db][自检失败] ${chk.table} 结构不完整（${e.message}）—— 依赖它的写入/读取会失败，请检查建表逻辑`);
      }
    }
  } catch (e) {
    console.error('[db][自检异常]', e.message);
  }
  console.log('[db] SQLite 表结构初始化完成');
  // 回填已结束场次的聚合数据
  try {
    const { comboDedupGifts } = require('./lib/gift-utils.js');
    // 需要回填的两种情形：
    //   1) agg_* 还没算过（agg_gifts IS NULL 或 0）
    //   2) 有弹幕但 session_timeline 为空 —— 历史 bug：弹幕 create_time 存的是毫秒，
    //      却被当作秒传给 strftime，算出 NULL，插入违反 NOT NULL 导致整段聚合回滚，
    //      于是所有场次的时间线都是空的。修好后在这里把历史场次补建回来。
    /*
     * 回填条件要精确，否则会掩盖问题：
     *   - `agg_gifts = 0` 不能单独作为条件 —— **没有礼物的场次** agg_gifts 天然是 0，
     *     会被每次启动都"回填"一遍（实测每次重启都打印"回填 7 个场次"，其中 4 个是这种），
     *     既浪费又把"真的漏写"混在一起看不出来；
     *   - 真正需要回填的是：有礼物明细但 agg_gifts 仍为 0、弹幕明细存在而 agg_danmaku 为 0、
     *     或弹幕存在但时间线为空（历史 bug 的那批）。
     */
    const pending = d.prepare(`
      SELECT id FROM sessions
      WHERE end_time IS NOT NULL
        AND (
          (agg_gifts IS NULL)
          OR ((SELECT COUNT(*) FROM gifts WHERE session_id = sessions.id) > 0
              AND COALESCE(agg_gifts, 0) = 0 AND COALESCE(agg_diamonds, 0) = 0)
          OR ((SELECT COUNT(*) FROM danmaku WHERE session_id = sessions.id) > 0
              AND COALESCE(agg_danmaku, 0) = 0)
          OR ((SELECT COUNT(*) FROM danmaku WHERE session_id = sessions.id) > 0
              AND (SELECT COUNT(*) FROM session_timeline WHERE session_id = sessions.id) = 0)
        )
    `).all();
    if (pending.length > 0) {
      console.log(`[db] 回填 ${pending.length} 个场次的聚合数据...`);
      for (const { id: sid } of pending) {
        bridgeAnonymousIdentity(sid);
        const rawGifts = d.prepare('SELECT * FROM gifts WHERE session_id = ? ORDER BY id').all(sid);
        const deduped = comboDedupGifts(rawGifts);
        const agg_gifts = deduped.reduce((s, g) => s + (g.repeat_count || 1), 0);
        const agg_diamonds = deduped.reduce((s, g) => s + (g.total_diamonds || 0), 0);
        const dmRow = d.prepare('SELECT COUNT(*) as cnt FROM danmaku WHERE session_id = ?').get(sid);
        // 用户口径：只算送礼人数，不含发言者（见 recomputeSessionAggregates 注释）
        const agg_users = d.prepare("SELECT COUNT(DISTINCT user_sec_uid) AS c FROM gifts WHERE session_id = ? AND user_sec_uid IS NOT NULL AND user_sec_uid <> ''").get(sid).c || 0;
        d.prepare('UPDATE sessions SET agg_gifts=?, agg_diamonds=?, agg_danmaku=?, agg_users=? WHERE id=?')
          .run(agg_gifts, agg_diamonds, dmRow.cnt, agg_users, sid);
        // 预聚合表（含时间线）：补建历史场次
        try { await buildPrecomputed(d, sid, deduped); }
        catch (e) { console.error(`[db] 回填 session ${sid} 预聚合失败:`, e.message); }
      }
      console.log(`[db] 聚合数据回填完成`);
    }
    /*
     * 自检：回填之后仍然存在"有明细但没有累计值"的场次就显式告警。
     * session 293 那类问题的可怕之处是"看起来正常"（stats_* 有值、页面也能打开），
     * 只有做全量统计时才会少算 —— 必须在启动日志里留下痕迹。
     */
    const stillBad = d.prepare(`
      SELECT s.id FROM sessions s
      WHERE s.end_time IS NOT NULL
        AND (
          ((SELECT COUNT(*) FROM gifts WHERE session_id = s.id) > 0
           AND COALESCE(s.agg_gifts, 0) = 0 AND COALESCE(s.agg_diamonds, 0) = 0)
          OR ((SELECT COUNT(*) FROM danmaku WHERE session_id = s.id) > 0
              AND COALESCE(s.agg_danmaku, 0) = 0)
        )
    `).all();
    if (stillBad.length > 0) {
      console.error(`[db][自检] ${stillBad.length} 个已结束场次的累计值仍为空：${stillBad.map((r) => r.id).join(', ')} —— 按场次统计会少算这些场次`);
    }

    /*
     * 一次性迁移 + 自愈：给"有明细但汇总表里没有记录"的已结束场次补建。
     * 判断条件刻意是"有明细却没有汇总"而不是"汇总表为空" ——
     * 后者只在首次迁移时成立，之后任何一次写入失败（例如我这次改坏过的
     * buildOverviewTotals 调用）都会留下永久缺口。这里每次启动都补，代价只有一次小查询。
     * 完全没有礼物也没有弹幕的场次不会是候选（否则每次启动都要重算一遍）。
     */
    const missingTotals = d.prepare(`
      SELECT s.id FROM sessions s
      WHERE s.end_time IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM session_user_gift_totals t WHERE t.session_id = s.id)
        AND ((SELECT COUNT(*) FROM gifts WHERE session_id = s.id) > 0
             OR (SELECT COUNT(*) FROM danmaku WHERE session_id = s.id) > 0)
      ORDER BY s.id
    `).all();
    if (missingTotals.length > 0) {
      const { comboDedupGifts } = require('./lib/gift-utils.js');
      const t0 = Date.now();
      const prepGifts = d.prepare('SELECT * FROM gifts WHERE session_id = ? ORDER BY id');
      const run = d.transaction(() => {
        for (const { id: sid } of missingTotals) buildOverviewTotals(d, sid, comboDedupGifts(prepGifts.all(sid)));
      });
      run();
      console.log(`[db] 补建总览汇总表：${missingTotals.length} 个场次（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
    }
  } catch (e) {
    console.error('[db] 回填聚合数据失败:', e.message);
  }

  // 种子：默认管理员与游客账号（仅当表为空时）
  try {
    const userCount = d.prepare('SELECT COUNT(*) c FROM dashboard_users').get().c;
    if (userCount === 0) {
      // 种子口令用 scrypt+盐（lib/password.js）；旧库里的无盐 sha256 仍能登录，
      // 成功登录一次后由 lib/routes/auth.js 自动升级。
      const passwordLib = require('./lib/password');
      const ins = d.prepare('INSERT INTO dashboard_users (username, password, role, enabled) VALUES (?, ?, ?, 1)');
      ins.run('admin', passwordLib.hashPassword('123456'), 'R_SUPER');
      ins.run('guest', passwordLib.hashPassword('123456'), 'R_GUEST');
      console.log('[db] 已创建默认账号: admin / guest (密码 123456 —— 请尽快在「用户管理」里改掉)');
    }
  } catch (e) {
    console.error('[db] 初始化账号失败:', e.message);
  }

  // 到这里建表/补列/回填/种子都完成了，后续再调 init() 直接返回
  /*
   * ============================================================
   * 菜单 / 角色 / 权限（可视化配置的**数据底座**）
   * ============================================================
   *
   * 阶段一：只建表 + 把现有菜单和角色灌进去，**不改任何鉴权逻辑**。
   * 现在鉴权还是 auth-guard.js 里硬编码的 `role === 'R_SUPER'`，
   * 新表只是"数据库里有了这份清单"，页面能读、能比对，但还不生效。
   *
   * 为什么要分阶段：一旦让新表接管鉴权，任何一处漏配就是"所有人看不到菜单"
   * 或"越权"，必须单独一轮 + 回滚方案。
   */
  try {
    d.exec(`
      CREATE TABLE IF NOT EXISTS menu_items (
        key        TEXT PRIMARY KEY,
        title      TEXT NOT NULL,
        path       TEXT,
        icon       TEXT,
        parent_key TEXT,
        sort       INTEGER DEFAULT 100,
        visible    INTEGER DEFAULT 1,
        hidden     INTEGER DEFAULT 0,
        menu_type  TEXT DEFAULT 'menu',   -- directory / menu / button
        perms      TEXT,                  -- 权限标识，如 system:menu:add
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS roles (
        key   TEXT PRIMARY KEY,
        name  TEXT NOT NULL,
        note  TEXT
      );

      CREATE TABLE IF NOT EXISTS role_menus (
        role_key TEXT NOT NULL,
        menu_key TEXT NOT NULL,
        can_view INTEGER DEFAULT 1,
        PRIMARY KEY (role_key, menu_key)
      );

      CREATE TABLE IF NOT EXISTS role_actions (
        role_key   TEXT NOT NULL,
        action_key TEXT NOT NULL,
        PRIMARY KEY (role_key, action_key)
      );
    `);

    /*
     * 补列：ar td.pro 的菜单表有「菜单类型 / 权限标识 / 编辑时间」，
     * 我们第一版没有。这里给老库 ALTER 补上（幂等），并回填类型：
     *   有子级的 = directory（目录），没有子级的 = menu（菜单）。
     */
    /*
     * 礼物价格页要按 gift_name 做聚合（45 万行）——没有这个索引时是
     * => SCAN gifts + USE TEMP B-TREE FOR GROUP BY，接口 2.7 秒。
     * 建了之后走 COVERING INDEX，降到 ~1.8 秒；再配合 /api/gift-prices 的 60 秒缓存，
     * 二次访问是毫秒级。CREATE INDEX IF NOT EXISTS 幂等，老库首次启动会自动补。
     */
    try {
      d.exec('CREATE INDEX IF NOT EXISTS idx_gifts_gift_name ON gifts(gift_name)');
    } catch (e) {
      console.warn('[db] 建 gift_name 索引失败（不影响使用）:', e.message);
    }
    try {
      const cols = d.prepare('PRAGMA table_info(menu_items)').all().map((c) => c.name);
      for (const [name, ddl] of [
        ['menu_type', "ALTER TABLE menu_items ADD COLUMN menu_type TEXT DEFAULT 'menu'"],
        ['perms', 'ALTER TABLE menu_items ADD COLUMN perms TEXT'],
        ['updated_at', 'ALTER TABLE menu_items ADD COLUMN updated_at TEXT']
      ]) {
        if (!cols.includes(name)) d.exec(ddl);
      }
      d.exec(`
        UPDATE menu_items SET menu_type = 'directory'
         WHERE key IN (SELECT DISTINCT parent_key FROM menu_items WHERE IFNULL(parent_key,'') <> '');
        UPDATE menu_items SET updated_at = datetime('now','localtime') WHERE IFNULL(updated_at,'') = '';
      `);
    } catch (e) {
      console.warn('[db] 菜单表补列失败（不影响使用）:', e.message);
    }

    // ---- 灌基础数据（INSERT OR IGNORE：用户改过就不覆盖）----
    const seedMenus = [
      ['DouyinLiveData', '抖音直播数据', '/douyin', 'ri:live-line', null, 10, 1, 0, 'directory', null],
      ['DouyinDashboard', '总览', '/douyin/dashboard', 'ri:pie-chart-2-line', 'DouyinLiveData', 11, 1, 0],
      ['DouyinRooms', '房间管理', '/douyin/rooms', 'ri:live-line', 'DouyinLiveData', 12, 1, 0],
      ['DouyinSessions', '场次详情', '/douyin/sessions', 'ri:file-list-3-line', 'DouyinLiveData', 13, 1, 0],
      ['DouyinTrends', '趋势分析', '/douyin/trends', 'ri:line-chart-line', 'DouyinLiveData', 14, 1, 0],
      ['DouyinCombined', '数据合并查看', '/douyin/combined', 'ri:table-2', 'DouyinLiveData', 15, 1, 0],
      ['DouyinGiftPrices', '礼物价格', '/douyin/gift-prices', 'ri:price-tag-3-line', 'DouyinLiveData', 16, 1, 0],
      ['DouyinSearch', '信息查询', '/douyin/search', 'ri:search-line', 'DouyinLiveData', 17, 1, 0],
      ['DouyinStatus', '状态监控', '/douyin/status', 'ri:heart-pulse-line', 'DouyinLiveData', 18, 1, 0],
      ['DouyinNotify', '通知管理', '/douyin/notify', 'ri:notification-3-line', 'DouyinLiveData', 19, 1, 0],
      ['SystemManage', '系统管理', '/system', 'ri:settings-3-line', null, 90, 1, 0, 'directory', null],
      ['SystemUsers', '用户管理', '/system/user', 'ri:user-settings-line', 'SystemManage', 91, 1, 0, 'menu', 'system:user:list'],
      ['SystemRoles', '角色管理', '/system/role', 'ri:shield-user-line', 'SystemManage', 92, 1, 0, 'menu', 'system:role:list'],
      ['SystemMenus', '菜单管理', '/system/menu', 'ri:menu-line', 'SystemManage', 93, 1, 0, 'menu', 'system:menu:list'],
      ['UserCenter', '个人中心', '/douyin/account', 'ri:user-line', null, 900, 1, 0]
    ];
    /*
     * 注意：seedMenus 里的行长度不一致 —— 目录/带权限的行是 10 列
     * （多 menu_type、perms），普通菜单是 8 列。
     * 原来 SQL 只写了 8 个占位符，喂 10 列的行时 better-sqlite3 直接抛
     * "Too many parameter values were provided"，整个 try 被 catch 吞掉，
     * 结果 menu_items / roles 一条都没灌进去（后端起得来，但菜单管理页全空）。
     * 这里按 10 列展开，缺的用默认值补齐。
     */
    const insMenu = d.prepare(
      'INSERT OR IGNORE INTO menu_items (key,title,path,icon,parent_key,sort,visible,hidden,menu_type,perms) VALUES (?,?,?,?,?,?,?,?,?,?)'
    );
    for (const m of seedMenus) {
      const [key, title, p, icon, parent, sort, visible, hidden, type = 'menu', perms = null] = m;
      insMenu.run(key, title, p, icon, parent, sort, visible, hidden, type, perms);
    }

    /*
     * 老库修正：早期灌进去的是 `/douyin/system/...`（压根不存在的路由，
     * 真正的路由是 /system、/system/user、/system/role、/system/menu）。
     * INSERT OR IGNORE 改不了已有行，这里只在「还是那个错值」时才改，
     * 用户自己改过的路径不会被覆盖。
     */
    d.exec(`
      UPDATE menu_items SET path = '/system'      WHERE key = 'SystemManage' AND path = '/douyin/system';
      UPDATE menu_items SET path = '/system/user' WHERE key = 'SystemUsers'  AND path = '/douyin/system/users';
      UPDATE menu_items SET path = '/system/role' WHERE key = 'SystemRoles'  AND path = '/douyin/system/roles';
      UPDATE menu_items SET path = '/system/menu' WHERE key = 'SystemMenus'  AND path = '/douyin/system/menus';
      /*
       * 个人中心：早期抄的是模板路径 /user-center，但本项目真实路由是 /douyin/account
       * （douyin.ts 里挂的隐藏子页）。路径对不上 → 页面权限按路径精确匹配时永远命中不了
       * → 非超管（访客）的侧边栏/路由被剪掉 → 点「个人中心」被弹回首页。
       * 只改还是旧值的那行，用户自己配过的路径不覆盖。
       */
      UPDATE menu_items SET path = '/douyin/account' WHERE key = 'UserCenter' AND path = '/user-center';
    `);

    const insRole = d.prepare('INSERT OR IGNORE INTO roles (key,name,note) VALUES (?,?,?)');
    insRole.run('R_SUPER', '超级管理员', '全部菜单 + 全部操作');
    insRole.run('R_GUEST', '访客', '只读查看（尚未生效，等阶段四）');

    // 超管：全部菜单可见
    const insRM = d.prepare('INSERT OR IGNORE INTO role_menus (role_key,menu_key,can_view) VALUES (?,?,1)');
    for (const m of seedMenus) insRM.run('R_SUPER', m[0]);
    // 访客：只给查看类的几页（改价 / 扫码 / 重启这些都不给）
    for (const k of ['DouyinDashboard', 'DouyinSessions', 'DouyinTrends', 'DouyinCombined', 'DouyinSearch', 'DouyinDetail', 'DouyinProfile', 'UserCenter']) {
      insRM.run('R_GUEST', k);
    }

    // 操作级权限：先用字符串登记，阶段四才真正校验
    const insRA = d.prepare('INSERT OR IGNORE INTO role_actions (role_key,action_key) VALUES (?,?)');
    // 清单来自 lib/action-catalog.js：一条操作一个 key（暂停 / 删除 / 重启 等都分开）
    const { ACTION_KEYS } = require('./lib/action-catalog');
    const actions = ACTION_KEYS;
    for (const a of actions) insRA.run('R_SUPER', a);

    /*
     * 清理：场次明细页 / 用户画像页 是**带参数的路由**（/douyin/detail/:id、/douyin/profile/:uid），
     * 只能从别的页面点进去，不可能作为菜单项存在。早期种子把它们当"隐藏页"灌进了表，
     * 这里删掉；个人中心是正常菜单（改 hidden=0）。
     */
    try {
      d.prepare("DELETE FROM menu_items WHERE key IN ('DouyinDetail','DouyinProfile','DouyinPermissions','DouyinPermissionsMenus','DouyinPermissionsRoles')").run();
      d.prepare("DELETE FROM role_menus WHERE menu_key IN ('DouyinDetail','DouyinProfile','DouyinPermissions')").run();
      d.prepare("UPDATE menu_items SET hidden = 0, visible = 1, icon = COALESCE(icon,'ri:user-line') WHERE key = 'UserCenter'").run();
    } catch (e) {
      console.warn('[db] 清理参数页菜单失败（不影响使用）:', e.message);
    }

    /*
     * 两个顶级（用户反馈"没有抖音直播数据和账号管理这两个顶级"）——
     * 对**已有库**也要生效，所以这里做一次幂等重挂载；新库靠上面的种子即可。
     */
    try {
      const insTop = d.prepare(
        "INSERT OR IGNORE INTO menu_items (key,title,path,icon,parent_key,sort,visible,hidden,menu_type,perms) VALUES (?,?,?,?,?,?,1,0,'directory',NULL)"
      );
      insTop.run('DouyinLiveData', '抖音直播数据', '/douyin', 'ri:live-line', null, 10);
      d.exec("UPDATE menu_items SET parent_key = 'DouyinLiveData' WHERE key IN ('DouyinDashboard','DouyinRooms','DouyinSessions','DouyinTrends','DouyinCombined','DouyinGiftPrices','DouyinSearch','DouyinStatus')");
      d.exec("DELETE FROM menu_items WHERE key = 'AccountManage'");
      d.exec("DELETE FROM role_menus WHERE menu_key = 'AccountManage'");
      d.exec("UPDATE menu_items SET parent_key = NULL, sort = 90, menu_type = 'directory', title = '系统管理' WHERE key = 'SystemManage'");
      d.exec("UPDATE menu_items SET title = '用户管理' WHERE key = 'SystemUsers'");
      d.exec("UPDATE menu_items SET parent_key = NULL, sort = 99 WHERE key = 'UserCenter'");
      d.exec("UPDATE menu_items SET menu_type = 'menu' WHERE key = 'DouyinGiftPrices'");
      d.exec("UPDATE menu_items SET perms = COALESCE(NULLIF(perms,''),'system:user:list') WHERE key = 'SystemUsers'");
      d.exec("UPDATE menu_items SET perms = COALESCE(NULLIF(perms,''),'system:role:list') WHERE key = 'SystemRoles'");
      d.exec("UPDATE menu_items SET perms = COALESCE(NULLIF(perms,''),'system:menu:list') WHERE key = 'SystemMenus'");
    } catch (e) {
      console.warn('[db] 菜单重挂载失败（不影响使用）:', e.message);
    }

    const n = d.prepare('SELECT COUNT(*) c FROM menu_items').get().c;
    const r2 = d.prepare('SELECT COUNT(*) c FROM roles').get().c;
    console.log('[db] 菜单/权限表就绪：' + n + ' 个菜单，' + r2 + ' 个角色（阶段一，尚未接管鉴权）');
  } catch (e) {
    console.warn('[db] 菜单/权限表初始化失败（不影响采集）:', e.message);
  }

  initDone = true;
}

/** 获取/创建主播 */
async function upsertStreamer(name, roomId, avatar, secUid) {
  const d = getDb();
  // 先按 roomId 查
  if (roomId) {
    const row = d.prepare('SELECT id FROM streamers WHERE room_id = ?').get(roomId);
    if (row) {
      if (name || avatar || secUid) {
        d.prepare('UPDATE streamers SET name = COALESCE(?, name), avatar = COALESCE(?, avatar), sec_uid = COALESCE(?, sec_uid) WHERE id = ?')
          .run(name || null, avatar || null, secUid || null, row.id);
      }
      return row.id;
    }
  }
  // 次按 name 查
  if (name) {
    const row = d.prepare('SELECT id FROM streamers WHERE name = ?').get(name);
    if (row) {
      if (roomId || avatar || secUid) {
        d.prepare('UPDATE streamers SET room_id = COALESCE(?, room_id), avatar = COALESCE(?, avatar), sec_uid = COALESCE(?, sec_uid) WHERE id = ?')
          .run(roomId || null, avatar || null, secUid || null, row.id);
      }
      return row.id;
    }
  }
  // 新建
  const info = d.prepare('INSERT INTO streamers (name, room_id, avatar, sec_uid) VALUES (?, ?, ?, ?)')
    .run(name || roomId || '未知主播', roomId || null, avatar || null, secUid || null);
  return info.lastInsertRowid;
}

/** 创建新 session */
async function createSession(streamerId, roomTitle, roomId) {
  const d = getDb();
  const info = d.prepare(
    'INSERT INTO sessions (streamer_id, room_title, room_id, start_time) VALUES (?, ?, ?, datetime(\'now\',\'localtime\'))'
  ).run(streamerId, roomTitle || null, roomId || null);
  return info.lastInsertRowid;
}

/** 获取当前直播 session */
async function getCurrentSession() {
  const d = getDb();
  return d.prepare('SELECT * FROM sessions WHERE end_time IS NULL ORDER BY start_time DESC LIMIT 1').get() || null;
}

/** 结束 session */
async function endSession(sessionId, durationSeconds, filePath) {
  const d = getDb();
  d.prepare(
    'UPDATE sessions SET end_time = datetime(\'now\',\'localtime\'), duration_seconds = ?, file_path = ?, archived = 1 WHERE id = ?'
  ).run(durationSeconds || 0, filePath || null, sessionId);
  // 场次结束时计算并存储聚合数据
  await recomputeSessionAggregates(sessionId);
}


/**
 * 同场内身份桥接：把匿名行补成真实身份。
 *
 * 背景：抖音对匿名用户（点击了"神秘人"开关）不下发 secUid，id/displayId 是空或 111111。
 * 但同一个人在一场直播里可能一半时间匿名、一半时间实名（实测 581 场有 5 例，
 * 例如 `努力奋斗✓` 与 `dou1390026` 是同一个 webcastUid）。
 *
 * webcastUid 在同一场内对同一个人恒定，所以可以反查：同场次里只要这个 webcastUid
 * 有一条实名记录，就把同组所有匿名行补上它的 secUid / displayId。
 * 补完之后所有按 secUid 的聚合、跨场次合并、导出榜单都会自动算对。
 *
 * 只改「secUid 无效」的行；昵称保持原样（保留匿名痕迹，便于核对）。
 *
 * @param {number} sessionId 场次 id
 * @returns {number} 被补全的行数
 */
function bridgeAnonymousIdentity(sessionId) {
  const d = getDb();
  const TABLES = ['gifts', 'danmaku', 'members'];

  /*
   * 只在**已结束**的场次上跑。
   *
   * 场次进行中不查库的理由：
   *   ① 直播中的同场统计已经由 sessionUserKey（secUid → webcastUid）在读取时归并，
   *      不需要把历史行改名；
   *   ② 这是同步 SQLite 调用，跑在采集进程的事件循环里，一动就会堵住写库和面板；
   *   ③ 一场 8 千人时单次桥接要几十秒，而真正要补的行只有一两百行。
   *
   * 所有结束路径都会走 recomputeSessionAggregates()，桥接在那里跑一次就够。
   */
  try {
    const st = d.prepare('SELECT end_time FROM sessions WHERE id = ?').get(sessionId);
    if (!st || !st.end_time) return 0;
  } catch (e) {
    return 0;
  }

  /*
   * 第一步：先找出「需要补身份的行」，而不是「本场所有观众」。
   *
   * 原来的实现方向是反的：拿本场每个 webcast_uid（等于观众人数，实测一场 8 千人）
   * 去三张表里反问「你有没有匿名行」。而三张表都没有 webcast_uid 索引，每问一次
   * 都把本场几千行扫一遍 —— 一场 8 千人的直播，单次桥接 = 2.4 万次查询 / 33 秒，
   * 每 60 秒跑一次，直接把采集进程的 CPU 占满（worker 与面板同进程）。
   *
   * 而真正需要补的行，实测只有一两百行（场次 594：183 行 / 71 个 uid）。
   * 所以按业务语义来：需要补的就是「secUid 无效」的那些行，一次扫出来即可。
   */
  const anonRows = [];
  try {
    for (const t of TABLES) {
      const rows = d.prepare(`SELECT rowid AS rid, webcast_uid, user_sec_uid, user_display_id
        FROM ${t}
        WHERE session_id = ?
          AND (user_sec_uid IS NULL OR user_sec_uid = '' OR user_sec_uid = '111111')`).all(sessionId);
      for (const r of rows) anonRows.push({ tbl: t, rid: r.rid, webcast_uid: r.webcast_uid, user_sec_uid: r.user_sec_uid, user_display_id: r.user_display_id });
    }
  } catch (e) {
    return 0;
  }
  /* 没有匿名行 = 没有活要干，连映射表都不用建（原来这里照样要跑一次三表 UNION） */
  if (!anonRows.length) return 0;

  /* 第二步：只在本场已有的实名记录里建映射（webcast_uid → 真实身份），一次查询 */
  let map;
  try {
    map = d.prepare(`
      SELECT webcast_uid,
             MAX(user_sec_uid) sec,
             MAX(NULLIF(NULLIF(COALESCE(user_display_id,''),'111111'),'')) did
      FROM (
        SELECT webcast_uid, user_sec_uid, user_display_id FROM gifts   WHERE session_id = ? AND webcast_uid IS NOT NULL
        UNION ALL
        SELECT webcast_uid, user_sec_uid, user_display_id FROM danmaku WHERE session_id = ? AND webcast_uid IS NOT NULL
        UNION ALL
        SELECT webcast_uid, user_sec_uid, user_display_id FROM members WHERE session_id = ? AND webcast_uid IS NOT NULL
      )
      WHERE user_sec_uid IS NOT NULL AND user_sec_uid <> '' AND user_sec_uid <> '111111'
      GROUP BY webcast_uid
    `).all(sessionId, sessionId, sessionId);
  } catch (e) {
    return 0;
  }
  if (!map.length) return 0;

  const byUid = new Map();
  for (const m of map) byUid.set(m.webcast_uid, m);

  /*
   * 第三步：只把「匿名行 + 有实名记录」这一小撮挑出来，再进事务。
   * 写锁占用从 30 秒级降到毫秒级，采集那边不会再被堵住。
   */
  const todo = [];
  for (const r of anonRows) {
    const m = byUid.get(r.webcast_uid);
    if (!m) continue; // 这个 uid 本场没有实名记录，补不了，跳过
    todo.push({ r, m, did: m.did || r.user_display_id });
  }
  if (!todo.length) return 0;

  const upd = {};
  for (const t of TABLES) {
    upd[t] = d.prepare(`UPDATE ${t} SET user_sec_uid = ?, user_display_id = ? WHERE rowid = ? AND session_id = ?`);
  }
  const insLog = d.prepare(`INSERT INTO anon_bridge_log
      (session_id, tbl, row_id, old_sec_uid, old_display_id, new_sec_uid, new_display_id)
      VALUES (?,?,?,?,?,?,?)`);

  let changed = 0;
  const run = d.transaction(() => {
    for (const { r, m, did } of todo) {
      // 先记原值再改：有审计表就能精确回退
      insLog.run(sessionId, r.tbl, r.rid, r.user_sec_uid, r.user_display_id, m.sec, did);
      changed += upd[r.tbl].run(m.sec, did, r.rid, sessionId).changes || 0;
    }
  });
  try {
    run();
  } catch (e) {
    console.error('[bridge] 桥接失败，本次事务已回滚:', e.message);
    return 0;
  }
  return changed;
}

/**
 * 回退匿名身份桥接：按审计表把被改过的行还原成原始匿名值。
 *
 * @param {number} [sessionId] 只回退某个场次；不传则回退全部
 * @returns {number} 还原的行数
 */
function rollbackAnonBridge(sessionId) {
  const d = getDb();
  let logs;
  try {
    logs = sessionId
      ? d.prepare('SELECT * FROM anon_bridge_log WHERE session_id = ? ORDER BY id DESC').all(sessionId)
      : d.prepare('SELECT * FROM anon_bridge_log ORDER BY id DESC').all();
  } catch (e) {
    return 0;
  }
  if (!logs.length) return 0;
  const upd = {};
  for (const t of ['gifts', 'danmaku', 'members']) {
    upd[t] = d.prepare(`UPDATE ${t} SET user_sec_uid = ?, user_display_id = ? WHERE rowid = ?`);
  }
  let n = 0;
  const run = d.transaction(() => {
    for (const l of logs) {
      if (!upd[l.tbl]) continue;
      upd[l.tbl].run(l.old_sec_uid, l.old_display_id, l.row_id);
      n++;
    }
    if (sessionId) d.prepare('DELETE FROM anon_bridge_log WHERE session_id = ?').run(sessionId);
    else d.prepare('DELETE FROM anon_bridge_log').run();
  });
  run();
  return n;
}

/**
 * 重算某个场次的聚合数据（agg_* + 预聚合表）。
 *
 * 抽成公共函数的原因：**"结束场次"有好几条路径**，原来只有 endSession() 会算 agg_*，
 * 而 lib/worker/connection.js 在"同房间重新开播"时是直接
 *   `UPDATE sessions SET end_time = ... WHERE room_id = ? AND end_time IS NULL`
 * —— 那条路径不会写 agg_*。实测后果：session 293 已结束却 agg_* 全为 0
 * （stats_gift/stats_danmaku 有值、明细也在），任何"只读 agg_*"的统计都会静默漏掉它。
 * 现在所有结束路径都调这里，启动时的回填仍作为兜底。
 *
 * @returns {Promise<{ok: boolean, aggGifts?: number, aggDanmaku?: number, error?: string}>}
 */
async function recomputeSessionAggregates(sessionId) {
  const d = getDb();
  try {
    // 先把同场内的匿名行桥接成真实身份，后续所有按 secUid 的口径才准
    const bridged = bridgeAnonymousIdentity(sessionId);
    if (bridged) console.log(`[agg] session ${sessionId} 匿名身份桥接：补全 ${bridged} 行`);
    const { comboDedupGifts } = require('./lib/gift-utils.js');
    const rawGifts = d.prepare('SELECT * FROM gifts WHERE session_id = ? ORDER BY id').all(sessionId);
    const deduped = comboDedupGifts(rawGifts);
    const agg_gifts = deduped.reduce((s, g) => s + (g.repeat_count || 1), 0);
    const agg_diamonds = deduped.reduce((s, g) => s + (g.total_diamonds || 0), 0);
    const dmRow = d.prepare('SELECT COUNT(*) as cnt FROM danmaku WHERE session_id = ?').get(sessionId);
    /*
     * 用户口径：**只算送礼人数，不含发言者**（用户 2026-11-27 明确）。
     * 原来算的是「送礼 ∪ 发言」，导致同一场次直播中（liveAggregates.users，纯送礼）
     * 与下播后（agg_users，含发言）显示不一致 —— 实测 487 场 321 vs 402。
     */
    const agg_users = d.prepare("SELECT COUNT(DISTINCT user_sec_uid) AS c FROM gifts WHERE session_id = ? AND user_sec_uid IS NOT NULL AND user_sec_uid <> ''").get(sessionId).c || 0;
    d.prepare('UPDATE sessions SET agg_gifts=?, agg_diamonds=?, agg_danmaku=?, agg_users=? WHERE id=?')
      .run(agg_gifts, agg_diamonds, dmRow.cnt, agg_users, sessionId);
    // 写入预聚合表
    await buildPrecomputed(d, sessionId, deduped);
    // 总览页用的全量按场次汇总（不含网络请求，可安全用于启动时批量回填）
    buildOverviewTotals(d, sessionId, deduped, dmRow.cnt);
    // 自检：有明细却算出 0，说明数据异常，必须显式报出来而不是静默
    if (rawGifts.length > 0 && agg_gifts === 0) {
      console.warn(`[agg][自检] session ${sessionId} 有 ${rawGifts.length} 条礼物明细，但去重后礼物数为 0 —— 请检查连击数据`);
    }
    return { ok: true, aggGifts: agg_gifts, aggDanmaku: dmRow.cnt };
  } catch (e) {
    console.error(`[agg] session ${sessionId} 聚合计算失败:`, e.message);
    return { ok: false, error: e.message };
  }
}

/**
 * 写入"总览页用的按场次全量汇总"三张表。
 *
 * 刻意**不包含任何网络请求**（buildPrecomputed 里有补头像的远端调用），
 * 因为启动时的历史批量回填会跑几百次；这里只用已去重的礼物数组 + 一次弹幕聚合查询。
 *
 * @param {object} d better-sqlite3 实例
 * @param {number} sessionId 场次 id
 * @param {Array} dedupedGifts 已连击去重的礼物
 * @param {number} [aggDanmaku] 已知的弹幕总数（不传则现查）
 */
function buildOverviewTotals(d, sessionId, dedupedGifts, aggDanmaku) {
  d.prepare('DELETE FROM session_user_gift_totals WHERE session_id = ?').run(sessionId);
  d.prepare('DELETE FROM session_user_danmaku_totals WHERE session_id = ?').run(sessionId);
  d.prepare('DELETE FROM session_gift_type_totals WHERE session_id = ?').run(sessionId);

  // ① 用户礼物总计（全量，不截断）
  const userMap = {};
  const giftTypeMap = {};
  for (const g of dedupedGifts || []) {
    const uid = g.user_sec_uid || '';
    const nick = g.nickname || '';
    // 单场归并键：匿名用户靠 webcast_uid 区分，否则所有人共用 '111111' 被合并
    const key = sessionUserKey(g);
    const av = g.avatar_url || g.avatar || null;
    if (!userMap[key]) userMap[key] = { user_sec_uid: uid, webcast_uid: g.webcast_uid || null, nickname: nick, avatar_url: av, total_diamonds: 0, gift_count: 0, _rows: [] };
    if (!userMap[key].webcast_uid && g.webcast_uid) userMap[key].webcast_uid = g.webcast_uid;
    // 昵称/头像先全收着，循环结束后用 pickDisplayUser 统一挑（真名优先，和榜单/主播榜同一套规则）
    userMap[key]._rows.push({ nickname: nick, avatar_url: av });
    userMap[key].total_diamonds += g.total_diamonds || 0;
    userMap[key].gift_count += g.repeat_count || 1;

    const gk = g.gift_name || '';
    if (!giftTypeMap[gk]) giftTypeMap[gk] = { gift_count: 0, diamonds: 0 };
    giftTypeMap[gk].gift_count += g.repeat_count || 1;
    giftTypeMap[gk].diamonds += g.total_diamonds || 0;
  }
  // 昵称统一走 pickDisplayUser：真名优先，名字和头像取同一条记录
  for (const u of Object.values(userMap)) {
    const picked = pickDisplayUser(u._rows || []);
    u.nickname = picked.nickname || u.nickname || '';
    u.avatar_url = picked.avatar_url || null;
    delete u._rows;
  }
  const insU = d.prepare('INSERT INTO session_user_gift_totals (session_id, user_sec_uid, webcast_uid, nickname, avatar_url, total_diamonds, gift_count) VALUES (?,?,?,?,?,?,?)');
  for (const u of Object.values(userMap)) insU.run(sessionId, u.user_sec_uid, u.webcast_uid || null, u.nickname, u.avatar_url, u.total_diamonds, u.gift_count);

  const insT = d.prepare('INSERT INTO session_gift_type_totals (session_id, gift_name, gift_count, diamonds) VALUES (?,?,?,?)');
  for (const [name, v] of Object.entries(giftTypeMap)) if (name) insT.run(sessionId, name, v.gift_count, v.diamonds);

  // ② 用户弹幕总计（全量，不截断；与 session_danmaku_ranking 的区别就是没有 LIMIT）
  const dmRows = d
    .prepare(
      `SELECT COALESCE(user_sec_uid,'') user_sec_uid, COALESCE(NULLIF(webcast_uid,''),'') webcast_uid,
              COALESCE(nickname,'') nickname,
              MAX(avatar) avatar, COUNT(*) msg_count
       FROM danmaku WHERE session_id = ?
       GROUP BY user_sec_uid, nickname, COALESCE(NULLIF(webcast_uid,''),'')`
    )
    .all(sessionId);
  const insD = d.prepare('INSERT INTO session_user_danmaku_totals (session_id, user_sec_uid, webcast_uid, nickname, avatar, msg_count) VALUES (?,?,?,?,?,?)');
  for (const r of dmRows) insD.run(sessionId, r.user_sec_uid, r.webcast_uid || null, r.nickname, r.avatar, r.msg_count);

  return { users: Object.keys(userMap).length, giftTypes: Object.keys(giftTypeMap).length, danmakuUsers: dmRows.length, aggDanmaku };
}


/** 构建预聚合数据并写入表 */
async function buildPrecomputed(d, sessionId, dedupedGifts) {
  d.prepare('DELETE FROM session_gift_ranking WHERE session_id = ?').run(sessionId);
  d.prepare('DELETE FROM session_anchor_ranking WHERE session_id = ?').run(sessionId);
  d.prepare('DELETE FROM session_danmaku_ranking WHERE session_id = ?').run(sessionId);
  d.prepare('DELETE FROM session_gift_details WHERE session_id = ?').run(sessionId);
  d.prepare('DELETE FROM session_timeline WHERE session_id = ?').run(sessionId);

  // 礼物排行 top20
  const giftUserMap = {};
  for (const g of dedupedGifts) {
    const uid = sessionUserKey(g);
    const av = g.avatar_url || g.avatar || null;
    if (!giftUserMap[uid]) giftUserMap[uid] = { nickname: g.nickname, avatar_url: av, user_sec_uid: g.user_sec_uid, webcast_uid: g.webcast_uid || null, total_diamonds: 0, gift_count: 0, _rows: [] };
    if (!giftUserMap[uid].webcast_uid && g.webcast_uid) giftUserMap[uid].webcast_uid = g.webcast_uid;
    if (g.nickname) giftUserMap[uid]._rows.push({ nickname: g.nickname, avatar_url: av });
    giftUserMap[uid].total_diamonds += g.total_diamonds || 0;
    giftUserMap[uid].gift_count += g.repeat_count || 1;
  }
  // 昵称统一走 pickDisplayUser：真名优先，名字和头像取同一条记录
  for (const u of Object.values(giftUserMap)) {
    if (!u._rows || !u._rows.length) continue;
    const picked = pickDisplayUser(u._rows);
    u.nickname = picked.nickname || u.nickname || '';
    u.avatar_url = picked.avatar_url || null;
    delete u._rows;
  }
  const giftRanking = Object.values(giftUserMap).sort((a, b) => b.total_diamonds - a.total_diamonds).slice(0, 20);
  // 补全缺失的头像：从 gifts 表按 uid/nickname 查
  try {
    const avRows = d.prepare('SELECT DISTINCT user_sec_uid, nickname, avatar FROM gifts WHERE session_id = ? AND avatar IS NOT NULL').all(sessionId);
    const uidAvMap = {}, nickAvMap = {};
    for (const r of avRows) { if (r.user_sec_uid) uidAvMap[r.user_sec_uid] = r.avatar; nickAvMap[r.nickname] = r.avatar; }
    for (const g of giftRanking) { if (!g.avatar_url) g.avatar_url = uidAvMap[g.user_sec_uid] || nickAvMap[g.nickname] || null; }
  } catch (e) {}
  const insGR = d.prepare('INSERT INTO session_gift_ranking (session_id, rank, nickname, avatar_url, user_sec_uid, webcast_uid, total_diamonds, gift_count) VALUES (?,?,?,?,?,?,?,?)');
  giftRanking.forEach((g, i) => insGR.run(sessionId, i + 1, g.nickname, g.avatar_url, g.user_sec_uid, g.webcast_uid || null, g.total_diamonds, g.gift_count));

  // 主播排名
  /*
   * 补录礼物可能只有 to_nickname、没有 to_user_sec_uid：先按昵称映射回真实主播，
   * 映射不到又只是些匿名占位名，就别让它变成一个"多出来的主播"。
   */
  const nickToAnchor = {};
  for (const g of dedupedGifts) {
    const name = String(g.to_nickname || '').trim();
    if (!name || !g.to_user_sec_uid) continue;
    if (!nickToAnchor[name] || (!nickToAnchor[name].avatar && g.to_avatar)) {
      nickToAnchor[name] = { sec: g.to_user_sec_uid, avatar: g.to_avatar || '' };
    }
  }
  const anchorMap = {};
  for (const g of dedupedGifts) {
    const nick = String(g.to_nickname || '').trim();
    const mapped = nick ? nickToAnchor[nick] : null;
    /* 主播榜只认真实 secUid；没有 to_user_sec_uid 的礼物是送给主直播间的，不上榜
       （用户 2026-11-27 明确）—— 与 computeAnchorGifters 同一口径 */
    const sec = g.to_user_sec_uid || (mapped && mapped.sec) || '';
    if (!sec) continue;
    const key = sec;
    if (!anchorMap[key]) anchorMap[key] = { anchor_sec_uid: sec, anchor_name: nick, anchor_avatar: g.to_avatar || (mapped && mapped.avatar) || null, total_diamonds: 0, gift_count: 0, users: new Set() };
    if (!anchorMap[key].anchor_avatar) anchorMap[key].anchor_avatar = g.to_avatar || (mapped && mapped.avatar) || null;
    anchorMap[key].total_diamonds += g.total_diamonds || 0;
    anchorMap[key].gift_count += g.repeat_count || 1;
    if (g.nickname) anchorMap[key].users.add(g.nickname);
    if (g.to_nickname && !anchorMap[key].anchor_name) anchorMap[key].anchor_name = g.to_nickname;
  }
  // 补全主播头像：优先用"本场他自己发言/送礼时的头像"（和礼物排行同一套 getAvatarBySecUid），
  // 因为 to_avatar 可能是抖音给匿名用户下发的"神秘人"占位图。
  try {
    const { getAvatarBySecUid } = require('./lib/avatar-utils.js');
    for (const a of Object.values(anchorMap)) {
      if (!a.anchor_sec_uid) continue;
      const local = getAvatarBySecUid(d, sessionId, a.anchor_sec_uid);
      if (local) a.anchor_avatar = local;
    }
    const { fetchUserBySecUid } = require('../../douyin-user');
    const missing = Object.values(anchorMap).filter(a => !a.anchor_avatar && a.anchor_sec_uid);
    if (missing.length > 0) {
      await Promise.all(missing.map(async a => {
        try {
          const info = await fetchUserBySecUid(a.anchor_sec_uid);
          if (info && info.avatar) a.anchor_avatar = info.avatar;
        } catch (e) {}
      }));
    }
  } catch (e) {}
  const insAR = d.prepare('INSERT INTO session_anchor_ranking (session_id, anchor_sec_uid, anchor_name, anchor_avatar, total_diamonds, gift_count, user_count) VALUES (?,?,?,?,?,?,?)');
  for (const a of Object.values(anchorMap)) {
    insAR.run(sessionId, a.anchor_sec_uid, a.anchor_name, a.anchor_avatar, a.total_diamonds, a.gift_count, a.users.size);
  }

  // 弹幕排行 top30
  const danmakuRanking = d.prepare('SELECT nickname, avatar, user_sec_uid, COUNT(*) as msg_count FROM danmaku WHERE session_id = ? AND nickname IS NOT NULL GROUP BY user_sec_uid ORDER BY msg_count DESC LIMIT 30').all(sessionId);
  const insDR = d.prepare('INSERT INTO session_danmaku_ranking (session_id, rank, nickname, avatar, user_sec_uid, msg_count) VALUES (?,?,?,?,?,?)');
  danmakuRanking.forEach((d, i) => insDR.run(sessionId, i + 1, d.nickname, d.avatar, d.user_sec_uid, d.msg_count));

  // 礼物明细
  const giftDetailMap = {};
  for (const g of dedupedGifts) {
    /*
     * 用户部分必须用 sessionUserKey（secUid → webcastUid → 昵称）：同场两个「神秘人四阶」
     * 都没有 secUid，按昵称分组会并成一个人，弹窗点谁都看到同一份混合明细（场次 589）。
     */
    const key = sessionUserKey(g) + '\x00' + (g.gift_name || '') + '\x00' + (g.to_nickname || '');
    const av = g.avatar_url || g.avatar || null;
    if (!giftDetailMap[key]) giftDetailMap[key] = { nickname: g.nickname, user_sec_uid: g.user_sec_uid, webcast_uid: g.webcast_uid || null, gift_name: g.gift_name, to_nickname: g.to_nickname, total_diamonds: 0, count: 0, avatar_url: av, gift_icon: null, create_time: g.create_time || 0 };
    if (!giftDetailMap[key].webcast_uid && g.webcast_uid) giftDetailMap[key].webcast_uid = g.webcast_uid;
    if (g.nickname && !g.nickname.startsWith('神秘人')) { giftDetailMap[key].nickname = g.nickname; if (av) giftDetailMap[key].avatar_url = av; }
    giftDetailMap[key].total_diamonds += g.total_diamonds || 0;
    giftDetailMap[key].count += g.repeat_count || 1;
    if ((g.create_time || 0) > giftDetailMap[key].create_time) giftDetailMap[key].create_time = g.create_time;
  }
  const details = Object.values(giftDetailMap);
  try {
    const avRows = d.prepare('SELECT DISTINCT nickname, avatar FROM gifts WHERE session_id = ? AND avatar IS NOT NULL').all(sessionId);
    const avatarMap = {}; for (const r of avRows) avatarMap[r.nickname] = r.avatar;
    for (const dt of details) { if (!dt.avatar_url) dt.avatar_url = avatarMap[dt.nickname] || null; }
  } catch (e) {}
  try {
    const iconRows = d.prepare('SELECT DISTINCT gift_name, icon FROM gifts WHERE session_id = ? AND icon IS NOT NULL').all(sessionId);
    const iconMap = {}; for (const r of iconRows) iconMap[r.gift_name] = r.icon;
    const giftIconNames = [...new Set(details.filter(dt => !iconMap[dt.gift_name]).map(dt => dt.gift_name))];
    const giftIconMap = {};
    if (giftIconNames.length) {
      for (const name of giftIconNames) {
        let gi = d.prepare('SELECT icon_url FROM gift_icons WHERE name = ?').get(name);
        if (!gi) gi = d.prepare("SELECT icon_url FROM gift_icons WHERE REPLACE(REPLACE(name,'邮轮','游轮'),'游轮','邮轮') = ? OR name LIKE ?").get(name, '%' + name.replace(/[·\s]/g, '') + '%');
        if (gi) giftIconMap[name] = gi.icon_url;
      }
    }
    for (const dt of details) dt.gift_icon = iconMap[dt.gift_name] || giftIconMap[dt.gift_name] || null;
  } catch (e) {}
  try { d.exec('ALTER TABLE session_gift_details ADD COLUMN to_user_sec_uid TEXT'); } catch (e) {}
  try { d.exec('ALTER TABLE session_gift_details ADD COLUMN webcast_uid TEXT'); } catch (e) {}
  const insGD = d.prepare('INSERT INTO session_gift_details (session_id, nickname, user_sec_uid, to_user_sec_uid, webcast_uid, gift_name, to_nickname, total_diamonds, count, avatar_url, gift_icon, create_time) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const dt of details) insGD.run(sessionId, dt.nickname, dt.user_sec_uid, dt.to_user_sec_uid || null, dt.webcast_uid || null, dt.gift_name, dt.to_nickname, dt.total_diamonds, dt.count, dt.avatar_url, dt.gift_icon, dt.create_time);

  // 时间线
  //
  // 注意：create_time 存的是**毫秒**时间戳（13 位），而 SQLite 的 'unixepoch'
  // 按「秒」解析 —— 直接传毫秒会超出可表示日期范围而返回 NULL。
  // 历史上这里就是直接传的，导致 session_timeline.time 违反 NOT NULL，
  // 每场直播结束都报「聚合计算失败」，所有场次的时间线全是空的。
  // 这里统一按毫秒/秒自适应，并且时间解析不出来时跳过该点而不是整段失败。
  const toMinuteKey = (ts) => {
    const n = typeof ts === 'number' ? ts : Number(ts);
    if (!Number.isFinite(n) || n <= 0) return null;
    const dd = new Date(n > 1e12 ? n : n * 1000);
    if (Number.isNaN(dd.getTime())) return null;
    const p = (x) => String(x).padStart(2, '0');
    return `${dd.getFullYear()}-${p(dd.getMonth() + 1)}-${p(dd.getDate())} ${p(dd.getHours())}:${p(dd.getMinutes())}:00`;
  };

  const timeLineMap = {};
  for (const g of dedupedGifts) {
    const timeKey = toMinuteKey(g.create_time);
    if (!timeKey) continue;
    if (!timeLineMap[timeKey]) timeLineMap[timeKey] = { time: timeKey, gifts: 0, diamonds: 0 };
    timeLineMap[timeKey].gifts += g.repeat_count || 1;
    timeLineMap[timeKey].diamonds += g.total_diamonds || 0;
  }
  const danmakuTimeline = d.prepare(`
    SELECT strftime('%Y-%m-%d %H:%M:00',
             CASE WHEN create_time > 1000000000000 THEN create_time / 1000.0 ELSE create_time END,
             'unixepoch', 'localtime') AS time,
           COUNT(*) AS danmaku
    FROM danmaku WHERE session_id = ?
    GROUP BY time HAVING time IS NOT NULL ORDER BY time
  `).all(sessionId);
  for (const t of danmakuTimeline) {
    if (!t.time) continue;
    if (!timeLineMap[t.time]) timeLineMap[t.time] = { time: t.time, gifts: 0, diamonds: 0 };
    timeLineMap[t.time].danmaku = t.danmaku;
  }
  const insTL = d.prepare('INSERT INTO session_timeline (session_id, time, gifts, diamonds, danmaku) VALUES (?,?,?,?,?)');
  for (const t of Object.values(timeLineMap).sort((a, b) => (a.time || '').localeCompare(b.time || ''))) {
    if (!t || !t.time) continue;   // 兜底：时间算不出来就跳过，不让整段聚合失败
    insTL.run(sessionId, t.time, t.gifts, t.diamonds, t.danmaku || 0);
  }
  console.log(`[endSession] 预聚合写入完成, session=${sessionId}（时间线 ${Object.keys(timeLineMap).length} 个点）`);
}

/** 更新 session 统计（增量） */
async function updateSessionStats(sessionId, stats) {
  if (!stats) return;
  const d = getDb();
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(stats)) {
    if (['danmaku', 'gift', 'like', 'member', 'follow', 'social'].includes(k) && v != null) {
      sets.push(`stats_${k} = COALESCE(stats_${k}, 0) + ?`);
      vals.push(v);
    }
  }
  if (sets.length === 0) return;
  vals.push(sessionId);
  d.prepare(`UPDATE sessions SET ${sets.join(', ')}, updated_at = datetime('now','localtime') WHERE id = ?`).run(...vals);
}

/**
 * webcastUid 归一化。
 *
 * 抖音的 User.webcast_uid 是**账号 × 场次级** ID（proto 字段 73），匿名用户也有值。
 * 同一场内恒定、换场次必变 —— 只能当场内身份键，聚合时键里必须带 session_id。
 * 脱敏用户会拿到空串或 '111111' 这类占位，一律存 NULL —— 否则几十个匿名用户
 * 会被当成同一个 webcastUid 聚合到一起。
 */
function normWebcastUid(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s || s === '111111' || s === '0') return null;
  return s;
}

/** 批量写入弹幕 */
async function insertDanmaku(sessionId, items) {
  if (!items || items.length === 0) return;
  const d = getDb();
  const stmt = d.prepare(
    'INSERT INTO danmaku (session_id, msg_id, nickname, avatar, content, user_display_id, user_sec_uid, webcast_uid, create_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const tx = d.transaction((rows) => {
    for (const item of rows) {
      stmt.run(sessionId, item.msgId || null, item.nickname || null, item.avatar || null,
        item.content || null, item.userDisplayId || null, item.userSecUid || null,
        normWebcastUid(item.webcastUid), item.createTime || null);
    }
  });
  tx(items);
}

/** 批量写入礼物 */
async function insertGifts(sessionId, items) {
  if (!items || items.length === 0) return;
  const d = getDb();
  // 确保 icon 列存在
  try { d.exec('ALTER TABLE gifts ADD COLUMN icon TEXT'); } catch(e) {}
  try { d.exec('ALTER TABLE gifts ADD COLUMN to_anchor_id TEXT'); } catch(e) {}
  /*
   * 全库 uid → secUid 映射：抖音所有 WS 消息里的 user 都带 (id, secUid, nickname)，
   * 逐条记下来，星守护这类只给数字 anchorId 的消息就能直接查表换算成 secUid。
   * 主播只要在任何被监控直播间出现过一次（收礼/弹幕/进场/串场）就能命中。
   */
  try {
    d.exec(`CREATE TABLE IF NOT EXISTS user_id_map (
      uid TEXT PRIMARY KEY,
      sec_uid TEXT,
      nickname TEXT,
      web_rid TEXT,
      updated_at INTEGER
    )`);
  } catch(e) {}
  const iconStmt = d.prepare('SELECT icon_url FROM gift_icons WHERE name = ?');
  const iconFuzzyStmt = d.prepare('SELECT icon_url FROM gift_icons WHERE REPLACE(REPLACE(name,\'邮轮\',\'游轮\'),\'游轮\',\'邮轮\') = ? OR name LIKE ?');
  const iconCheck = d.prepare('SELECT 1 FROM gift_icons WHERE name = ?');
  const iconUpsert = d.prepare('INSERT OR IGNORE INTO gift_icons (gift_id, name, icon_url, diamond_count) VALUES (?, ?, ?, ?)');
  const stmt = d.prepare(
    'INSERT INTO gifts (session_id, msg_id, nickname, avatar, to_nickname, to_avatar, to_user_display_id, to_user_sec_uid, to_anchor_id, gift_name, diamond_count, repeat_count, total_diamonds, user_display_id, user_sec_uid, webcast_uid, create_time, trace_id, combo_count, repeat_end, group_count, send_type, icon) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const tx = d.transaction((rows) => {
    for (const item of rows) {
      const icon = item.icon || iconStmt.get(item.giftName || '')?.icon_url || iconFuzzyStmt.get(item.giftName || '', '%' + (item.giftName || '').replace(/[·\s]/g, '') + '%')?.icon_url || null;
      // 如果有 icon 但 gift_icons 表没有，自动补充（积累融合礼物 icon 库）
      if (icon && item.giftName && !iconCheck.get(item.giftName)) {
        iconUpsert.run(-(Math.abs(item.giftName.length) + 10000), item.giftName, icon, item.diamondCount || 0);
      }
      stmt.run(sessionId, item.msgId || null, item.nickname || null, item.avatar || null,
        item.toNickname || null, item.toAvatar || null, item.toUserDisplayId || null, item.toUserSecUid || null, item.toAnchorId || null,
        item.giftName || null, item.diamondCount || 0, item.repeatCount || 1,
        item.totalDiamonds || 0, item.userDisplayId || null, item.userSecUid || null, normWebcastUid(item.webcastUid),
        item.createTime || null, item.traceId || null, item.comboCount || 0, item.repeatEnd ?? null,
        item.groupCount || 1, item.sendType || null, icon);
    }
  });
  tx(items);
}

/** 批量写入进场 */
async function insertMembers(sessionId, items) {
  if (!items || items.length === 0) return;
  const d = getDb();
  const stmt = d.prepare(
    'INSERT INTO members (session_id, msg_id, nickname, avatar, user_display_id, user_sec_uid, webcast_uid, create_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const tx = d.transaction((rows) => {
    for (const item of rows) {
      stmt.run(sessionId, item.msgId || null, item.nickname || null, item.avatar || null,
        item.userDisplayId || null, item.userSecUid || null, normWebcastUid(item.webcastUid),
        item.createTime || null);
    }
  });
  tx(items);
}

/** 礼物排行 */

/** 弹幕查询 */
async function getDanmaku(sessionId, { user = '', page = 1, limit = 100 } = {}) {
  const d = getDb();
  let where = 'WHERE session_id = ?';
  const params = [sessionId];
  if (user) {
    where += ' AND nickname LIKE ?';
    params.push(`%${user}%`);
  }
  const { cnt } = d.prepare(`SELECT COUNT(*) as cnt FROM danmaku ${where}`).get(...params);
  const offset = (page - 1) * limit;
  const items = d.prepare(`SELECT * FROM danmaku ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { items, total: cnt, page, limit };
}

/** 词云 */
async function getWordCloud(sessionId, limit = 100) {
  const d = getDb();
  return d.prepare(`
    SELECT content as text, COUNT(*) as count
    FROM danmaku
    WHERE session_id = ? AND content IS NOT NULL AND content != ''
    GROUP BY content
    ORDER BY count DESC
    LIMIT ?
  `).all(sessionId, limit);
}

/** 团员排名 */

/** 主播列表 */
async function getStreamers() {
  const d = getDb();
  const rows = d.prepare(`
    SELECT s.*,
      (SELECT room_title FROM sessions WHERE streamer_id = s.id AND end_time IS NULL ORDER BY start_time DESC LIMIT 1) as live_title,
      EXISTS(SELECT 1 FROM sessions WHERE streamer_id = s.id AND end_time IS NULL) as live
    FROM streamers s ORDER BY s.name
  `).all();
  return rows.map(r => ({ ...r, live: !!r.live }));
}

/** 主播场次列表 */
async function getSessions(streamerId) {
  const d = getDb();
  return d.prepare('SELECT * FROM sessions WHERE streamer_id = ? ORDER BY start_time DESC').all(streamerId);
}

/** 单场详情 */
async function getSession(sessionId) {
  const d = getDb();
  return d.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) || null;
}

async function updateStreamerName(sessionId, name, avatar) {
  const d = getDb();
  const sess = d.prepare('SELECT streamer_id FROM sessions WHERE id = ?').get(sessionId);
  if (!sess) return;
  const sid = sess.streamer_id;
  if (!name) {
    d.prepare('UPDATE streamers SET avatar = COALESCE(?, avatar) WHERE id = ?').run(avatar || null, sid);
    return;
  }
  const existing = d.prepare('SELECT id FROM streamers WHERE name = ? AND id != ?').get(name, sid);
  if (existing) {
    d.prepare('UPDATE sessions SET streamer_id = ? WHERE streamer_id = ?').run(existing.id, sid);
    d.prepare('DELETE FROM streamers WHERE id = ?').run(sid);
    console.log('[db] 主播合并:', name, '#' + existing.id, '(原 #' + sid + ')');
  } else {
    d.prepare('UPDATE streamers SET name = ?, avatar = COALESCE(?, avatar) WHERE id = ?').run(name, avatar || null, sid);
  }
}

async function updateStreamerAvatar(sessionId, avatar) {
  const d = getDb();
  const sess = d.prepare('SELECT streamer_id FROM sessions WHERE id = ?').get(sessionId);
  if (!sess) return;
  d.prepare('UPDATE streamers SET avatar = ? WHERE id = ?').run(avatar, sess.streamer_id);
}

/** 关闭数据库 */
async function close() {
  if (db) {
    db.close();
    db = null;
  }
}

module.exports = {
  init, getPool, getDb,
  upsertStreamer, createSession, getCurrentSession, endSession, recomputeSessionAggregates, updateSessionStats,
  bridgeAnonymousIdentity, rollbackAnonBridge,
  insertDanmaku, insertGifts, insertMembers,
  getDanmaku, getWordCloud,
  getStreamers, getSessions, getSession, close,
  updateStreamerName, updateStreamerAvatar
};
