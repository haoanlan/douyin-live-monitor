/**
 * Go 抓取代理（jwwsjlm/douyinLive）的配置托管与启动
 *
 * 背景：代理有自己的 config.yaml schema（严格校验，不认识的字段会直接报错退出），
 * 而 Node 端的 config.yaml 含 dashboard 等字段，两者不能共用同一份文件，
 * 否则代理会启动失败：
 *   "line 26: field dashboard not found in type main.configFileSchema"
 *
 * 因此这里：
 *  1) 平台自适应定位二进制（也支持环境变量 DOUYIN_PROXY_BIN 指定）
 *  2) 在项目根目录维护一份代理专用配置 proxy-config.yaml，
 *     每次启动前按 Node 端 config.yaml 重新生成，保证 cookie 只需配置一处
 *  3) 启动时显式传 --config proxy-config.yaml，避免代理误读 Node 的 config.yaml
 */
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const PORT = 1088;
const PROXY_CONFIG_NAME = 'proxy-config.yaml';

/**
 * 探测代理二进制版本（带缓存）。
 *
 * 只用来做「配置能力判断」：v2.3.x 的 schema 新增了 `protocol` 与 `proxy` 两段，
 * 而 v2.2.x 遇到这两段会直接启动失败（field xxx not found in type
 * main.configFileSchema）。所以转发前必须先知道对方是哪一代。
 *
 * @returns {{tag: string, commit: string, major: number, minor: number, patch: number}|null}
 */
const versionCache = new Map();
function probeProxyVersion(binPath) {
  if (!binPath) return null;
  if (versionCache.has(binPath)) return versionCache.get(binPath);
  let out = null;
  try {
    const text = execFileSync(binPath, ['--version'], { encoding: 'utf8', timeout: 8000 });
    const tag = (text.match(/tag=(v[\d.]+)/) || [])[1] || '';
    const commit = (text.match(/commit=([0-9a-f]+)/) || [])[1] || '';
    const m = tag.match(/^v(\d+)\.(\d+)\.(\d+)/);
    if (m) {
      out = { tag, commit, major: +m[1], minor: +m[2], patch: +m[3] };
    }
  } catch {
    /* 跑不起来（比如 Linux 二进制在 Windows 上）→ 返回 null，调用方按保守策略处理 */
  }
  versionCache.set(binPath, out);
  return out;
}

/** 该版本是否支持 protocol / proxy 段（v2.3.0 起） */
function supportsModernSections(ver) {
  if (!ver) return false;
  if (ver.major !== 2) return ver.major > 2;
  return ver.minor >= 3;
}

/** 默认二进制名（按平台） */
function defaultBinaryName(platform = process.platform) {
  if (platform === 'win32') return 'douyinLive-win-amd64.exe';
  if (platform === 'darwin') return 'douyinLive-darwin-amd64';
  return 'douyinLive-linux-amd64';
}

/** 候选名列表：覆盖项目约定名 + 官方 release 解压后的名字 */
function candidateNames(platform = process.platform) {
  const list = [];
  if (platform === 'win32') {
    list.push('douyinLive-win-amd64.exe', 'douyinLive.exe', 'douyinLive-win-amd64');
  } else if (platform === 'darwin') {
    list.push('douyinLive-darwin-amd64', 'douyinLive-macos-amd64', 'douyinLive');
  } else {
    list.push('douyinLive-linux-amd64', 'douyinLive-linux-arm64', 'douyinLive');
  }
  // 开发机常见情况：目录里放的是别的平台构建（例如本地验证 Linux 版）
  list.push('douyinLive-linux-amd64', 'douyinLive-win-amd64.exe');
  return [...new Set(list)];
}

/** 文件名是否属于指定平台（用于扫描时过滤，避免把错误的平台当成可用） */
function belongsToPlatform(fileName, platform = process.platform) {
  const n = fileName.toLowerCase();
  if (platform === 'win32') return n.includes('win') || n.endsWith('.exe');
  if (platform === 'darwin') return n.includes('darwin') || n.includes('macos');
  return n.includes('linux') && !n.endsWith('.exe');
}

