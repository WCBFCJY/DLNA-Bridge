#!/usr/bin/env node
'use strict';

/*
 * dlna-bridge.js —— 单文件、零依赖 DLNA / UPnP 双网卡隔离桥接转发器
 *
 * 隔离不变量：
 *   - 上游侧所有 SSDP 探测、HTTP 请求与 GENA 回调均绑定 --client-nic；
 *   - 控制点侧所有 SSDP 应答/通告、设备描述、媒体代理 /u/ 与事件推送均绑定 --server-nic；
 *   - 仅代理 http 协议且主机名严格匹配配置目标或 --rewrite-hosts 的地址，其余第三方/内网 URL 一律屏蔽。
 */

const http = require('http');
const dgram = require('dgram');
const dns = require('dns');
const net = require('net');
const crypto = require('crypto');
const { randomUUID } = crypto;

const SSDP_ADDR = '239.255.255.250';
const SERVER_STR = 'Node-DLNA-Bridge/1.0 UPnP/1.1';
const MAX_TEXT_BODY = 8 * 1024 * 1024;
const MAX_REQUEST_BODY = 4 * 1024 * 1024;
const MAX_SUBSCRIPTIONS = 256;
const MAX_SUB_TIMEOUT_SEC = 86400;
const RELAY_PORT = 8300;
const RELAY_PREFIX = '/p/';
const RELAY_TTL_MS = 6 * 60 * 1000; // 时间按分钟粒度记录，6 分钟校验保证实际可用至少 5 分钟
const RELAY_MAX_TTL_MS = 6 * 60 * 60 * 1000;
const RELAY_MAX_TOKENS = 2048;
const RELAY_TOKEN_VERSION = 1;
const RELAY_KEY_ROTATE_MS = 12 * 60 * 60 * 1000;
const RELAY_KEY_LIFETIME_MS = 18 * 60 * 60 * 1000;
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer',
]);
const BOOLEAN_FLAGS = new Set(['debug', 'help']);
const KNOWN_FLAGS = new Set([
  'target', 'server-nic', 'client-nic', 'target-port', 'server-port', 'client-port',
  'ssdp-port', 'target-ssdp-port', 'allow-ips', 'device-url', 'device-name',
  'name', 'uuid', 'rewrite-hosts', 'health-interval', 'debug', 'help', 'h', '_',
  'ip-port-mode',
]);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { out.h = true; continue; }
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    if (eq > -1) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    if (BOOLEAN_FLAGS.has(key)) { out[key] = true; continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--') && next !== '-h') { out[key] = next; i++; } else { out[key] = true; }
  }
  return out;
}

function strictNum(name, v, d, { min = 0, max = 65535 } = {}) {
  if (v === undefined) return d;
  if (v === true || (typeof v === 'string' && !v.trim())) {
    throw new Error(`参数 ${name} 的值非法：${v === true ? '(空)' : v}（应为 ${min}~${max} 的整数）`);
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`参数 ${name} 的值非法：${v}（应为 ${min}~${max} 的整数）`);
  }
  return n;
}

function parseIpList(name, raw) {
  if (raw === undefined) return new Set();
  if (raw === true || raw === '') throw new Error(`参数 ${name} 需要提供至少一个 IPv4 地址`);
  const text = String(raw);
  const out = new Set();
  for (const part of text.split(',')) {
    const ip = part.trim();
    if (!ip) continue;
    if (!net.isIPv4(ip)) throw new Error(`参数 ${name} 含非法 IPv4 地址：${ip}`);
    out.add(ip);
  }
  if (!out.size) throw new Error(`参数 ${name} 需要提供至少一个 IPv4 地址`);
  return out;
}

function printUsage() {
  process.stdout.write([
    'dlna-bridge（单文件，零依赖）',
    '',
    '用法：',
    '  node dlna-bridge.js --target <IP[:端口]> --server-nic <服务端网卡IP> --client-nic <客户端网卡IP>',
    '',
    '以上三个参数均为必填。',
    '',
    '必填：',
    '  --target            最终 DLNA 服务器地址，可带端口，如 192.168.1.10:1400',
    '',
    '网络绑定：',
    '  --server-nic        服务端网卡 IPv4 地址（控制点所在网络），必填',
    '  --client-nic        客户端网卡 IPv4 地址（最终服务器所在网络），必填',
    '  --target-port       上游回退探测端口（默认 0，--target 未带端口时使用）',
    '  --server-port       服务端 HTTP 端口，默认 8200（0 表示随机）',
    '  --client-port       客户端回调 HTTP 端口，默认 0（随机）',
    '  --ssdp-port         服务端 SSDP 监听端口，默认 1900',
    '  --target-ssdp-port  上游 SSDP 端口，默认 1900',
    '',
    '访问控制：',
    '  --allow-ips         IP 白名单，逗号分隔，如 192.168.1.20,192.168.1.21',
    '                      传入即启用：仅名单内来源可访问服务端（HTTP 与 SSDP）',
    '',
    '其它：',
    '  --device-url        直接指定上游设备描述地址，跳过 SSDP 发现',
    '  --device-name       覆盖对外设备名（friendlyName）；不传则沿用上游设备名',
    '  --name              给 friendlyName 加前缀，便于在控制点里区分（--device-name 优先）',
    '  --uuid              覆盖设备 UUID（默认沿用上游 UUID）',
    '  --rewrite-hosts     额外需要改写到代理的主机名，逗号分隔',
    '  --health-interval   上游健康检查间隔（秒），默认 600（有效范围 1~86400）',
    '  --ip-port-mode <direct|relay>',
    '                      发往上游时对 IPv4:端口 的处理：不传则正常替换；',
    '                      direct 直连放行（保留原地址）；relay 改写为客户端网卡:8300 反代回源',
    '  --debug             输出调试日志',
    '  --help              显示本帮助',
    '',
  ].join('\n'));
}

const cfg = {
  target: '',
  targetPort: 0,
  deviceUrl: '',
  serverNic: '',
  clientNic: '',
  serverPort: 8200,
  clientPort: 0,
  ssdpPort: 1900,
  targetSsdpPort: 1900,
  allowIpSet: new Set(),
  name: '',
  deviceName: '',
  uuid: '',
  rewriteHostSet: new Set(),
  ipPortMode: 'replace', // replace 正常替换 | direct 保留 IP:端口 | relay 反代回源
  debug: false,
  discoverTimeout: 3000,
  healthIntervalMs: 600 * 1000,
  healthDebounceMs: 60 * 1000,
};

function parseConfig(argv) {
  cfg.debug = Boolean(argv.debug);
  const ipPortMode = argv['ip-port-mode'];
  if (ipPortMode === undefined) {
    cfg.ipPortMode = 'replace';
  } else if (ipPortMode === true) {
    throw new Error('参数 --ip-port-mode 需要提供取值（direct 或 relay）');
  } else if (ipPortMode !== 'direct' && ipPortMode !== 'relay') {
    throw new Error(`参数 --ip-port-mode 的值非法：${ipPortMode}（应为 direct 或 relay）`);
  } else {
    cfg.ipPortMode = ipPortMode;
  }
  cfg.targetPort = strictNum('--target-port', argv['target-port'], 0, { max: 65535 });
  cfg.serverPort = strictNum('--server-port', argv['server-port'], 8200, { max: 65535 });
  cfg.clientPort = strictNum('--client-port', argv['client-port'], 0, { max: 65535 });
  if (cfg.ipPortMode === 'relay' && cfg.clientPort === RELAY_PORT) {
    throw new Error(`参数 --client-port 不能与 relay 反代端口（${RELAY_PORT}）冲突`);
  }
  cfg.ssdpPort = strictNum('--ssdp-port', argv['ssdp-port'], 1900, { min: 1, max: 65535 });
  cfg.targetSsdpPort = strictNum('--target-ssdp-port', argv['target-ssdp-port'], 1900, { min: 1, max: 65535 });
  cfg.healthIntervalMs = strictNum('--health-interval', argv['health-interval'], 600, { min: 1, max: 86400 }) * 1000;
  cfg.allowIpSet = parseIpList('--allow-ips', argv['allow-ips']);
  cfg.rewriteHostSet = argv['rewrite-hosts'] === undefined ? new Set() : (() => {
    if (argv['rewrite-hosts'] === true || argv['rewrite-hosts'] === '') {
      throw new Error('参数 --rewrite-hosts 需要提供至少一个主机名');
    }
    const set = new Set(
      String(argv['rewrite-hosts']).split(',').map(normalizeConfigHost).filter(Boolean),
    );
    if (!set.size) throw new Error('参数 --rewrite-hosts 需要提供至少一个主机名');
    return set;
  })();
  if (argv['device-url'] !== undefined) {
    if (argv['device-url'] === true || !String(argv['device-url']).trim()) {
      throw new Error('参数 --device-url 需要提供设备描述 URL');
    }
    let parsedDeviceUrl;
    try {
      parsedDeviceUrl = new URL(String(argv['device-url']).trim());
    } catch {
      throw new Error(`参数 --device-url 格式非法：${argv['device-url']}`);
    }
    if (parsedDeviceUrl.protocol !== 'http:') {
      throw new Error(`参数 --device-url 仅支持 http 协议：${argv['device-url']}`);
    }
    // 方括号只用于 IPv6 字面量；本程序仅支持 IPv4，启动期直接拒绝
    if (String(argv['device-url']).includes('[') || String(argv['device-url']).includes(']')) {
      throw new Error(`参数 --device-url 不支持 IPv6 字面量：${argv['device-url']}`);
    }
    cfg.deviceUrl = parsedDeviceUrl.toString();
  }
  if (argv.name !== undefined) {
    if (argv.name === true || !String(argv.name).trim()) {
      throw new Error('参数 --name 不能为空白');
    }
    cfg.name = String(argv.name);
  }
  if (argv['device-name'] !== undefined) {
    if (argv['device-name'] === true || !String(argv['device-name']).trim()) {
      throw new Error('参数 --device-name 不能为空白');
    }
    cfg.deviceName = String(argv['device-name']);
  }
  if (argv.uuid !== undefined) {
    if (argv.uuid === true) throw new Error('参数 --uuid 需要提供 UUID');
    const trimmedUuid = String(argv.uuid).trim().replace(/^uuid:/i, '');
    if (!trimmedUuid || /\s/.test(trimmedUuid)) {
      throw new Error(`参数 --uuid 格式非法：${argv.uuid}`);
    }
    cfg.uuid = trimmedUuid;
  }
}

const DISCOVER_RETRY_INITIAL_MS = 5000;
const DISCOVER_RETRY_MAX_MS = 3600 * 1000;

// 指数退避：5s、10s、20s ... 上限 3600s；成功就绪后 reset 回 5s
function createRetryPolicy() {
  let attempt = 0;
  return {
    nextDelayMs() {
      const delay = Math.min(
        DISCOVER_RETRY_MAX_MS,
        DISCOVER_RETRY_INITIAL_MS * 2 ** attempt,
      );
      attempt += 1;
      return delay;
    },
    reset() { attempt = 0; },
  };
}

const state = {
  configuredTargetHost: '', // 启动参数里的上游主机，重新探测时恢复
  normalizedConfiguredTargetHost: '', // 启动参数里归一化后的上游主机，供白名单保留匹配
  targetHost: '',      // 上游主机（IP 或主机名）
  normalizedTargetHost: '', // 预归一化后的上游主机，供 O(1) 白名单匹配
  baseOrigin: '',      // 上游 origin，如 http://192.168.1.10:1400
  descUrl: '',
  descXml: '',
  proxiedDescBuf: null, // 预编码后的设备描述 Buffer，避免每次请求重复分配
  uuid: '',
  deviceType: '',
  serviceTypes: [],
  serverAdvertiseIp: '',
  clientAdvertiseIp: '',
  proxyOrigin: '',
  proxyOriginAlt: '', // 监听 80 端口时兼容显式带 :80 的原点写法
  proxyOriginRe: null,
  proxyTokenRe: null,
  locationUrl: '',
  frontServer: null,
  frontSockets: new Set(),
  cbServer: null,
  cbOrigin: '',
  cbSockets: new Set(),
  relayServer: null,
  relaySockets: new Set(),
  relayTokens: new Map(), // token -> { exp, cap }，仅用于滑动续期（按 LRU 顺序维护）
  relayKeys: [], // [{ key, createdAt }]，新密钥在前；12 小时轮换、保留 18 小时
  targetIp: '',
  ssdp: null,
  ssdpTargetMap: new Map(), // 预构建的小写 ST -> 目标列表索引
  ssdpAliveBuffers: [],
  aliveTimer: null,
  healthTimer: null,
  healthDebounceTimer: null,
  healthBusy: false,
  subscriptions: new Map(), // 本地 SID -> 订阅信息
  pendingSubscriptions: 0,  // 正在向上游发起的订阅计数，防止并发突破上限
  ready: false,             // 只有就绪时才向用户提供服务
  deactivating: false,
  shuttingDown: false,
  bootId: 0,
  offlineResolve: null,     // 上游断开时唤醒探测循环
};

function setTargetHost(host) {
  state.targetHost = host;
  state.normalizedTargetHost = normalizeConfigHost(host);
  state.targetIp = '';
}

