/**
 * 主播上场提醒 —— 状态机
 *
 * 规则来自《主播上场提醒-完整文档》第四节，这里逐条落地：
 *   未提醒 --出现--> 推一次，标「在场中」
 *   在场中 --持续出现--> 不推
 *   在场中 --消失--> 复位（**不通知**，离场是噪音）
 *   未提醒 --再次出现--> 再推（受冷却限制）
 *
 * 参数（文档 4.2 + 坑 4 的建议值）：
 *   CONF_MIN   0.30  置信度门槛（实测最低 0.413，降到 0.30 接住遮挡/背脸帧）
 *   NEED_HITS  2     连续 2 帧才算
 *   GONE_SECS  180   180 秒没帧才判离场（30 秒会因小画格误判，文档坑 4）
 *   RE_NOTIFY_COOLDOWN 600s  同一个人重新上场至少隔 10 分钟再推
 *   STREAM_GAP_SECS   60     全局断流：超过 60 秒没有任何帧 → 不判离场、不复位
 *
 * 名字拿不到 = 挂起不发（文档 4.5 / 坑 2）：命中后先查团员榜，
 * 拿不到就 pending，由 tick() 每 15 秒重试，拿到后用「原始命中时间」补发。
 */
const upstageStore = require('./store');
const { asUid } = require('./uid');
const rankList = require('./rank-list');
const { dispatch } = require('../notify/dispatch');

const CONF_MIN = 0.3;
const NEED_HITS = 2;
const GONE_SECS = 180;
const RE_NOTIFY_COOLDOWN_SECS = 0; // 文档推荐的是 180s 离场判定 + 断流保护，不额外加冷却
const STREAM_GAP_SECS = 60;
/*
 * 双通道优先级：人脸在岗时独占，人脸停推后容器接手。
 *
 * 判定「房间推不推人脸消息」靠最近一次人脸帧的时间，不是一次性开关：
 *   - 最近 FACE_ACTIVE_SECS 内收到过人脸帧 → 人脸通道在岗，容器帧只记"见过"
 *   - 超过 FACE_ACTIVE_SECS 没有 → 人脸通道停了（代理没编、采集进程挂了、
 *     房间不支持），容器（PK / 冲刺 / 单人闯关）接管，否则这个房间会彻底没提醒
 *
 * 窗口取 5 分钟：容器消息本身稀疏（实测静默最长 78 秒），窗口太短会导致
 * 两条通道来回抢，同一人被报两遍；5 分钟足够覆盖人脸的瞬时漏帧。
 */
const FACE_ACTIVE_SECS = 300;
/** webRid → 最近一次收到人脸帧的时间（毫秒） */
const lastFaceAt = new Map();

function faceActive(rid) {
  const t = lastFaceAt.get(String(rid)) || 0;
  return t > 0 && Date.now() - t < FACE_ACTIVE_SECS * 1000;
}

/** webRid → 最近一次收到帧的时间（毫秒） */
const lastFrameAt = new Map();
/** webRid → 最近一次帧来源（face / container），用于双通道优先级 */
const lastSource = new Map();

const nowSec = () => Math.floor(Date.now() / 1000);

function markFrame(webRid, source) {
  lastFrameAt.set(String(webRid), Date.now());
  lastSource.set(String(webRid), source);
}

/**
 * 收到一批识别帧。
 * @param {object} db
 * @param {{webRid:string, frames:{uid:string, conf?:number}[], source?:'face'|'container'}} input
 * @returns {Promise<{matched:number, upstaged:number, pending:number}>}
 */
