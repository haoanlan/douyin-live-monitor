/**
 * 打发布包：Windows / Linux 各一份。
 *   node scripts/build-release.js
 * 产物：dist-release/douyin-live-<ver>-win.zip  ← 自带 node_modules 与本平台代理，解压即用
 *       dist-release/douyin-live-<ver>-linux.zip ← 不含二进制依赖，用 Docker 或 Node 20 LTS 安装
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const VER = pkg.version;
const OUT = path.join(ROOT, 'dist-release');

const FILES = [
  'web-dashboard.js',
  'monitor.js',
  'db-sqlite.js',
  'douyin-user.js',
  'feishu-send.js',
  'report-image.js',
  'sync-gift-icons.js',
  'thanks-rank.js',
  'package.json',
  'package-lock.json',
  'config.example.yaml',
  'streamers.example.json',
  'README.md'
];
const DIRS = ['lib', 'assets', 'frontend/dist', 'deploy'];
const SCRIPTS = [
  'reset-dashboard-password.js',
  'fetch-proxy-binary.js',
  'fetch-proxy-win.js',
  'db-checkpoint.js',
  'db-verify.js',
  'db-recover.js'
];

function cp(rel, dest) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) {
    console.warn('  skip missing: ' + rel);
    return false;
  }
  const target = path.join(dest, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(src, target, { recursive: true });
  return true;
}

function writeLauncher(dir, plat, proxy, hasProxy) {
  if (plat === 'win') {
    fs.writeFileSync(
      path.join(dir, 'start.bat'),
      '@echo off\r\n' +
      'cd /d %~dp0\r\n' +
      'rem 两进程：采集 worker（由 lib\\worker-supervisor.js 监管，崩了自动拉起）+ 仪表盘\r\n' +
      'set DASHBOARD_EMBED_WORKER=0\r\n' +
      'start "" /b node lib\\worker-supervisor.js\r\n' +
      'echo Starting http://127.0.0.1:9871\r\n' +
      'node web-dashboard.js\r\n' +
      'pause\r\n',
      'utf8'
    );
  } else {
    fs.writeFileSync(
      path.join(dir, 'start.sh'),
      '#!/usr/bin/env bash\nset -e\ncd \"$(dirname \"$0\")\"\n[ -d node_modules ] || npm install --omit=dev\n' +
      'node lib/worker-supervisor.js >/dev/null 2>&1 &\n' +
      'SUP=$!\n' +
      "trap 'kill $SUP 2>/dev/null; node monitor.js stop >/dev/null 2>&1' EXIT INT TERM\n" +
      'DASHBOARD_EMBED_WORKER=0 node web-dashboard.js\n',
      'utf8'
    );
  }

  fs.writeFileSync(
    path.join(dir, 'HOW-TO-RUN.txt'),
    'douyin-live ' + VER + ' (' + plat + ')\n\n' +
      '1) Node.js 20.19+（Windows 包已内置 node_modules，无需 npm install）\n' +
      '2) 把 config.example.yaml 复制为 config.yaml，填入抖音 cookie\n' +
      '3) 解压：Linux 用 tar -xzf xxx.tar.gz（或 unzip xxx.zip）\n' +
      '4) 启动：Windows 双击 start.bat；Linux bash start.sh\n' +
      '5) 打开 http://127.0.0.1:9871，默认账号 admin / 123456（请立刻改密）\n\n' +
      '扫码登录（代理配置抽屉里的「扫码登录」）：需要本机有 Chrome/Chromium；\n' +
      '  · Linux 服务器没有桌面时要先起虚拟屏：bash deploy/setup-xvfb.sh（或 export DISPLAY=:99）\n' +
      '  · 也可以用 CHROME_PATH 指定浏览器路径\n' +
      '代理二进制：' + proxy + (hasProxy ? '（已随包提供）' : '（需另外获取）') + '\n' +
      '图片报告需要 Chromium：npx playwright install chromium，或使用系统 Chrome/Edge。\n',
    'utf8'
  );
}

fs.mkdirSync(OUT, { recursive: true });

for (const plat of ['win', 'linux']) {
  const name = 'douyin-live-' + VER + '-' + plat;
  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  for (const f of FILES) cp(f, dir);
  for (const d of DIRS) cp(d, dir);
  for (const s of SCRIPTS) cp(path.join('scripts', s), dir);

  const proxy = plat === 'win' ? 'douyinLive-win-amd64.exe' : 'douyinLive-linux-amd64';
  const proxySrc = path.join(ROOT, proxy);
  const hasProxy = fs.existsSync(proxySrc);
  if (hasProxy) fs.copyFileSync(proxySrc, path.join(dir, proxy));
  else console.warn('  missing ' + proxy);

  // Windows 包内置 node_modules：better-sqlite3 是原生模块，Node 22 无预编译包，
  // 用户机器上 npm install 会触发本地编译（需要 VS Build Tools）→ 直接带上即可解压即用。
  if (plat === 'win') {
    const nm = path.join(ROOT, 'node_modules');
    if (fs.existsSync(nm)) {
      console.log('  bundling node_modules into ' + name + ' ...');
      fs.cpSync(nm, path.join(dir, 'node_modules'), { recursive: true });
    }
  }

  writeLauncher(dir, plat, proxy, hasProxy);

  /*
   * 行尾自检（2026-11-09 踩过的坑）：
   * Windows 上 core.autocrlf=true 会把工作区的 .sh 检出成 CRLF，而 tar 打的是工作区原件 ——
   * 传到 Linux 后 dash 读到 `set -eu\r` 直接报 `16: set: Illegal option -`，容器无限重启。
   * 这里宁可打包失败，也不发一个"解压就起不来"的包。
   */
  const crlfSh = [];
  const scan = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') scan(p);
      } else if (e.name.endsWith('.sh') && fs.readFileSync(p).includes(13)) {
        crlfSh.push(path.relative(dir, p));
      }
    }
  };
  scan(dir);
  if (crlfSh.length) {
    console.error('  ✗ 这些脚本带 CRLF，Linux 上 sh 会起不来：');
    for (const f of crlfSh) console.error('      ' + f);
    console.error('  修复：把 .sh 转成 LF（或按 .gitattributes 重新检出），再打包。');
    process.exit(1);
  }

  /*
   * 打包用 bsdtar（Windows 10+ 自带 C:\Windows\System32\tar.exe）：
   *   · .NET Framework 的 ZipFile.CreateFromDirectory 会写出**反斜杠**条目
   *     （frontend\dist\index.html），Linux 上 unzip 会解出一个文件名带反斜杠的怪东西；
   *   · bsdtar 写标准 zip（正斜杠 + 目录条目），Linux/macOS 解压正常。
   * Linux 包额外给一份 .tar.gz：服务器上更常用，权限位也更可靠。
   */
  const zip = path.join(OUT, name + '.zip');
  fs.rmSync(zip, { force: true });
  if (process.platform === 'win32') {
    // Windows 10+ 自带 bsdtar，-a 能按后缀写标准 zip
    execFileSync('tar', ['-a', '-cf', zip, name], { cwd: OUT, stdio: 'inherit' });
  } else {
    /*
     * Linux 上的 GNU tar 不支持写 zip：tar -a -cf x.zip 会静默产出一个普通 tar，
     * 后缀是 .zip 却打不开（实测 python zipfile 报 File is not a zip file）。
     * 用 python3 的 zipfile 模块生成标准 zip，路径分隔符是正斜杠，Windows/Linux 都能解。
     */
    execFileSync('python3', ['-m', 'zipfile', '-c', zip, name], { cwd: OUT, stdio: 'inherit' });
  }
  console.log('OK ' + path.basename(zip) + '  ' + (fs.statSync(zip).size / 1024 / 1024).toFixed(1) + ' MB');

  if (plat === 'linux') {
    const tgz = path.join(OUT, name + '.tar.gz');
    fs.rmSync(tgz, { force: true });
    execFileSync('tar', ['-czf', tgz, name], { cwd: OUT, stdio: 'inherit' });
    console.log('OK ' + path.basename(tgz) + '  ' + (fs.statSync(tgz).size / 1024 / 1024).toFixed(1) + ' MB');
  }
}
