/**
 * 状态监控路由
 *
 * 页面只有四块：顶栏 / Go 代理 / 监控脚本 / WebSocket，外加异常提醒与日志。
 *
 * 判定口径：
 * - Go 代理  ：TCP 127.0.0.1:1088 可达 + /health 返回 status=ok
 *              （比单纯探端口准，能区分"端口被别的程序占用"和"代理真的可用"）
 * - 监控脚本 ：默认嵌入本进程（worker 与仪表盘同进程），直接问内存；
 *              设 DASHBOARD_EMBED_WORKER=0 可退回"独立守护进程 + 控制 socket"模式
 * - WS 连接  ：房间运行状态汇总，数据源统一走 lib/room-status.js
 *              （内存优先 → socket → daemon 日志兜底）
 *
 * 平台：Linux 服务器与 Windows 开发机通用，代理二进制由 lib/proxy-binary.js 解析。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const proxyBinary = require('../proxy-binary');
const proxyConfigLib = require('../proxy-config');
const roomStatusLib = require('../room-status');
const { askDaemon, controlSocketPath } = require('../control-socket');
const workerControl = require('../worker-control');
const pidFileLib = require('../pid-file');
const authGuard = require('../auth-guard');
const { probeTcp, probeWsHandshake, probeHealth } = require('../proxy-probe.js');

const PROXY_PORT = proxyBinary.PORT;
const { tailLines } = roomStatusLib;

/** 监控 worker 是否嵌入在仪表盘进程内（默认是） */
const EMBED_WORKER = process.env.DASHBOARD_EMBED_WORKER !== '0';

// 进程是否存活：统一用 lib/pid-file.js 的实现（原来这里自己抄了一份）
const isAlive = pidFileLib.isAlive;

/**
 * 停掉占用指定端口的进程（用于"重启 Go 代理"）。
 * 跨平台：Windows 走 netstat + taskkill，Linux/macOS 走 lsof + kill。
 * @returns {Promise<boolean>} 是否真的杀掉了进程
 */
async function stopProxyOnPort(port) {
  const { execFile } = require('child_process');
  const run = (cmd, args) =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: 8000, windowsHide: true }, (err, stdout) => {
        resolve(err ? '' : String(stdout || ''));
      });
    });

  let pids = [];
  if (process.platform === 'win32') {
    const out = await run('netstat', ['-ano', '-p', 'tcp']);
    for (const line of out.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      // 形如: TCP  127.0.0.1:1088  0.0.0.0:0  LISTENING  1234
      if (parts[0] === 'TCP' && parts[1] && parts[1].endsWith(`:${port}`) && parts[3] === 'LISTENING') {
        const pid = parseInt(parts[4], 10);
        if (pid && !pids.includes(pid)) pids.push(pid);
      }
    }
    for (const pid of pids) {
      await run('taskkill', ['/PID', String(pid), '/F']);
    }
  } else {
    const out = await run('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN']);
    pids = out.split(/\s+/).map((s) => parseInt(s, 10)).filter(Boolean);
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
    }
  }
  return pids.length > 0;
}

/** 启动守护进程（monitor.js --daemon），日志落 logs/dashboard-monitor.log */
function startDaemon(root, logFile) {
  try {
    const out = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, ['monitor.js', '--daemon'], {
      cwd: root,
      detached: true,
      // 不用管道：日志直接落文件，避免管道缓冲与受限环境下 EPERM
      stdio: ['ignore', out, out]
    });
    child.unref();
    return { ok: true, pid: child.pid };
  } catch (e) {
    return { ok: false, error: `启动守护进程失败: ${e.message}` };
  }
}