async function ingestFrames(db, { webRid, frames, source = 'face' }) {
  const rid = String(webRid);
  if (!rid || !Array.isArray(frames) || !frames.length) return { matched: 0, upstaged: 0, pending: 0 };

  /*
   * 人脸在岗 → 容器帧这轮只记"见过"（便于事后认出是谁），不参与上场判定、不发通知。
   * 否则同一人会被人脸和容器各报一次。
   */
  if (source === 'container') {
    if (faceActive(rid)) {
      for (const f of frames) {
        const uid = asUid(f?.uid) || asUid(f);
        if (!uid) continue;
        try {
          upstageStore.upsertSeen(db, {
            web_rid: rid,
            uid,
            nickname: String(f?.nickname || f?.nick_name || ''),
            source,
            conf: Number(f?.conf ?? f?.confidence ?? 1)
          });
        } catch {
          /* 记录失败不影响主链路 */
        }
      }
      return { matched: 0, upstaged: 0, pending: 0, skipped: 'face_active' };
    }
  } else {
    lastFaceAt.set(rid, Date.now());
  }

  markFrame(rid, source);

  /*
   * 关注集合来自通知规则：event=anchor_on_stage 且 conditions.watch_uids 不为空的人。
   * 规则是全局的（按人 + 按房间筛），这里把所有账号的规则并进来，
   * 真正发不发由 dispatch 按每条规则的 room + uid 决定。
   */
  const watchMap = new Map();
  let trackEveryone = false;
  try {
    const notifyStore = require('../notify/store');
    for (const rule of notifyStore.listAllRules(db)) {
      if (rule.event !== 'anchor_on_stage' || !rule.enabled) continue;
      // 房间不匹配的规则与这个房间无关
      if (rule.room_id) {
        const targets = String(rule.room_id).split(',').filter(Boolean);
        if (!targets.includes(rid)) continue;
      }
      const cond = rule.conditions || {};
      const uids = Array.isArray(cond.watch_uids) ? cond.watch_uids : [];
      const mode = cond.mode || (uids.length ? 'listed' : 'any');
      if (mode === 'any' || mode === 'listed_or_new') trackEveryone = true;
      for (const uid of uids) {
        const key = String(uid);
        // 规则里的人没有昵称，name 留空，发送前会用团员榜解析
        if (!watchMap.has(key)) watchMap.set(key, { uid: key, nickname: '', fromRule: true });
      }
    }
  } catch (err) {
    console.warn('[upstage] 读取上场规则失败（忽略，继续用名单）:', err.message);
  }
  if (!watchMap.size) return { matched: 0, upstaged: 0, pending: 0 };

  // 同一批里同一 uid 只算一次，取最高置信度
  const byUid = new Map();
  for (const f of frames) {
    // 外部采集进程可能把 uid 以数字传进来（丢精度），统一走 asUid 并给出告警
    const uid = asUid(f?.uid) || asUid(f);
    if (!uid) continue;
    const conf = Number(f?.conf ?? f?.confidence ?? 1);
    const prev = byUid.get(uid);
    const nickname = String(f?.nickname || f?.nick_name || '').trim()
    const box = Array.isArray(f?.box) ? f.box : null
    if (!prev || conf > prev.conf) byUid.set(uid, { uid, conf, box, nickname: nickname || prev?.nickname || '' })
  }

  let matched = 0;
  let upstaged = 0;
  let pending = 0;
  const ts = nowSec();

  for (const [uid, { conf, box }] of byUid) {
    /*
     * 先记"现场见过"：公会赛房间没有团员榜（文档坑 17），
     * 只能靠这些 uid 让用户发现"台上这个人是谁"再决定关注。
     */
    const seenName = byUid.get(uid)?.nickname || '';
    upstageStore.upsertSeen(db, { web_rid: rid, uid, nickname: seenName, source, conf, box });
    // 同时进人员档案：没开播时也能在「关注的人」里选到他
    upstageStore.upsertPerson(db, { uid, nickname: seenName, webRid: rid });

    const w = watchMap.get(uid) || (trackEveryone ? { uid, nickname: '', fromRule: true } : null);
    if (!w) continue; // 既不在名单、也没有"谁上场都提醒"的规则 → 忽略
    matched++;
    if (conf < CONF_MIN) continue;

    const st = upstageStore.getState(db, rid, uid) || {};
    const hits = (st.hits || 0) + 1;
    const wasPresent = !!st.present;
    /*
     * 容器帧（PK / 冲刺挑战）与帧形态和人脸完全不同：
     * 一条消息就是「这一轮台上是谁」的完整权威快照，conf 固定 1，
     * 不存在遮挡/背脸这类需要多帧去噪的噪声；且推送极稀疏（实测约 4 分钟一批）。
     * 再要求「连续 2 帧」等于把提醒推迟到 8 分钟后 —— 人早就上场了才知道。
     * 所以容器源 1 帧即判，人脸仍然保持 NEED_HITS 帧。
     */
    const needHits = source === 'container' ? 1 : NEED_HITS;

    if (!wasPresent && hits >= needHits) {
      /*
       * 名字三级回退（原来拿不到名字就无限挂起，实测团员榜经常关闭 → 永远不发）：
       *   1. 名单/规则里配的名字
       *   2. 人员档案 upstage_people 里上次解析到的名字
       *   3. 现场用团员榜解析
       * 都没有就用「未识别主播(uid …)」照发 —— 新人本来就常常还没名字，
       * 但"有人上场"这件事必须能通知出去。
       */
      let nickname = w.nickname || '';
      if (!nickname) {
        try {
          nickname = upstageStore.getPerson(db, uid)?.nickname || '';
        } catch {
          nickname = '';
        }
      }
      if (!nickname) nickname = await rankList.resolveName(rid, uid);
      const displayName = nickname || `未识别主播（uid ${uid}）`;
      // 冷却为 0 表示不冷却：文档的规则是「离场复位后再次出现就再推」
      const cooled = RE_NOTIFY_COOLDOWN_SECS > 0 && st.last_notified_at && ts - st.last_notified_at < RE_NOTIFY_COOLDOWN_SECS;
      if (!cooled) {
        upstageStore.saveState(db, rid, uid, {
          hits,
          present: 1,
          last_seen_at: ts,
          last_notified_at: ts,
          notified_in_session: 1,
          pending: 0,
          pending_since: null
        });
        await emitOnStage(db, rid, uid, displayName, source);
        upstaged++;
      } else {
        upstageStore.saveState(db, rid, uid, {
          hits,
          present: 1,
          last_seen_at: ts,
          pending: nickname ? 0 : 1,
          pending_since: nickname ? null : ts
        });
        if (!nickname) {
          upstageStore.addEvent(db, {
            web_rid: rid,
            uid,
            nickname: '',
            event: 'pending',
            detail: '命中名单但拿不到昵称，挂起等待补发'
          });
          pending++;
        }
      }
      continue;
    }

    upstageStore.saveState(db, rid, uid, {
      hits,
      present: wasPresent ? 1 : st.present ? 1 : 0,
      last_seen_at: ts
    });
  }

  /*
   * 快照语义：每条容器消息都是「此刻台上有谁」的名单，三种玩法（多人 PK / 冲刺 / 1v1）
   * 交织推送，任何一条都在表达谁在台上。
   * 帧里没有的在场者 = 已经下场 → 立即复位（不发离场通知）；
   * 他下次再出现在任何一条消息里，就是新的上场，会重新提醒。
   * 一直连胜留在场上的人，每帧都有他，present 保持 1，不会重复提醒。
   */
  if (source === 'container' && byUid.size) {
    try {
      const seenUids = new Set(byUid.keys());
      const presentRows = db
        .prepare('SELECT uid FROM upstage_state WHERE web_rid = ? AND present = 1')
        .all(rid);
      for (const row of presentRows) {
        const u = String(row.uid);
        if (seenUids.has(u)) continue;
        upstageStore.saveState(db, rid, u, { present: 0, hits: 0 });
        upstageStore.addEvent(db, {
          web_rid: rid,
          uid: u,
          nickname: '',
          event: 'off_stage',
          detail: '这次快照里没有他，立即复位（不通知）'
        });
      }
    } catch (e) {
      console.warn('[upstage] 快照复位失败:', e.message);
    }
  }

  return { matched, upstaged, pending };
}