function log(...args) { console.log('[dlna-bridge]', ...args); }
function warn(...args) { console.warn('[dlna-bridge][warn]', ...args); }
function dbg(...args) { if (cfg.debug) console.log('[dlna-bridge][debug]', ...args); }

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function isPermissionError(err) {
  const code = err && err.code;
  return code === 'EACCES' || code === 'EPERM';
}

function abortOnPermissionError(err, stage) {
  if (!isPermissionError(err)) return false;
  warn(`${stage}失败（${err.code}: ${err.message}）：当前运行环境权限不足或被沙箱网络策略拦截，需要提权运行（请赋予管理员/CAP_NET_BIND_SERVICE 权限或退出受限沙箱后重试）`);
  process.exit(1);
}

function verifyTcpReachable(host, port, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port, localAddress: host });
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve();
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done());
    sock.once('timeout', () => {
      const err = new Error(`本机自检连接超时 ${host}:${port}`);
      err.code = 'ETIMEDOUT';
      done(err);
    });
    sock.once('error', (e) => done(e));
  });
}

function verifyNetworkPermission(nicIp) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer((s) => s.destroy());
    let closed = false;
    const finish = (err) => {
      if (!closed) {
        closed = true;
        try { srv.close(); } catch { /* ignore */ }
      }
      if (err && isPermissionError(err)) reject(err);
      else resolve();
    };
    srv.once('error', (e) => finish(e));
    srv.listen(0, nicIp, () => {
      const addr = srv.address();
      if (!addr || !addr.port) { finish(); return; }
      verifyTcpReachable(nicIp, addr.port, 1000).then(() => finish(), finish);
    });
  });
}

// 访问控制：--allow-ips 未传则不限制；传入后仅名单内来源可访问服务端（调用方需传入已归一化 IP）
function isAllowedClient(normalizedIp) {
  if (!cfg.allowIpSet.size) return true;
  return cfg.allowIpSet.has(normalizedIp);
}

// 上游连接失败（网络错误/超时/对端关闭）时，立即撤销用户侧服务并回到探测流程。
// 非就绪阶段（发现、激活）不触发，由主循环自行重试。
function noteUpstreamDown(cause) {
  if (!state.ready || state.deactivating || state.shuttingDown) return;
  warn('上游连接断开：' + (cause && cause.message ? cause.message : cause));
  deactivate('上游断开').catch((e) => warn('撤销服务端失败：' + e.message));
}

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function b64url(s) { return Buffer.from(s, 'utf8').toString('base64url'); }
function unb64url(s) { return Buffer.from(s, 'base64url').toString('utf8'); }
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

const XML_ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

const ENTITY_DECODE_RE = /&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-f]+));/gi;
const NAMED_ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

function decodeEntities(s) {
  const str = String(s);
  if (!str.includes('&')) return str;
  return str.replace(ENTITY_DECODE_RE, (m, named, dec, hex) => {
    if (named) {
      const lower = named.toLowerCase();
      // XML 命名实体区分大小写，仅解码标准小写实体
      return named === lower ? NAMED_ENTITIES[lower] : m;
    }
    const cp = dec ? Number(dec) : parseInt(hex, 16);
    return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m;
  });
}

function xmlEscape(s) {
  return String(s).replace(/[&<>]/g, (ch) => XML_ESCAPE_MAP[ch]);
}

const IP_REGEX_CACHE_MAX = 256;
const ipRegexCache = new Map();

function getIpRegex(ip, mode = '') {
  const modeKey = mode === true ? 'keep-port' : (mode || '');
  const cacheKey = modeKey ? `${ip}|${modeKey}` : ip;
  let re = ipRegexCache.get(cacheKey);
  if (!re) {
    if (ipRegexCache.size >= IP_REGEX_CACHE_MAX) {
      ipRegexCache.delete(ipRegexCache.keys().next().value);
    }
    // keep-port：跳过“IPv4:端口”形式，只替换裸 IPv4；with-port：仅匹配“IPv4:端口”
    let pattern = `(?<![\\d.])${escRe(ip)}`;
    if (modeKey === 'with-port') {
      pattern += ':(\\d{1,5})(?![\\d.])';
    } else if (modeKey === 'keep-port') {
      pattern += '(?![\\d.])(?!:\\d)';
    } else {
      pattern += '(?![\\d.])';
    }
    re = new RegExp(pattern, 'g');
    ipRegexCache.set(cacheKey, re);
  }
  re.lastIndex = 0;
  return re;
}

// 严格 IP 字符串替换（按边界匹配，避免子串误伤，同时按源 IP 缓存正则并通过 includes 快筛）
function replaceIp(text, from, to, keepIpPort = false) {
  if (!text) return text;
  const s = String(text);
  if (!net.isIPv4(from) || !net.isIPv4(to) || from === to || !s.includes(from)) return s;
  return s.replace(getIpRegex(from, keepIpPort), to);
}

function normalizeIp(addr) {
  return String(addr || '').replace(/^::ffff:/i, '');
}

// 面向用户：把上游服务地址、原配置上游地址、解析后的上游 IP 及可能回显的客户端网卡地址替换为服务端网卡地址
function sanitizeUserText(text) {
  let out = replaceIp(text, state.targetHost, state.serverAdvertiseIp);
  if (state.configuredTargetHost && state.configuredTargetHost !== state.targetHost) {
    out = replaceIp(out, state.configuredTargetHost, state.serverAdvertiseIp);
  }
  if (state.targetIp && state.targetIp !== state.targetHost && state.targetIp !== state.configuredTargetHost) {
    out = replaceIp(out, state.targetIp, state.serverAdvertiseIp);
  }
  return replaceIp(out, state.clientAdvertiseIp, state.serverAdvertiseIp);
}

function parseTarget(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  // 方括号只用于 IPv6 字面量；本程序仅支持 IPv4，启动期直接拒绝
  if (s.includes('[') || s.includes(']')) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^http:\/\//i.test(s)) return null;
  if (!/^http:\/\//i.test(s)) s = 'http://' + s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/\.+$/, '');
    if (!host) return null;
    let port = u.port ? Number(u.port) : 0;
    if (!port) {
      const m = /^http:\/\/[^/?#]+:(\d+)(?=[/?#]|$)/i.exec(s);
      if (m) port = Number(m[1]);
    }
    return { host, port };
  } catch {
    return null;
  }
}

// 仅用于“配置里的主机名”：去尾点、转小写，容忍 --target 的不同写法
function normalizeConfigHost(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
}

// 从原始 URL 文本中提取 authority 里的主机名（不经过 URL 解析器规范化）。
// new URL() 会把“127.0.0.1.”规范化为“127.0.0.1”，若只比较解析结果会被等价写法绕过。
function rawHostOf(urlText) {
  const m = /^https?:\/\/([^/?#]+)/i.exec(String(urlText || '').trim());
  if (!m) return '';
  let authority = m[1];
  const at = authority.lastIndexOf('@');
  if (at > -1) authority = authority.slice(at + 1);
  const colon = authority.indexOf(':');
  if (colon > -1) authority = authority.slice(0, colon);
  // IPv6 字面量不作为目标支持（本程序只代理 IPv4），保留原样交由上层拒绝
  return authority.replace(/^\[|\]$/g, '');
}

function isTargetHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return false;
  return h === state.normalizedTargetHost
    || (state.normalizedConfiguredTargetHost && h === state.normalizedConfiguredTargetHost)
    || cfg.rewriteHostSet.has(h);
}

// 目标主机强校验：解析后的主机名与原始 URL 里的主机名都必须“逐字”匹配白名单。
// 请求侧不做任何规范化——尾点等等价写法一律拒绝。
function isAllowedUpstreamUrl(u, urlText) {
  const raw = rawHostOf(urlText).toLowerCase();
  if (!raw || !isTargetHost(raw)) return false;
  return isTargetHost(u.hostname);
}

function formatOrigin(host, port) {
  return Number(port) === 80 ? `http://${host}` : `http://${host}:${port}`;
}

function isProxyUrl(raw) {
  if (!state.proxyOrigin) return false;
  if (raw.startsWith(state.proxyOrigin + '/')) return true;
  return Boolean(state.proxyOriginAlt && raw.startsWith(state.proxyOriginAlt + '/'));
}

function isCompleteProxyUrl(raw) {
  if (!isProxyUrl(raw) || /\s/.test(raw)) return false;
  const rest = raw.startsWith(state.proxyOrigin + '/')
    ? raw.slice(state.proxyOrigin.length)
    : raw.slice(state.proxyOriginAlt.length);
  if (rest.startsWith('/u/')) return /^\/u\/[A-Za-z0-9_-]+$/.test(rest);
  return true;
}

function isProxiedTargetUrl(u) {
  return u.protocol === 'http:' && isTargetHost(u.hostname);
}

function tryProxyUrl(rawUrl) {
  const u = new URL(rawUrl);
  return isProxiedTargetUrl(u) ? toProxyUrl(rawUrl) : null;
}

function toProxyUrl(absUrl) {
  return `${state.proxyOrigin}/u/${b64url(absUrl)}`;
}

function resolveUrl(value, base) {
  const v = String(value || '').trim();
  if (!v) return '';
  try { return new URL(v, base || (state.baseOrigin + '/')).toString(); } catch { return ''; }
}

function resolveToProxyUrl(raw, baseUrl, blockedUrl) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    try { return tryProxyUrl(raw) || blockedUrl; } catch { return blockedUrl; }
  }
  const abs = resolveUrl(raw, baseUrl || state.descUrl);
  if (!abs) return blockedUrl;
  try { return tryProxyUrl(abs) || blockedUrl; } catch { return blockedUrl; }
}

// 服务地址只允许“目标主机”或“相对地址”。上游若给出其它主机的绝对地址（含用户内网地址），
// 一律替换为不可用的占位路径，避免把内网/第三方地址注入到用户侧（SSRF/钓鱼）。
const BLOCKED_SERVICE_PATH = '/blocked';

function proxyServiceUrl(absUrl) {
  if (!absUrl) return '';
  try {
    const u = new URL(absUrl);
    if (isProxiedTargetUrl(u)) return toProxyUrl(absUrl);
    warn(`服务地址${u.protocol !== 'http:' ? '非 http 协议' : '不在目标主机上'}，已拦截：${absUrl}`);
    return BLOCKED_SERVICE_PATH;
  } catch {
    return BLOCKED_SERVICE_PATH;
  }
}

function createHttpError(statusCode, message, isClientError = false) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.isClientError = isClientError;
  return err;
}

function readBody(stream, limit, { destroyOnLimit = true, isClient = false } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    stream.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        if (destroyOnLimit) stream.destroy();
        else stream.pause();
        done(reject, createHttpError(413, '数据体超过限制', isClient));
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => done(resolve, Buffer.concat(chunks)));
    stream.on('error', (e) => {
      if (isClient && e && typeof e === 'object') e.isClientError = true;
      done(reject, e);
    });
  });
}

function drain(stream) {
  return new Promise((resolve) => {
    stream.on('data', () => {});
    stream.on('end', resolve);
    stream.on('error', resolve);
  });
}

function sendHead(res, status, headers) {
  if (!res.headersSent && !res.destroyed) {
    res.writeHead(status, Object.assign({ server: SERVER_STR }, headers));
  }
}

function endIfOpen(res, data) {
  if (!res.destroyed && !res.writableEnded) res.end(data);
}

function rejectRequest(req, res, status, body = '') {
  const payload = body ? Buffer.from(body, 'utf8') : null;
  req.pause();
  res.once('close', () => { if (!req.destroyed) req.destroy(); });
  if (!res.headersSent && !res.destroyed) {
    sendHead(res, status, {
      ...(payload
        ? { 'content-type': 'text/plain; charset=utf-8', 'content-length': payload.length }
        : { 'content-length': 0 }),
      connection: 'close',
    });
  }
  if (!res.destroyed && !res.writableEnded) {
    res.end(payload || undefined, () => { if (!req.destroyed) req.destroy(); });
  } else if (!req.destroyed) {
    req.destroy();
  }
}

function hasIncomingBody(req) {
  const len = Number(req.headers['content-length']);
  return (Number.isFinite(len) && len > 0) || Boolean(req.headers['transfer-encoding']);
}

function sendErrorResponse(req, res, status, body = '') {
  if (hasIncomingBody(req)) {
    rejectRequest(req, res, status, body);
    return;
  }
  sendHead(res, status, body ? { 'content-type': 'text/plain; charset=utf-8' } : {});
  endIfOpen(res, body || undefined);
}

async function readIncomingBody(req, res, limit, { overLimitBody = '', isClient = true } = {}) {
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > limit) {
    rejectRequest(req, res, 413, overLimitBody);
    return null;
  }
  try {
    return await readBody(req, limit, { destroyOnLimit: false, isClient });
  } catch (e) {
    if (e && e.statusCode === 413) {
      rejectRequest(req, res, 413, overLimitBody);
      return null;
    }
    throw e;
  }
}