/** 等待条件成立 */
async function waitFor(fn, timeoutMs = 8000, stepMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

module.exports = async function (pathname, query, req, res, ctx) {
  const { sendJSON, sendError, bodyParse, DATA_DIR, dbInstance } = ctx;

  /*
   * 高危运维接口：
   *   · POST /api/service/action         启动/停止/重启（按 body.action 分别鉴权，见下面的映射）
   *   · GET|POST /api/service/proxy-config 读/写 config.yaml
   * 读配置仍然只给超管（里面含 cookie.douyin / api.key）；
   * 写配置按 proxy_config.write 这个操作权限判（超管恒通过）。
   * 具体动作的鉴权放在 /api/service/action 分支里，因为要先读到 body.action。
   */
  if (pathname === '/api/service/proxy-config' && req.method === 'GET') {
    if (!authGuard.requireSuper(req, res, dbInstance, sendError)) return true;
  }

  const pidFile = path.join(DATA_DIR, 'monitor.pid');
  const socketPath = controlSocketPath(DATA_DIR);
  const monitorLog = path.join(DATA_DIR, 'logs', 'dashboard-monitor.log');
  const binaryLog = path.join(DATA_DIR, 'logs', 'binary_output.log');
  const daemonLog = path.join(DATA_DIR, 'logs', 'daemon.log');
  const runtimeConfig = path.join(DATA_DIR, 'runtime-config.json');
  const configYaml = path.join(DATA_DIR, 'config.yaml');

  // PID 文件现在是带心跳的 JSON（旧格式是裸数字），必须用统一解析器读 ——
  // 直接 parseInt('{"pid":...}') 会得到 NaN，状态页的"监控 PID / 残留判定"会失效。
  const readPidFile = () => {
    const info = pidFileLib.readPidInfo(pidFile);
    return info ? info.pid : null;
  };
  const bin = proxyBinary.resolveBinary(DATA_DIR);

  // ---------- 状态快照 ----------
  if (pathname === '/api/service/status') {
    const pid = readPidFile();
    const pidAlive = isAlive(pid);

    // 判定口径：
    //   嵌入模式（默认）—— worker 就在本进程里，直接问它：没有 socket、不会误报
    //   独立模式         —— monitor.pid 存活 + 控制 socket 能应答，才算真正在跑
    let daemonData = null;
    let daemonError = null;
    let daemonRunning = false;
    if (EMBED_WORKER && workerControl.isWorkerRunning()) {
      const reply = await workerControl.sendControlCommand('status');
      daemonRunning = true;
      if (reply && reply.ok && reply.data) {
        daemonData = reply.data;
      } else {
        daemonError = reply?.error || '控制命令无返回';
      }
    } else {
      const reply = await askDaemon(socketPath, { cmd: 'status' }, 2500);
      if (reply && reply.ok && reply.data) {
        daemonData = reply.data;
        daemonRunning = true;
      } else if (pidAlive) {
        // 控制通道不可用，但进程确实活着 → 视为运行中（降级）
        daemonRunning = true;
        daemonError = '控制通道不可用（monitor.sock 未建立），房间级实时状态不可读';
      } else if (pid) {
        daemonError = 'PID 文件存在但进程已不存在';
      } else {
        daemonError = '监控 worker 未运行';
      }
    }

    const portOpen = await probeTcp(PROXY_PORT);
    // 端口通了再看 /health：只有 health 正常才算代理真正可用
    const health = portOpen ? await probeHealth(PROXY_PORT) : null;
    const wsProbe = portOpen && !health?.ok ? await probeWsHandshake() : null;

    // 房间运行状态：统一走 lib/room-status.js（socket 优先 + 日志兜底 + 逐房间新鲜度）
    const roomStatus = await roomStatusLib.getRoomStates({ dbInstance, dataDir: DATA_DIR });
    const roomStates = roomStatus.rooms;
    const roomStateSource = roomStatus.source;
    const roomStateAgeMs = roomStatus.ageMs;

    // 陈旧日志不能当成"当前连接状态"
    const connected = roomStatus.stale ? [] : roomStates.filter((r) => r.connected);
    const recording = roomStatus.stale ? [] : roomStates.filter((r) => r.recording);
    const live = roomStateSource === 'log-stale' ? [] : roomStates.filter((r) => r.liveStatus === true);

    const checks = {
      binary: Boolean(bin.path),
      configYaml: fs.existsSync(configYaml),
      runtimeConfig: fs.existsSync(runtimeConfig),
      cookie: false
    };
    try {
      const yaml = fs.readFileSync(configYaml, 'utf-8');
      const m = yaml.match(/^\s*douyin:\s*(?:'([^']*)'|"([^"]*)"|(\S+))/m);
      checks.cookie = Boolean((m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim());
    } catch { /* 保持 false */ }

    let configuredRooms = 0;
    try {
      const rc = JSON.parse(fs.readFileSync(runtimeConfig, 'utf-8'));
      configuredRooms = (rc.rooms || []).filter((r) => r && r.enabled !== false).length;
    } catch { /* ignore */ }

    /*
     * 代理侧的配置与 Cookie 规则（proxy-config.yaml）。
     *
     * 这里不是重复劳动：代理有自己的一套 schema 和自己的 cookie 优先级
     * （WebSocket 临时 > cookie.rooms[房间] > cookie.douyin > 自动获取），
     * 而 Node 端 config.yaml 与它不通用（代理不认识的字段会直接启动失败）。
     * 所以"cookie 到底配没配对、代理实际用哪一档"必须读代理这一份 + 它的运行日志。
     */
    const proxyConfig = proxyConfigLib.readProxyConfig(DATA_DIR);
    const proxyRuntime = proxyConfigLib.readProxyRuntime(binaryLog);
    const effectiveCookies = proxyConfigLib.effectiveCookieByRoom(
      proxyConfig,
      roomStates.map((r) => ({ roomId: r.roomId, name: r.name || '' }))
    );

    // 数据库里登记的房间总数（房间管理页显示的就是这些）
    let totalRooms = 0;
    try {
      totalRooms = dbInstance.prepare('SELECT COUNT(*) c FROM streamers').get().c;
    } catch { /* ignore */ }

    // 异常判定（页面只展示这些，不展示配置细节）
    const issues = [];
    if (!checks.binary) {
      if (bin.foreign) {
        issues.push({
          level: 'error',
          text: `目录里的 ${bin.foreign} 不是当前平台（${process.platform}）的构建，请换成对应平台的代理文件`
        });
      } else {
        issues.push({ level: 'error', text: `未找到 Go 抓取代理（候选：${bin.candidates.join(' / ')}），监控无法启动` });
      }
    }
    /*
     * Cookie 相关的判定：以**代理侧实际生效的配置**为准，并结合运行日志。
     *
     * 原来只有一句"config.yaml 未配置 cookie" —— 但采集真正用的是代理那份配置，
     * 而且"填了 cookie"≠"能用"：实测代理在匿名态下会先报「未找到TTWID cookie」，
     * 再拿回验证页（`直播页状态不存在 ... has_user_unique_id=false`）。
     * 官方文档对这种情形的处置是：配有效登录 Cookie，或更换出口 IP/代理。
     */
    const loginCookieRooms = effectiveCookies.filter((r) => r.source === 'login' || r.auth === 'login');
    const hasLoginCookie =
      proxyConfig.cookie.default.auth === 'login' ||
      proxyConfig.cookie.rooms.entries.some((e) => e.auth === 'login') ||
      loginCookieRooms.length > 0;
    const hasAnyCookie =
      checks.cookie || proxyConfig.cookie.default.configured || proxyConfig.cookie.rooms.count > 0;
    if (!proxyConfig.exists) {
      issues.push({
        level: 'warn',
        text: '找不到代理配置 proxy-config.yaml（代理未启动过或已被删除），下次启动监控会自动重建'
      });
    }
    if (proxyConfig.sign.effective === 'tikhub' && !proxyConfig.tikhub.hasKey) {
      issues.push({
        level: 'error',
        text: '代理配置选了 tikhub 签名但 tikhub.key 为空 —— 代理会在启动阶段直接报错退出'
      });
    }
    if (proxyConfig.proxy.present && /^v2\.[0-2]\./.test(health?.data?.tag || '')) {
      issues.push({
        level: 'error',
        text: `代理配置里写了 proxy 段，但当前二进制 ${health?.data?.tag || ''} 的 schema 不认识它，代理会启动失败（需升级代理并同步改 lib/proxy-binary.js）`
      });
    }
    if (!proxyConfig.cookie.useStored && hasAnyCookie) {
      issues.push({
        level: 'warn',
        text: '代理配置 cookie.use_stored=false，预存 Cookie 会被忽略（只剩匿名 ttwid，WebSocket 临时 Cookie 仍优先）'
      });
    }
    if (!hasLoginCookie && (proxyRuntime.verificationPage > 0 || proxyRuntime.ttwidMissing > 0)) {
      // 区分"现在还在发生"和"历史发生过"：日志尾部可能横跨几周，只说总数会让人误判成当前故障
      const recentParts = []
      if (proxyRuntime.verificationPageRecent) recentParts.push(`验证页 ${proxyRuntime.verificationPageRecent} 次`)
      if (proxyRuntime.ttwidMissingRecent) recentParts.push(`未取到 TTWID ${proxyRuntime.ttwidMissingRecent} 次`)
      issues.push({
        level: 'warn',
        text:
          (recentParts.length
            ? `代理在匿名态下正在被风控：最近 30 分钟内 ${recentParts.join('、')}`
            : `代理在匿名态下撞过风控：验证页 ${proxyRuntime.verificationPage} 次（最后一次 ${
                (proxyRuntime.verificationPageAt || '').slice(0, 16) || '—'
              }）`) +
          '。配一个登录态 Cookie（config.yaml 的 cookie.douyin）或更换出口 IP 后重启代理即可'
      });
    } else if (!hasAnyCookie) {
      issues.push({
        level: 'warn',
        text: 'config.yaml 与 proxy-config.yaml 都没配抖音 Cookie，代理只能靠自动获取的匿名 ttwid，遇到风控会拿不到数据'
      });
    }
    // 代理只在启动时读一次配置；改完 config.yaml 不重启代理就不生效。
    // 这里按"渲染出来的内容 vs 磁盘上那份"整份比，改任何字段都能发现（不只 cookie）。
    const proxySync = proxyConfigLib.isProxyConfigInSync(DATA_DIR);
    if (proxySync.exists && !proxySync.inSync) {
      const fields = (proxySync.changed || []).filter(Boolean);
      issues.push({
        level: 'warn',
        text:
          `config.yaml 里有改动尚未生效：${fields.length ? fields.join('、') : '配置内容'}` +
          `（代理只在启动时读一次配置，重启监控脚本不会让它重新读）—— 点「重启代理」即可生效`
      });
    }
    if (configuredRooms === 0) {
      issues.push({ level: 'warn', text: '未配置监控房间，守护进程启动后会立即退出' });
    }
    if (pidAlive && !daemonData) {
      issues.push({ level: 'warn', text: `监控脚本在运行，但${daemonError}` });
    }
    if (daemonData && !portOpen) issues.push({ level: 'error', text: '监控脚本在运行但 Go 代理端口 1088 不可达' });
    if (portOpen && health && !health.ok) {
      issues.push({
        level: 'warn',
        text: `1088 端口在监听但 /health 异常（${health.error || 'HTTP ' + health.status}），可能不是本项目的抓取代理`
      });
    }
    if (roomStateSource !== 'log-stale' && roomStates.length > 0 && connected.length === 0) {
      issues.push({ level: 'warn', text: '所有房间的 WebSocket 均已断开，监控脚本会自动重连' });
    }
    if (roomStateSource === 'log') {
      issues.push({
        level: 'warn',
        text: '控制通道不可用，房间状态取自监控日志（可能略有延迟）'
      });
    }
    if (roomStateSource === 'log-stale') {
      const mins = roomStateAgeMs ? Math.round(roomStateAgeMs / 60000) : null;
      issues.push({
        level: 'warn',
        text: `监控脚本未运行，当前连接状态未知（日志是${
          mins === null ? '更早' : mins > 1440 ? Math.round(mins / 1440) + ' 天前' : mins + ' 分钟前'
        }的记录，仅供参考）`
      });
    }
    if (pid && !pidAlive && !daemonData) {
      issues.push({ level: 'warn', text: 'monitor.pid 残留：上次异常退出，点「重启」会自动清理' });
    }

    const daemonLogLines = tailLines(daemonLog, 60);
    if (daemonLogLines.some((l) => /spawn EPERM|listen EACCES|operation not permitted/i.test(l))) {
      issues.push({
        level: 'warn',
        text: '当前运行环境限制了子进程/命名管道，页面重启可能拉不起来，请在服务器终端手动执行 node monitor.js --daemon'
      });
    }

    /*
     * 日志尾部（折叠展示，排查用）。
     * 取最近 100 行：三个来源各按自己的尾部取，再整体截到 100 行。
     * 代理日志给得最多 —— cookie/风控/房间连接这些问题只有它有。
     */
    const logLines = [
      ...tailLines(monitorLog, 12).map((l) => ({ src: 'monitor', text: l })),
      ...tailLines(daemonLog, 45).map((l) => ({ src: 'daemon', text: l })),
      ...tailLines(binaryLog, 45).map((l) => ({ src: 'proxy', text: l }))
    ].slice(-100);

    return sendJSON(res, {
      ok: true,
      checkedAt: Date.now(),
      platform: process.platform,
      proxy: {
        port: PROXY_PORT,
        reachable: portOpen,
        healthy: Boolean(health?.ok),
        health: health?.data
          ? {
              status: health.data.status,
              tag: health.data.tag,
              commit: health.data.commit,
              signProvider: health.data.sign_provider
            }
          : null,
        wsProbe,
        binaryName: bin.name,
        binaryPath: bin.path ? path.relative(DATA_DIR, bin.path) : null,
        binaryExists: checks.binary,
        foreignBinary: bin.foreign || null,
        candidates: bin.candidates
      },
      daemon: {
        pid: pidAlive ? pid : null,
        pidFile: pid,
        pidStale: Boolean(pid && !daemonRunning && !pidFileLib.isActive(pidFile, 45000)),
        running: daemonRunning,
        responsive: Boolean(daemonData),
        controlChannel: Boolean(daemonData),
        error: daemonError,
        data: daemonData
      },
      ws: {
        rooms: roomStateSource === 'log-stale' ? 0 : roomStates.length,
        connected: connected.length,
        recording: recording.length,
        live: live.length,
        connectedIds: connected.map((r) => r.roomId || r.name),
        source: roomStateSource,
        /** 日志数据的年龄（毫秒），仅 source 为 log/log-stale 时有值 */
        ageMs: roomStateAgeMs,
        states: roomStates
      },
      checks,
      configuredRooms,
      totalRooms,
      /** 代理侧配置（proxy-config.yaml）+ 运行期 cookie/风控信号，供状态页展示代理自己的规则 */
      proxyConfig: {
        ...proxyConfig,
        filePath: undefined, // 不把绝对路径发出去
        inSync: proxySync.inSync,
      changed: proxySync.changed || [],
        runtime: proxyRuntime,
        effective: effectiveCookies
      },
      issues,
      logLines
    });
  }

  /*
   * ---------- 代理配置的可视化编辑 ----------
   *
   * GET  读当前值（含 cookie 明文，所以单独一个接口、不放进 8 秒轮询的状态接口）
   * POST 校验 + 写回根 config.yaml（只改白名单字段，保留 dashboard 段与注释）
   *
   * 写回后**不自动重启**：前端按用户选择再调 /api/service/action 的 restart-proxy，
   * 这样"只保存"和"保存并重启"复用的是同一条已经被验证过的重启路径。
   */
  if (pathname === '/api/service/proxy-config' && req.method === 'GET') {
    // 按二进制实际版本决定 protocol / proxy 段能不能写（v2.3.0+ 才支持）
    const binVer = (() => {
      try {
        return proxyBinary.probeProxyVersion(proxyBinary.resolveBinary(DATA_DIR).path);
      } catch {
        return null;
      }
    })();
    const modern = proxyBinary.supportsModernSections(binVer);
    const editable = proxyConfigLib.readEditableConfig(DATA_DIR, { proxyV233: modern });
    const sync = proxyConfigLib.isProxyConfigInSync(DATA_DIR);
    return sendJSON(res, {
      ok: true,
      file: editable.file,
      exists: editable.exists,
      editable: editable.editable,
      values: editable.values,
      unsupported: editable.unsupported,
      inSync: sync.inSync,
      /** 代理版本（页面上用来解释为什么某些段可写/不可写） */
      proxyVersion: binVer ? binVer.tag : null,
      /** 当前二进制实测不认的段，页面上只提示不允许写 */
      blockedSections: modern ? [] : proxyConfigLib.UNSUPPORTED_SECTIONS
    });
  }

  if (pathname === '/api/service/proxy-config' && req.method === 'POST') {
    const me_proxy_config_write = authGuard.requireAction(req, res, dbInstance, sendError, 'proxy_config.write');
    if (!me_proxy_config_write) return true;
    const body = await bodyParse(req);
    const patch = body && typeof body.patch === 'object' && body.patch ? body.patch : {};
    // 只接受白名单里的键，别的键直接忽略（避免手改请求把代理配置写坏）
    const allowed = new Set(proxyConfigLib.EDITABLE.map((f) => f.key));
    const clean = {};
    const ignored = [];
    for (const [k, v] of Object.entries(patch)) {
      if (allowed.has(k)) clean[k] = v;
      else ignored.push(k);
    }
    if (!Object.keys(clean).length) {
      return sendJSON(res, { ok: false, error: '没有可写入的字段', ignored });
    }
    const checked = proxyConfigLib.validatePatch(clean);
    if (!checked.ok) {
      return sendJSON(res, { ok: false, error: checked.errors.join('；'), errors: checked.errors, ignored });
    }
    const written = proxyConfigLib.writeEditableConfig(DATA_DIR, clean);
    if (!written.ok) return sendJSON(res, { ok: false, error: written.error, ignored });
    return sendJSON(res, {
      ok: true,
      changed: written.changed,
      warnings: checked.warnings,
      ignored,
      message: `已写入 config.yaml：${written.changed.join('、')}（重启代理后生效）`,
      /** 供前端判断：写完之后代理配置是否已经与源不一致（几乎必然不一致，除非没改动） */
      inSync: proxyConfigLib.isProxyConfigInSync(DATA_DIR).inSync
    });
  }

  // ---------- 快速操作 ----------
  if (pathname === '/api/service/action' && req.method === 'POST') {
    const body = await bodyParse(req);
    const action = String(body.action || '');
    /*
     * 服务动作按动作类型分别鉴权（原来只有"超管"这一道，谁都动不了或一给就全给）：
     *   start / stop / restart / proxy-restart
     */
    const SERVICE_ACTION_PERM = {
      start: 'service.start',
      stop: 'service.stop',
      restart: 'service.restart',
      'proxy-restart': 'service.proxy_restart',
      'restart-proxy': 'service.proxy_restart'
    };
    {
      const perm = SERVICE_ACTION_PERM[action];
      if (perm) {
        const meSvc = authGuard.requireAction(req, res, dbInstance, sendError, perm);
        if (!meSvc) return true;
      }
    }
    try { fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true }); } catch { /* ignore */ }

    const clearPid = () => { try { fs.unlinkSync(pidFile); } catch { /* ignore */ } };

    /** 停止监控脚本：
     *    嵌入模式 —— 只停 worker（刷库 + 保存场次），仪表盘进程继续对外服务
     *    独立模式 —— 先走控制 socket 优雅停止，再兜底 SIGTERM */
    const stopDaemonProcess = async (pid) => {
      if (EMBED_WORKER && workerControl.isWorkerRunning()) {
        const reply = await workerControl.sendControlCommand('stop');
        const stopped = await waitFor(async () => !workerControl.isWorkerRunning(), 8000, 300);
        return { stopped, socketReply: reply, embedded: true };
      }
      if (!isAlive(pid)) { clearPid(); return { stopped: true, note: '进程已不存在' }; }
      const socketReply = await askDaemon(socketPath, { cmd: 'stop' }, 3000);
      let stopped = await waitFor(async () => !isAlive(pid), 6000);
      if (!stopped) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
        stopped = await waitFor(async () => !isAlive(pid), 4000);
      }
      if (stopped) clearPid();
      return { stopped, socketReply };
    };

    /**
     * 等待监控脚本就绪：先快速判死（进程已退出立即失败），
     * 再给控制 socket 留绑定时间（Windows 命名管道较慢）。
     */
    const waitDaemonReady = async (aliveTimeoutMs = 5000, bindTimeoutMs = 9000, spawnedPid = 0) => {
      // 嵌入模式：worker 就在本进程里，直接看它起没起来，无需等 socket 绑定
      if (EMBED_WORKER) {
        const ready = await waitFor(async () => workerControl.isWorkerRunning(), aliveTimeoutMs + bindTimeoutMs, 500);
        return { ready, pidAlive: true, pid: readPidFile() || process.pid, tail: tailLines(daemonLog, 12) };
      }
      const aliveDeadline = Date.now() + aliveTimeoutMs;
      while (Date.now() < aliveDeadline) {
        const pidFromFile = readPidFile();
        /*
         * 独立模式刚 spawn 出来时 monitor.pid 还没写（worker 先 init 数据库、建表、回填，
         * 几秒后才 writePid）—— 不能把"没有 pid 文件"当成"进程已退出"，否则页面
         * 明明启动成功却报「启动未成功（进程已退出）」。以 spawn 返回的子进程 pid 兜底。
         */
        if (!pidFromFile && spawnedPid) {
          if (!isAlive(spawnedPid)) {
            return { ready: false, pidAlive: false, pid: spawnedPid, tail: tailLines(daemonLog, 12) };
          }
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
        const pid = pidFromFile || spawnedPid;
        if (!pid || !isAlive(pid)) {
          return { ready: false, pidAlive: false, pid, tail: tailLines(daemonLog, 12) };
        }
        const probe = await askDaemon(socketPath, { cmd: 'status' }, 1200);
        if (probe?.ok && probe?.data) {
          return { ready: true, pidAlive: true, pid, tail: tailLines(daemonLog, 10) };
        }
        await new Promise((r) => setTimeout(r, 700));
      }
      const bindDeadline = Date.now() + bindTimeoutMs;
      while (Date.now() < bindDeadline) {
        await new Promise((r) => setTimeout(r, 1200));
        const probe = await askDaemon(socketPath, { cmd: 'status' }, 1500);
        if (probe?.ok && probe?.data) {
          return { ready: true, pidAlive: true, pid: readPidFile(), tail: tailLines(daemonLog, 10) };
        }
      }
      const finalPid = readPidFile();
      return { ready: false, pidAlive: isAlive(finalPid), pid: finalPid, tail: tailLines(daemonLog, 12) };
    };

    /**
     * 拉起 Go 代理。
     *
     * 这里原来调的是 `proxyBinary.startBinary(...)` —— **那个函数不存在**
     * （startBinary 属于 lib/worker/proxy-process.js），于是「启动/重启 Go 代理」
     * 两个按钮一按就抛 TypeError、被外层 catch 吞掉，页面上只看到失败或空白。
     * 现在统一走监控脚本那套 startBinary：它会先按 config.yaml 重新生成
     * proxy-config.yaml 再 spawn，并且能更新监控进程里的 binaryProcess 句柄
     * （嵌入模式下就是同一个模块实例，不会和自动重启逻辑抢）。
     */
    const startProxyBinary = () => {
      try {
        const proxyProcess = require('../worker/proxy-process');
        if (typeof proxyProcess.startBinary === 'function') {
          proxyProcess.startBinary();
          return { ok: true };
        }
      } catch (e) {
        /* 拿不到 worker 模块（例如独立模式）就走下面兜底 */
      }
      return proxyBinary.startProxy(DATA_DIR, bin.path, binaryLog, { port: PROXY_PORT });
    };

    /** 启动 Go 代理 */
    if (action === 'start-proxy') {
      if (await probeTcp(PROXY_PORT)) {
        return sendJSON(res, { ok: true, message: `Go 代理已在监听 ${PROXY_PORT}`, alreadyRunning: true });
      }
      if (!bin.path) {
        return sendJSON(res, { ok: false, error: `未找到 Go 抓取代理（候选：${bin.candidates.join(' / ')}）` });
      }
      let started;
      if (!EMBED_WORKER) {
        // 独立模式：代理由 worker 托管（binaryProcess / 自动重启都在它那里），
        // 不能在仪表盘进程里再起一份 —— 两个进程各管一份会互相把对方挤到 1089/1090
        const rr = await workerControl.sendControlCommand('start-proxy', {}, 15000);
        if (!rr || !rr.ok) {
          return sendJSON(res, { ok: false, error: rr?.error || '启动 Go 代理失败（监控 worker 未响应）' }, 503);
        }
        started = { ok: true };
      } else {
        started = startProxyBinary();
        if (started && started.ok === false) return sendJSON(res, started);
      }
      const up = await waitFor(() => probeTcp(PROXY_PORT), 12000);
      return sendJSON(res, {
        ok: up,
        pid: started?.pid,
        message: up
          ? `Go 代理已启动（${bin.name}）并监听 ${PROXY_PORT}`
          : '已触发启动，但 12 秒内端口仍未响应，请查看 logs/binary_output.log',
        logLines: tailLines(binaryLog, 8)
      });
    }

    /**
     * 重启 Go 代理：先停掉占用 1088 的进程（通常是旧代理），再用当前二进制拉起。
     * 说明：如果代理是由监控脚本托管的（monitor.js 会自己 ensureBinaryRunning），
     * 直接重启代理可能与脚本的自动重启竞争，所以这里先看有没有 daemon 在跑并提示。
     */
    if (action === 'restart-proxy') {
      /*
       * 只清 1088 是不够的。
       *
       * 线上日志实证（15:23 / 15:25）：1088 和 1089 都被旧进程占着，Go 代理往后找空位，
       * 于是新代理监听在 **1090**，而 Node 侧连接地址写死 127.0.0.1:1088
       * （lib/worker/connection.js:34）→ 抓的还是那个占着 1088 的旧代理，
       * 旧代理不认新 cookie → **礼物/弹幕全都没有**。
       *
       * 所以重启前必须把连续的几个端口都清干净，保证新代理能拿到 1088。
       */
      const killed = [];
      for (const p of [PROXY_PORT, PROXY_PORT + 1, PROXY_PORT + 2]) {
        try {
          const n = await stopProxyOnPort(p);
          if (n) killed.push(`${p}×${n}`);
        } catch { /* ignore */ }
      }
      const stoppedByTaskkill = killed.join(',') || null;
      await waitFor(
        async () =>
          !(await probeTcp(PROXY_PORT)) &&
          !(await probeTcp(PROXY_PORT + 1)) &&
          !(await probeTcp(PROXY_PORT + 2)),
        10000,
        300
      );
      if (!bin.path) {
        return sendJSON(res, {
          ok: false,
          error: `未找到 Go 抓取代理（候选：${bin.candidates.join(' / ')}），无法重启`
        });
      }
      let started;
      if (!EMBED_WORKER) {
        // 上面已经把 1088~1090 清干净了；这里让 worker 用它托管的 proxy-process 重新拉起
        const rr = await workerControl.sendControlCommand('restart-proxy', {}, 15000);
        if (!rr || !rr.ok) {
          return sendJSON(res, { ok: false, error: rr?.error || '重启 Go 代理失败（监控 worker 未响应）' }, 503);
        }
        started = { ok: true };
      } else {
        started = startProxyBinary();
        if (started && started.ok === false) return sendJSON(res, started);
      }
      const up = await waitFor(() => probeTcp(PROXY_PORT), 12000);
      const health = up ? await probeHealth(PROXY_PORT) : null;
      /*
       * 校验代理真的落在 1088 上。如果它绑到了 1089/1090，Node 侧连的 1088
       * 就还是旧进程 —— 这时候"重启成功"是假象（线上就这么丢了几小时数据）。
       */
      const portReported = health?.data?.port ? String(health.data.port) : '';
      if (up && portReported && portReported !== String(PROXY_PORT)) {
        return sendJSON(res, {
          ok: false,
          error: `代理起来了，但监听在 ${portReported} 而不是 ${PROXY_PORT}（说明旧代理没清掉）。请再点一次「重启代理」，或重启容器。`,
          killedPrevious: stoppedByTaskkill,
          portReported
        });
      }
      return sendJSON(res, {
        ok: up,
        pid: started?.pid,
        message: up
          ? `Go 代理已重启（${bin.name}${health?.data?.tag ? ' ' + health.data.tag : ''}）`
          : '已触发重启，但 12 秒内端口仍未响应，请查看 logs/binary_output.log',
        killedPrevious: stoppedByTaskkill,
        logLines: tailLines(binaryLog, 10)
      });
    }

    /** 启动 / 重启 / 停止监控 worker
     *  嵌入模式下始终在本进程内启停，**不会** spawn 第二个 worker（避免两个 worker 同时写库） */
    if (action === 'start' || action === 'restart' || action === 'stop') {
      const pid = readPidFile();
      const running = EMBED_WORKER ? workerControl.isWorkerRunning() : isAlive(pid);

      if (action === 'stop') {
        if (!running) {
          clearPid();
          return sendJSON(res, { ok: true, message: '监控 worker 本来就没有运行（已清理残留 PID）' });
        }
        const r = await stopDaemonProcess(pid);
        if (r.stopped) {
          return sendJSON(res, {
            ok: true,
            message: r.embedded ? '监控 worker 已停止（仪表盘继续运行）' : `监控脚本已停止 (PID ${pid})`
          });
        }
        return sendJSON(res, {
          ok: false,
          error: r.embedded
            ? '监控 worker 停止超时，请查看 logs/daemon.log'
            : `无法停止进程 ${pid}，请在服务器上手动结束`
        });
      }

      if (action === 'start' && running) {
        return sendJSON(res, {
          ok: true,
          message: `监控 worker 已在运行 (PID ${pid || process.pid})`,
          alreadyRunning: true
        });
      }

      if (action === 'restart' && running) {
        const r = await stopDaemonProcess(pid);
        if (!r.stopped) {
          return sendJSON(res, { ok: false, error: `无法停止旧的监控 worker${pid ? ` (PID ${pid})` : ''}，重启中止` });
        }
      }

      if (!fs.existsSync(runtimeConfig)) {
        return sendJSON(res, {
          ok: false,
          error: '尚未配置监控房间：缺少 runtime-config.json，请先在「房间管理」添加房间'
        });
      }
      clearPid();

      // 嵌入模式：本进程内拉起 worker；独立模式：spawn 一个 monitor.js --daemon
      const started = EMBED_WORKER
        ? await workerControl.startWorker()
        : startDaemon(DATA_DIR, monitorLog);
      if (!started.ok) return sendJSON(res, started);

      const r = await waitDaemonReady(5000, 9000, started.pid || 0);
      const readyPid = r.pid || started.pid || process.pid;
      if (r.ready) {
        return sendJSON(res, {
          ok: true,
          pid: readyPid,
          message: action === 'restart'
            ? `监控 worker 已重启 (PID ${readyPid})`
            : `监控 worker 已启动 (PID ${readyPid})`
        });
      }
      const why = !r.pidAlive ? '进程已退出' : 'worker 未就绪';
      const fatal = (r.tail || []).reverse().find((l) => /ERROR/.test(l));
      return sendJSON(res, {
        ok: false,
        pid: r.pid,
        error: `${action === 'restart' ? '重启' : '启动'}未成功（${why}）${fatal ? '：' + fatal.replace(/^\[[^\]]+\]\s*/, '').slice(0, 200) : ''}`,
        hint: !bin.path ? `未找到 Go 抓取代理（候选：${bin.candidates.join(' / ')}）` : undefined,
        logLines: r.tail
      });
    }

    return sendError(res, `未知操作: ${action}`, 400);
  }

  return false;
};
