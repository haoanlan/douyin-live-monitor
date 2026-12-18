/**
 * 上场提醒引擎：tick() 判离场
 *
 * 回归点：tick 的「全局断流」闸靠进程内 lastFrameAt —— tick 必须和收帧在同一个
 * 进程里跑，否则这个闸永远成立，present 永不复位、下一场不提醒。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');

let Database = null;
try {
  Database = require('better-sqlite3');
} catch (e) {
  Database = null;
}

describe('upstage engine tick', () => {
  test('房间还有帧时，静默超过 180 秒的人被复位（present 1→0，写 off_stage）', { skip: !Database }, async () => {
    const engine = require('../lib/upstage/engine');
    const store = require('../lib/upstage/store');
    const rankList = require('../lib/upstage/rank-list');
    const orig = rankList.getUidNameMap;
    rankList.getUidNameMap = async () => new Map(); // 测试不联网
    try {
      const db = new Database(':memory:');
      store.ensureAll(db);
      const now = Math.floor(Date.now() / 1000);
      store.saveState(db, 'r1', 'u1', {
        present: 1,
        hits: 3,
        last_seen_at: now - 300,
        last_notified_at: now - 1000,
        notified_in_session: 1,
      });

      // 房间里还有别人的人脸帧 → 全局断流闸不成立，tick 才能判离场
      await engine.ingestFrames(db, { webRid: 'r1', frames: [{ uid: 'someone-else', conf: 0.9 }], source: 'face' });
      await engine.tick(db);

      const row = db.prepare("SELECT present FROM upstage_state WHERE web_rid='r1' AND uid='u1'").get();
      assert.strictEqual(row.present, 0);
      const ev = db.prepare("SELECT COUNT(*) c FROM upstage_events WHERE web_rid='r1' AND event='off_stage'").get();
      assert.strictEqual(ev.c, 1);
    } finally {
      rankList.getUidNameMap = orig;
    }
  });
});