function fail(res, err) {
  const detail = err && err.message ? err.message : String(err);
  if (!(err && err.isClientError && err.statusCode === 499)) {
    warn('代理失败：', detail);
  }
  // 只有“连不上上游”才触发健康检查；客户端错误及请求本身非法（主机校验失败等）不算上游故障
  if (!(err && err.isClientError) && !/拒绝访问非目标主机|仅支持 http 上游|非法上游地址/.test(detail)) {
    healthCheckAfterFailure();
  }
  const status = err && err.isClientError && err.statusCode ? err.statusCode : 502;
  const text = status === 413 ? 'payload too large' : 'proxy error';
  // 系统错误文本可能包含上游/客户端网卡地址，用户侧只返回固定文案
  sendHead(res, status, { 'content-type': 'text/plain; charset=utf-8' });
  endIfOpen(res, text);
}

/* ------------------------------------------------------------------ */
/* 发往最终服务器的 HTTP 请求（固定从客户端网卡出网）                   */
/* ------------------------------------------------------------------ */

function validateUpstreamUrl(urlText) {
  let u;
  try { u = new URL(urlText); } catch {
    throw new Error('非法上游地址：' + urlText);
  }
  if (u.protocol !== 'http:') {
    throw new Error('仅支持 http 上游：' + urlText);
  }
  if (!isAllowedUpstreamUrl(u, urlText)) {
    throw new Error('拒绝访问非目标主机：' + u.hostname);
  }
  return u;
}

// 共享底层 HTTP 出网请求：供上游代理与用户媒体反代共用，统一处理空闲超时清理与客户端提前断连中止
function sendHttpRequest({
  parsedUrl,
  url,
  method,
  headers,
  body = null,
  localAddress,
  timeout = 15000,
  timeoutMessage = '请求超时',
  markDown = false,
  clientRes = null,
}) {
  if (clientRes && (clientRes.destroyed || clientRes.writableEnded)) {
    return Promise.reject(createHttpError(499, '客户端已断开', true));
  }
  let u = parsedUrl;
  if (!u) {
    try { u = new URL(url); } catch (e) { return Promise.reject(e); }
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let onClientClose = null;
    const detachClientAbort = () => {
      if (clientRes && onClientClose) {
        clientRes.removeListener('close', onClientClose);
        onClientClose = null;
      }
    };
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method,
      headers,
      localAddress,
      timeout,
    }, (res) => {
      settled = true;
      detachClientAbort();
      res.clearIdleTimeout = () => req.setTimeout(0);
      if (markDown) res.on('error', (e) => noteUpstreamDown(e));
      resolve(res);
    });
    if (clientRes) {
      onClientClose = () => {
        if (!settled && !clientRes.writableFinished) {
          req.destroy(createHttpError(499, '客户端已断开', true));
        }
      };
      clientRes.once('close', onClientClose);
    }
    req.on('timeout', () => req.destroy(new Error(timeoutMessage)));
    req.on('error', (e) => {
      settled = true;
      detachClientAbort();
      if (markDown) noteUpstreamDown(e);
      reject(e);
    });
    req.end(body === null ? undefined : body);
  });
}

// 不变量：所有发往上游的包都从客户端网卡发出（localAddress）
// markDown：只有健康检查显式开启。普通业务请求失败只返回 502，不得被任意用户用来触发下线。
function requestUpstream(opts) {
  const { method, url } = opts;
  const markDown = opts.markDown === true;
  let u;
  try {
    u = validateUpstreamUrl(url);
  } catch (e) {
    return Promise.reject(e);
  }

  let headers;
  if (opts.headersSanitized) {
    headers = opts.headers;
  } else {
    headers = Object.assign({}, opts.headers || {});
    const extraHop = getDynamicHopHeaders(headers, true);
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (isHopHeader(lower, extraHop) || lower === 'host' || lower === 'accept-encoding') {
        delete headers[key];
      }
    }
  }
  const body = opts.body === undefined || opts.body === null ? null : opts.body;
  if (body !== null) headers['content-length'] = Buffer.byteLength(body);

  return sendHttpRequest({
    parsedUrl: u,
    method,
    headers,
    body,
    localAddress: cfg.clientNic,
    timeout: opts.timeout || 15000,
    timeoutMessage: '上游请求超时',
    markDown,
  });
}

async function fetchText(url) {
  const res = await requestUpstream({
    method: 'GET',
    url,
    headers: { 'user-agent': SERVER_STR },
    timeout: 8000,
  });
  const buf = await readBody(res, MAX_TEXT_BODY);
  if (res.statusCode !== 200) throw new Error('HTTP ' + res.statusCode + '：' + url);
  return buf.toString('utf8');
}

/* ------------------------------------------------------------------ */
/* 应用层地址改写                                                      */
/* ------------------------------------------------------------------ */

const UPSTREAM_URL_RE = /https?:\/\/(?:[^\s"'<>\\&]|&amp;(?!lt;|gt;|quot;|apos;|#(?!0*38;|x0*26;)(?:\d+|x[0-9a-f]+);)|&#(?:0*38|x0*26);|&(?!amp;|lt;|gt;|quot;|apos;|#(?:\d+|x[0-9a-f]+);))+/gi;
const XML_NS_PREFIX_RE = /(?:^|[\s<]|&lt;|&amp;lt;)(?:xmlns(?::[A-Za-z_][\w.-]*)?|(?:[A-Za-z_][\w.-]*:)?encodingStyle)\s*=\s*(?:"|'|&quot;|&apos;|&amp;quot;|&amp;apos;)$/i;
const MEDIA_TAG_RE = /(<(res|upnp:albumArtURI)\b[^>]*(?<!\/)>)([^<]+)(<\/\2>)/gi;
const ESCAPED_MEDIA_TAG_RE = /(&lt;(res|upnp:albumArtURI)\b(?:[^&/]|\/(?!&gt;)|&(?!gt;|lt;))*&gt;)((?:[^&]|&(?!lt;))+)(&lt;\/\2&gt;)/gi;

function decodeUrlEntities(text, maxPasses) {
  let out = decodeEntities(text);
  for (let i = 1; i < maxPasses && out.includes('&'); i += 1) {
    const next = decodeEntities(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

const URL_DECODE_SCAN_LIMIT = 1024;

function isXmlSpace(code) {
  return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D;
}

function findNearestTagDepth(str, pos, fromEnd) {
  if (fromEnd) {
    const min = Math.max(0, pos - URL_DECODE_SCAN_LIMIT);
    for (let i = pos - 1; i >= min; i -= 1) {
      const code = str.charCodeAt(i);
      if (code === 0x3C || code === 0x3E) return 1;
      if (code === 0x3B) {
        if (i >= 3 && (str.startsWith('&lt;', i - 3) || str.startsWith('&gt;', i - 3))) return 2;
        if (i >= 7 && (str.startsWith('&amp;lt;', i - 7) || str.startsWith('&amp;gt;', i - 7))) return 3;
      }
    }
    return 0;
  }
  const max = Math.min(str.length, pos + URL_DECODE_SCAN_LIMIT);
  for (let i = pos; i < max; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 0x3C || code === 0x3E) return 1;
    if (code === 0x26) {
      if (str.startsWith('&lt;', i) || str.startsWith('&gt;', i)) return 2;
      if (str.startsWith('&amp;lt;', i) || str.startsWith('&amp;gt;', i)) return 3;
    }
  }
  return 0;
}

function hasLevel3Quote(str, start, end) {
  let l = start;
  while (l > 0 && isXmlSpace(str.charCodeAt(l - 1))) l -= 1;
  if (str.endsWith('&amp;quot;', l) || str.endsWith('&amp;apos;', l)) return true;
  let r = end;
  while (r < str.length && isXmlSpace(str.charCodeAt(r))) r += 1;
  return str.startsWith('&amp;quot;', r) || str.startsWith('&amp;apos;', r);
}

// 双向查找最近 XML 标签定界符以判定转义层数（1=直出 XML，2=SOAP 嵌 DIDL，3=GENA LastChange），
// 始终综合左右两侧取较浅层级，避免被文本内单侧实体标签误导；远距 3 层属性回退检查 &amp;quot;/&amp;apos;。
function detectUrlDecodePasses(fullStr, offset, matchLen, fallbackPasses) {
  const end = offset + matchLen;
  const leftDepth = findNearestTagDepth(fullStr, offset, true);
  const rightDepth = findNearestTagDepth(fullStr, end, false);
  if (leftDepth && rightDepth) return Math.min(leftDepth, rightDepth);
  if ((!leftDepth || leftDepth >= 3) && (!rightDepth || rightDepth >= 3)
    && hasLevel3Quote(fullStr, offset, end)) {
    return 3;
  }
  return leftDepth || rightDepth || fallbackPasses;
}

// 上游 -> 代理：绝对地址（含 XML 实体）与会话内相对 res / albumArtURI 地址
// 安全约束：非目标主机的绝对地址一律替换为占位路径，绝不把内网/第三方地址透传给用户。
function rewriteUpstreamText(text, baseUrl) {
  if (!text) return text;
  let out = String(text);
  const blockedUrl = state.proxyOrigin + BLOCKED_SERVICE_PATH;
  const hasAmp = out.includes('&');
  const hasLtEntity = hasAmp && /&lt;/i.test(out);
  const fallbackDecodePasses = hasLtEntity ? 2 : 1;

  const checkThirdPartyOrBlocked = (u, m, offset, fullStr) => {
    // 保留 XML 命名空间 / SOAP encodingStyle 属性中的标准域名 URI，避免破坏严格 XML/SOAP 解析
    const hostNoBrackets = u.hostname.replace(/^\[|\]$/g, '');
    if (!net.isIP(hostNoBrackets) && !isTargetHost(u.hostname)) {
      const prefix = fullStr.slice(Math.max(0, offset - 80), offset);
      if (XML_NS_PREFIX_RE.test(prefix)) return m;
    }
    return blockedUrl;
  };

  out = out.replace(UPSTREAM_URL_RE, (m, offset, fullStr) => {
    let raw = m;
    if (hasAmp && m.includes('&')) {
      const schemeEnd = m.indexOf('://');
      const ampIdx = m.indexOf('&', schemeEnd + 3);
      let authEnd = m.length;
      for (let i = schemeEnd + 3; i < m.length; i += 1) {
        const ch = m.charCodeAt(i);
        if (ch === 0x2F || ch === 0x3F || ch === 0x23) { authEnd = i; break; }
      }
      if (ampIdx > authEnd) {
        if (isProxyUrl(m)) return m;
        try {
          const probe = new URL(m.slice(0, authEnd));
          if (!isProxiedTargetUrl(probe)) {
            return checkThirdPartyOrBlocked(probe, m, offset, fullStr);
          }
        } catch { /* 回退到完整解码校验 */ }
      }
      raw = decodeUrlEntities(m, detectUrlDecodePasses(fullStr, offset, m.length, fallbackDecodePasses));
    }
    // 代理自身的地址（URLBase、已改写的 /u/ 链接）必须原样保留
    if (isProxyUrl(raw)) return m;
    try {
      const u = new URL(raw);
      return isProxiedTargetUrl(u)
        ? toProxyUrl(raw)
        : checkThirdPartyOrBlocked(u, m, offset, fullStr);
    } catch { /* 保持原样 */ }
    return m;
  });

  const rewriteValue = (v, decodePasses) => {
    const trimmed = v.trim();
    if (!trimmed) return v;
    // 代理自身完整地址已在上一轮改写完成，直接保留；若截断残留后缀则先还原再整体重编码
    if (isCompleteProxyUrl(trimmed)) return v;
    let raw = decodeUrlEntities(trimmed, decodePasses);
    if (isCompleteProxyUrl(raw)) return v;
    if (state.proxyTokenRe && isProxyUrl(raw)) {
      state.proxyTokenRe.lastIndex = 0;
      raw = raw.replace(state.proxyTokenRe, (pm, token) => {
        try { return unb64url(token); } catch { return pm; }
      });
    }
    return resolveToProxyUrl(raw, baseUrl, blockedUrl);
  };

  if (out.includes('<')) {
    out = out.replace(MEDIA_TAG_RE, (m, a, tag, v, b) => a + rewriteValue(v, 1) + b);
  }
  if (hasLtEntity) {
    out = out.replace(ESCAPED_MEDIA_TAG_RE, (m, a, tag, v, b) => a + rewriteValue(v, 2) + b);
  }

  return sanitizeUserText(out);
}

function sanitizeUpstreamIpText(text, userIp) {
  if (!text) return text;
  const mode = cfg.ipPortMode;
  let out = mode === 'relay' ? rewriteUserMediaToRelay(text, userIp) : String(text);
  const keepIpPort = mode === 'direct';
  out = replaceIp(out, userIp, state.clientAdvertiseIp, keepIpPort);
  return replaceIp(out, state.serverAdvertiseIp, state.clientAdvertiseIp);
}

// relay 模式：把“用户IP:媒体端口”改写成客户端网卡上的反代地址，路径与查询串保持原样
function rewriteUserMediaToRelay(text, userIp) {
  if (!net.isIPv4(userIp)) return text;
  const s = String(text);
  if (!s.includes(userIp)) return s;
  const portCache = new Map();
  return s.replace(getIpRegex(userIp, 'with-port'), (m, portText) => {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return m;
    let replacement = portCache.get(port);
    if (!replacement) {
      replacement = `${state.clientAdvertiseIp}:${RELAY_PORT}${RELAY_PREFIX}${encodeRelayTarget(userIp, port)}`;
      portCache.set(port, replacement);
    }
    return replacement;
  });
}

// 代理 -> 上游：还原 /u/<token>，并把用户地址与服务端网卡地址换回客户端网卡地址
function rewriteProxyText(text, userIp) {
  if (!text) return text;
  let out = String(text);
  if (state.proxyOrigin && out.includes(state.proxyOrigin)) {
    if (state.proxyTokenRe) {
      if (out.includes('&lt;')) {
        out = out.replace(
          ESCAPED_MEDIA_TAG_RE,
          (m, a, tag, v, b) => {
            if (!v.includes(state.proxyOrigin)) return m;
            state.proxyTokenRe.lastIndex = 0;
            const replaced = v.replace(state.proxyTokenRe, (pm, token) => {
              try { return xmlEscape(xmlEscape(unb64url(token))); } catch { return pm; }
            });
            return a + replaced + b;
          },
        );
      }
      if (out.includes(state.proxyOrigin)) {
        state.proxyTokenRe.lastIndex = 0;
        out = out.replace(state.proxyTokenRe, (m, token) => {
          try { return xmlEscape(unb64url(token)); } catch { return m; }
        });
      }
    }
    if (state.proxyOriginRe && out.includes(state.proxyOrigin)) {
      state.proxyOriginRe.lastIndex = 0;
      out = out.replace(state.proxyOriginRe, state.baseOrigin);
    }
  }

  return sanitizeUpstreamIpText(out, userIp);
}

// 请求头同样做地址翻译，避免用户地址或服务端网卡地址经头部带到上游
function sanitizeProxyHeaderValue(value, userIp) {
  let v = String(value);
  if (state.proxyOrigin && state.proxyOriginRe && v.includes(state.proxyOrigin)) {
    state.proxyOriginRe.lastIndex = 0;
    v = v.replace(state.proxyOriginRe, state.baseOrigin);
  }
  return sanitizeUpstreamIpText(v, userIp);
}

// 把上游设备描述改写成供控制点使用的版本
function buildProxiedDescription() {
  // UPnP：相对地址优先基于 <URLBase> 解析，否则基于描述 URL
  const urlBaseRaw = (/<URLBase>([\s\S]*?)<\/URLBase>/i.exec(state.descXml) || [])[1];
  const base = urlBaseRaw
    ? (resolveUrl(decodeEntities(urlBaseRaw), state.descUrl) || state.descUrl)
    : state.descUrl;
  let xml = state.descXml;

  xml = xml.replace(/<URLBase>[\s\S]*?<\/URLBase>/i, `<URLBase>${state.proxyOrigin}/</URLBase>`);

  if (cfg.uuid) {
    xml = xml.replace(/(<UDN>)([\s\S]*?)(<\/UDN>)/i,
      (m, a, v, b) => `${a}uuid:${xmlEscape(state.uuid)}${b}`);
  }

  // 对外设备名：--device-name 完全覆盖 > --name 加前缀 > 沿用上游
  if (cfg.deviceName) {
    xml = xml.replace(/(<friendlyName>)([\s\S]*?)(<\/friendlyName>)/i,
      (m, a, v, b) => a + xmlEscape(cfg.deviceName) + b);
  } else if (cfg.name) {
    xml = xml.replace(/(<friendlyName>)([\s\S]*?)(<\/friendlyName>)/i,
      (m, a, v, b) => a + xmlEscape(cfg.name + decodeEntities(v).trim()) + b);
  }

  xml = xml.replace(/<(controlURL|eventSubURL|SCPDURL)>([\s\S]*?)<\/\1>/gi, (m, tag, val) => {
    const abs = resolveUrl(decodeEntities(val), base);
    return `<${tag}>${proxyServiceUrl(abs)}</${tag}>`;
  });
  xml = xml.replace(/(<icon\b[^>]*>(?:(?!<\/icon>)[\s\S])*?<url>)([^<]*)(<\/url>)/gi, (m, open, val, close) => {
    const abs = resolveUrl(decodeEntities(val), base);
    return `${open}${proxyServiceUrl(abs)}${close}`;
  });

  return rewriteUpstreamText(xml, base);
}

function parseDescription(xml) {
  const uuid = (xml.match(/<UDN>\s*uuid:([^<\s]+)\s*<\/UDN>/i) || [])[1] || '';
  const deviceType = ((xml.match(/<deviceType>([^<]+)<\/deviceType>/i) || [])[1] || '').replace(/[\r\n]+/g, ' ').trim();
  const friendlyName = decodeEntities((xml.match(/<friendlyName>([\s\S]*?)<\/friendlyName>/i) || [])[1] || '');
  const serviceTypes = [];
  const re = /<serviceType>([^<]+)<\/serviceType>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const st = m[1].replace(/[\r\n]+/g, ' ').trim();
    if (st) serviceTypes.push(st);
  }
  return { uuid, deviceType, friendlyName, serviceTypes };
}

/* ------------------------------------------------------------------ */
/* 客户端侧：发现最终服务器                                            */
/* ------------------------------------------------------------------ */

function lookupIpv4(host, timeoutMs = 1500) {
  if (net.isIPv4(host)) return Promise.resolve(host);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = (address = '') => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(net.isIPv4(address) ? address : '');
    };
    timer = setTimeout(() => done(''), timeoutMs);
    if (timer.unref) timer.unref();
    dns.lookup(host, { family: 4 }, (err, address) => {
      done(!err ? address : '');
    });
  });
}

function ssdpDiscover(host, port) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    let bound = false;
    let expectedIp = net.isIPv4(host) ? host : '';
    const expectedHost = normalizeConfigHost(host);
    let timer = null;
    const finish = (loc) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { sock.close(); } catch { /* ignore */ }
      resolve(loc || '');
    };
    const failDiscover = (err) => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { sock.close(); } catch { /* ignore */ }
      reject(err);
    };

    const startLookup = expectedIp
      ? Promise.resolve()
      : lookupIpv4(host, Math.min(1500, cfg.discoverTimeout)).then((address) => {
        if (address) expectedIp = address;
      });

    sock.on('error', (e) => {
      dbg('SSDP 发现套接字错误：' + e.message);
      if (isPermissionError(e)) { failDiscover(e); return; }
      if (!bound) finish('');
    });
    sock.bind({ address: cfg.clientNic, port: 0 }, () => {
      bound = true;
      startLookup.then(() => {
        if (done) return;
        try { sock.setMulticastInterface(cfg.clientNic); } catch { /* ignore */ }
        const msg = Buffer.from([
          'M-SEARCH * HTTP/1.1',
          'HOST: ' + SSDP_ADDR + ':1900',
          'MAN: "ssdp:discover"',
          'MX: 1',
          'ST: upnp:rootdevice',
          '', '',
        ].join('\r\n'));
        // 先单播给目标主机，兼容忽略组播搜索的设备
        try {
          sock.send(msg, port, expectedIp || host, (err) => {
            if (isPermissionError(err)) { failDiscover(err); return; }
            if (err) dbg('单播 M-SEARCH 发送失败：' + err.message);
          });
        } catch (e) {
          if (isPermissionError(e)) { failDiscover(e); return; }
          dbg('单播 M-SEARCH 发送失败：' + e.message);
        }
        try {
          sock.send(msg, cfg.targetSsdpPort, SSDP_ADDR, (err) => {
            if (isPermissionError(err)) { failDiscover(err); return; }
            if (err) dbg('组播 M-SEARCH 发送失败：' + err.message);
          });
        } catch (e) {
          if (isPermissionError(e)) { failDiscover(e); return; }
          dbg('组播 M-SEARCH 发送失败：' + e.message);
        }
        timer = setTimeout(() => finish(''), cfg.discoverTimeout);
        if (timer.unref) timer.unref();
        dbg(`已从 ${cfg.clientNic} 发出 M-SEARCH -> ${host}:${port}`);
      });
    });

    sock.on('message', (buf, rinfo) => {
      if (expectedIp && rinfo.address !== expectedIp) return;
      const text = buf.toString('utf8');
      if (!/^HTTP\/1\.[01]\s+200\b/i.test(text)) return;
      const m = /^LOCATION:\s*(\S+)/im.exec(text);
      if (!m) return;
      const loc = m[1].trim();
      let locUrl;
      try {
        locUrl = new URL(loc);
        if (locUrl.protocol !== 'http:') return;
      } catch {
        return;
      }
      if (rawHostOf(loc).toLowerCase() !== locUrl.hostname.toLowerCase()) return;
      if (!expectedIp && normalizeConfigHost(locUrl.hostname) !== expectedHost) return;
      finish(loc);
    });
  });
}

