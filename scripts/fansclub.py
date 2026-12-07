#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
fansclub.py — 批量查询抖音用户在某主播直播间的「粉丝团」等级

数据来源：
  1. db/douyin.db 的 streamers / sessions / gifts 表（主播 sec_uid、粉丝 sec_uid 与昵称）
  2. https://live.douyin.com/webcast/user/profile/ （粉丝团等级/团名/在团状态）

接口要点（2026-10 实测）：
  - 必须带 ttwid（匿名 device token 即可，不需要登录 cookie）；无 ttwid → status 10011
  - sec_anchor_id 必填且必须是真实主播 sec_uid；* / 0 / 空 → 10011，没有通配符
  - status 20001 是账号级不可查（注销/封禁/隐私），重试无用，标记 UNQUERYABLE
  - 实测串行无间隔 25 连打、4 线程并发 40 个均未触发限流；默认仍走串行 + 200ms 间隔

用法：
  python3 scripts/fansclub.py --room 65209552987 --top 20
  python3 scripts/fansclub.py --room 65209552987 --top 50 --workers 4 --json /tmp/fc.json
  python3 scripts/fansclub.py --room 65209552987 --top 50 --write   # 写入 fansclub 表（先自动备份 db）
  python3 scripts/fansclub.py --anchor-sec MS4wLj... --users sec1,sec2