/**
 * 解析实际可用的二进制
 * @returns {{ path: string|null, name: string, candidates: string[], source: string|null, foreign: string|null }}
 *   foreign: 若是"存在但不属于当前平台"的文件名（例如在 Windows 上只有 linux 版），会填在这里
 */
function resolveBinary(root, platform = process.platform) {
  const candidates = candidateNames(platform);
  const envPath = process.env.DOUYIN_PROXY_BIN || process.env.BINARY_PATH || '';
  if (envPath) {
    const abs = path.isAbsolute(envPath) ? envPath : path.join(root, envPath);
    return fs.existsSync(abs)
      ? { path: abs, name: path.basename(abs), candidates, source: 'env', foreign: null }
      : { path: null, name: path.basename(abs), candidates, source: 'env', foreign: null };
  }

  for (const name of candidates) {
    const p = path.join(root, name);
    if (fs.existsSync(p)) {
      return {
        path: p,
        name,
        candidates,
        source: name === defaultBinaryName(platform) ? 'platform' : 'scan',
        foreign: null
      };
    }
  }

  // 兜底扫描：找出 douyinLive* 文件，区分本平台/其他平台
  let foreign = null;
  try {
    for (const f of fs.readdirSync(root)) {
      if (!/^douyinLive/i.test(f)) continue;
      if (/\.(json|log|md|db|old|bak|yaml|yml)$/i.test(f)) continue;
      const p = path.join(root, f);
      try { if (!fs.statSync(p).isFile()) continue; } catch { continue; }
      if (belongsToPlatform(f, platform)) {
        return { path: p, name: f, candidates, source: 'scan', foreign: null };
      }
      if (!foreign) foreign = f;
    }
  } catch { /* ignore */ }

  return { path: null, name: defaultBinaryName(platform), candidates, source: null, foreign };
}

/** 从 Node 端 config.yaml 取抖音 cookie（避免两处配置） */
function readCookieFromNodeConfig(root) {
  try {
    const yaml = fs.readFileSync(path.join(root, 'config.yaml'), 'utf-8');
    const m = yaml.match(/^\s*douyin:\s*(?:'([^']*)'|"([^"]*)"|(\S+))/m);
    return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  } catch {
    return '';
  }
}

/**
 * 生成代理专用配置内容。
 *
 * 关键：**根目录 config.yaml 才是配置源**（它本身就是代理那套 schema，另外多一个
 * Node 专有的 dashboard 段）。这里把代理认识的字段原样转发过去，而不是写死 ——
 * 原来只转发了 cookie，log.level / sign.provider / tikhub.key / monitor.* 全被写死，
 * 于是"在 config.yaml 里改了没反应"，看起来就像这套配置很复杂。
 *
 * 实测（v2.2.x；已用 v2.3.3 复核过）不认 `protocol` 与 `proxy` 两个段，
 * 写进去会 "field xxx not found in type main.configFileSchema" 直接退出。
 * **v2.3.0 起 schema 增加了这两段**（v2.3.3 官方 config.example.yaml 里就有），
 * 所以这里按二进制实际版本决定转不转发：新版转发，旧版保持原样并给 warning。
 *
 * @returns {{content: string, warnings: string[]}}
 */