async function locateDescription(target) {
  if (cfg.deviceUrl) return cfg.deviceUrl;

  const loc = await ssdpDiscover(target.host, cfg.targetSsdpPort);
  if (loc) { log('SSDP 发现设备描述：' + loc); return loc; }

  const port = target.port || cfg.targetPort;
  if (port) {
    for (const path of ['/rootDesc.xml', '/description.xml', '/']) {
      const url = `http://${target.host}:${port}${path}`;
      try {
        const xml = await fetchText(url);
        if (/<device[\s>]/i.test(xml)) { log('直接探测到设备描述：' + url); return url; }
      } catch (e) {
        if (isPermissionError(e)) throw e;
      }
    }
  }
  throw new Error('无法发现最终服务器，请用 --device-url 指定设备描述地址');
}

/* ------------------------------------------------------------------ */
/* 服务端侧：把控制点请求中继给上游                                     */
/* ------------------------------------------------------------------ */

function rewriteLocationHeader(value, baseUrl) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return value;
  if (isProxyUrl(trimmed)) return sanitizeUserText(value);
  const blockedUrl = state.proxyOrigin + BLOCKED_SERVICE_PATH;
  return resolveToProxyUrl(trimmed, baseUrl, blockedUrl);
}

function getDynamicHopHeaders(rawHeaders, caseInsensitive = false) {
  if (!rawHeaders) return null;
  let conn = rawHeaders.connection;
  if (conn === undefined && caseInsensitive) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (k.toLowerCase() === 'connection') { conn = v; break; }
    }
  }
  if (!conn) return null;
  const raw = Array.isArray(conn) ? conn.join(',') : String(conn);
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'close' || trimmed === 'keep-alive') return null;
  const extra = new Set();
  for (const part of trimmed.split(',')) {
    const name = part.trim();
    if (name && name !== 'close' && !HOP_HEADERS.has(name)) extra.add(name);
  }
  return extra.size ? extra : null;
}

function isHopHeader(lowerKey, extraHop) {
  return HOP_HEADERS.has(lowerKey) || Boolean(extraHop && extraHop.has(lowerKey));
}

function buildProxyRequestHeaders(rawHeaders, sanitizeValue) {
  const headers = {};
  const extraHop = getDynamicHopHeaders(rawHeaders);
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (isHopHeader(key, extraHop) || key === 'host' || key === 'accept-encoding'
      || key === 'content-length' || key === 'expect' || key === 'referer' || key === 'origin') continue;
    headers[key] = Array.isArray(v)
      ? v.map((item) => sanitizeValue(item))
      : sanitizeValue(v);
  }
  return headers;
}

function copyResponseHeaders(up, res, {
  dropBodyHeaders = false,
  rewriteLocation,
  sanitizeValue,
  ignoreErrors = false,
} = {}) {
  const extraHop = getDynamicHopHeaders(up.headers);
  for (const [k, v] of Object.entries(up.headers)) {
    const key = k.toLowerCase();
    if (isHopHeader(key, extraHop)) continue;
    if (dropBodyHeaders && (key === 'content-length' || key === 'content-encoding')) continue;
    let next;
    if ((key === 'location' || key === 'content-location') && rewriteLocation) {
      const raw = Array.isArray(v) ? v.join(', ') : String(v);
      next = rewriteLocation(raw);
    } else if (Array.isArray(v)) {
      next = v.map((item) => sanitizeValue(String(item)));
    } else {
      next = sanitizeValue(String(v));
    }
    if (ignoreErrors) {
      try { res.setHeader(k, next); } catch { /* ignore */ }
    } else {
      res.setHeader(k, next);
    }
  }
}

function copyUpstreamHeaders(up, res, dropBodyHeaders, upstreamUrl) {
  copyResponseHeaders(up, res, {
    dropBodyHeaders,
    rewriteLocation: (raw) => rewriteLocationHeader(raw, upstreamUrl),
    sanitizeValue: sanitizeUserText,
  });
}

function attachClientAbort(up, res) {
  const onResClose = () => {
    if (!res.writableFinished && !up.destroyed) {
      up.destroy(createHttpError(499, '客户端已断开', true));
    }
  };
  res.once('close', onResClose);
  return () => res.removeListener('close', onResClose);
}

function pipeUpstream(up, res, onPreHeaderError = fail) {
  if (res.destroyed || res.writableEnded) {
    up.destroy();
    return;
  }
  res.on('close', () => {
    if (!res.writableFinished && !up.destroyed) up.destroy();
  });
  up.on('error', (e) => {
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy(e);
      return;
    }
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    onPreHeaderError(res, e);
  });
  if (up.clearIdleTimeout) up.clearIdleTimeout();
  up.pipe(res);
}

