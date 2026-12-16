#!/usr/bin/env node
/**
 * worker 监管进程（独立于仪表盘）—— Linux 容器入口和 Windows 发布包共用。
 *
 * 背景：worker 是独立进程后，容器（1Panel，没有 systemd）和 Windows 发布包里
 * 没人管它的死活：OOM / 未捕获异常 / 被 kill 之后就再也不会起来，只能人工点「启动」。
 *
 * 规则（看根目录的 monitor.pid）：
 *   · 启动时 worker 不在跑 → 先起一个
 *   · 之后每 5 秒看一眼：
 *       - PID 文件在、进程活着            → 正常，什么都不做
 *       - PID 文件在、进程没了            → 非正常退出，重新拉起（连续快速失败退避，最长 60 秒）
 *       - PID 文件没了                    → 用户点了「停止监控」（worker 停止时会自己删掉）
 *                                          → 不拉起，等界面再点「启动」
 *   · 界面「启动」拉起的 worker 也归它管：PID 文件在，崩了同样会被拉起
 *
 * 单实例：启动时看 logs/worker-supervisor.pid，已有活着的监管进程就退出（避免两个监管
 * 同时抢着拉起 worker）。Linux 上会用 /proc/<pid>/cmdline 确认那个 pid 真是监管进程，
 * 防止容器重启后 pid 被别的进程复用导致误判。
 *
 * 日志：logs/worker-supervisor.log（只记拉起/退出事件，平时不吭声）。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PID_FILE = path.join(ROOT, 'monitor.pid');
const LOGS_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOGS_DIR, 'worker-supervisor.log');
const SUP_PID_FILE = path.join(LOGS_DIR, 'worker-supervisor.pid');

const CHECK_MS = 5000;
const STABLE_MS = 60000; // 跑了这么久算“稳定过”，失败计数归零

try {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
} catch (e) { /* ignore */ }

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) { /* ignore */ }
}

function readPid() {
  try {
    const j = JSON.parse(fs.readFileSync(PID_FILE, 'utf-8'));
    const pid = Number(j && j.pid);
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch (e) {
    return 0;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = 进程在，只是没权限给它发信号
    return e && e.code === 'EPERM';
  }
}

/**
 * pid 是不是真的 worker —— 只看进程活着不够：容器重启后 PID 会从 1 重新分配，
 * 旧的 monitor.pid 里的 pid 很可能正好被别的进程（入口 sh、node 等）复用，
 * 于是监管误以为 worker 还在、永远不拉起（生产实测踩到：monitor.pid 的 pid 43
 * 被入口的 `sh -c container-entry.sh` 占了）。
 * Linux 用 /proc/<pid>/cmdline 确认是 node + monitor.js；其他平台没有 /proc，只能看存活。
 */
function isWorkerAlive(pid) {
  if (!pid || !isAlive(pid)) return false;
  if (process.platform === 'linux') {
    try {
      // 线程的 cmdline 和主进程一样：先排除线程（Tgid != pid），否则旧 pid 落到 dashboard 的
      // 线程上会误判成"worker 还活着"（pid-file.js 的 isWorkerProcess 同样处理）
      const st = fs.readFileSync(`/proc/${pid}/status`, 'utf-8');
      const m = st.match(/^Tgid:\s*(\d+)/m);
      if (m && Number(m[1]) !== Number(pid)) return false;
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\0/g, ' ');
      return /monitor\.js/.test(cmd) && /node/i.test(cmd);
    } catch (e) {
      return false;
    }
  }
  return true;
}

function otherSupervisorAlive() {
  try {
    const pid = parseInt(fs.readFileSync(SUP_PID_FILE, 'utf-8'), 10);
    if (!pid || pid === process.pid) return false;
    if (!isAlive(pid)) return false;
    if (process.platform === 'linux') {
      try {
        // 同样先排除线程：监管进程自己的线程 cmdline 也含 worker-supervisor。
        // 实测：上一轮监管的 pid 写成了文件里的 83，容器重启后 83 成了新监管自己的线程号
        // → 新监管以为"已有监管在运行"直接退出 → 没人拉起 worker。
        const st = fs.readFileSync(`/proc/${pid}/status`, 'utf-8');
        const m = st.match(/^Tgid:\s*(\d+)/m);
        if (m && Number(m[1]) !== Number(pid)) return false;
        return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').includes('worker-supervisor');
      } catch (e) {
        return false;
      }
    }
    return true;
  } catch (e) {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 拉起一次 worker，等它退出（同步等待期间监管循环自然停转） */
function runWorkerOnce() {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    log('拉起 worker: node monitor.js --daemon');
    let child;
    try {
      child = spawn(process.execPath, [path.join(ROOT, 'monitor.js'), '--daemon'], {
        cwd: ROOT,
        stdio: 'ignore'
      });
    } catch (e) {
      resolve({ code: -1, elapsed: 0 });
      return;
    }
    child.on('error', (e) => {
      log(`worker 启动失败: ${e && e.message ? e.message : e}`);
      resolve({ code: -1, elapsed: Date.now() - startedAt });
    });
    child.on('exit', (code, signal) => {
      resolve({ code, signal, elapsed: Date.now() - startedAt });
    });
  });
}

async function main() {
  if (otherSupervisorAlive()) {
    log('已有监管进程在运行，本进程退出');
    return;
  }
  try {
    fs.writeFileSync(SUP_PID_FILE, String(process.pid), 'utf-8');
  } catch (e) { /* ignore */ }

  let fails = 0;
  // 启动时先确保 worker 在跑（没有任何 pid 文件才由监管来起）
  if (!fs.existsSync(PID_FILE)) {
    const r = await runWorkerOnce();
    if (!fs.existsSync(PID_FILE)) log(`worker 已按「停止监控」停止，监管进入待机 (code=${r.code})`);
  }

  for (;;) {
    await sleep(CHECK_MS);
    const pid = readPid();
    if (pid && isWorkerAlive(pid)) continue; // 正常在跑
    if (!fs.existsSync(PID_FILE)) continue; // 用户主动停止 / 还没启动 → 不拉起

    // PID 文件还在但进程没了 = 非正常退出（OOM / 未捕获异常 / 被 kill）→ 拉起
    const delay = Math.min(fails * 5, 60);
    if (delay > 0) await sleep(delay * 1000);

    // 等待期间可能被用户点了「停止监控」，或从界面点「启动」起了新的 → 再确认一次
    const pid2 = readPid();
    if (pid2 && isWorkerAlive(pid2)) continue;
    if (!fs.existsSync(PID_FILE)) continue;

    log(`检测到 worker 异常退出（monitor.pid 残留），重新拉起${delay > 0 ? `（连续失败退避 ${delay}s）` : ''}`);
    const startedAt = Date.now();
    const r = await runWorkerOnce(); // 一直等到这个 worker 退出
    const ran = Date.now() - startedAt;
    if (!fs.existsSync(PID_FILE)) {
      log(`worker 已按「停止监控」停止，监管进入待机 (code=${r.code})`);
      fails = 0;
      continue;
    }
    fails = ran >= STABLE_MS ? 0 : fails + 1; // 稳定跑过 60s 的，下次崩溃立即拉起；连续快速失败才退避
  }
}

main().catch((e) => {
  log(`监管进程异常: ${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