function renderProxyConfig(root, { port = PORT, logLevel = 'info', binPath = '' } = {}) {
  const {
    readEditableConfig,
    nestedBlock,
    blockValue,
    nestedList,
    nestedMap
  } = require('./proxy-config.js');
  // 没传 binPath 就自己定位一份，用来判断 schema 能力
  const resolvedBin = binPath || (() => {
    try {
      return resolveBinary(root).path;
    } catch {
      return '';
    }
  })();
  const ver = probeProxyVersion(resolvedBin);
  const modern = supportsModernSections(ver);
  const editable = readEditableConfig(root, { proxyV233: modern });
  const v = editable.values || {};
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(root, 'config.yaml'), 'utf-8');
  } catch {
    /* 没有 config.yaml 就全用默认值 */
  }

  const MODEL_SECTIONS = {
    protocol: 'protocol 段（上游协议画像 web/pc）',
    proxy: 'proxy 段（采集出口代理，可解决海外 IP 被风控）'
  };
  const warnings = [];
  for (const s of editable.unsupported || []) {
    const known = MODEL_SECTIONS[s.key];
    if (known) {
      warnings.push(
        `config.yaml 里的 ${s.key} 段不会被转发：当前代理 ${ver ? ver.tag : '(版本未知)'} 的 schema 不含该段，` +
          `升级到 v2.3.0+ 才能用（${known}）`
      );
    }
  }

  // 可视化编辑器没覆盖、但代理认识且值得转发的字段
  const wsBlock = nestedBlock(raw, 'websocket');
  const wsPath = blockValue(wsBlock, 'path') || '/ws';
  const allowedOrigins = nestedList(wsBlock, 'allowed_origins');
  const apiBlock = nestedBlock(raw, 'api');
  const allowedDomains = nestedList(apiBlock, 'allowed_domains');
  // 官方默认值就是 douyin.com；config.yaml 里没写这一项时不能传空数组 ——
  // 空列表的含义是"一个域名都不允许"，会把 URL 解析接口直接打死
  if (!allowedDomains.length) allowedDomains.push('douyin.com');
  const apiKey = blockValue(apiBlock, 'key');
  const unknownTop = (raw.match(/^unknown:\s*(\S+)/m) || [])[1] || 'false';

  const effectivePort = String(port || PORT);
  const effectiveLog = String(process.env.PROXY_LOG_LEVEL || v['log.level'] || logLevel || 'info');
  const useStored = v['cookie.use_stored'] !== false;
  const cookieDefault = sanitizeProxyCookie(root, String(v['cookie.douyin'] || ''));
  const cookieRooms = v['cookie.rooms'] || {};

  const lines = [
    '# 该文件由 lib/proxy-binary.js 自动生成，供 Go 抓取代理使用。',
    '# 配置源是根目录 config.yaml（代理认识它那套字段；dashboard 段是 Node 专有，不转发）。',
    '# 不要在代理启动后手改这里 —— 每次启动都会按 config.yaml 重新生成。',
    '',
    `port: "${effectivePort}"`,
    /*
     * 不要在这里加 `host:` —— 实测代理会**启动失败**：
     *   logs/binary_output.log: 配置文件字段校验失败：yaml: unmarshal errors:
     *     line 6: field host not found in type main.configFileSchema
     * 即 Go 代理的配置 schema 里没有 host/bind 字段，遇到未知字段直接拒绝启动
     * （CLI 也只有 --config/--log-level/--port/--sign-provider/--tikhub-key/--unknown）。
     * 因此"让代理只监听 127.0.0.1"只能靠系统防火墙限制 1088 入站，
     * 或用本文件里的 api.key（schema 支持）配合代理侧的鉴权；代码层面无法绑定地址。
     */
    '',
    'websocket:',
    `  path: ${JSON.stringify(wsPath)}`,
    allowedOrigins.length ? '  allowed_origins:' : '  allowed_origins: []'
  ];
  for (const o of allowedOrigins) lines.push(`    - ${JSON.stringify(o)}`);
  lines.push(
    '',
    `unknown: ${unknownTop}`,
    '',
    'log:',
    `  level: "${effectiveLog}"`,
    '',
    'sign:',
    `  provider: "${String(v['sign.provider'] || '')}"`,
    '',
    'tikhub:',
    `  key: "${String(v['tikhub.key'] || '').replace(/"/g, '\\"')}"`,
    '',
    'api:',
    `  key: "${String(apiKey || '').replace(/"/g, '\\"')}"`
  );
  if (allowedDomains.length) {
    lines.push('  allowed_domains:');
    for (const d of allowedDomains) lines.push(`    - ${JSON.stringify(d)}`);
  } else {
    lines.push('  allowed_domains: []');
  }
  lines.push(
    '',
    'monitor:',
    `  poll_interval: "${String(v['monitor.poll_interval'] || '15s')}"`,
    `  notify_interval: "${String(v['monitor.notify_interval'] || '30s')}"`
  );

  /*
   * protocol / proxy 只在新版 schema 里存在（v2.3.0+）。
   * proxy.url 是采集出口代理 —— 海外服务器被抖音风控时，把出口换成国内代理就能解决，
   * 这是升级 v2.3.3 之后新增的能力。
   */
  if (modern) {
    const protoBlock = nestedBlock(raw, 'protocol');
    const protoMode = blockValue(protoBlock, 'mode') || 'web';
    lines.push('', 'protocol:', `  mode: ${JSON.stringify(protoMode)}`);

    const proxyBlock = nestedBlock(raw, 'proxy');
    const proxyUrl = blockValue(proxyBlock, 'url') || '';
    lines.push('', 'proxy:', `  url: ${JSON.stringify(proxyUrl)}`);
    const proxyRooms = (() => {
      try {
        return nestedMap(proxyBlock, 'rooms');
      } catch {
        return [];
      }
    })();
    const roomPairs = proxyRooms.filter(([, val]) => String(val || '').trim());
    if (!roomPairs.length) {
      lines.push('  rooms: {}');
    } else {
      lines.push('  rooms:');
      for (const [roomId, val] of roomPairs) {
        lines.push(`    ${JSON.stringify(String(roomId))}: ${JSON.stringify(String(val))}`);
      }
    }
  }

  lines.push(
    '',
    'cookie:',
    `  use_stored: ${useStored}`,
    `  douyin: "${cookieDefault.replace(/"/g, '\\"')}"`
  );
  const roomEntries = Object.entries(cookieRooms).filter(([, cv]) => String(cv || '').trim());
  if (!roomEntries.length) {
    lines.push('  rooms: {}');
  } else {
    lines.push('  rooms:');
    for (const [roomId, cv] of roomEntries) {
      lines.push(`    ${JSON.stringify(String(roomId))}: "${sanitizeProxyCookie(root, String(cv)).replace(/"/g, '\\"')}"`);
    }
  }
  lines.push('');
  return { content: lines.join('\n'), warnings };
}