function readUpstreamBodyWithClientAbort(up, res, limit) {
  if (res.destroyed || res.writableEnded) {
    const err = createHttpError(499, '客户端已断开', true);
    up.destroy(err);
    return Promise.reject(err);
  }
  const detach = attachClientAbort(up, res);
  return readBody(up, limit).finally(detach);
}

function sniffAndForwardUnknownType(up, res, applyHeaders) {
  const chunks = [];
  let size = 0;
  let mode = 'sniff';
  let settled = false;
  let bomBytes = 0;

  const detectXmlStart = (chunk) => {
    let i = 0;
    if (bomBytes < 3) {
      while (i < chunk.length && bomBytes < 3) {
        const expected = bomBytes === 0 ? 0xEF : (bomBytes === 1 ? 0xBB : 0xBF);
        if (chunk[i] !== expected) {
          if (bomBytes > 0) return false;
          bomBytes = 3;
          break;
        }
        bomBytes += 1;
        i += 1;
      }
      if (bomBytes < 3) return null;
    }
    for (; i < chunk.length; i += 1) {
      const b = chunk[i];
      if (b === 0x20 || b === 0x09 || b === 0x0A || b === 0x0D) continue;
      return b === 0x3C;
    }
    return size >= 512 ? false : null;
  };

  return new Promise((resolve, reject) => {
    let detachAbort = () => {};
    const cleanup = () => {
      up.removeListener('data', onData);
      up.removeListener('end', onEnd);
      up.removeListener('error', onError);
      detachAbort();
    };
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(val);
    };

    if (res.destroyed || res.writableEnded) {
      up.destroy();
      resolve();
      return;
    }

    const rejectOverLimit = () => {
      chunks.length = 0;
      up.destroy();
      finish(reject, createHttpError(502, '数据体超过限制'));
    };

    const onError = (e) => finish(reject, e);
    const onEnd = () => {
      const buf = Buffer.concat(chunks);
      const isXmlMode = mode === 'xml';
      applyHeaders(isXmlMode);
      if (isXmlMode) {
        endIfOpen(res, rewriteUpstreamText(buf.toString('utf8'), state.descUrl));
      } else {
        endIfOpen(res, buf);
      }
      finish(resolve);
    };
    const onData = (c) => {
      if (settled) return;
      size += c.length;
      if (mode === 'xml') {
        if (size > MAX_TEXT_BODY) { rejectOverLimit(); return; }
        chunks.push(c);
        return;
      }
      chunks.push(c);
      const isXml = detectXmlStart(c);
      if (isXml === true) {
        if (size > MAX_TEXT_BODY) { rejectOverLimit(); return; }
        mode = 'xml';
        return;
      }
      if (isXml === false) {
        up.pause();
        cleanup();
        settled = true;
        if (res.destroyed || res.writableEnded) {
          up.destroy();
          resolve();
          return;
        }
        applyHeaders(false);
        res.write(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
        chunks.length = 0;
        pipeUpstream(up, res);
        resolve();
      }
    };

    detachAbort = attachClientAbort(up, res);
    up.on('data', onData);
    up.on('end', onEnd);
    up.on('error', onError);
  });
}

async function forwardToUpstream(req, res, upstreamUrl, userIp) {
  try {
    validateUpstreamUrl(upstreamUrl);
  } catch (e) {
    if (hasIncomingBody(req)) {
      warn('代理失败：', e.message);
      rejectRequest(req, res, 502, 'proxy error');
      return;
    }
    throw e;
  }

  let body = null;
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (hasIncomingBody(req)) {
      rejectRequest(req, res, 400);
      return;
    }
  } else {
    const raw = await readIncomingBody(req, res, MAX_REQUEST_BODY, { overLimitBody: 'payload too large' });
    if (!raw) return;
    body = rewriteProxyText(raw.toString('utf8'), userIp);
    dbg(`请求转写 ${req.method} ${upstreamUrl}`);
  }

  const headers = buildProxyRequestHeaders(req.headers, (item) => sanitizeProxyHeaderValue(item, userIp));

  const up = await requestUpstream({ method: req.method, url: upstreamUrl, headers, headersSanitized: true, body });
  const contentType = String(up.headers['content-type'] || '');
  const isText = /xml|json|text\//i.test(contentType);

  const applyHeaders = (dropBodyHeaders) => {
    res.statusCode = up.statusCode;
    copyUpstreamHeaders(up, res, dropBodyHeaders, upstreamUrl);
  };

  if (req.method === 'HEAD') {
    up.on('error', () => { /* ignore */ });
    applyHeaders(false);
    up.resume();
    endIfOpen(res);
    return;
  }

  if (isText) {
    const buf = await readUpstreamBodyWithClientAbort(up, res, MAX_TEXT_BODY);
    up.on('error', () => { /* ignore */ });
    const text = rewriteUpstreamText(buf.toString('utf8'), state.descUrl);
    dbg(`响应转写 ${up.statusCode} ${contentType} ${buf.length}B`);
    applyHeaders(true);
    endIfOpen(res, text);
    return;
  }

  // 上游未给 Content-Type 时（非 206 分片），仅嗅探首段字节，避免将大体积二进制媒体全量缓存
  const contentLength = Number(up.headers['content-length']);
  if (!contentType && up.statusCode !== 206 && (!up.headers['content-length']
    || (Number.isFinite(contentLength) && contentLength >= 0 && contentLength <= MAX_TEXT_BODY))) {
    await sniffAndForwardUnknownType(up, res, applyHeaders);
    return;
  }

  applyHeaders(false);
  pipeUpstream(up, res);
}

/* ------------------------------------------------------------------ */
/* GENA 事件中继：控制点订阅本机，本机再以客户端身份订阅上游             */
/* ------------------------------------------------------------------ */

function headerStr(headers, name) {
  const v = headers[name];
  if (v === undefined) return '';
  return Array.isArray(v) ? v.join(', ') : String(v);
}

function parseTimeoutSeconds(value, fallback = 1800) {
  const m = /second-(\d+)/i.exec(String(value || ''));
  if (!m) return fallback;
  return Math.min(MAX_SUB_TIMEOUT_SEC, Number(m[1]));
}

// 只接受标准形式并限制上限，避免上游/用户把任意内容或超大超时带到另一端
function normalizeTimeout(value, fallback) {
  const sec = parseTimeoutSeconds(value, -1);
  return sec >= 0 ? `Second-${sec}` : fallback;
}

function pickCallback(value) {
  const m = /<([^>]+)>/.exec(String(value || ''));
  return m ? m[1].trim() : '';
}

function cleanupSub(localSid) {
  const sub = state.subscriptions.get(localSid);
  if (!sub) return;
  clearTimeout(sub.timer);
  state.subscriptions.delete(localSid);
}

function unsubscribeUpstreamQuietly(url, sid, timeout = 4000) {
  return requestUpstream({
    method: 'UNSUBSCRIBE',
    url,
    headers: { sid },
    headersSanitized: true,
    timeout,
  }).then(drain).catch(() => {});
}

async function handleSubscription(req, res, upstreamUrl, userIp) {
  if (hasIncomingBody(req)) {
    rejectRequest(req, res, 400);
    return;
  }
  const localSid = headerStr(req.headers, 'sid');
  const sessionBootId = state.bootId;
  const isSameSession = () => state.ready && state.bootId === sessionBootId;

  // 续订 / 退订
  if (localSid) {
    const sub = state.subscriptions.get(localSid);
    if (!sub) { sendHead(res, 412, {}); return endIfOpen(res); }

    if (req.method === 'UNSUBSCRIBE') {
      try {
        const up = await requestUpstream({
          method: 'UNSUBSCRIBE', url: sub.upstreamUrl, headers: { sid: sub.upstreamSid }, headersSanitized: true, timeout: 8000,
        });
        await drain(up);
        if (isSameSession()) cleanupSub(localSid);
        sendHead(res, up.statusCode || 200, {});
        endIfOpen(res);
      } catch (e) { fail(res, e); }
      return;
    }

    try {
      const timeout = normalizeTimeout(headerStr(req.headers, 'timeout'), sub.timeout);
      const up = await requestUpstream({
        method: 'SUBSCRIBE',
        url: sub.upstreamUrl,
        headers: { sid: sub.upstreamSid, timeout },
        headersSanitized: true,
        timeout: 8000,
      });
      await drain(up);
      if (!isSameSession()) {
        if (up.statusCode === 200 && state.ready) {
          unsubscribeUpstreamQuietly(sub.upstreamUrl, sub.upstreamSid);
        }
        sendHead(res, 503, {});
        endIfOpen(res);
        return;
      }
      if (up.statusCode === 412) {
        cleanupSub(localSid);
        sendHead(res, 412, {});
        endIfOpen(res);
        return;
      }
      if (up.statusCode === 200) {
        if (!state.subscriptions.has(localSid)) {
          unsubscribeUpstreamQuietly(sub.upstreamUrl, sub.upstreamSid);
          sendHead(res, 412, {});
          endIfOpen(res);
          return;
        }
        sub.timeout = normalizeTimeout(up.headers.timeout, timeout);
        clearTimeout(sub.timer);
        sub.timer = setTimeout(() => cleanupSub(localSid), parseTimeoutSeconds(sub.timeout) * 1000 + 5000);
        if (sub.timer.unref) sub.timer.unref();
      }
      sendHead(res, up.statusCode, up.statusCode === 200 ? { sid: localSid, timeout: sub.timeout } : {});
      endIfOpen(res);
    } catch (e) { fail(res, e); }
    return;
  }

  if (req.method === 'UNSUBSCRIBE') {
    sendHead(res, 412, {});
    return endIfOpen(res);
  }

  // 新订阅：用客户端网卡上的回调地址去订阅上游
  const rawCallbackHeader = headerStr(req.headers, 'callback');
  const callback = pickCallback(rawCallbackHeader);
  dbg(`订阅请求 ${req.method} ${upstreamUrl} callback=${rawCallbackHeader || '(空)'}`);
  if (!callback) { sendHead(res, 412, {}); return endIfOpen(res); }

  let cb = null;
  try { cb = new URL(callback); } catch { cb = null; }

  // 不变量：CALLBACK 只能指向订阅者自己，且订阅者不能是上游主机/客户端网卡。
  // 这样从服务端网卡发出的包只会去用户侧，永远不会以上游为目标。
  if (!cb || cb.protocol !== 'http:' || normalizeIp(cb.hostname) !== userIp
    || userIp === state.targetHost
    || (state.configuredTargetHost && userIp === state.configuredTargetHost)
    || userIp === state.clientAdvertiseIp) {
    warn(`拒绝非本用户的 CALLBACK：${callback}`);
    sendHead(res, 412, {});
    return endIfOpen(res);
  }

  if (state.subscriptions.size + state.pendingSubscriptions >= MAX_SUBSCRIPTIONS) {
    warn(`事件订阅数量已达上限(${MAX_SUBSCRIPTIONS})，拒绝新订阅`);
    sendHead(res, 503, {});
    return endIfOpen(res);
  }

  const sid = `uuid:${randomUUID()}`;
  const cbUrl = `${state.cbOrigin}/cb/${encodeURIComponent(sid)}`;
  const reqTimeout = normalizeTimeout(headerStr(req.headers, 'timeout'), 'Second-1800');
  state.pendingSubscriptions += 1;
  let reserved = true;
  const releaseReservation = () => {
    if (!reserved) return;
    reserved = false;
    if (state.bootId === sessionBootId) {
      state.pendingSubscriptions = Math.max(0, state.pendingSubscriptions - 1);
    }
  };
  try {
    const up = await requestUpstream({
      method: 'SUBSCRIBE',
      url: upstreamUrl,
      headers: { callback: `<${cbUrl}>`, nt: 'upnp:event', timeout: reqTimeout },
      headersSanitized: true,
      timeout: 8000,
    });
    const upstreamSid = up.headers.sid ? String(up.headers.sid) : '';
    if (!isSameSession()) {
      await drain(up);
      if (up.statusCode === 200 && upstreamSid) {
        unsubscribeUpstreamQuietly(upstreamUrl, upstreamSid);
      }
      sendHead(res, 503, {});
      return endIfOpen(res);
    }
    if (up.statusCode !== 200 || !upstreamSid) {
      await drain(up);
      const status = up.statusCode === 200 ? 502 : (up.statusCode || 502);
      sendHead(res, status, {});
      return endIfOpen(res);
    }
    if (res.destroyed || res.writableEnded) {
      await drain(up);
      unsubscribeUpstreamQuietly(upstreamUrl, upstreamSid);
      return;
    }
    if (state.subscriptions.size >= MAX_SUBSCRIPTIONS) {
      await drain(up);
      unsubscribeUpstreamQuietly(upstreamUrl, upstreamSid);
      sendHead(res, 503, {});
      return endIfOpen(res);
    }
    const sub = {
      localSid: sid,
      upstreamSid,
      upstreamUrl,
      cbHost: cb.hostname,
      cbPort: cb.port || 80,
      cbPath: sanitizeUserText(cb.pathname + cb.search),
      timeout: normalizeTimeout(up.headers.timeout, reqTimeout),
      timer: null,
    };
    sub.timer = setTimeout(() => cleanupSub(sid), parseTimeoutSeconds(sub.timeout) * 1000 + 5000);
    if (sub.timer.unref) sub.timer.unref();
    state.subscriptions.set(sid, sub);
    releaseReservation();
    log(`事件订阅建立 ${sid} <=> ${upstreamSid}`);
    sendHead(res, 200, { sid, timeout: sub.timeout });
    endIfOpen(res);
    await drain(up);
  } catch (e) {
    fail(res, e);
  } finally {
    releaseReservation();
  }
}