/**
 * 上场提醒的通知体：完整自定义卡片（header + 正文 + 房间·时间 + 跳转按钮）。
 *
 * 版式按用户给的样式做：
 *   header      标题带昵称（手机通知栏只渲染 header，不带名字看不出是谁上场）
 *   正文        **昵称** 上场了
 *   note        房间名 · HH:MM:SS（灰色小字，房间名查 streamers，取不到退回 web_rid）
 *   按钮        「打开直播间」——手机端走 snssdk1128:// scheme 直接唤起抖音 App，
 *               桌面端/未装 App 时回落到 live.douyin.com 网页。
 *
 * 飞书按钮的 url 与 multi_url 不能同时设置，所以网页地址也放进 multi_url.url
 * 作为兜底；scheme 用的 room_id 优先取 upstage_rooms 里解析到的 19 位内部 id，
 * 拿不到就用 web_rid（抖音对两者都能跳，但内部 id 更稳）。
 */
function roomLabelOf(db, rid) {
  try {
    const r = db
      .prepare("SELECT name FROM streamers WHERE room_id = ? AND name IS NOT NULL AND name <> '' LIMIT 1")
      .get(String(rid));
    if (r && r.name) return r.name;
  } catch {
    /* 表/列缺失就退回房间号 */
  }
  return String(rid);
}