/**
 * 给代理用的 cookie 做「设备指纹」清洗：替换掉 s_v_web_id。
 *
 * ## 为什么必须做
 *
 * s_v_web_id 是抖音的设备验证 id（`verify_xxxx_yyyy...`）。一旦这个值被抖音判成异常
 * （多项目共用同一份 cookie、别处刷新过、或长期不变被风控），**直播页会返回 HTTP 200 但 body 为 0 字节**，
 * 而不是 4xx —— 代理拿不到页面，就永远判 `ROOM_STATUS_UNKNOWN`，表现为"开播了监控完全不知道"。
 *
 * 实测证据（2026-10-23，同一房间正在直播）：
 *   带坏 s_v_web_id  → 直播页 200 + 0 字节（content-type: application/json）
 *   去掉 s_v_web_id  → 200 + 1,236,644 字节正常 HTML
 *   换成新生成的值   → 200 + 1,236,660 字节正常 HTML
 *
 * ## 为什么不是每次都随机
 *
 * 每次启动都换 id 会让设备指纹一直变，反而更容易被风控。所以：
 *   · 首次生成后存进项目目录的 `.s_v_web_id`，之后一直用它；
 *   · 一旦又出现 ROOM_STATUS_UNKNOWN（页面空 body），**删掉这个文件**再重启代理即可换新号；
 *   · 这里只替换 s_v_web_id，cookie 的其它字段（sessionid 等登录态）原样保留。
 *
 * 注意：只影响**代理用的** proxy-config.yaml；dashboard 自己调接口仍用 config.yaml 原始 cookie。
 *
 * @returns {string} 清洗后的 cookie 串（不含 s_v_web_id 或该字段为空时原样返回）
 */