// 上游 NOTIFY 落在“客户端网卡”的回调服务上，再转推给控制点
async function handleCallbackRequest(req, res) {
  req.on('error', () => { /* ignore */ });
  res.on('error', () => { /* ignore */ });

  if (req.method !== 'NOTIFY') {
    rejectRequest(req, res, 405);
    return;
  }

  // 兼容 origin-form 与 absolute-form（HTTP/1.1 代理形式），与 handleFrontRequest 保持一致
  let path;
  try { path = new URL(req.url, 'http://localhost').pathname; } catch {
    rejectRequest(req, res, 400);
    return;
  }
  const m = /^\/cb\/([^/]+)$/.exec(path);
  if (!m) {
    rejectRequest(req, res, 404);
    return;
  }

  let localSid;
  try {
    localSid = decodeURIComponent(m[1]);
  } catch {
    rejectRequest(req, res, 400);
    return;
  }

  if (!state.subscriptions.has(localSid)) {
    dbg('收到未知订阅的回调：' + localSid);
    rejectRequest(req, res, 412);
    return;
  }

  let buf;
  try {
    buf = await readIncomingBody(req, res, MAX_TEXT_BODY, { isClient: false });
  } catch {
    if (!res.destroyed) res.destroy();
    return;
  }
  if (!buf) return;

  const sub = state.subscriptions.get(localSid);
  if (!sub) {
    dbg('收到未知订阅的回调：' + localSid);
    rejectRequest(req, res, 412);
    return;
  }

  sendHead(res, 200, {});
  endIfOpen(res);

  const body = rewriteUpstreamText(buf.toString('utf8'), state.descUrl);
  sendNotifyToUser(sub, req.headers, body);
}

// 不变量：所有发往用户的包都从服务端网卡发出（localAddress），
// 且目的地只能是已校验为“订阅者本人”的回调地址
function sendNotifyToUser(sub, upstreamHeaders, body) {
  const payload = Buffer.from(body, 'utf8');
  const headers = {
    'content-type': sanitizeUserText(headerStr(upstreamHeaders, 'content-type') || 'text/xml; charset="utf-8"'),
    nt: 'upnp:event',
    nts: 'upnp:propchange',
    sid: sub.localSid,
    seq: sanitizeUserText(headerStr(upstreamHeaders, 'seq') || '0'),
    'content-length': payload.length,
    connection: 'close',
  };
  let notify;
  try {
    notify = http.request({
      hostname: sub.cbHost,
      port: sub.cbPort,
      path: sub.cbPath,
      method: 'NOTIFY',
      headers,
      localAddress: cfg.serverNic,
      timeout: 5000,
    });
  } catch (e) {
    dbg('创建事件通知请求失败：' + e.message);
    return;
  }
  notify.on('response', (r) => {
    r.on('error', (e) => dbg('读取控制点事件响应失败：' + e.message));
    r.resume();
  });
  notify.on('error', (e) => dbg('向控制点推送事件失败：' + e.message));
  notify.on('timeout', () => notify.destroy(new Error('事件通知超时')));
  notify.end(payload);
}

/* ------------------------------------------------------------------ */
/* 服务端侧：SSDP 应答（只本地应答，绝不转发上游）                       */
/* ------------------------------------------------------------------ */

function buildSsdpTargetMap() {
  const uuid = state.uuid;
  const all = [
    { st: 'upnp:rootdevice', usn: `uuid:${uuid}::upnp:rootdevice` },
    { st: `uuid:${uuid}`, usn: `uuid:${uuid}` },
  ];
  if (state.deviceType) all.push({ st: state.deviceType, usn: `uuid:${uuid}::${state.deviceType}` });
  for (const s of state.serviceTypes) all.push({ st: s, usn: `uuid:${uuid}::${s}` });

  const map = new Map();
  const deduped = [];
  for (const item of all) {
    const lower = item.st.toLowerCase();
    if (lower === 'ssdp:all' || map.has(lower)) continue;
    map.set(lower, [item]);
    deduped.push(item);
  }
  map.set('ssdp:all', deduped);
  return map;
}

function buildSsdpNotifyBuffers(nts) {
  const targets = state.ssdpTargetMap.get('ssdp:all') || [];
  return targets.map((t) => Buffer.from([
    'NOTIFY * HTTP/1.1',
    'HOST: ' + SSDP_ADDR + ':1900',
    'CACHE-CONTROL: max-age=1800',
    'LOCATION: ' + state.locationUrl,
    'NT: ' + t.st,
    'NTS: ' + nts,
    'SERVER: ' + SERVER_STR,
    'USN: ' + t.usn,
    'BOOTID.UPNP.ORG: ' + state.bootId,
    'CONFIGID.UPNP.ORG: 1',
    '', '',
  ].join('\r\n')));
}

function ssdpTargets(st) {
  return state.ssdpTargetMap.get(String(st || '').toLowerCase()) || [];
}

function sendSsdpNotify(nts, targetSock = state.ssdp) {
  if (!targetSock || !state.ready) return Promise.resolve();
  const buffers = nts === 'ssdp:alive' && state.ssdpAliveBuffers.length
    ? state.ssdpAliveBuffers
    : buildSsdpNotifyBuffers(nts);
  return Promise.all(buffers.map((buf) => new Promise((resolve) => {
    try {
      targetSock.send(buf, cfg.ssdpPort, SSDP_ADDR, () => resolve());
    } catch (e) {
      dbg('SSDP 通告失败：' + e.message);
      resolve();
    }
  })));
}

// 局域网 SSDP 噪声以其它设备的 NOTIFY 为主：先按前缀字节零分配判定，
// 只有确认是 M-SEARCH 才解码整包，避免每条噪声都做一次整包字符串分配
const SSDP_NOTIFY_PREFIX = Buffer.from('notify');
const SSDP_MSEARCH_PREFIX = Buffer.from('m-search');

function hasAsciiPrefixCI(buf, prefix) {
  if (buf.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if ((buf[i] | 0x20) !== prefix[i]) return false;
  }
  return true;
}

function startSsdpServer() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let settled = false;
    let bound = false;
    const succeed = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const failBind = (err) => {
      if (settled) return;
      settled = true;
      if (state.ssdp === sock) state.ssdp = null;
      try { sock.close(); } catch { /* ignore */ }
      reject(err);
    };
    const wrapAndFail = (prefix, e) => {
      const err = new Error(`${prefix}：${e.message}`);
      err.code = e.code;
      err.cause = e;
      failBind(err);
    };

    sock.on('error', (e) => {
      warn('SSDP 套接字错误：' + e.message);
      if (!bound) {
        const suffix = isPermissionError(e) ? '（权限不足或被沙箱拦截，需要提权）' : '';
        wrapAndFail(`SSDP 监听失败${suffix}`, e);
      }
    });

    sock.on('message', (buf, rinfo) => {
      if (!state.ready) return; // 未就绪时用户侧完全不可见
      // udp4 套接字的 rinfo.address 必为 IPv4 点分地址，与白名单集合格式一致，无需归一化
      if (!isAllowedClient(rinfo.address)) return; // 白名单外的搜索不应答
      if (hasAsciiPrefixCI(buf, SSDP_NOTIFY_PREFIX)) return; // 局域网通告噪声，静默丢弃
      if (!hasAsciiPrefixCI(buf, SSDP_MSEARCH_PREFIX)) {
        if (cfg.debug) dbg(`收到无效 SSDP 搜索：${rinfo.address}:${rinfo.port}`);
        return;
      }
      const text = buf.toString('utf8');
      if (!/^M-SEARCH\s+\*\s+HTTP\/1\.1/i.test(text)) {
        if (cfg.debug) dbg(`收到无效 SSDP 搜索：${rinfo.address}:${rinfo.port}`);
        return;
      }
      const stMatch = /^ST:\s*(.+)$/im.exec(text);
      const searchTarget = stMatch ? stMatch[1].trim() : '';
      const targets = ssdpTargets(searchTarget || 'ssdp:all');
      if (!targets.length) {
        dbg(`不支持的 SSDP 搜索类型：${searchTarget || '(未指定)'}`);
        return;
      }
      dbg(`SSDP 搜索来自 ${rinfo.address}:${rinfo.port}`);
      const dateStr = new Date().toUTCString();
      for (const t of targets) {
        const msg = [
          'HTTP/1.1 200 OK',
          'CACHE-CONTROL: max-age=1800',
          'DATE: ' + dateStr,
          'EXT:',
          'LOCATION: ' + state.locationUrl,
          'SERVER: ' + SERVER_STR,
          'ST: ' + t.st,
          'USN: ' + t.usn,
          'BOOTID.UPNP.ORG: ' + state.bootId,
          'CONFIGID.UPNP.ORG: 1',
          '', '',
        ].join('\r\n');
        try {
          sock.send(Buffer.from(msg), rinfo.port, rinfo.address, (err) => {
            if (err) dbg('SSDP 应答失败：' + err.message);
          });
        } catch (e) {
          dbg('SSDP 应答失败：' + e.message);
        }
      }
    });

    // 跨平台收组播（不依赖 bind 0.0.0.0，避免把 1900 端口开到所有网卡、收到发往客户端网卡的单播）：
    //   Windows：绑定服务端网卡单播地址 + addMembership 指定该网卡，实测组播可收，且收不到发往其它网卡的单播；
    //   Linux/macOS：绑定组播组地址，套接字只接收发往该组的包，单播一律不会进来。
    let bindAddress = SSDP_ADDR;
    if (process.platform === 'win32') bindAddress = cfg.serverNic;
    try {
      sock.bind({ address: bindAddress, port: cfg.ssdpPort, exclusive: false }, () => {
        if (state.shuttingDown || state.deactivating) {
          failBind(new Error('SSDP 启动期间服务已停止'));
          return;
        }
        let addr = null;
        try {
          addr = sock.address();
        } catch (e) {
          wrapAndFail('SSDP 监听检测失败', e);
          return;
        }
        if (!addr || !addr.port) {
          failBind(new Error('SSDP 监听失败：未能获取有效监听端口'));
          return;
        }
        bound = true;
        state.ssdp = sock;
        try {
          sock.addMembership(SSDP_ADDR, cfg.serverNic);
        } catch (e) {
          if (isPermissionError(e)) {
            bound = false;
            wrapAndFail('SSDP 加入组播组权限不足，需要提权', e);
            return;
          }
          dbg('加入 SSDP 组播失败：' + e.message);
        }
        // 组播出口也钉在服务端网卡，避免多网卡主机把通告从客户端网卡发出去
        try { sock.setMulticastInterface(cfg.serverNic); } catch (e) { dbg('设置 SSDP 组播出口失败：' + e.message); }
        try { sock.setMulticastTTL(2); } catch { /* ignore */ }
        log(`SSDP 应答监听 ${cfg.serverNic}:${addr.port}`);
        succeed();
      });
    } catch (e) {
      wrapAndFail('SSDP 监听失败', e);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 服务端 HTTP 入口                                                    */
/* ------------------------------------------------------------------ */

function handleFrontRequest(req, res) {
  req.on('error', () => { /* ignore */ });
  res.on('error', () => { /* ignore */ });

  if (!state.ready) {
    sendErrorResponse(req, res, 503, 'not ready');
    return;
  }
  const userIp = normalizeIp(req.socket.remoteAddress);
  if (!isAllowedClient(userIp)) {
    sendErrorResponse(req, res, 403, 'forbidden');
    return;
  }
  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); } catch { sendErrorResponse(req, res, 400); return; }
  const path = parsed.pathname;

  // 设备描述入口（LOCATION 指向这里）
  if (path === '/device.xml' || path === '/rootDesc.xml' || path === '/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') { sendErrorResponse(req, res, 405); return; }
    if (hasIncomingBody(req)) { rejectRequest(req, res, 400); return; }
    const body = state.proxiedDescBuf;
    sendHead(res, 200, {
      'content-type': 'text/xml; charset="utf-8"',
      'content-length': body.length,
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }

  // /u/<base64url(上游绝对地址)> 统一代理入口
  if (path.startsWith('/u/')) {
    const token = path.slice(3);
    if (!token || !/^[A-Za-z0-9_-]+$/.test(token)) {
      sendErrorResponse(req, res, 400);
      return;
    }
    // token 里的路径/查询同样属于应用层数据，先做定向 IP 替换再请求上游
    let upstreamUrl = sanitizeProxyHeaderValue(unb64url(token), userIp);
    if (parsed.search) {
      // 查询串同样属于应用层数据，必须做定向 IP 替换后再带给上游
      const query = sanitizeProxyHeaderValue(parsed.search.slice(1), userIp);
      if (query) upstreamUrl += (upstreamUrl.includes('?') ? '&' : '?') + query;
    }
    if (req.method === 'SUBSCRIBE' || req.method === 'UNSUBSCRIBE') {
      handleSubscription(req, res, upstreamUrl, userIp).catch((e) => fail(res, e));
      return;
    }
    forwardToUpstream(req, res, upstreamUrl, userIp).catch((e) => fail(res, e));
    return;
  }

  sendErrorResponse(req, res, 404, 'not found');
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      const addr = server.address();
      if (!addr || !addr.port) {
        try { server.close(); } catch { /* ignore */ }
        reject(new Error('HTTP 监听失败：未能获取有效监听端口'));
        return;
      }
      resolve(addr);
    });
  });
}