function innerRoomIdOf(db, rid) {
  try {
    const r = db.prepare('SELECT room_id FROM upstage_rooms WHERE web_rid = ? LIMIT 1').get(String(rid));
    if (r && r.room_id) return String(r.room_id);
  } catch {
    /* 没有映射就用 web_rid */
  }
  return String(rid);
}

function buildOnStagePayload({ db, rid, nickname, source }) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const roomName = roomLabelOf(db, rid);
  const innerId = innerRoomIdOf(db, rid);
  const webUrl = `https://live.douyin.com/${rid}`;
  const appUrl = `snssdk1128://live?room_id=${innerId}&from=webview&refer=web`;
  const srcLabel = source === 'face' ? '人脸识别' : source === 'container' ? 'PK / 冲刺容器' : '识别';
  /* 昵称带一串 emoji 会很长，截到 24 字符，避免标题被客户端折行 */
  const shortName = nickname.length > 24 ? `${nickname.slice(0, 24)}…` : nickname;
  const title = `主播上场提醒 · ${shortName}`;

  return {
    title,
    text: `${nickname} 上场了`,
    plain: `${nickname} 上场了\n${roomName} · ${clock}\n${webUrl}`,
    note: `来源：${srcLabel}`,
    card: {
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: title } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: `**${nickname}** 上场了` } },
        { tag: 'note', elements: [{ tag: 'plain_text', content: `${roomName} · ${clock} · ${srcLabel}` }] },
        {
          tag: 'action',
          actions: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '打开直播间' },
              type: 'default',
              multi_url: { url: webUrl, pc_url: webUrl, android_url: appUrl, ios_url: appUrl }
            }
          ]
        }
      ]
    }
  };
}

async function emitOnStage(db, rid, uid, nickname, source) {
  upstageStore.addEvent(db, {
    web_rid: rid,
    uid,
    nickname,
    event: 'on_stage',
    detail: source === 'face' ? '人脸识别' : '进度条通道',
    source
  });
  const payload = buildOnStagePayload({ db, rid, nickname, source });
  try {
    /*
     * 带上 uid：通知规则里可以只关注某些人（conditions.watch_uids），
     * dispatch 会按 roomId + uid 双重过滤，一条规则就同时表达「人 + 房间」。
     */
    await dispatch(db, 'anchor_on_stage', payload, { roomId: rid, uid });
  } catch (e) {
    console.warn('[upstage] 发送上场提醒失败:', e.message);
  }
}

/**
 * 定时任务（建议 10 秒一次）：
 *   · 判离场（带全局断流保护）
 *   · 重试挂起的补发
 */