function sanitizeProxyCookie(root, cookieStr) {
  if (!cookieStr || typeof cookieStr !== 'string') return cookieStr || '';
  if (!/(^|;\s*)s_v_web_id=/.test(cookieStr)) return cookieStr;
  const idFile = path.join(root, '.s_v_web_id');
  let id = '';
  try {
    id = fs.readFileSync(idFile, 'utf-8').trim();
  } catch {
    /* 没有就生成 */
  }
  if (!/^verify_[a-z0-9]{6,}_/.test(id)) {
    // 形如 verify_l2x8k3n9_AbCdEfGhIjKlMnOpQrStUvWx —— 长度与字符集都按抖音实际值来
    const rnd = (n, chars) => {
      let s = '';
      for (let i = 0; i < n; i++) s += chars[Math.floor(Math.random() * chars.length)];
      return s;
    };
    id = `verify_${rnd(13, 'abcdefghijklmnopqrstuvwxyz0123456789')}_${rnd(24, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')}`;
    try {
      fs.writeFileSync(idFile, id, 'utf-8');
      console.log(`[proxy-config] 已生成新的 s_v_web_id（存于 ${idFile}），避免坏指纹导致直播页返回空 body`);
    } catch (e) {
      console.warn(`[proxy-config] 无法写入 ${idFile}：${e.message}（本次用临时值）`);
    }
  }
  return cookieStr.replace(/(^|;\s*)s_v_web_id=[^;]*/g, `$1s_v_web_id=${id}`);
}

/**
 * 生成/刷新代理专用配置 proxy-config.yaml
 * @returns {string} 配置文件绝对路径
 */
function ensureProxyConfig(root, { port = PORT, logLevel = 'info' } = {}) {
  const file = path.join(root, PROXY_CONFIG_NAME);
  const { content, warnings } = renderProxyConfig(root, { port, logLevel });
  fs.writeFileSync(file, content, 'utf-8');
  for (const w of warnings) console.warn(`[proxy-config] ${w}`);
  return file;
}

/**
 * 启动代理（分离进程；日志落文件，stdio 不用管道，避免受限环境 EPERM）
 *
 * 返回值里**必须带上 child（ChildProcess 句柄）**：调用方（lib/worker/proxy-process.js）
 * 需要它来真正终止代理。此前只返回 pid，调用方只能自己造 `{ pid, killed:false }` 对象，
 * 于是"停止监控"里调 `.kill()` 抛 TypeError 被空 catch 吞掉 —— 代理其实一直在跑
 * （实测：杀掉 dashboard 后 1088 仍然存活）。
 *
 * @returns {{ ok: boolean, pid?: number, child?: import('child_process').ChildProcess, configFile?: string, error?: string }}
 */
function startProxy(root, binPath, logFile, { port = PORT, logLevel = 'info' } = {}) {
  try {
    const configFile = ensureProxyConfig(root, { port, logLevel });
    const out = fs.openSync(logFile, 'a');
    /*
     * 只传 --config 与 --port：
     *   - 官方优先级是「命令行 > 环境变量 > 配置文件」，而 --port 必须传，
     *     因为监控脚本、状态页健康检查都按固定端口探活；
     *   - **不再传 --log-level** —— 它会把配置文件里的 log.level 顶掉，
     *     导致"在页面上改了日志级别、重启后没生效"（实测踩到）。
     */
    const child = spawn(binPath, ['--config', configFile, '--port', String(port)], {
      cwd: root,
      detached: true,
      stdio: ['ignore', out, out]
    });
    child.unref();
    return { ok: true, pid: child.pid, child, configFile };
  } catch (e) {
    return { ok: false, error: `启动 Go 代理失败: ${e.message}` };
  }
}

module.exports = {
  PORT,
  PROXY_CONFIG_NAME,
  defaultBinaryName,
  candidateNames,
  belongsToPlatform,
  resolveBinary,
  probeProxyVersion,
  supportsModernSections,
  readCookieFromNodeConfig,
  renderProxyConfig,
  ensureProxyConfig,
  startProxy
};