async function startHttpServer(handler, port, host, sockets) {
  const srv = http.createServer(handler);
  srv.keepAliveTimeout = 30000;
  srv.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const addr = await listen(srv, port, host);
  return { srv, port: addr.port };
}

async function startFrontServer() {
  const { srv, port } = await startHttpServer(handleFrontRequest, cfg.serverPort, cfg.serverNic, state.frontSockets);
  state.frontServer = srv;
  log(`服务端 HTTP 监听 ${cfg.serverNic}:${port}`);
  return port;
}

async function startCallbackServer() {
  const { srv, port } = await startHttpServer(
    (req, res) => { handleCallbackRequest(req, res).catch(() => {}); },
    cfg.clientPort,
    cfg.clientNic,
    state.cbSockets,
  );
  state.cbServer = srv;
  state.cbOrigin = formatOrigin(state.clientAdvertiseIp, port);
  log(`客户端回调监听 ${cfg.clientNic}:${port}（对外通告 ${state.cbOrigin}）`);
}

/* ------------------------------------------------------------------ */
/* 用户媒体反代（--ip-port-mode relay）                                 */
/* ------------------------------------------------------------------ */

// 密钥 12 小时轮换、保留 18 小时，轮换后新旧密钥并存，解密时逐个尝试
function refreshRelayKeys() {
  const now = Date.now();
  while (state.relayKeys.length && now - state.relayKeys[state.relayKeys.length - 1].createdAt >= RELAY_KEY_LIFETIME_MS) {
    state.relayKeys.pop();
  }
  if (!state.relayKeys.length || now - state.relayKeys[0].createdAt >= RELAY_KEY_ROTATE_MS) {
    state.relayKeys.unshift({ key: crypto.randomBytes(32), createdAt: now });
  }
  while (state.relayKeys.length > 2) state.relayKeys.pop();
}

// 密文载荷：版本(1) + 当天分钟数(2) + 用户IPv4(4) + 媒体端口(2)
function encodeRelayTarget(ip, port) {
  refreshRelayKeys();
  const payload = Buffer.alloc(9);
  payload[0] = RELAY_TOKEN_VERSION;
  payload.writeUInt16BE(Math.floor(Date.now() / 60000) % 1440, 1);
  const octets = ip.split('.').map(Number);
  payload[3] = octets[0] & 0xff;
  payload[4] = octets[1] & 0xff;
  payload[5] = octets[2] & 0xff;
  payload[6] = octets[3] & 0xff;
  payload.writeUInt16BE(port, 7);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', state.relayKeys[0].key, nonce);
  const sealed = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString('base64url');
}

function decodeRelayTarget(token) {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  let raw;
  try { raw = Buffer.from(token, 'base64url'); } catch { return null; }
  if (raw.length !== 12 + 9 + 16) return null;
  const nonce = raw.subarray(0, 12);
  const body = raw.subarray(12, 21);
  const tag = raw.subarray(21);
  refreshRelayKeys();
  for (const item of state.relayKeys) {
    let payload;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', item.key, nonce);
      decipher.setAuthTag(tag);
      payload = Buffer.concat([decipher.update(body), decipher.final()]);
    } catch {
      continue;
    }
    if (payload.length !== 9 || payload[0] !== RELAY_TOKEN_VERSION) return null;
    const minuteOfDay = payload.readUInt16BE(1);
    const ip = `${payload[3]}.${payload[4]}.${payload[5]}.${payload[6]}`;
    const port = payload.readUInt16BE(7);
    if (!net.isIPv4(ip) || port < 1 || port > 65535 || minuteOfDay >= 1440) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    let issuedAt = nowSec - (nowSec % 86400) + minuteOfDay * 60;
    if (issuedAt > nowSec) issuedAt -= 86400;
    return { ip, port, iat: issuedAt };
  }
  return null;
}

function renewRelayEntry(token, entry, now, target = null) {
  if (now > entry.exp || now > entry.cap) {
    state.relayTokens.delete(token);
    return false;
  }
  // 先删后插，维持 Map 插入顺序为 LRU（最近活跃在末尾）
  state.relayTokens.delete(token);
  const next = { exp: Math.min(now + RELAY_TTL_MS, entry.cap), cap: entry.cap };
  const ip = (target && target.ip) || entry.ip;
  const port = (target && target.port) || entry.port;
  if (ip && port) {
    next.ip = ip;
    next.port = port;
  }
  state.relayTokens.set(token, next);
  return true;
}

// 滑动续期：首次 6 分钟内可用（分钟粒度，实际约 5~6 分钟），之后每次请求（及持续传输期间）续 6 分钟，总时长不超过 6 小时
function touchRelayToken(token, iat, target = null) {
  const now = Date.now();
  const entry = state.relayTokens.get(token);
  if (entry) return renewRelayEntry(token, entry, now, target);
  const issuedAt = iat * 1000;
  const cap = issuedAt + RELAY_MAX_TTL_MS;
  if (now > cap || now > issuedAt + RELAY_TTL_MS) return false;
  if (state.relayTokens.size >= RELAY_MAX_TOKENS) {
    state.relayTokens.delete(state.relayTokens.keys().next().value);
  }
  const next = { exp: Math.min(now + RELAY_TTL_MS, cap), cap };
  if (target && target.ip && target.port) {
    next.ip = target.ip;
    next.port = target.port;
  }
  state.relayTokens.set(token, next);
  return true;
}

function extendRelayToken(token) {
  const entry = state.relayTokens.get(token);
  if (entry) renewRelayEntry(token, entry, Date.now());
}

function resolveRelayTarget(token) {
  const cached = state.relayTokens.get(token);
  if (cached) {
    if (!renewRelayEntry(token, cached, Date.now())) return { status: 410, target: null };
    if (cached.ip && cached.port) return { status: 200, target: { ip: cached.ip, port: cached.port } };
  }
  const target = decodeRelayTarget(token);
  if (!target) return { status: 403, target: null };
  if (!touchRelayToken(token, target.iat, target)) return { status: 410, target: null };
  return { status: 200, target };
}

async function resolveTargetIp() {
  if (state.targetIp) return state.targetIp;
  const address = await lookupIpv4(state.targetHost, 1500);
  if (address) state.targetIp = address;
  return state.targetIp;
}

// 回源到用户媒体服务：必须绑定服务端网卡，用户侧只应看到服务端网卡地址
function requestUserMedia(method, url, headers, clientRes = null) {
  return sendHttpRequest({
    url,
    method,
    headers,
    localAddress: cfg.serverNic,
    timeout: 15000,
    timeoutMessage: '用户媒体请求超时',
    clientRes,
  });
}

// 仅改写指回同一用户媒体地址的 http 跳转（含相对路径），避免把用户地址暴露给最终服务端
function rewriteRelayLocation(value, token, target, baseUrl) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return value;
  try {
    const u = new URL(trimmed, baseUrl);
    if (u.protocol === 'http:' && normalizeIp(u.hostname) === target.ip && Number(u.port || 80) === target.port) {
      const search = u.search ? sanitizeUpstreamIpText(u.search, target.ip) : '';
      return `http://${state.clientAdvertiseIp}:${RELAY_PORT}${RELAY_PREFIX}${token}${u.pathname}${search}`;
    }
  } catch { /* 非法地址原样返回 */ }
  return value;
}

async function handleRelayRequest(req, res) {
  req.on('error', () => { /* ignore */ });
  res.on('error', () => { /* ignore */ });
  const startedAt = Date.now();
  let token = '';
  let rest = '';
  let targetText = '';
  let note = '';
  let logged = false;
  const logOnce = (status) => {
    if (logged || !cfg.debug) return;
    logged = true;
    const label = token ? token.slice(0, 8) + '…' : '-';
    const parts = [`反代 ${req.method} ${label} ${rest || '-'} -> ${status}`];
    if (targetText) parts.push(targetText);
    if (note) parts.push(note);
    parts.push(`${Date.now() - startedAt}ms`);
    dbg(parts.join(' '));
  };

  if (!state.ready) { logOnce(503); sendErrorResponse(req, res, 503, 'not ready'); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { logOnce(405); sendErrorResponse(req, res, 405); return; }
  if (hasIncomingBody(req)) { logOnce(400); sendErrorResponse(req, res, 400); return; }

  const peer = normalizeIp(req.socket.remoteAddress);
  const expected = await resolveTargetIp();
  if (!state.ready) { logOnce(503); sendErrorResponse(req, res, 503, 'not ready'); return; }
  if (!expected || peer !== expected) {
    note = `来源 ${peer}`;
    logOnce(403);
    sendErrorResponse(req, res, 403);
    return;
  }

  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); } catch { logOnce(400); sendErrorResponse(req, res, 400); return; }
  const m = /^\/p\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(parsed.pathname);
  if (!m) { logOnce(404); sendErrorResponse(req, res, 404); return; }
  token = m[1];
  rest = m[2] || '/';
  const resolved = resolveRelayTarget(token);
  if (!resolved.target) { logOnce(resolved.status); sendErrorResponse(req, res, resolved.status); return; }
  let lastRenewAt = Date.now();
  const target = resolved.target;
  targetText = `${target.ip}:${target.port}`;

  const url = `http://${target.ip}:${target.port}${rest}${parsed.search}`;
  const headers = buildProxyRequestHeaders(req.headers, sanitizeUserText);

  let up;
  try {
    up = await requestUserMedia(req.method, url, headers, res);
  } catch (e) {
    const status = (e && e.isClientError && e.statusCode) ? e.statusCode : 502;
    if (cfg.debug) dbg(`用户媒体请求失败：${e.message}`);
    logOnce(status);
    if (status !== 499) sendErrorResponse(req, res, status, 'relay error');
    return;
  }

  res.statusCode = up.statusCode || 502;
  copyResponseHeaders(up, res, {
    rewriteLocation: (raw) => rewriteRelayLocation(raw, token, target, url),
    sanitizeValue: (item) => sanitizeUpstreamIpText(item, target.ip),
    ignoreErrors: true,
  });

  if (req.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304) {
    logOnce(res.destroyed || res.writableEnded ? 499 : res.statusCode);
    up.on('error', () => { /* ignore */ });
    if (up.clearIdleTimeout) up.clearIdleTimeout();
    up.resume();
    endIfOpen(res);
    return;
  }
  const maybeExtendToken = () => {
    const now = Date.now();
    if (now - lastRenewAt >= 60 * 1000) {
      lastRenewAt = now;
      extendRelayToken(token);
    }
  };
  if (res.destroyed || res.writableEnded) {
    logOnce(499);
  } else {
    res.once('close', () => {
      if (!res.headersSent) logOnce(499);
    });
  }
  up.on('data', () => {
    logOnce(res.statusCode);
    maybeExtendToken();
  });
  up.once('end', () => {
    logOnce(res.statusCode);
    maybeExtendToken();
  });
  pipeUpstream(up, res, (targetRes, e) => {
    logOnce(502);
    dbg('用户媒体流传输失败：' + (e && e.message ? e.message : e));
    sendHead(targetRes, 502, { 'content-type': 'text/plain; charset=utf-8' });
    endIfOpen(targetRes, 'relay error');
  });
}

async function startRelayServer() {
  const { srv } = await startHttpServer(
    (req, res) => { handleRelayRequest(req, res).catch(() => { if (!res.destroyed) res.destroy(); }); },
    RELAY_PORT,
    cfg.clientNic,
    state.relaySockets,
  );
  state.relayServer = srv;
  log(`用户媒体反代监听 ${cfg.clientNic}:${RELAY_PORT}`);
}

/* ------------------------------------------------------------------ */
/* 启动与退出                                                          */
/* ------------------------------------------------------------------ */

function closeServer(srv, sockets) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
    sockets.clear();
    if (!srv.listening) return resolve();
    srv.close(() => resolve());
    setTimeout(resolve, 500).unref();
  });
}

function configureProxyOrigin(frontPort) {
  state.proxyOrigin = formatOrigin(state.serverAdvertiseIp, frontPort);
  state.proxyOriginAlt = Number(frontPort) === 80 ? `http://${state.serverAdvertiseIp}:80` : '';
  const portPattern = Number(frontPort) === 80 ? '(?::80)?' : '';
  state.proxyTokenRe = new RegExp(`${escRe(state.proxyOrigin)}${portPattern}\\/u\\/([A-Za-z0-9_-]+)`, 'g');
  state.proxyOriginRe = new RegExp(`${escRe(state.proxyOrigin)}${portPattern}(?![\\d.:])`, 'g');
  state.locationUrl = `${state.proxyOrigin}/device.xml`;
}