/**
 * 人员档案预热：团员榜只在直播时能拉到，只要某房间最近还有帧，
 * 就顺手把它的团员榜（uid → 昵称）写进 upstage_people，
 * 这样直播结束后用户去配规则时，候选里仍然有这些人。
 */
const PEOPLE_WARMUP_MS = 60 * 1000;
let lastPeopleWarmupAt = 0;

async function warmupPeople(db) {
  const nowMs = Date.now();
  if (nowMs - lastPeopleWarmupAt < PEOPLE_WARMUP_MS) return;
  lastPeopleWarmupAt = nowMs;
  const rooms = [...lastFrameAt.entries()]
    .filter(([, at]) => nowMs - at < 5 * 60 * 1000)
    .map(([rid]) => rid);
  for (const rid of rooms) {
    try {
      const map = await rankList.getUidNameMap(rid);
      for (const [uid, nickname] of map) {
        upstageStore.upsertPerson(db, { uid, nickname, webRid: rid });
      }
    } catch {
      /* 没开播就跳过 */
    }
  }
}

async function tick(db) {
  void warmupPeople(db);
  const states = db.prepare('SELECT * FROM upstage_state WHERE present=1 OR pending=1').all();
  if (!states.length) return;

  const ts = nowSec();
  const nowMs = Date.now();

  for (const st of states) {
    const rid = String(st.web_rid);
    const gapMs = nowMs - (lastFrameAt.get(rid) || 0);

    // 全局断流：这段时间谁都没有帧 → 识别整体断了，不判离场
    if (gapMs > STREAM_GAP_SECS * 1000) continue;

    if (st.pending) {
      // 挂起补发：拿到名字就发，时间仍用原始命中时间
      const nickname = await rankList.resolveName(rid, st.uid);
      if (nickname) {
        upstageStore.saveState(db, rid, st.uid, {
          pending: 0,
          pending_since: null,
          last_notified_at: ts,
          notified_in_session: 1
        });
        upstageStore.addEvent(db, {
          web_rid: rid,
          uid: st.uid,
          nickname,
          event: 'on_stage_late',
          detail: `挂起 ${ts - (st.pending_since || ts)} 秒后补发`
        });
        await dispatch(
          db,
          'anchor_on_stage',
          buildOnStagePayload({ db, rid, nickname, source: st.source || '' }),
          { roomId: rid, uid: st.uid }
        );
      }
      continue;
    }

    /*
     * 静默超时只对「人脸房间」生效。
     * 人脸识别会漏帧（遮挡、背脸、小画格），所以必须留一个 180 秒的兜底；
     * 容器房间不能这么做 —— 容器消息是稀疏事件（冲刺实测能静默 58 秒、
     * 1v1 最长 78 秒、PK 更久），180 秒一超时就把 present 清零，
     * 下一帧到达又被当成"重新上场"，正好制造重复提醒。
     * 容器房间的离场只由「快照里没有他」判定。
     * 人脸通道一旦停推（faceActive 为假），容器接管，这里也不再复位。
     */
    if (st.present && st.last_seen_at && ts - st.last_seen_at > GONE_SECS && faceActive(rid)) {
      upstageStore.saveState(db, rid, st.uid, { present: 0, hits: 0 });
      upstageStore.addEvent(db, {
        web_rid: rid,
        uid: st.uid,
        nickname: '',
        event: 'off_stage',
        detail: `人脸静默 ${ts - st.last_seen_at} 秒，复位（不通知）`
      });
    }
  }
}

/**
 * 自动维护（每 60 秒由 web-dashboard 调）：把关注中的房间团员榜预热一遍。
 *
 * 用户的要求是「不需要每次自己去拉接口」：所以只要规则里配了这个房间，
 * 后台就按房间定期刷新 uid→昵称映射；命中时零等待就能拿到名字。
 */