"""
import argparse
import json
import os
import sqlite3
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(ROOT, "db", "douyin.db")
TTWID_CACHE = os.path.join(os.environ.get("TMPDIR", "/tmp"), "fansclub_ttwid.txt")
API = "https://live.douyin.com/webcast/user/profile/"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")

STATUS_TEXT = {
    0: "查询成功",
    10011: "参数错误（ttwid/anchor 无效）",
    20001: "该账号不可查（注销/封禁/隐私）",
}


# ---------------- ttwid ----------------
def get_ttwid(force=False):
    """拿一个匿名 ttwid（不含登录态）。优先读缓存。"""
    if not force and os.path.exists(TTWID_CACHE):
        t = open(TTWID_CACHE).read().strip()
        if t:
            return t
    import http.cookiejar
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    op.addheaders = [("User-Agent", UA)]
    op.open("https://live.douyin.com/", timeout=25).read()
    ttwid = {c.name: c.value for c in cj}.get("ttwid")
    if not ttwid:
        raise RuntimeError("拿不到匿名 ttwid")
    open(TTWID_CACHE, "w").write(ttwid)
    return ttwid


# ---------------- 接口 ----------------
def query_one(anchor_sec, target_sec, ttwid, retry_ttwid=True):
    params = {
        "aid": "6383",
        "device_platform": "web",
        "sec_target_uid": target_sec,
        "sec_anchor_id": anchor_sec,
    }
    url = API + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Referer": "https://live.douyin.com/",
        "Cookie": "ttwid=" + ttwid,
    })
    try:
        raw = urllib.request.urlopen(req, timeout=25).read().decode("utf-8", "replace")
        r = json.loads(raw)
    except Exception as e:
        return {"status_code": f"EXC:{type(e).__name__}", "error": str(e)[:120]}

    code = r.get("status_code")
    if code == 10011 and retry_ttwid:  # ttwid 过期就换一个重试一次
        return query_one(anchor_sec, target_sec, get_ttwid(force=True), retry_ttwid=False)

    up = ((r.get("data") or {}).get("user_profile") or {})
    bi = up.get("base_info") or {}
    fc = up.get("fans_club") or {}
    data = fc.get("data") or {}
    return {
        "status_code": code,
        "nickname_now": bi.get("nickname"),
        "display_id": bi.get("display_id"),
        "total_fans_count": fc.get("total_fans_count"),
        "club_name": data.get("club_name") or "",
        "level": data.get("level"),
        "club_status": data.get("user_fans_club_status"),
        "in_club": bool(data),
    }


# ---------------- 数据库 ----------------
def db_connect():
    if not os.path.exists(DB_PATH):
        sys.exit(f"找不到数据库：{DB_PATH}")
    return sqlite3.connect(DB_PATH)


def resolve_anchor(con, room_id=None, anchor_sec=None):
    cur = con.cursor()
    if anchor_sec:
        row = cur.execute("SELECT name, sec_uid, room_id FROM streamers WHERE sec_uid=?",
                          (anchor_sec,)).fetchone()
        if not row:
            return anchor_sec, "(手动指定)", room_id
        return anchor_sec, row[0], room_id or row[2]
    if not room_id:
        sys.exit("必须给 --room 或 --anchor-sec")
    row = cur.execute("SELECT name, sec_uid FROM streamers WHERE room_id=?",
                      (str(room_id),)).fetchone()
    if not row:
        sys.exit(f"streamers 表里没有 room_id={room_id}")
    name, sec = row
    if not sec:
        sys.exit(f"room_id={room_id}（{name}）在 streamers 表里 sec_uid 为空，"
                 f"请用 --anchor-sec 指定主播 sec_uid")
    return sec, name, str(room_id)


def fetch_users(con, room_id, top, min_diamonds=0):
    """按累计钻石取该房间的粉丝（来自 gifts 表，天然只含真实进过直播间的人）"""
    sql = """
      SELECT g.user_sec_uid AS sec, g.nickname AS nick,
             SUM(g.total_diamonds) AS diamonds, COUNT(*) AS gift_rows
      FROM gifts g JOIN sessions s ON s.id = g.session_id
      WHERE s.room_id = ? AND g.user_sec_uid IS NOT NULL AND g.user_sec_uid <> ''
      GROUP BY g.user_sec_uid
      HAVING SUM(g.total_diamonds) >= ?
      ORDER BY diamonds DESC
    """
    if top and top > 0:
        sql += f" LIMIT {int(top)}"
    return con.execute(sql, (str(room_id), min_diamonds)).fetchall()


def ensure_table(con):
    con.execute("""
      CREATE TABLE IF NOT EXISTS fansclub (
        room_id         TEXT NOT NULL,
        user_sec_uid    TEXT NOT NULL,
        nickname_db     TEXT,
        nickname_now    TEXT,
        club_name       TEXT,
        level           INTEGER,
        club_status     INTEGER,
        in_club         INTEGER,
        total_fans_count INTEGER,
        status_code     INTEGER,
        diamonds        INTEGER,
        updated_at      TEXT,
        PRIMARY KEY (room_id, user_sec_uid)
      )
    """)
    con.commit()


def write_rows(con, room_id, results):
    ensure_table(con)
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    for r in results:
        con.execute("""
          INSERT INTO fansclub (room_id, user_sec_uid, nickname_db, nickname_now, club_name,
                                level, club_status, in_club, total_fans_count, status_code,
                                diamonds, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(room_id, user_sec_uid) DO UPDATE SET
            nickname_db=excluded.nickname_db, nickname_now=excluded.nickname_now,
            club_name=excluded.club_name, level=excluded.level,
            club_status=excluded.club_status, in_club=excluded.in_club,
            total_fans_count=excluded.total_fans_count,
            status_code=excluded.status_code, diamonds=excluded.diamonds,
            updated_at=excluded.updated_at
        """, (room_id, r["sec"], r["nickname_db"], r.get("nickname_now"),
              r.get("club_name"), r.get("level"), r.get("club_status"),
              1 if r.get("in_club") else 0, r.get("total_fans_count"),
              r.get("status_code") if isinstance(r.get("status_code"), int) else None,
              r["diamonds"], ts))
    con.commit()


def backup_db():
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    dst = f"{DB_PATH}.bak_fansclub_{ts}"
    import shutil
    shutil.copy2(DB_PATH, dst)
    return dst


# ---------------- 主流程 ----------------
def main():
    ap = argparse.ArgumentParser(description="批量查询粉丝团等级（结合 douyin.db）")
    ap.add_argument("--room", help="直播间 room_id（从 streamers 表解析主播 sec_uid）")
    ap.add_argument("--anchor-sec", help="直接指定主播 sec_uid")
    ap.add_argument("--users", help="逗号分隔的目标 sec_uid 列表（不给则用 db 里该房间的粉丝）")
    ap.add_argument("--top", type=int, default=20, help="取累计钻石前 N 名（0=全部，默认 20）")
    ap.add_argument("--min-diamonds", type=int, default=0, help="钻石下限过滤")
    ap.add_argument("--workers", type=int, default=1, help="并发数（默认 1）")
    ap.add_argument("--delay", type=float, default=0.2, help="串行时每次间隔秒数（默认 0.2）")
    ap.add_argument("--json", help="结果另存为 JSON 文件")
    ap.add_argument("--write", action="store_true", help="写入 fansclub 表（先自动备份 db）")
    args = ap.parse_args()

    con = db_connect()
    anchor_sec, anchor_name, room_id = resolve_anchor(con, args.room, args.anchor_sec)

    if args.users:
        users = [(u.strip(), "(手动)", 0) for u in args.users.split(",") if u.strip()]
    else:
        users = fetch_users(con, room_id, args.top, args.min_diamonds)

    if not users:
        sys.exit(f"room {room_id} 在 gifts 表里没有可查的粉丝记录")

    print(f"主播：{anchor_name}  room={room_id}")
    print(f"主播 sec_uid：{anchor_sec}")
    print(f"待查用户：{len(users)} 位" + (f"（按钻石 Top {args.top}）" if not args.users else "（手动列表）"))
    print("-" * 78)

    ttwid = get_ttwid()
    results = []

    def job(item):
        sec, nick_db, diamonds = item[0], item[1], item[2]
        r = query_one(anchor_sec, sec, ttwid)
        time.sleep(args.delay if args.workers == 1 else 0)
        r.update({"sec": sec, "nickname_db": nick_db, "diamonds": diamonds})
        return r

    t0 = time.time()
    if args.workers > 1:
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            results = list(ex.map(job, users))
    else:
        for u in users:
            results.append(job(u))

    total = next((r.get("total_fans_count") for r in results if r.get("total_fans_count")), None)
    ok = [r for r in results if r.get("status_code") == 0]
    bad = [r for r in results if r.get("status_code") != 0]
    members = [r for r in ok if r.get("in_club")]

    for r in results:
        code = r.get("status_code")
        nick = (r.get("nickname_now") or r.get("nickname_db") or "?")[:20]
        if code == 0:
            if r.get("in_club"):
                tail = f"{r.get('club_name') or '(无团名)'} · {r.get('level')} 级 · status={r.get('club_status')}"
            else:
                tail = "未入团"
        else:
            tail = STATUS_TEXT.get(code if isinstance(code, int) else -1, str(code))
        print(f"  {nick:<22} {r.get('diamonds', 0):>10,} 钻  {tail}")

    print("-" * 78)
    print(f"耗时 {time.time()-t0:.1f}s | 成功 {len(ok)}/{len(results)} | 在团 {len(members)} 位"
          + (f" | 不可查 {len(bad)} 位" if bad else ""))
    if total:
        print(f"该主播粉丝团总人数：{total}")

    if args.json:
        json.dump({"anchor": anchor_sec, "anchor_name": anchor_name, "room_id": room_id,
                   "total_fans_count": total, "results": results},
                  open(args.json, "w"), ensure_ascii=False, indent=2)
        print(f"JSON 已存：{args.json}")

    if args.write:
        bak = backup_db()
        print(f"已备份数据库：{bak}")
        write_rows(con, room_id, results)
        print(f"已写入 fansclub 表：{len(results)} 行（room_id={room_id}）")


if __name__ == "__main__":
    main()