// 就绪：发现并拉到描述后，才拉起用户侧 HTTP/SSDP 服务
async function activate(descUrl) {
  const descHost = new URL(descUrl).hostname;
  if (descHost.toLowerCase() !== state.targetHost.toLowerCase()) {
    warn(`设备描述主机(${descHost})与目标(${state.targetHost})不同，改按描述主机转发`);
    setTargetHost(descHost);
  }

  state.descUrl = descUrl;
  state.baseOrigin = new URL(descUrl).origin;
  state.descXml = await fetchText(descUrl);
  await resolveTargetIp();
  const meta = parseDescription(state.descXml);
  state.uuid = sanitizeUserText((cfg.uuid || meta.uuid || randomUUID()).replace(/^uuid:/i, ''));
  state.deviceType = sanitizeUserText(meta.deviceType);
  state.serviceTypes = meta.serviceTypes.map((s) => sanitizeUserText(s));
  log(`上游设备：${meta.friendlyName || '(未知)'} uuid=${state.uuid} 描述=${descUrl}`);

  await startCallbackServer();

  if (cfg.ipPortMode === 'relay') {
    if (!state.targetIp) warn('无法解析最终服务端 IPv4，反代来源校验将拒绝所有请求');
    try {
      await startRelayServer();
    } catch (e) {
      if (e && e.code === 'EADDRINUSE') {
        warn(`用户媒体反代端口 ${RELAY_PORT} 已被占用，进程退出`);
      } else {
        warn(`用户媒体反代端口 ${RELAY_PORT} 监听失败：${e.message}`);
      }
      const cb = state.cbServer;
      state.cbServer = null;
      await closeServer(cb, state.cbSockets);
      abortOnPermissionError(e, '启动用户媒体反代');
      process.exit(1);
    }
  }

  // 先绑定端口取得实际端口并生成完整描述，再置位 state.ready 开放服务（未就绪前请求均返回 503）
  const frontPort = await startFrontServer();
  configureProxyOrigin(frontPort);
  state.proxiedDescBuf = Buffer.from(buildProxiedDescription(), 'utf8');

  state.bootId += 1;
  state.ssdpTargetMap = buildSsdpTargetMap();
  state.ssdpAliveBuffers = buildSsdpNotifyBuffers('ssdp:alive');

  // 先建立“断开唤醒”Promise，再对外宣告，避免极短时间内断链丢失唤醒
  state.offlineResolve = null;
  const offline = new Promise((resolve) => { state.offlineResolve = resolve; });

  await startSsdpServer();
  if (state.shuttingDown || state.deactivating) {
    throw new Error('激活期间服务已停止');
  }
  state.ready = true;
  sendSsdpNotify('ssdp:alive');
  state.aliveTimer = setInterval(() => sendSsdpNotify('ssdp:alive'), 120000);
  if (state.aliveTimer.unref) state.aliveTimer.unref();

  scheduleHealthTimer();

  log(`就绪 server=${state.locationUrl} upstream=${descUrl} client-exit=${state.clientAdvertiseIp} callback=${state.cbOrigin}`);
  return offline;
}

function teardownSessionSync() {
  const ssdpSock = state.ssdp;
  const byebyePromise = (state.ready && ssdpSock)
    ? sendSsdpNotify('ssdp:byebye', ssdpSock).catch(() => {})
    : Promise.resolve();
  state.ready = false;
  state.ssdp = null;
  if (state.aliveTimer) { clearInterval(state.aliveTimer); state.aliveTimer = null; }
  if (state.healthTimer) { clearInterval(state.healthTimer); state.healthTimer = null; }
  if (state.healthDebounceTimer) { clearTimeout(state.healthDebounceTimer); state.healthDebounceTimer = null; }
  state.healthBusy = false;
  for (const sid of state.subscriptions.keys()) cleanupSub(sid);
  state.pendingSubscriptions = 0;
  if (ssdpSock) {
    ssdpSock.removeAllListeners('message');
  }
  return { ssdpSock, byebyePromise };
}

async function closeSsdpSession({ ssdpSock, byebyePromise }) {
  if (!ssdpSock) return;
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 50);
    if (t.unref) t.unref();
    Promise.resolve(byebyePromise).finally(() => {
      clearTimeout(t);
      resolve();
    });
  });
  await new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      ssdpSock.close(done);
      const t = setTimeout(done, 100);
      if (t.unref) t.unref();
    } catch {
      done();
    }
  });
}

// 下线：立即撤销用户侧服务，回到探测流程
async function deactivate(reason) {
  if (state.deactivating) return;
  state.deactivating = true;
  try {
    const ssdpCleanup = teardownSessionSync();

    const front = state.frontServer;
    const cb = state.cbServer;
    const relay = state.relayServer;
    state.frontServer = null;
    state.cbServer = null;
    state.relayServer = null;
    state.relayTokens.clear();
    await Promise.all([
      closeServer(front, state.frontSockets),
      closeServer(cb, state.cbSockets),
      closeServer(relay, state.relaySockets),
      closeSsdpSession(ssdpCleanup),
    ]);

    state.cbOrigin = '';
    state.descUrl = '';
    state.baseOrigin = '';
    state.descXml = '';
    state.proxiedDescBuf = null;
    state.uuid = '';
    state.deviceType = '';
    state.serviceTypes = [];
    state.proxyOrigin = '';
    state.proxyOriginAlt = '';
    state.proxyOriginRe = null;
    state.proxyTokenRe = null;
    state.locationUrl = '';
    state.ssdpTargetMap = new Map();
    state.ssdpAliveBuffers = [];
    setTargetHost(state.configuredTargetHost);

    warn(`已关闭用户侧服务（${reason}），回到探测流程`);
  } finally {
    state.deactivating = false;
    if (state.offlineResolve) {
      const resolve = state.offlineResolve;
      state.offlineResolve = null;
      resolve();
    }
  }
}

async function healthCheck() {
  if (!state.ready || state.healthBusy || state.deactivating) return;
  state.healthBusy = true;
  try {
    const up = await requestUpstream({ method: 'GET', url: state.descUrl, timeout: 5000, markDown: true });
    await drain(up);
    // 只有传输层失败才视为断开；HTTP 4xx/5xx 说明连接仍然存在
    if (up.statusCode >= 400) dbg('健康检查状态码：' + up.statusCode);
  } catch (e) {
    // requestUpstream 已对网络错误触发下线；其它错误不改变就绪状态
    dbg('健康检查失败：' + e.message);
  } finally {
    state.healthBusy = false;
  }
}

// 定时健康检查：无论有无请求都执行
function scheduleHealthTimer() {
  if (state.healthTimer) clearInterval(state.healthTimer);
  state.healthTimer = setInterval(() => { healthCheck(); }, cfg.healthIntervalMs);
  if (state.healthTimer.unref) state.healthTimer.unref();
}

// 用户请求失败后立即触发健康检查：
// 防抖 1 分钟（多次失败只触发一次），并刷新定时器（从失败时刻重新计时）
function healthCheckAfterFailure() {
  if (!state.ready || state.deactivating) return;
  if (state.healthDebounceTimer) return;
  state.healthDebounceTimer = setTimeout(() => {
    state.healthDebounceTimer = null;
    scheduleHealthTimer();
    healthCheck();
  }, cfg.healthDebounceMs);
  if (state.healthDebounceTimer.unref) state.healthDebounceTimer.unref();
}

function validateCliArgs(argv) {
  for (const key of Object.keys(argv)) {
    if (!KNOWN_FLAGS.has(key)) throw new Error(`未知参数：--${key}`);
  }
  if (argv._.length) {
    throw new Error(`存在未识别的位置参数：${argv._.join(' ')}`);
  }
  if (argv.help !== undefined && argv.help !== true) {
    throw new Error(`参数 --help 不接受参数值：${argv.help}`);
  }
  if (argv.debug !== undefined && argv.debug !== true) {
    throw new Error(`参数 --debug 不接受参数值：${argv.debug}`);
  }
}

async function main() {
  const argv = parseArgs(process.argv.slice(2));
  if (argv.help === true || argv.h === true) {
    printUsage();
    process.exit(0);
  }
  try {
    validateCliArgs(argv);
  } catch (e) {
    warn('参数解析失败：' + e.message);
    printUsage();
    process.exit(1);
  }
  cfg.target = typeof argv.target === 'string' ? argv.target : '';
  cfg.serverNic = typeof argv['server-nic'] === 'string' ? argv['server-nic'] : '';
  cfg.clientNic = typeof argv['client-nic'] === 'string' ? argv['client-nic'] : '';

  const missing = [];
  if (!cfg.target) missing.push('--target');
  if (!cfg.serverNic) missing.push('--server-nic');
  if (!cfg.clientNic) missing.push('--client-nic');
  if (missing.length) {
    warn('缺少必填参数：' + missing.join('、'));
    printUsage();
    process.exit(1);
  }
  // 严格解析所有可选参数：任一项非法立即报错中止，不静默忽略
  try {
    parseConfig(argv);
  } catch (e) {
    warn('参数解析失败：' + e.message);
    printUsage();
    process.exit(1);
  }
  if (!net.isIPv4(cfg.serverNic) || cfg.serverNic === '0.0.0.0') {
    warn('--server-nic 必须是本机具体 IPv4 地址（不能是 0.0.0.0）');
    process.exit(1);
  }
  if (!net.isIPv4(cfg.clientNic) || cfg.clientNic === '0.0.0.0') {
    warn('--client-nic 必须是本机具体 IPv4 地址（不能是 0.0.0.0）');
    process.exit(1);
  }

  const target = parseTarget(cfg.target);
  if (!target) {
    warn('无法解析 --target：' + cfg.target);
    process.exit(1);
  }

  state.configuredTargetHost = target.host;
  state.normalizedConfiguredTargetHost = normalizeConfigHost(target.host);
  setTargetHost(target.host);
  state.clientAdvertiseIp = cfg.clientNic;
  state.serverAdvertiseIp = cfg.serverNic;

  const retry = createRetryPolicy();

  while (!state.shuttingDown) {
    let descUrl;
    try {
      // 客户端身份：发现上游并握手（SSDP -> 设备描述）
      descUrl = await locateDescription(target);
    } catch (e) {
      abortOnPermissionError(e, '发现上游服务');
      const waitMs = retry.nextDelayMs();
      warn(`未发现上游，${Math.round(waitMs / 1000)} 秒后重试：${e.message}`);
      await delay(waitMs);
      continue;
    }

    try {
      const offline = await activate(descUrl);
      retry.reset();
      await offline;
    } catch (e) {
      await deactivate('激活失败');
      abortOnPermissionError(e, '激活监听服务');
      const waitMs = retry.nextDelayMs();
      warn(`连接上游失败，${Math.round(waitMs / 1000)} 秒后重试：${e.message}`);
      await delay(waitMs);
      continue;
    }
    await delay(200);
  }
}

function shutdown() {
  if (state.shuttingDown) return;
  state.shuttingDown = true;
  log('正在退出...');
  const activeSubs = Array.from(state.subscriptions.values());
  const ssdpCleanup = teardownSessionSync();
  for (const socket of state.frontSockets) { try { socket.destroy(); } catch { /* ignore */ } }
  for (const socket of state.cbSockets) { try { socket.destroy(); } catch { /* ignore */ } }
  for (const socket of state.relaySockets) { try { socket.destroy(); } catch { /* ignore */ } }
  try { if (state.frontServer) state.frontServer.close(); } catch { /* ignore */ }
  try { if (state.cbServer) state.cbServer.close(); } catch { /* ignore */ }
  try { if (state.relayServer) state.relayServer.close(); } catch { /* ignore */ }
  state.relayTokens.clear();
  if (state.offlineResolve) { state.offlineResolve(); state.offlineResolve = null; }
  const cleanupTasks = [
    closeSsdpSession(ssdpCleanup),
    ...activeSubs.map((sub) => unsubscribeUpstreamQuietly(sub.upstreamUrl, sub.upstreamSid, 350)),
  ];
  const timer = setTimeout(() => process.exit(0), activeSubs.length ? 400 : 150);
  if (timer.unref) timer.unref();
  Promise.allSettled(cleanupTasks).then(() => {
    clearTimeout(timer);
    process.exit(0);
  });
}

if (require.main === module) {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  main().catch((e) => {
    warn('启动失败：' + (e && e.stack ? e.stack : e));
    process.exit(1);
  });
}

module.exports = {
  createRetryPolicy,
  _test: {
    cfg,
    state,
    parseTarget,
    setTargetHost,
    configureProxyOrigin,
    rewriteUpstreamText,
    rewriteProxyText,
    rewriteUserMediaToRelay,
    sanitizeUserText,
    sanitizeUpstreamIpText,
    sanitizeProxyHeaderValue,
    encodeRelayTarget,
    decodeRelayTarget,
    touchRelayToken,
    extendRelayToken,
    rewriteRelayLocation,
    handleRelayRequest,
    buildSsdpTargetMap,
    parseDescription,
    buildProxiedDescription,
    ssdpDiscover,
    startSsdpServer,
    teardownSessionSync,
    isPermissionError,
    verifyNetworkPermission,
  },
};