async function warmRankMaps(db) {
  /* 房间来源：通知规则里配了房间的 anchor_on_stage 规则（名单已并入规则） */
  const rows = db
    .prepare(
      "SELECT DISTINCT room_id FROM notify_rules WHERE event='anchor_on_stage' AND enabled=1 AND room_id IS NOT NULL AND room_id<>''"
    )
    .all();
  const rids = new Set();
  for (const r of rows) for (const id of String(r.room_id).split(',')) if (id.trim()) rids.add(id.trim());
  for (const rid of rids) {
    try {
      await rankList.getUidNameMap(rid, { force: true });
    } catch (e) {
      console.warn('[upstage] 预热团员榜失败', rid, e.message);
    }
  }
}

async function tick(db) {
  void warmupPeople(db);
  const states = db.prepare('SELECT * FROM upstage_state WHERE present=1 OR pending=1').all();
  if (!states.length) return;

  const ts = nowSec();
  const nowMs = Date.now();

  for (const st of states) {
    const rid = String(st.web_rid);
    const gapMs = nowMs - (lastFrameAt.get(rid) || 0);

    // 全局断流：这段时间谁都没有帧 → 识别整体断了，不判离场
    if (gapMs > STREAM_GAP_SECS * 1000) continue;

    if (st.pending) {
      // 挂起补发：拿到名字就发，时间仍用原始命中时间
      const nickname = await rankList.resolveName(rid, st.uid);
      if (nickname) {
        upstageStore.saveState(db, rid, st.uid, {
          pending: 0,
          pending_since: null,
          last_notified_at: ts,
          notified_in_session: 1
        });
        upstageStore.addEvent(db, {
          web_rid: rid,
          uid: st.uid,
          nickname,
          event: 'on_stage_late',
          detail: `挂起 ${ts - (st.pending_since || ts)} 秒后补发`
        });
        await dispatch(
          db,
          'anchor_on_stage',
          buildOnStagePayload({ db, rid, nickname, source: st.source || '' }),
          { roomId: rid, uid: st.uid }
        );
      }
      continue;
    }

    /*
     * 静默超时只对「人脸房间」生效。
     * 人脸识别会漏帧（遮挡、背脸、小画格），所以必须留一个 180 秒的兜底；
     * 容器房间不能这么做 —— 容器消息是稀疏事件（冲刺实测能静默 58 秒、
     * 1v1 最长 78 秒、PK 更久），180 秒一超时就把 present 清零，
     * 下一帧到达又被当成"重新上场"，正好制造重复提醒。
     * 容器房间的离场只由「快照里没有他」判定。
     * 人脸通道一旦停推（faceActive 为假），容器接管，这里也不再复位。
     */
    if (st.present && st.last_seen_at && ts - st.last_seen_at > GONE_SECS && faceActive(rid)) {
      upstageStore.saveState(db, rid, st.uid, { present: 0, hits: 0 });
      upstageStore.addEvent(db, {
        web_rid: rid,
        uid: st.uid,
        nickname: '',
        event: 'off_stage',
        detail: `人脸静默 ${ts - st.last_seen_at} 秒，复位（不通知）`
      });
    }
  }
}

/** 一场结束 / 重新开播：清空状态，不跨场记忆 */
function resetRoom(db, webRid) {
  upstageStore.resetRoom(db, String(webRid));
  lastFrameAt.delete(String(webRid));
  lastSource.delete(String(webRid));
}

function getRuntime(webRid) {
  const rid = String(webRid);
  const lastAt = lastFrameAt.get(rid) || 0;
  return {
    webRid: rid,
    lastFrameAt: lastAt,
    lastSource: lastSource.get(rid) || '',
    streamGapSecs: lastAt ? Math.round((Date.now() - lastAt) / 1000) : null
  };
}

module.exports = {
  ingestFrames,
  warmRankMaps,
  tick,
  resetRoom,
  getRuntime,
  CONF_MIN,
  NEED_HITS,
  GONE_SECS,
  RE_NOTIFY_COOLDOWN_SECS,
  STREAM_GAP_SECS
};
