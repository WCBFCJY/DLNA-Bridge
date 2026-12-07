'use strict';

/*
 * dlna-bridge.test.js —— dlna-bridge E2E 测试（node:test，无第三方依赖）
 *
 * 运行：node --test dlna-bridge.test.js
 *   或：node dlna-bridge.test.js
 *
 * 拓扑（用回环地址模拟两张网卡）：
 *   用户/控制点      127.0.0.4   ┐
 *   服务端网卡       127.0.0.3   ┘ 同一子网，转发器服务端在此监听
 *   客户端网卡       127.0.0.2   ┐
 *   上游 DLNA 服务器 127.0.0.1   ┘ 同一子网，客户端从这里出网，mock 设备在此
 *
 * 硬性校验（严格 IP 字符串匹配，计数必须为 0）：
 *   - 用户收到的数据：不得出现 127.0.0.1、127.0.0.2，且 127.0.0.1 统一替换成 127.0.0.3；
 *   - 上游收到的请求：不得出现 127.0.0.4、127.0.0.3，且 127.0.0.4 统一替换成 127.0.0.2；
 *   - 请求体里的其它 IP（如远端地址）必须原样保留。
 *
 * 覆盖：
 *   1) E2E：真实拉起转发器子进程，走完整 DLNA 链路；
 *   2) 客户端与上游 DLNA 服务器握手：SSDP 发现 + 设备描述拉取，源地址为客户端网卡；
 *   3) 服务端与用户握手：SSDP 应答 + 改写后的设备描述，不泄露上游地址；
 *   4) 用户请求转发：SOAP Browse、媒体 Range/206、反向 URI 还原、GENA 事件中继。
 */

const http = require('http');
const dgram = require('dgram');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const USER_IP = '127.0.0.4';      // 用户 / 控制点
const SERVER_NIC = '127.0.0.3';   // 服务端网卡
const CLIENT_NIC = '127.0.0.2';   // 客户端网卡
const UPSTREAM_IP = '127.0.0.1';  // 上游 DLNA 服务器
const BRIDGE = path.join(__dirname, 'dlna-bridge.js');
const { createRetryPolicy, _test } = require(BRIDGE);

function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function ipCount(text, ip) {
  const re = new RegExp(`(?<![\\d.])${escRe(ip)}(?![\\d.])`, 'g');
  return (String(text).match(re) || []).length;
}

function assertNoIp(text, ips, label) {
  for (const ip of ips) {
    assert.equal(ipCount(text, ip), 0, `${label} 中出现禁用地址 ${ip}`);
  }
}

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      localAddress: options.localAddress || USER_IP,
      timeout: options.timeout || 8000,
      agent: options.agent,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时：' + url)));
    req.end(options.body);
  });
}

function getFreeUdpPort(host) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind({ address: host, port: 0 }, () => {
      const p = sock.address().port;
      sock.close(() => resolve(p));
    });
  });
}

function getFreeTcpPort(host) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => { try { sock.destroy(); } catch { /* ignore */ } resolve(ok); };
    sock.setTimeout(800);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function assertNetworkPermission() {
  for (const nic of [UPSTREAM_IP, CLIENT_NIC, SERVER_NIC, USER_IP]) {
    try {
      await _test.verifyNetworkPermission(nic);
    } catch (e) {
      if (_test.isPermissionError(e)) {
        throw new Error(
          `网络操作被沙箱策略或系统权限拦截（${e.code}: ${e.message}），需要提权运行（请关闭沙箱限制 / 开启 BypassSandbox 或使用管理员权限后重跑测试）`,
        );
      }
      throw e;
    }
  }
}

// 启动转发器但不等待就绪，用于验证“未就绪不可见 / 断链下线 / 恢复重新就绪”
function spawnForwarderDeferred(opts) {
  const args = [
    BRIDGE,
    '--target', `${UPSTREAM_IP}:${opts.targetPort}`,
    '--server-nic', SERVER_NIC,
    '--client-nic', CLIENT_NIC,
    '--server-port', String(opts.serverPort),
    '--client-port', '0',
    '--ssdp-port', String(opts.ssdpPort),
    '--target-ssdp-port', String(opts.targetSsdpPort),
    '--health-interval', String(opts.healthInterval || 1),
    '--debug',
  ];
  const child = spawn(process.execPath, args, { cwd: __dirname, windowsHide: true });
  let output = '';
  let exited = null;

  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });
  child.once('exit', (code, signal) => { exited = { code, signal }; });

  function waitForOccurrences(re, count, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        if (exited) { reject(new Error('转发器提前退出：' + JSON.stringify(exited) + '\n' + output)); return; }
        const matches = Array.from(output.matchAll(re));
        if (matches.length >= count) { resolve(matches[count - 1][1]); return; }
        if (Date.now() - started > timeout) { reject(new Error('等待超时：' + re + '\n' + output)); return; }
        setTimeout(tick, 50);
      };
      tick();
    });
  }

  return {
    child,
    output: () => output,
    exitCode: () => (exited ? exited.code : null),
    waitReady: (n = 1) => waitForOccurrences(/就绪 server=(\S+)/g, n)
      .then((locationUrl) => new URL(locationUrl).origin),
    waitOutput: (re, timeout) => waitForOccurrences(new RegExp(re.source, 'g'), 1, timeout),
    stop: () => new Promise((resolve) => {
      if (exited) { resolve(); return; }
      child.once('exit', () => resolve());
      child.kill();
    }),
  };
}

// 以“用户”的身份向服务端网卡发 SSDP 搜索
function ssdpSearch(host, port, st = 'upnp:rootdevice') {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* ignore */ }
      reject(new Error('SSDP 搜索无应答'));
    }, 3000);
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8');
      if (!/^HTTP\/1\.1 200/i.test(text)) return;
      clearTimeout(timer);
      try { sock.close(); } catch { /* ignore */ }
      resolve({ text, from: rinfo.address });
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    sock.bind({ address: USER_IP, port: 0 }, () => {
      const msg = Buffer.from([
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        'MAN: "ssdp:discover"',
        'MX: 1',
        'ST: ' + st,
        '', '',
      ].join('\r\n'));
      sock.send(msg, port, host, (err) => { if (err) { clearTimeout(timer); reject(err); } });
    });
  });
}

// 以“用户”的身份向 SSDP 组播组发 M-SEARCH（出口网卡钉在用户 IP）
function ssdpMcastSearch(port, st = 'upnp:rootdevice', timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* ignore */ }
      reject(new Error('组播 SSDP 搜索无应答'));
    }, timeoutMs);
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8');
      if (!/^HTTP\/1\.1 200/i.test(text)) return;
      clearTimeout(timer);
      try { sock.close(); } catch { /* ignore */ }
      resolve({ text, from: rinfo.address });
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    sock.bind({ address: USER_IP, port: 0 }, () => {
      try { sock.setMulticastInterface(USER_IP); } catch { /* ignore */ }
      try { sock.setMulticastTTL(2); } catch { /* ignore */ }
      const msg = Buffer.from([
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        'MAN: "ssdp:discover"',
        'MX: 1',
        'ST: ' + st,
        '', '',
      ].join('\r\n'));
      sock.send(msg, port, '239.255.255.250', (err) => {
        if (err) { clearTimeout(timer); reject(err); }
      });
    });
  });
}

// 以指定源地址/出口网卡发单播 M-SEARCH（用于隔离性验证）
function ssdpSearchFrom(bindIp, targetIp, port, st = 'upnp:rootdevice', timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      try { sock.close(); } catch { /* ignore */ }
      reject(new Error('无应答'));
    }, timeoutMs);
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8');
      if (!/^HTTP\/1\.1 200/i.test(text)) return;
      clearTimeout(timer);
      try { sock.close(); } catch { /* ignore */ }
      resolve({ text, from: rinfo.address });
    });
    sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    sock.bind({ address: bindIp, port: 0 }, () => {
      try { sock.setMulticastInterface(bindIp); } catch { /* ignore */ }
      const msg = Buffer.from([
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        'MAN: "ssdp:discover"',
        'MX: 1',
        'ST: ' + st,
        '', '',
      ].join('\r\n'));
      sock.send(msg, port, targetIp, (err) => { if (err) { clearTimeout(timer); reject(err); } });
    });
  });
}

function soapEnvelope(action, serviceType, args) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    `<s:Body><u:${action} xmlns:u="${serviceType}">${args}</u:${action}></s:Body>`,
    '</s:Envelope>',
  ].join('');
}

/* ------------------------------------------------------------------ */
/* Mock：最终 DLNA 服务器（SSDP + 设备描述 + SOAP + 媒体 + GENA）        */
/* ------------------------------------------------------------------ */

function mockDescription(port) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<root xmlns="urn:schemas-upnp-org:device-1-0">',
    '  <specVersion><major>1</major><minor>0</minor></specVersion>',
    '  <device>',
    '    <deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>',
    '    <friendlyName>Mock DLNA Server</friendlyName>',
    '    <manufacturer>Mock</manufacturer>',
    '    <modelName>Mock-1</modelName>',
    '    <UDN>uuid:mock-device-0001</UDN>',
    `    <X_DeviceIp>${UPSTREAM_IP}</X_DeviceIp>`,
    `    <URLBase>http://${UPSTREAM_IP}:${port}/</URLBase>`,
    '    <serviceList>',
    '      <service>',
    '        <serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType>',
    '        <serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>',
    '        <SCPDURL>/scpd/cds.xml</SCPDURL>',
    '        <controlURL>/ctl/cds</controlURL>',
    '        <eventSubURL>/evt/cds</eventSubURL>',
    '      </service>',
    '      <service>',
    '        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>',
    '        <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>',
    '        <SCPDURL>/scpd/avt.xml</SCPDURL>',
    '        <controlURL>/ctl/avt</controlURL>',
    '        <eventSubURL>/evt/avt</eventSubURL>',
    '      </service>',
    '    </serviceList>',
    '  </device>',
    '</root>',
  ].join('\n');
}

async function startMockUpstream(opts = {}) {
  await assertNetworkPermission();
  const requests = [];
  const ssdpSearchFrom = [];
  const notifyResponseSources = [];
  let port = 0;
  let descUrl = '';

  const mediaUrl = () => `http://${UPSTREAM_IP}:${port}/media/a.mp4`;

  const sendNotify = (callbackUrl, sid) => {
    let cb;
    try { cb = new URL(callbackUrl); } catch { return; }
    const body = '<?xml version="1.0"?><e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">'
      + `<e:property><LastChange>${mediaUrl()} ${UPSTREAM_IP}:8080</LastChange></e:property></e:propertyset>`;
    const notify = http.request({
      hostname: cb.hostname,
      port: cb.port || 80,
      path: cb.pathname + cb.search,
      method: 'NOTIFY',
      headers: {
        'content-type': `text/xml; charset="utf-8"; x-src=${UPSTREAM_IP}`,
        nt: 'upnp:event',
        nts: 'upnp:propchange',
        sid,
        seq: '0',
        'content-length': Buffer.byteLength(body),
        connection: 'close',
      },
      timeout: 5000,
    });
    notify.on('error', () => { /* 控制点不监听时忽略 */ });
    notify.on('timeout', () => notify.destroy());
    notify.on('response', (r) => {
      // 上游收到的回调响应，源地址必须是客户端网卡
      notifyResponseSources.push(String(r.socket.remoteAddress || '').replace(/^::ffff:/i, ''));
      r.resume();
    });
    notify.end(body);
  };

  const handleRequest = (req, res, body) => {
    if (opts.handleRequest && opts.handleRequest(req, res, body, { mediaUrl, port }) === true) {
      return;
    }
    if (req.method === 'GET' && req.url === '/rootDesc.xml') {
      res.writeHead(200, { 'content-type': 'text/xml; charset="utf-8"' });
      res.end(mockDescription(port));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/scpd/')) {
      res.writeHead(200, { 'content-type': 'text/xml; charset="utf-8"' });
      res.end('<?xml version="1.0"?><scpd xmlns="urn:schemas-upnp-org:service-1-0"><actionList/></scpd>');
      return;
    }
    if (req.method === 'POST' && req.url === '/ctl/cds') {
      const didl = '&lt;DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"&gt;'
        + `&lt;item id="1"&gt;&lt;res protocolInfo="http-get:*:video/mp4:*"&gt;${mediaUrl()}&lt;/res&gt;&lt;/item&gt;`
        + '&lt;/DIDL-Lite&gt;';
      const soap = '<?xml version="1.0" encoding="utf-8"?>'
        + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">'
        + '<s:Body><u:BrowseResponse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">'
        + `<Result>${didl}</Result><NumberReturned>1</NumberReturned><TotalMatches>1</TotalMatches><UpdateID>0</UpdateID>`
        + `<BarePeer>${UPSTREAM_IP}:8080</BarePeer>`
        + '</u:BrowseResponse></s:Body></s:Envelope>';
      res.writeHead(200, { 'content-type': 'text/xml; charset="utf-8"' });
      res.end(soap);
      return;
    }
    if (req.method === 'POST' && req.url === '/ctl/avt') {
      res.writeHead(200, { 'content-type': 'text/xml; charset="utf-8"' });
      res.end('<?xml version="1.0" encoding="utf-8"?>'
        + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">'
        + '<s:Body><u:SetAVTransportURIResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/>'
        + '</s:Body></s:Envelope>');
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/probe/')) {
      res.writeHead(200, { 'content-type': 'text/plain; charset="utf-8"', 'content-length': 2 });
      res.end('ok');
      return;
    }
    if (req.method === 'GET' && req.url.split('?')[0] === '/media/a.mp4') {
      if (req.headers.range === 'bytes=2-5') {
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'content-range': 'bytes 2-5/10',
          'content-length': 4,
          'accept-ranges': 'bytes',
        });
        res.end('2345');
        return;
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': 10, 'accept-ranges': 'bytes' });
      res.end('0123456789');
      return;
    }
    if (req.method === 'SUBSCRIBE' && req.url === '/evt/cds') {
      const sid = 'uuid:mock-sub-1';
      const callback = (/<([^>]+)>/.exec(String(req.headers.callback || '')) || [])[1] || '';
      res.writeHead(200, { sid, timeout: 'Second-1800' });
      res.end();
      setTimeout(() => sendNotify(callback, sid), 150);
      return;
    }
    if (req.method === 'UNSUBSCRIBE' && req.url === '/evt/cds') {
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('mock 404 ' + req.method + ' ' + req.url);
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        remoteAddress: req.socket.remoteAddress,
      });
      handleRequest(req, res, body);
    });
  });

  await new Promise((resolve) => server.listen(opts.port || 0, UPSTREAM_IP, resolve));
  port = server.address().port;
  descUrl = `http://${UPSTREAM_IP}:${port}/rootDesc.xml`;

  const ssdp = dgram.createSocket('udp4');
  ssdp.on('message', (buf, rinfo) => {
    const text = buf.toString('utf8');
    if (!/^M-SEARCH\s+\*/i.test(text)) return;
    ssdpSearchFrom.push({ address: rinfo.address, text });
    const reply = [
      'HTTP/1.1 200 OK',
      'CACHE-CONTROL: max-age=1800',
      'EXT:',
      'LOCATION: ' + descUrl,
      'SERVER: MockDLNA/1.0 UPnP/1.1',
      'ST: upnp:rootdevice',
      'USN: uuid:mock-device-0001::upnp:rootdevice',
      '', '',
    ].join('\r\n');
    try { ssdp.send(Buffer.from(reply), rinfo.port, rinfo.address); } catch { /* ignore */ }
  });
  await new Promise((resolve) => ssdp.bind({ address: UPSTREAM_IP, port: opts.ssdpPort || 0 }, resolve));

  return {
    port,
    ssdpPort: ssdp.address().port,
    descUrl,
    requests,
    ssdpSearchFrom,
    notifyResponseSources,
    close: () => new Promise((resolve) => {
      try { ssdp.close(); } catch { /* ignore */ }
      if (server.closeAllConnections) server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Mock：用户侧事件回调服务端（绑定服务端网卡）                          */
/* ------------------------------------------------------------------ */

function startUserCallback() {
  const events = [];
  const waiters = [];
  const sources = [];
  const server = http.createServer((req, res) => {
    sources.push(String(req.socket.remoteAddress || '').replace(/^::ffff:/i, ''));
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200);
      res.end();
      const ev = {
        method: req.method,
        headers: req.headers,
        text: Buffer.concat(chunks).toString('utf8'),
        source: req.socket.remoteAddress,
      };
      events.push(ev);
      while (waiters.length) waiters.shift()(ev);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, USER_IP, () => {
      resolve({
        port: server.address().port,
        sources,
        wait: (ms = 6000) => (events.length
          ? Promise.resolve(events.shift())
          : new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('等待控制点事件超时')), ms);
            waiters.push((ev) => { clearTimeout(timer); res(ev); });
          })),
        close: () => new Promise((res) => server.close(res)),
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* 启动转发器子进程                                                    */
/* ------------------------------------------------------------------ */

function startForwarder(opts) {
  return new Promise((resolve, reject) => {
    const args = [
      BRIDGE,
      '--target', `${UPSTREAM_IP}:${opts.targetPort}`,
      '--server-nic', SERVER_NIC,
      '--client-nic', CLIENT_NIC,
      '--server-port', '0',
      '--client-port', '0',
      '--ssdp-port', String(opts.ssdpPort),
      '--target-ssdp-port', String(opts.targetSsdpPort),
      ...(opts.extraArgs || []),
      '--debug',
    ];
    const child = spawn(process.execPath, args, { cwd: __dirname, windowsHide: true });
    let output = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('转发器启动超时：\n' + output));
    }, 20000);

    const onData = (d) => {
      output += d.toString();
      const m = /就绪 server=(http:\/\/\S+)/.exec(output);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          origin: new URL(m[1]).origin,
          locationUrl: m[1],
          output: () => output,
          stop: () => new Promise((res) => {
            if (child.exitCode !== null) { res(); return; }
            child.once('exit', () => res());
            child.kill();
          }),
        });
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('转发器进程退出，code=' + code + '\n' + output));
    });
  });
}

/* ------------------------------------------------------------------ */
/* 启动参数校验                                                        */
/* ------------------------------------------------------------------ */

function runExpectFail(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE, ...args], { cwd: __dirname, windowsHide: true });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('等待进程退出超时：\n' + output));
    }, 10000);
    const onData = (d) => { output += d.toString(); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

test('启动参数校验：--target、--server-nic、--client-nic 缺一不可', { timeout: 30000 }, async () => {
  const cases = [
    { args: ['--server-nic', SERVER_NIC, '--client-nic', CLIENT_NIC], keyword: '--target' },
    { args: ['--target', `${UPSTREAM_IP}:1`, '--client-nic', CLIENT_NIC], keyword: '--server-nic' },
    { args: ['--target', `${UPSTREAM_IP}:1`, '--server-nic', SERVER_NIC], keyword: '--client-nic' },
    { args: ['--target', `${UPSTREAM_IP}:1`, '--server-nic', '0.0.0.0', '--client-nic', CLIENT_NIC], keyword: '--server-nic' },
  ];
  for (const item of cases) {
    const { code, output } = await runExpectFail(item.args);
    assert.notEqual(code, 0, `缺少或非法 ${item.keyword} 时应拒绝启动`);
    assert.ok(output.includes(item.keyword), `错误信息应提到 ${item.keyword}：\n${output}`);
  }
});

test('参数严格解析：非法取值必须报错中止，不得静默忽略', { timeout: 30000 }, async () => {
  const base = ['--target', `${UPSTREAM_IP}:1`, '--server-nic', SERVER_NIC, '--client-nic', CLIENT_NIC];
  const cases = [
    { args: [...base, '--server-port', 'not-a-number'], keyword: '--server-port' },
    { args: [...base, '--server-port', '99999'], keyword: '--server-port' },
    { args: [...base, '--server-port', '--debug'], keyword: '--server-port' },
    { args: [...base, '--ssdp-port', '0'], keyword: '--ssdp-port' },
    { args: [...base, '--target-ssdp-port', '0'], keyword: '--target-ssdp-port' },
    { args: [...base, '--health-interval', '0'], keyword: '--health-interval' },
    { args: [...base, '--health-interval', 'abc'], keyword: '--health-interval' },
    { args: [...base, '--allow-ips', 'not-an-ip'], keyword: '--allow-ips' },
    { args: [...base, '--allow-ips', ''], keyword: '--allow-ips' },
    { args: [...base, '--device-url'], keyword: '--device-url' },
    { args: [...base, '--device-url', ''], keyword: '--device-url' },
    { args: [...base, '--device-url', 'not-a-url'], keyword: '--device-url' },
    { args: [...base, '--device-url', 'https://127.0.0.1/desc.xml'], keyword: '--device-url' },
    { args: [...base, '--name'], keyword: '--name' },
    { args: [...base, '--name', '   '], keyword: '--name' },
    { args: [...base, '--device-name'], keyword: '--device-name' },
    { args: [...base, '--device-name', ''], keyword: '--device-name' },
    { args: [...base, '--uuid'], keyword: '--uuid' },
    { args: [...base, '--uuid', ''], keyword: '--uuid' },
    { args: [...base, '--uuid', '   '], keyword: '--uuid' },
    { args: [...base, '--uuid', 'bad uuid'], keyword: '--uuid' },
    { args: [...base, '--rewrite-hosts', ''], keyword: '--rewrite-hosts' },
    { args: [...base, '--rewrite-hosts', '.'], keyword: '--rewrite-hosts' },
    { args: [...base, '--allow-ip', USER_IP], keyword: '--allow-ip' },
    { args: [...base, '--debug', 'extra'], keyword: 'extra' },
    { args: [...base, '--debug=bad'], keyword: '--debug' },
    { args: [...base, '--help=bad'], keyword: '--help' },
    { args: [...base, '--ip-port-mode', 'relay', '--client-port', '8300'], keyword: '8300' },
    { args: ['--target', 'https://127.0.0.1:1400', '--server-nic', SERVER_NIC, '--client-nic', CLIENT_NIC], keyword: '--target' },
  ];
  for (const item of cases) {
    const { code, output } = await runExpectFail(item.args);
    assert.notEqual(code, 0, `非法 ${item.keyword} 应拒绝启动`);
    assert.ok(output.includes(item.keyword), `错误信息应提到 ${item.keyword}：\n${output}`);
  }

  const helpRes = await runExpectFail(['-h']);
  assert.equal(helpRes.code, 0, '-h 应正常输出帮助并退出 0');
  assert.match(helpRes.output, /dlna-bridge/);
});

test('探测重试：指数退避，上限 3600 秒，成功后重置为 5 秒', () => {
  const retry = createRetryPolicy();
  const seconds = [];
  for (let i = 0; i < 13; i += 1) seconds.push(retry.nextDelayMs() / 1000);

  assert.deepEqual(seconds.slice(0, 10), [
    5, 10, 20, 40, 80, 160, 320, 640, 1280, 2560,
  ]);
  assert.equal(seconds[10], 3600, '超过上限后应截断为 3600 秒');
  assert.equal(seconds[11], 3600, '达到上限后应保持 3600 秒');
  assert.equal(seconds[12], 3600, '后续重试不得继续增长');

  retry.reset();
  assert.equal(retry.nextDelayMs() / 1000, 5, '成功就绪后应重置回 5 秒');
});

/* ------------------------------------------------------------------ */
/* E2E 主用例                                                          */
/* ------------------------------------------------------------------ */

test('DLNA 转发器 E2E：客户端握手 / 服务端握手 / 请求转发', { timeout: 60000 }, async (t) => {
  const mock = await startMockUpstream();
  const userCb = await startUserCallback();
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);

  let fw = null;
  t.after(async () => {
    if (fw) await fw.stop();
    await userCb.close();
    await mock.close();
  });

  fw = await startForwarder({
    targetPort: mock.port,
    targetSsdpPort: mock.ssdpPort,
    ssdpPort: fwSsdpPort,
  });

  const upstreamOrigin = `http://${UPSTREAM_IP}:${mock.port}`;
  let proxiedDesc = '';

  await t.test('客户端与最终服务器握手：SSDP 发现与描述拉取均来自客户端网卡', async () => {
    const searches = mock.ssdpSearchFrom.filter((s) => s.address === CLIENT_NIC);
    assert.ok(searches.length > 0, '上游应收到来自客户端网卡的 M-SEARCH');
    assert.match(searches[0].text, /^M-SEARCH \* HTTP\/1\.1/);
    assert.match(searches[0].text, /MAN: "ssdp:discover"/);
    assert.match(searches[0].text, /ST: upnp:rootdevice/);

    const descReq = mock.requests.find((r) => r.method === 'GET' && r.url === '/rootDesc.xml');
    assert.ok(descReq, '上游应收到设备描述请求');
    assert.equal(descReq.remoteAddress, CLIENT_NIC, '描述请求的来源必须是客户端网卡');

    assert.match(fw.output(), /upstream=http:\/\/127\.0\.0\.1:\d+\/rootDesc\.xml/);
    assert.match(fw.output(), /上游设备：Mock DLNA Server/);
  });

  await t.test('服务端与用户握手：SSDP 应答 + 改写后的设备描述', async () => {
    const reply = await ssdpSearch(SERVER_NIC, fwSsdpPort);
    assert.equal(reply.from, SERVER_NIC, 'SSDP 应答应来自服务端网卡');

    const loc = (/^LOCATION:\s*(\S+)/im.exec(reply.text) || [])[1];
    assert.equal(loc, `${fw.origin}/device.xml`, 'LOCATION 应指向代理');
    assert.ok(!reply.text.includes(`${CLIENT_NIC}:${mock.port}`), 'SSDP 应答不得泄露上游地址');
    assertNoIp(reply.text, [UPSTREAM_IP, CLIENT_NIC], 'SSDP 应答');

    const desc = await httpRequest(loc);
    assert.equal(desc.status, 200);
    proxiedDesc = desc.text;

    assert.match(desc.text, /Mock DLNA Server/);
    assert.match(desc.text, /<UDN>uuid:mock-device-0001<\/UDN>/);
    assert.ok(desc.text.includes(`<URLBase>${fw.origin}/</URLBase>`), 'URLBase 应指向服务端');
    assert.ok(!desc.text.includes(upstreamOrigin), '设备描述不得泄露上游地址');
    assert.match(desc.text, new RegExp(`<controlURL>${escRe(fw.origin)}/u/`));
    assert.match(desc.text, new RegExp(`<eventSubURL>${escRe(fw.origin)}/u/`));
    assert.ok(desc.text.includes(`<X_DeviceIp>${SERVER_NIC}</X_DeviceIp>`), '描述里的裸上游 IP 应替换为服务端 IP');
    assertNoIp(desc.text, [UPSTREAM_IP, CLIENT_NIC], '设备描述');
    assertNoIp(JSON.stringify(desc.headers), [UPSTREAM_IP, CLIENT_NIC], '设备描述响应头');
  });

  await t.test('组播发现：用户向 239.255.255.250 发 M-SEARCH，服务端应答且源为服务端网卡', async () => {
    const reply = await ssdpMcastSearch(fwSsdpPort);
    assert.equal(reply.from, SERVER_NIC, '组播应答的源地址必须是服务端网卡');
    assert.match(reply.text, /^HTTP\/1\.1 200/);
    assert.match(reply.text, /^LOCATION:\s*http:\/\/127\.0\.0\.3:\d+\/device\.xml/im);
    assertNoIp(reply.text, [UPSTREAM_IP, CLIENT_NIC], '组播 SSDP 应答');

    // 服务端 SSDP 入口不得服务客户端网卡上的单播搜索（上游侧探测不得拿到代理信息）
    const leaked = await ssdpSearchFrom(CLIENT_NIC, UPSTREAM_IP, fwSsdpPort).catch(() => null);
    assert.equal(leaked, null, '发往客户端网卡的单播 M-SEARCH 不应被应答');
  });

  await t.test('用户请求转发：SOAP Browse、媒体 Range、反向 URI 还原', async () => {
    const services = proxiedDesc.match(/<service>[\s\S]*?<\/service>/gi) || [];
    const cdsBlock = services.find((s) => s.includes('ContentDirectory'));
    assert.ok(cdsBlock, '设备描述里应有 ContentDirectory 服务');
    const cdsControl = /<controlURL>([^<]+)<\/controlURL>/i.exec(cdsBlock)[1];

    const browse = await httpRequest(cdsControl, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset="utf-8"',
        soapaction: '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"',
        'x-probe': `http://${USER_IP}:9999/probe`,
        referer: `http://${USER_IP}:9999/ref`,
      },
      body: soapEnvelope(
        'Browse',
        'urn:schemas-upnp-org:service:ContentDirectory:1',
        '<ObjectID>0</ObjectID><BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter>'
          + '<StartingIndex>0</StartingIndex><RequestedCount>10</RequestedCount><SortCriteria></SortCriteria>',
      ),
    });
    assert.equal(browse.status, 200);
    assert.ok(!browse.text.includes(upstreamOrigin), 'SOAP 响应不得泄露上游地址');
    assertNoIp(browse.text, [UPSTREAM_IP, CLIENT_NIC], 'SOAP 响应');
    assertNoIp(JSON.stringify(browse.headers), [UPSTREAM_IP, CLIENT_NIC], 'SOAP 响应头');
    assert.ok(browse.text.includes(`<BarePeer>${SERVER_NIC}:8080</BarePeer>`), '响应中的裸上游 IP 应替换为服务端 IP');

    const upBrowse = mock.requests.filter((r) => r.method === 'POST' && r.url === '/ctl/cds').pop();
    assert.ok(upBrowse, '上游应收到 Browse 请求');
    assert.equal(upBrowse.remoteAddress, CLIENT_NIC);
    assert.match(upBrowse.body, /<ObjectID>0<\/ObjectID>/);
    assert.match(String(upBrowse.headers.soapaction), /ContentDirectory:1#Browse/);
    assert.equal(upBrowse.headers.referer, undefined, '参考头不应转发给上游');
    assert.ok(String(upBrowse.headers['x-probe']).includes(`http://${CLIENT_NIC}:9999/probe`), '自定义头里的用户 IP 应替换为客户端网卡 IP');
    assertNoIp(JSON.stringify(upBrowse.headers), [USER_IP, SERVER_NIC], '上游请求头');
    assertNoIp(upBrowse.body, [USER_IP, SERVER_NIC], '上游请求体');

    const mediaProxy = new RegExp(`${escRe(fw.origin)}/u/[A-Za-z0-9_-]+`).exec(browse.text);
    assert.ok(mediaProxy, 'DIDL 里的媒体地址应被改写到代理');
    const decoded = Buffer.from(mediaProxy[0].split('/u/')[1], 'base64url').toString('utf8');
    assert.equal(decoded, `${upstreamOrigin}/media/a.mp4`);

    const media = await httpRequest(`${mediaProxy[0]}?ip=${USER_IP}`, { headers: { range: 'bytes=2-5' } });
    assert.equal(media.status, 206, 'Range 请求应得到 206');
    assert.equal(media.text, '2345');

    const upMedia = mock.requests.filter((r) => r.url.split('?')[0] === '/media/a.mp4').pop();
    assert.ok(upMedia, '上游应收到媒体请求');
    assert.equal(upMedia.remoteAddress, CLIENT_NIC);
    assert.equal(upMedia.headers.range, 'bytes=2-5');
    assert.equal(upMedia.url, `/media/a.mp4?ip=${CLIENT_NIC}`, '查询串里的用户地址应替换为客户端网卡地址');
    assertNoIp(upMedia.url, [USER_IP, SERVER_NIC], '媒体请求 URL');

    const probeTarget = `http://${UPSTREAM_IP}:${mock.port}/probe/${USER_IP}?src=${USER_IP}`;
    const probe = await httpRequest(`${fw.origin}/u/${Buffer.from(probeTarget).toString('base64url')}`);
    assert.equal(probe.status, 200);
    const upProbe = mock.requests.filter((r) => r.url.startsWith('/probe/')).pop();
    assert.ok(upProbe, '上游应收到探测请求');
    assert.equal(upProbe.url, `/probe/${CLIENT_NIC}?src=${CLIENT_NIC}`, 'token 路径/查询里的用户地址也要直接替换');
    assertNoIp(upProbe.url, [USER_IP, SERVER_NIC], 'token 还原后的上游 URL');

    const avtBlock = services.find((s) => s.includes('AVTransport'));
    assert.ok(avtBlock, '设备描述里应有 AVTransport 服务');
    const avtControl = /<controlURL>([^<]+)<\/controlURL>/i.exec(avtBlock)[1];
    const setUri = await httpRequest(avtControl, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset="utf-8"',
        soapaction: '"urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI"',
      },
      body: soapEnvelope(
        'SetAVTransportURI',
        'urn:schemas-upnp-org:service:AVTransport:1',
        `<InstanceID>0</InstanceID><CurrentURI>${mediaProxy[0]}</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>`
          + `<Owner>http://${USER_IP}:9999/owner</Owner><BareOwner>${USER_IP}</BareOwner>`
          + '<RemoteHost>10.20.30.40:8080</RemoteHost><RemoteUrl>http://203.0.113.9:8080/remote.mp4</RemoteUrl>',
      ),
    });
    assert.equal(setUri.status, 200);

    const upAvt = mock.requests.filter((r) => r.url === '/ctl/avt').pop();
    assert.ok(upAvt, '上游应收到 AVTransport 请求');
    assert.ok(upAvt.body.includes(`${upstreamOrigin}/media/a.mp4`), '代理地址应还原为上游地址');
    assert.ok(!upAvt.body.includes(fw.origin), '上游请求不得包含代理地址');
    assert.ok(upAvt.body.includes(`http://${CLIENT_NIC}:9999/owner`), '请求体里的用户地址应替换为客户端网卡地址');
    assert.ok(upAvt.body.includes(`<BareOwner>${CLIENT_NIC}</BareOwner>`), '请求体里的裸用户 IP 应替换为客户端网卡地址');
    assert.ok(upAvt.body.includes('10.20.30.40:8080'), '其它远端 IP 不得被替换');
    assert.ok(upAvt.body.includes('http://203.0.113.9:8080/remote.mp4'), '其它远端 URL 不得被替换');
    assertNoIp(upAvt.body, [USER_IP, SERVER_NIC], 'SetAVTransportURI 上游请求体');
  });

  await t.test('事件中继：上游回调走客户端网卡，用户只看到代理 SID', async () => {
    const services = proxiedDesc.match(/<service>[\s\S]*?<\/service>/gi) || [];
    const cdsBlock = services.find((s) => s.includes('ContentDirectory'));
    const cdsEvent = /<eventSubURL>([^<]+)<\/eventSubURL>/i.exec(cdsBlock)[1];

    const b1 = await httpRequest(cdsEvent, {
      method: 'SUBSCRIBE',
      headers: { callback: `<http://${UPSTREAM_IP}:9999/x>`, nt: 'upnp:event', timeout: 'Second-300' },
    });
    assert.equal(b1.status, 412, 'CALLBACK 指向最终服务器必须被拒绝');
    const b2 = await httpRequest(cdsEvent, {
      method: 'SUBSCRIBE',
      headers: { callback: `<http://${CLIENT_NIC}:9999/x>`, nt: 'upnp:event', timeout: 'Second-300' },
    });
    assert.equal(b2.status, 412, 'CALLBACK 指向客户端网卡必须被拒绝');
    assert.equal(mock.requests.filter((r) => r.method === 'SUBSCRIBE').length, 0, '非法 CALLBACK 不得向上游发起订阅');

    const notifyWait = userCb.wait(8000);
    notifyWait.catch(() => { /* 订阅失败时避免未处理的拒绝 */ });
    const sub = await httpRequest(cdsEvent, {
      method: 'SUBSCRIBE',
      headers: {
        callback: `<http://${USER_IP}:${userCb.port}/notify>`,
        nt: 'upnp:event; x=127.0.0.4',
        timeout: 'Second-300; x=127.0.0.4',
      },
    });
    assert.equal(sub.status, 200, '订阅应成功，转发器日志：\n' + fw.output());
    const proxySid = sub.headers.sid;
    assert.ok(proxySid, '代理应返回自己的 SID');
    assert.notEqual(proxySid, 'uuid:mock-sub-1', '不应把上游 SID 直接暴露给用户');

    const upSub = mock.requests.filter((r) => r.method === 'SUBSCRIBE' && r.url === '/evt/cds').pop();
    assert.ok(upSub, '上游应收到订阅请求');
    assert.equal(upSub.remoteAddress, CLIENT_NIC);
    assert.match(String(upSub.headers.callback), new RegExp(`^<http://${escRe(CLIENT_NIC)}:\\d+/cb/`));
    assert.ok(!String(upSub.headers.callback).includes(SERVER_NIC), '上游回调地址必须使用客户端网卡');
    assert.ok(!String(upSub.headers.callback).includes(USER_IP), '上游回调地址不得出现用户地址');
    assert.equal(upSub.headers.nt, 'upnp:event', 'NT 头应先归一化再转发上游');
    assert.equal(upSub.headers.timeout, 'Second-300', 'TIMEOUT 头应只保留标准形式');
    assertNoIp(JSON.stringify(upSub.headers), [USER_IP, SERVER_NIC], '上游订阅请求头');

    const ev = await notifyWait;
    assert.equal(ev.method, 'NOTIFY');
    assert.equal(ev.headers.sid, proxySid);
    assert.equal(ev.source, SERVER_NIC, '推给用户的事件应来自服务端网卡');
    assert.ok(ev.text.includes('/u/'), '事件内容中的媒体地址应被改写到代理');
    assert.ok(!ev.text.includes(upstreamOrigin), '事件内容不得泄露上游地址');
    assert.ok(ev.text.includes(`${SERVER_NIC}:8080`), '事件里的裸上游 IP 应替换为服务端 IP');
    assertNoIp(ev.text, [UPSTREAM_IP, CLIENT_NIC], '事件通知');
    assert.ok(String(ev.headers['content-type']).includes(SERVER_NIC), '事件 content-type 里的上游 IP 应替换为服务端 IP');
    assertNoIp(JSON.stringify(ev.headers), [UPSTREAM_IP, CLIENT_NIC], '事件通知头');

    const unsub = await httpRequest(cdsEvent, { method: 'UNSUBSCRIBE', headers: { sid: proxySid } });
    assert.equal(unsub.status, 200);
  });

  await t.test('错误响应：代理报错信息也不得泄露上游/客户端网卡地址', async () => {
    const closedUrl = `${fw.origin}/u/${Buffer.from(`http://${UPSTREAM_IP}:99999/closed`).toString('base64url')}`;
    const bad = await httpRequest(closedUrl);
    assert.equal(bad.status, 502, '上游不可达时应返回 502');
    assertNoIp(bad.text, [UPSTREAM_IP, CLIENT_NIC], '代理错误响应体');
    assertNoIp(JSON.stringify(bad.headers), [UPSTREAM_IP, CLIENT_NIC], '代理错误响应头');
  });

  await t.test('包源审计：用户侧只见服务端网卡，上游侧只见客户端网卡', async () => {
    assert.ok(mock.requests.length > 0, '上游应收到过请求');
    for (const r of mock.requests) {
      assert.equal(r.remoteAddress, CLIENT_NIC, `${r.method} ${r.url} 的上游来源不是客户端网卡`);
    }
    assert.ok(mock.ssdpSearchFrom.length > 0, '上游应收到过 SSDP 搜索');
    for (const s of mock.ssdpSearchFrom) {
      assert.equal(s.address, CLIENT_NIC, '上游 SSDP 搜索来源不是客户端网卡');
    }

    for (let i = 0; i < 50 && mock.notifyResponseSources.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(mock.notifyResponseSources.length > 0, '上游应收到过回调响应');
    for (const s of mock.notifyResponseSources) {
      assert.equal(s, CLIENT_NIC, '上游收到的回调响应来源不是客户端网卡');
    }

    assert.ok(userCb.sources.length > 0, '用户侧应收到过事件');
    for (const s of userCb.sources) {
      assert.equal(s, SERVER_NIC, '用户侧收到的事件来源不是服务端网卡');
    }
  });

  await t.test('隔离性：上游请求体严格匹配不到用户/服务端地址', () => {
    assert.ok(mock.requests.length > 0, '上游应收到过请求');
    for (const r of mock.requests) {
      assert.equal(r.remoteAddress, CLIENT_NIC, `${r.method} ${r.url} 的来源地址不是客户端网卡`);
      assertNoIp(r.url, [USER_IP, SERVER_NIC], `${r.method} ${r.url} 的上游 URL`);
      assertNoIp(r.body, [USER_IP, SERVER_NIC], `${r.method} ${r.url} 的上游请求体`);
      assertNoIp(JSON.stringify(r.headers), [USER_IP, SERVER_NIC], `${r.method} ${r.url} 的上游请求头`);
    }
  });
});

test('上游晚启动与断链恢复：未就绪不提供用户服务，断链立即下线', { timeout: 90000 }, async (t) => {
  await assertNetworkPermission();
  const mockPort = await getFreeTcpPort(UPSTREAM_IP);
  const mockSsdpPort = await getFreeUdpPort(UPSTREAM_IP);
  const fwHttpPort = await getFreeTcpPort(SERVER_NIC);
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);

  let mock = null;
  const fw = spawnForwarderDeferred({
    targetPort: mockPort,
    targetSsdpPort: mockSsdpPort,
    serverPort: fwHttpPort,
    ssdpPort: fwSsdpPort,
    healthInterval: 1,
  });

  t.after(async () => {
    await fw.stop();
    if (mock) await mock.close();
  });

  // 上游尚未启动：进程应留在探测流程，用户侧端口不得被监听
  await delay(1200);
  assert.equal(fw.exitCode(), null, '上游未启动时转发器不应退出');
  assert.equal(await canConnect(SERVER_NIC, fwHttpPort), false, '未就绪时不得提供用户侧 HTTP 服务');

  // 上游启动后自动就绪
  mock = await startMockUpstream({ port: mockPort, ssdpPort: mockSsdpPort });
  const origin1 = await fw.waitReady(1);
  assert.equal(new URL(origin1).port, String(fwHttpPort), '就绪后应监听预定的服务端端口');
  const desc1 = await httpRequest(`${origin1}/device.xml`, { agent: false });
  assert.equal(desc1.status, 200, '就绪后用户应能拉到设备描述');

  // 上游断开：健康检查发现后应立即关闭用户侧服务
  await mock.close();
  mock = null;
  await fw.waitOutput(/已关闭用户侧服务/, 15000);
  assert.equal(await canConnect(SERVER_NIC, fwHttpPort), false, '断链后应立即关闭用户侧监听');
  assert.equal(fw.exitCode(), null, '断链后进程应继续探测而不是退出');

  // 上游恢复：重新发现并恢复服务
  await delay(200);
  mock = await startMockUpstream({ port: mockPort, ssdpPort: mockSsdpPort });
  const origin2 = await fw.waitReady(2);
  assert.equal(new URL(origin2).port, String(fwHttpPort), '恢复后应重新监听同一服务端端口');
  const desc2 = await httpRequest(`${origin2}/device.xml`, { agent: false });
  assert.equal(desc2.status, 200, '恢复后用户应能再次拉到设备描述');
});

test('安全回归：主机校验不可绕过，业务请求失败不触发下线', { timeout: 60000 }, async (t) => {
  const mock = await startMockUpstream();
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);
  const fw = await startForwarder({ targetPort: mock.port, targetSsdpPort: mock.ssdpPort, ssdpPort: fwSsdpPort });

  t.after(async () => {
    await fw.stop();
    await mock.close();
  });

  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');

  // 金丝雀：用于证明请求没有跑到攻击者控制的主机上
  const canary = http.createServer((req, res) => { mock.requests.push({ method: 'CANARY', url: req.url, headers: {}, body: '', remoteAddress: req.socket.remoteAddress }); res.end('canary'); });
  await new Promise((resolve) => canary.listen(0, USER_IP, resolve));
  const canaryPort = canary.address().port;
  t.after(() => new Promise((resolve) => canary.close(resolve)));

  await t.test('主机名尾点等价写法必须被拒绝', async () => {
    const evil = `${fw.origin}/u/${b64(`http://${UPSTREAM_IP}.:${mock.port}/rootDesc.xml`)}`;
    const r = await httpRequest(evil, { agent: false });
    assert.equal(r.status, 502, '127.0.0.1. 这类等价主机名不得绕过白名单');
    assert.equal(r.text, 'proxy error');
  });

  await t.test('指向攻击者主机的 token 必须被拒绝且金丝雀零命中', async () => {
    const before = mock.requests.length;
    const evil = `${fw.origin}/u/${b64(`http://${USER_IP}:${canaryPort}/steal`)}`;
    const r = await httpRequest(evil, { agent: false });
    assert.equal(r.status, 502, '非目标主机必须被拒绝');
    const canaryHits = mock.requests.slice(before).filter((x) => x.method === 'CANARY');
    assert.equal(canaryHits.length, 0, '金丝雀不得收到任何请求');
  });

  await t.test('业务请求失败不得触发服务下线', async () => {
    // 指向目标主机上一个未监听的端口：应 502，但服务端必须保持就绪
    const bad = await httpRequest(`${fw.origin}/u/${b64(`http://${UPSTREAM_IP}:1/closed`)}`, { agent: false });
    assert.equal(bad.status, 502);

    await delay(300);
    assert.equal(await canConnect(SERVER_NIC, new URL(fw.origin).port), true, '业务请求失败后服务端仍应可用');
    const desc = await httpRequest(`${fw.origin}/device.xml`, { agent: false });
    assert.equal(desc.status, 200, '服务端应保持就绪');
  });

  await t.test('非目标主机不得收到任何上游请求', async () => {
    const others = mock.requests.filter((r) => r.method !== 'CANARY');
    for (const r of others) {
      assert.equal(r.remoteAddress, CLIENT_NIC, `${r.method} ${r.url} 的上游来源不是客户端网卡`);
    }
  });
});

test('IP 白名单：仅名单内来源可访问，名单外被拒', { timeout: 60000 }, async (t) => {
  const mock = await startMockUpstream();
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);
  const fw = await startForwarder({
    targetPort: mock.port, targetSsdpPort: mock.ssdpPort, ssdpPort: fwSsdpPort,
    extraArgs: ['--allow-ips', USER_IP],
  });

  t.after(async () => {
    await fw.stop();
    await mock.close();
  });

  await t.test('名单内用户可正常访问', async () => {
    const r = await httpRequest(`${fw.origin}/device.xml`, { agent: false });
    assert.equal(r.status, 200);
    const reply = await ssdpSearch(SERVER_NIC, fwSsdpPort);
    assert.match(reply.text, /^HTTP\/1\.1 200/);
  });

  await t.test('名单外来源被拒绝（HTTP 403，SSDP 不应答）', async () => {
    // 用客户端网卡地址作为“名单外来源”
    const r = await httpRequest(`${fw.origin}/device.xml`, { localAddress: CLIENT_NIC, agent: false }).catch((e) => ({ status: 'ERR', error: e.message }));
    assert.ok(r.status === 403 || r.status === 'ERR', '名单外来源不得拿到 200');

    const leaked = await ssdpSearchFrom(CLIENT_NIC, SERVER_NIC, fwSsdpPort, 'upnp:rootdevice', 1000).catch(() => null);
    assert.equal(leaked, null, '名单外来源的 SSDP 搜索不应被应答');
  });
});

test('设备名覆盖：--device-name 完全覆盖 friendlyName', { timeout: 60000 }, async (t) => {
  const mock = await startMockUpstream();
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);
  const customName = '客厅媒体中心';
  const fw = await startForwarder({
    targetPort: mock.port, targetSsdpPort: mock.ssdpPort, ssdpPort: fwSsdpPort,
    extraArgs: ['--device-name', customName],
  });

  t.after(async () => {
    await fw.stop();
    await mock.close();
  });

  const r = await httpRequest(`${fw.origin}/device.xml`, { agent: false });
  assert.equal(r.status, 200);
  assert.match(r.text, new RegExp(`<friendlyName>${customName}</friendlyName>`), '设备名应被完全覆盖');
  assert.ok(!r.text.includes('Mock DLNA Server'), '上游原设备名不得残留');
  assert.match(r.text, /<UDN>uuid:mock-device-0001<\/UDN>/, 'UDN/UUID 不应被改动');
});

test('UUID 覆盖：--uuid 同步覆盖 SSDP 通告与设备描述 UDN', { timeout: 60000 }, async (t) => {
  const mock = await startMockUpstream();
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);
  const customUuid = 'custom-proxy-uuid-0099';
  const fw = await startForwarder({
    targetPort: mock.port, targetSsdpPort: mock.ssdpPort, ssdpPort: fwSsdpPort,
    extraArgs: ['--uuid', `uuid:${customUuid}`],
  });

  t.after(async () => {
    await fw.stop();
    await mock.close();
  });

  const ssdpReply = await ssdpSearch(SERVER_NIC, fwSsdpPort);
  assert.ok(ssdpReply.text.includes(`USN: uuid:${customUuid}::upnp:rootdevice`), 'SSDP 应答 USN 应使用覆盖 UUID');

  const r = await httpRequest(`${fw.origin}/device.xml`, { agent: false });
  assert.equal(r.status, 200);
  assert.match(r.text, new RegExp(`<UDN>uuid:${escRe(customUuid)}</UDN>`), '设备描述 <UDN> 应同步覆盖');
  assert.ok(!r.text.includes('mock-device-0001'), '上游原 UUID 不得残留');
});

test('单元测试：80 端口原点规范化与 SSDP 目标去重', () => {
  const saved = {
    configuredTargetHost: _test.state.configuredTargetHost,
    normalizedConfiguredTargetHost: _test.state.normalizedConfiguredTargetHost,
    targetHost: _test.state.targetHost,
    normalizedTargetHost: _test.state.normalizedTargetHost,
    baseOrigin: _test.state.baseOrigin,
    descUrl: _test.state.descUrl,
    serverAdvertiseIp: _test.state.serverAdvertiseIp,
    clientAdvertiseIp: _test.state.clientAdvertiseIp,
    proxyOrigin: _test.state.proxyOrigin,
    proxyOriginAlt: _test.state.proxyOriginAlt,
    proxyOriginRe: _test.state.proxyOriginRe,
    proxyTokenRe: _test.state.proxyTokenRe,
    locationUrl: _test.state.locationUrl,
    uuid: _test.state.uuid,
    deviceType: _test.state.deviceType,
    serviceTypes: _test.state.serviceTypes,
  };

  try {
    _test.setTargetHost(UPSTREAM_IP);
    _test.state.baseOrigin = `http://${UPSTREAM_IP}:1400`;
    _test.state.descUrl = `http://${UPSTREAM_IP}:1400/rootDesc.xml`;
    _test.state.serverAdvertiseIp = SERVER_NIC;
    _test.state.clientAdvertiseIp = CLIENT_NIC;
    _test.configureProxyOrigin(80);

    assert.equal(_test.state.proxyOrigin, `http://${SERVER_NIC}`);
    assert.equal(_test.state.proxyOriginAlt, `http://${SERVER_NIC}:80`);

    const upstreamMedia = `http://${UPSTREAM_IP}:1400/media/a.mp4?x=1&y=2`;
    const token = Buffer.from(upstreamMedia, 'utf8').toString('base64url');
    const soapBody = `<CurrentURI>http://${SERVER_NIC}/u/${token}</CurrentURI>`
      + `<AltURI>http://${SERVER_NIC}:80/u/${token}</AltURI>`
      + `<Base>http://${SERVER_NIC}:80/root</Base>`
      + `<Sibling>http://127.0.0.31/keep</Sibling>`
      + `<OtherPort>http://${SERVER_NIC}:8080/x</OtherPort>`;
    const out = _test.rewriteProxyText(soapBody, USER_IP);

    assert.ok(out.includes(`<CurrentURI>http://${UPSTREAM_IP}:1400/media/a.mp4?x=1&amp;y=2</CurrentURI>`), '省略 :80 时应正常还原代理 URL');
    assert.ok(out.includes(`<AltURI>http://${UPSTREAM_IP}:1400/media/a.mp4?x=1&amp;y=2</AltURI>`), '显式带 :80 时也应正常还原代理 URL');
    assert.ok(out.includes(`<Base>http://${UPSTREAM_IP}:1400/root</Base>`), 'proxyOrigin:80 应还原为 baseOrigin');
    assert.ok(out.includes('<Sibling>http://127.0.0.31/keep</Sibling>'), '前缀相似的其它 IP 不得被误替换');
    assert.ok(out.includes(`<OtherPort>http://${CLIENT_NIC}:8080/x</OtherPort>`), '非代理端口上的服务端 IP 应脱敏为客户端网卡 IP');
    assertNoIp(out, [USER_IP, SERVER_NIC], '80 端口代理请求体');

    const metaBody = `<CurrentURI>http://${SERVER_NIC}/u/${token}</CurrentURI>`
      + `<CurrentURIMetaData>&lt;DIDL-Lite&gt;&lt;item&gt;&lt;res protocolInfo=&quot;http-get:*:video/mp4:*&quot;&gt;http://${SERVER_NIC}/u/${token}&lt;/res&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;</CurrentURIMetaData>`;
    const metaOut = _test.rewriteProxyText(metaBody, USER_IP);
    assert.ok(metaOut.includes(`<CurrentURI>http://${UPSTREAM_IP}:1400/media/a.mp4?x=1&amp;y=2</CurrentURI>`), 'CurrentURI 应保持单层 XML 转义');
    assert.ok(metaOut.includes(`&lt;res protocolInfo=&quot;http-get:*:video/mp4:*&quot;&gt;http://${UPSTREAM_IP}:1400/media/a.mp4?x=1&amp;amp;y=2&lt;/res&gt;`), 'CurrentURIMetaData 内嵌 res 应保持双层 XML 转义');

    const kept = _test.rewriteUpstreamText(`http://${SERVER_NIC}:80/u/${token}`, _test.state.descUrl);
    assert.equal(kept, `http://${SERVER_NIC}:80/u/${token}`);

    const ipv6Ns = _test.rewriteUpstreamText('<root xmlns:bad="http://[::1]/ns" xmlns:ok="http://example.com/ns"/>', _test.state.descUrl);
    assert.ok(!ipv6Ns.includes('http://[::1]/ns'), 'IPv6 字面量命名空间应被拦截');
    assert.ok(ipv6Ns.includes('xmlns:ok="http://example.com/ns"'), '域名命名空间应保留');

    const parsedMeta = _test.parseDescription('<device><UDN>uuid:test-1</UDN><deviceType>\n  urn:schemas-upnp-org:device:MediaServer:1\n</deviceType><friendlyName>Test &#128512;</friendlyName><serviceList><service><serviceType>\n  urn:schemas-upnp-org:service:\nContentDirectory:1\n</serviceType></service></serviceList></device>');
    assert.equal(parsedMeta.deviceType, 'urn:schemas-upnp-org:device:MediaServer:1', '跨行 deviceType 应被 trim 避免破坏 SSDP 头');
    assert.equal(parsedMeta.friendlyName, 'Test 😀', '超出 BMP 的数字实体应通过 codePoint 正确解码');
    assert.deepEqual(parsedMeta.serviceTypes, ['urn:schemas-upnp-org:service: ContentDirectory:1'], 'serviceType 内部换行应折叠为单空格');

    const numAmpXml = `&lt;res&gt;http://${UPSTREAM_IP}:1400/play?a=1&amp;#38;b=2&lt;/res&gt;`
      + `<res>http://${UPSTREAM_IP}:1400/hex?a=1&#x26;b=2</res>`
      + `<res>http://${UPSTREAM_IP}:1400/My Movie.mp4</res>`;
    const numAmpOut = _test.rewriteUpstreamText(numAmpXml, _test.state.descUrl);
    const rewrittenTokens = Array.from(numAmpOut.matchAll(new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`, 'g')))
      .map((m) => Buffer.from(m[1], 'base64url').toString('utf8'));
    assert.equal(rewrittenTokens.length, 3);
    assert.equal(rewrittenTokens[0], `http://${UPSTREAM_IP}:1400/play?a=1&b=2`, '&amp;#38; 不应被截断残留');
    assert.equal(rewrittenTokens[1], `http://${UPSTREAM_IP}:1400/hex?a=1&b=2`, '十六进制实体 &#x26; 应正确解码进 token');
    assert.equal(rewrittenTokens[2], `http://${UPSTREAM_IP}:1400/My Movie.mp4`, '含未编码空格的 res 应整体重写为单个 token');
    assert.ok(!numAmpOut.includes('Movie.mp4') && !numAmpOut.includes('#38;') && !numAmpOut.includes('#x26;'), 'res 内不得残留未转写后缀');

    _test.state.normalizedConfiguredTargetHost = 'nas.local';
    const keptHostOut = _test.rewriteUpstreamText('<res>http://nas.local:1400/media/a.mp4</res>', _test.state.descUrl);
    assert.ok(keptHostOut.includes(`http://${SERVER_NIC}/u/`), 'SSDP 切到 IP 后原配置主机名链接仍应允许代理');
    assert.ok(!keptHostOut.includes('/blocked'), '原配置主机名不得误拦截');

    assert.deepEqual(_test.parseTarget('192.168.10.50:80'), { host: '192.168.10.50', port: 80 }, '显式 :80 端口不应丢失');
    assert.deepEqual(_test.parseTarget('http://user:1234@192.168.10.50'), { host: '192.168.10.50', port: 0 }, '凭据中的数字不应误判为端口');
    assert.deepEqual(_test.parseTarget('nas.local.:1400'), { host: 'nas.local', port: 1400 }, '主机名尾点应规范化以匹配探测白名单');
    assert.equal(_test.parseTarget('https://127.0.0.1:1400'), null, '非 http 目标协议应拒绝');

    const prevDescXml = _test.state.descXml;
    const prevConfiguredTarget = _test.state.configuredTargetHost;
    const prevNormConfigured = _test.state.normalizedConfiguredTargetHost;
    try {
      _test.state.configuredTargetHost = UPSTREAM_IP;
      _test.state.normalizedConfiguredTargetHost = UPSTREAM_IP;
      _test.setTargetHost('nas.local');
      assert.equal(
        _test.sanitizeUserText(`peer=${UPSTREAM_IP}`),
        `peer=${SERVER_NIC}`,
        'targetHost 切换为主机名后仍应脱敏原配置 IP',
      );
      _test.state.configuredTargetHost = 'nas.local';
      _test.state.normalizedConfiguredTargetHost = 'nas.local';
      _test.state.targetIp = UPSTREAM_IP;
      assert.equal(
        _test.sanitizeUserText(`peer=${UPSTREAM_IP}`),
        `peer=${SERVER_NIC}`,
        '配置与描述均为域名时也应通过 state.targetIp 脱敏上游 IP',
      );
      _test.state.configuredTargetHost = UPSTREAM_IP;
      _test.state.normalizedConfiguredTargetHost = UPSTREAM_IP;

      _test.setTargetHost(UPSTREAM_IP);
      const plainUrlInEscapedDoc = `&lt;dc:title&gt;A &lt; B&lt;/dc:title&gt;<res>http://${UPSTREAM_IP}:1400/plain.mp4</res>`;
      const plainUrlOut = _test.rewriteUpstreamText(plainUrlInEscapedDoc, _test.state.descUrl);
      const plainUrlTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(plainUrlOut);
      assert.ok(plainUrlTok);
      assert.equal(
        Buffer.from(plainUrlTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/plain.mp4`,
        '含实体文档中不含 & 的 URL 应直接改写',
      );
      const titleWithLt = '&lt;dc:title&gt;A &amp;lt; B&lt;/dc:title&gt;'
        + `&lt;res&gt;http://${UPSTREAM_IP}:1400/q?x=1&amp;amp;amp;y=2&lt;/res&gt;`;
      const titleOut = _test.rewriteUpstreamText(titleWithLt, _test.state.descUrl);
      const titleTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(titleOut);
      assert.ok(titleTok);
      assert.equal(
        Buffer.from(titleTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/q?x=1&amp;y=2`,
        '普通双层转义含 &amp;lt; 时不应误触发 3 轮过解码',
      );

      const titleWithDoubleLt = '&lt;dc:title&gt;A &amp;amp;lt; B&lt;/dc:title&gt;'
        + `&lt;res&gt;http://${UPSTREAM_IP}:1400/q?x=1&amp;amp;amp;y=2&lt;/res&gt;`;
      const doubleLtOut = _test.rewriteUpstreamText(titleWithDoubleLt, _test.state.descUrl);
      const doubleLtTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(doubleLtOut);
      assert.ok(doubleLtTok);
      assert.equal(
        Buffer.from(doubleLtTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/q?x=1&amp;y=2`,
        '其他字段含 &amp;amp;lt; 时不应全局触发 3 轮过解码',
      );

      const lastChangeXml = '&lt;Event&gt;&lt;InstanceID val=&quot;0&quot;&gt;'
        + `&lt;CurrentURIMetaData val=&quot;&amp;lt;res&amp;gt;http://${UPSTREAM_IP}:1400/lc?a=1&amp;amp;amp;b=2&amp;lt;/res&amp;gt;&quot;/&gt;`
        + '&lt;/InstanceID&gt;&lt;/Event&gt;';
      const lcOut = _test.rewriteUpstreamText(lastChangeXml, _test.state.descUrl);
      const lcTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(lcOut);
      assert.ok(lcTok);
      assert.equal(
        Buffer.from(lcTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/lc?a=1&b=2`,
        '三层转义 LastChange 内的 &amp;lt;res&amp;gt; 应局部触发 3 轮解码',
      );

      const mixedLayerXml = `&lt;dc:title&gt;A &amp;amp;lt; B&lt;/dc:title&gt;<res>http://${UPSTREAM_IP}:1400/raw?a=1&amp;amp;b=2</res>`;
      const mixedOut = _test.rewriteUpstreamText(mixedLayerXml, _test.state.descUrl);
      const mixedTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(mixedOut);
      assert.ok(mixedTok);
      assert.equal(
        Buffer.from(mixedTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/raw?a=1&amp;b=2`,
        '文档内含 &lt; 时直出 <res> 标签仍应只做 1 轮解码',
      );

      const leftAdjEntityXml = `<dc:description>用法 &lt;v2&gt;http://${UPSTREAM_IP}:1400/help?a=1&amp;amp;b=2 详见文档</dc:description>`;
      const leftAdjOut = _test.rewriteUpstreamText(leftAdjEntityXml, _test.state.descUrl);
      const leftAdjTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(leftAdjOut);
      assert.ok(leftAdjTok);
      assert.equal(
        Buffer.from(leftAdjTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/help?a=1&amp;b=2`,
        '1 层 XML 中左侧紧邻文本实体标签时不得单侧误判为 2 轮过解码',
      );

      const rightAdjEntityXml = `<dc:description>说明 http://${UPSTREAM_IP}:1400/help2?a=1&amp;amp;b=2&lt;/v2&gt;</dc:description>`;
      const rightAdjOut = _test.rewriteUpstreamText(rightAdjEntityXml, _test.state.descUrl);
      const rightAdjTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(rightAdjOut);
      assert.ok(rightAdjTok);
      assert.equal(
        Buffer.from(rightAdjTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/help2?a=1&amp;b=2`,
        '1 层 XML 中右侧紧邻文本实体标签时不得单侧误判为 2 轮过解码',
      );

      const escapedAttrXml = `&lt;Event&gt;&lt;AVTransportURI val="http://${UPSTREAM_IP}:1400/avt?x=1&amp;amp;y=2"/&gt;&lt;/Event&gt;`;
      const escapedAttrOut = _test.rewriteUpstreamText(escapedAttrXml, _test.state.descUrl);
      const escapedAttrTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(escapedAttrOut);
      assert.ok(escapedAttrTok);
      assert.equal(
        Buffer.from(escapedAttrTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/avt?x=1&y=2`,
        '2 层转义标签属性内的 URL 应按外层标签深度做 2 轮解码',
      );

      const padAttr = 'x=&amp;quot;1&amp;quot; '.repeat(90);
      const farLastChangeAttrXml = '&lt;Event&gt;&lt;CurrentURIMetaData val=&quot;'
        + `&amp;lt;res ${padAttr}importUri=&amp;quot;http://${UPSTREAM_IP}:1400/far?a=1&amp;amp;amp;b=2&amp;quot; ${padAttr}&amp;gt;v&amp;lt;/res&amp;gt;`
        + '&quot;/&gt;&lt;/Event&gt;';
      const farLcOut = _test.rewriteUpstreamText(farLastChangeAttrXml, _test.state.descUrl);
      const farLcTok = new RegExp(`http://${escRe(SERVER_NIC)}/u/([A-Za-z0-9_-]+)`).exec(farLcOut);
      assert.ok(farLcTok);
      assert.equal(
        Buffer.from(farLcTok[1], 'base64url').toString('utf8'),
        `http://${UPSTREAM_IP}:1400/far?a=1&b=2`,
        '距离标签尖括号超 1KB 的 3 层属性 URL 仍应通过 &amp;quot; 定界符完成 3 轮解码',
      );

      const thirdPartyAmpXml = '<root xmlns:ok="http://example.com/ns?a=1&amp;b=2">'
        + `<item>http://10.0.0.1/ext?a=1&amp;b=2</item>`
        + `<tls>https://${UPSTREAM_IP}:1400/tls?a=1&amp;b=2</tls>`
        + `<proxy>http://${SERVER_NIC}/u/keptTok?a=1&amp;b=2</proxy></root>`;
      const thirdPartyOut = _test.rewriteUpstreamText(thirdPartyAmpXml, _test.state.descUrl);
      assert.ok(thirdPartyOut.includes('xmlns:ok="http://example.com/ns?a=1&amp;b=2"'), '含 & 的域名命名空间 URI 应原样保留');
      assert.ok(thirdPartyOut.includes(`<item>http://${SERVER_NIC}/blocked</item>`), '含 & 的第三方 URL 应直接拦截为 /blocked');
      assert.ok(thirdPartyOut.includes(`<tls>http://${SERVER_NIC}/blocked</tls>`), '含 & 的非 http 目标协议 URL 应直接拦截为 /blocked');
      assert.ok(thirdPartyOut.includes(`<proxy>http://${SERVER_NIC}/u/keptTok?a=1&amp;b=2</proxy>`), '含 & 的代理自身 URL 应原样保留');

      _test.state.descXml = `<root><device><UDN>uuid:test</UDN><friendlyName>Test</friendlyName>`
        + `<iconList><icon><url>/icon.png</url></icon><icon><url>http://10.0.0.1/evil.png</url></icon></iconList>`
        + `</device></root>`;
      const builtDesc = _test.buildProxiedDescription();
      assert.ok(!builtDesc.includes('>/icon.png<'), '设备描述相对图标 URL 应改写为代理路径');
      assert.ok(builtDesc.includes(`http://${SERVER_NIC}/u/`), '合法图标应指向代理');
      assert.ok(builtDesc.includes('>/blocked<'), '外部图标地址应被拦截为 /blocked');
    } finally {
      _test.state.descXml = prevDescXml;
      _test.state.configuredTargetHost = prevConfiguredTarget;
      _test.state.normalizedConfiguredTargetHost = prevNormConfigured;
      _test.setTargetHost(UPSTREAM_IP);
    }

    const albumXml = '<item><upnp:albumArtURI>/art/cover.jpg</upnp:albumArtURI></item>'
      + '&lt;item&gt;&lt;upnp:albumArtURI&gt;/art/escaped.jpg&lt;/upnp:albumArtURI&gt;&lt;/item&gt;';
    const albumOut = _test.rewriteUpstreamText(albumXml, _test.state.descUrl);
    assert.ok(!albumOut.includes('/art/cover.jpg'), '相对 albumArtURI 应改写为代理地址');
    assert.ok(!albumOut.includes('/art/escaped.jpg'), '转义后的相对 albumArtURI 也应改写为代理地址');
    assert.ok(albumOut.includes(`http://${SERVER_NIC}/u/`), '改写后的 albumArtURI 应指向代理');

    _test.state.uuid = 'test-uuid';
    _test.state.deviceType = 'urn:schemas-upnp-org:device:MediaServer:1';
    _test.state.serviceTypes = [
      'urn:schemas-upnp-org:service:ContentDirectory:1',
      'urn:schemas-upnp-org:service:ContentDirectory:1',
      'ssdp:all',
    ];
    const map = _test.buildSsdpTargetMap();
    assert.equal(map.get('ssdp:all').length, 4, '重复 serviceType 与 ssdp:all 注入应被去重');
  } finally {
    _test.state.configuredTargetHost = saved.configuredTargetHost;
    _test.state.normalizedConfiguredTargetHost = saved.normalizedConfiguredTargetHost;
    _test.setTargetHost(saved.targetHost);
    _test.state.normalizedTargetHost = saved.normalizedTargetHost;
    _test.state.baseOrigin = saved.baseOrigin;
    _test.state.descUrl = saved.descUrl;
    _test.state.serverAdvertiseIp = saved.serverAdvertiseIp;
    _test.state.clientAdvertiseIp = saved.clientAdvertiseIp;
    _test.state.proxyOrigin = saved.proxyOrigin;
    _test.state.proxyOriginAlt = saved.proxyOriginAlt;
    _test.state.proxyOriginRe = saved.proxyOriginRe;
    _test.state.proxyTokenRe = saved.proxyTokenRe;
    _test.state.locationUrl = saved.locationUrl;
    _test.state.uuid = saved.uuid;
    _test.state.deviceType = saved.deviceType;
    _test.state.serviceTypes = saved.serviceTypes;
  }
});

test('单元测试：SSDP 绑定失败时立刻返回失败且不保留未绑定套接字', async () => {
  const savedNic = _test.cfg.serverNic;
  const savedPort = _test.cfg.ssdpPort;
  const savedReady = _test.state.ready;
  const savedSsdp = _test.state.ssdp;
  const savedAliveTimer = _test.state.aliveTimer;

  try {
    _test.cfg.serverNic = '192.0.2.1';
    _test.cfg.ssdpPort = 1900;
    _test.state.ready = false;
    _test.state.ssdp = null;

    assert.equal(_test.isPermissionError({ code: 'EACCES' }), true);
    assert.equal(_test.isPermissionError({ code: 'EPERM' }), true);
    assert.equal(_test.isPermissionError({ code: 'EADDRINUSE' }), false);

    await assert.rejects(
      () => _test.startSsdpServer(),
      /SSDP 监听失败/,
      'SSDP 监听绑定失败时必须立刻返回失败',
    );
    assert.equal(_test.state.ssdp, null, 'SSDP 绑定失败后 state.ssdp 不得残留未绑定套接字');
    assert.equal(_test.state.aliveTimer, null, 'SSDP 绑定失败后不得启动 ssdp:alive 定时器');

    const cleanup = _test.teardownSessionSync();
    assert.equal(cleanup.ssdpSock, null, '清理阶段不得向未绑定套接字发送 ssdp:byebye');
  } finally {
    if (_test.state.aliveTimer && _test.state.aliveTimer !== savedAliveTimer) {
      clearInterval(_test.state.aliveTimer);
    }
    _test.cfg.serverNic = savedNic;
    _test.cfg.ssdpPort = savedPort;
    _test.state.ready = savedReady;
    _test.state.ssdp = savedSsdp;
    _test.state.aliveTimer = savedAliveTimer;
  }
});

test('单元测试：ssdpDiscover 过滤非 200 / 尾点 LOCATION 且在 DNS 结束后完整计时', async (t) => {
  await assertNetworkPermission();
  const savedClientNic = _test.cfg.clientNic;
  const savedTargetSsdpPort = _test.cfg.targetSsdpPort;
  const savedTimeout = _test.cfg.discoverTimeout;

  const responder = dgram.createSocket('udp4');
  await new Promise((resolve) => responder.bind({ address: UPSTREAM_IP, port: 0 }, resolve));
  const responderPort = responder.address().port;
  t.after(() => new Promise((resolve) => {
    try { responder.close(resolve); } catch { resolve(); }
  }));

  responder.on('message', (buf, rinfo) => {
    const text = buf.toString('utf8');
    if (!/^M-SEARCH\s+\*/i.test(text)) return;
    const packets = [
      `NOTIFY * HTTP/1.1\r\nLOCATION: http://${UPSTREAM_IP}:1400/notify.xml\r\n\r\n`,
      `HTTP/1.1 200 OK\r\nLOCATION: http://${UPSTREAM_IP}.:1400/dot.xml\r\n\r\n`,
      `HTTP/1.1 200 OK\r\nLOCATION: http://${UPSTREAM_IP}:1400/valid.xml\r\n\r\n`,
    ];
    for (const pkt of packets) {
      responder.send(Buffer.from(pkt), rinfo.port, rinfo.address);
    }
  });

  try {
    _test.cfg.clientNic = CLIENT_NIC;
    _test.cfg.targetSsdpPort = responderPort;
    _test.cfg.discoverTimeout = 800;

    const loc = await _test.ssdpDiscover(UPSTREAM_IP, responderPort);
    assert.equal(loc, `http://${UPSTREAM_IP}:1400/valid.xml`, '应过滤 NOTIFY 与尾点 LOCATION，只接收合法 200 OK');
  } finally {
    _test.cfg.clientNic = savedClientNic;
    _test.cfg.targetSsdpPort = savedTargetSsdpPort;
    _test.cfg.discoverTimeout = savedTimeout;
  }
});

test('协议与安全回归：DIDL 自闭合res/命名空间/双转义参数、双向IP脱敏、413、流式嗅探与订阅上限', { timeout: 60000 }, async (t) => {
  const mock = await startMockUpstream({
    handleRequest: (req, res, body, ctx) => {
      if (req.method === 'POST' && req.url.split('?')[0] === '/ctl/cds-edge') {
        const didl = '&lt;DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
          + 'xmlns:dc="http://purl.org/dc/elements/1.1/" '
          + 'xmlns:pv="http://www.pv.com/pvns/" '
          + 'xmlns:badip="http://10.0.0.1/ns"&gt;'
          + '&lt;item id="1"&gt;&lt;dc:title&gt;Empty&lt;/dc:title&gt;&lt;res protocolInfo="http-get:*:video/mp4:*"/&gt;&lt;/item&gt;'
          + `&lt;item id="2"&gt;&lt;dc:title&gt;Valid&lt;/dc:title&gt;&lt;res protocolInfo="http-get:*:video/mp4:*"&gt;http://${UPSTREAM_IP}:${ctx.port}/media/query?api_key=abc&amp;amp;Static=true&lt;/res&gt;&lt;/item&gt;`
          + '&lt;/DIDL-Lite&gt;';
        const soap = '<?xml version="1.0" encoding="utf-8"?>'
          + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
          + `<s:Body><u:BrowseResponse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><Result>${didl}</Result><EchoPeer>${CLIENT_NIC}</EchoPeer></u:BrowseResponse></s:Body>`
          + '</s:Envelope>';
        res.writeHead(200, {
          'content-type': 'text/xml; charset="utf-8"',
          'x-client-ip': CLIENT_NIC,
          'connection': 'keep-alive, x-upstream-hop',
          'x-upstream-hop': 'should-strip',
          'set-cookie': ['a=1; Path=/', 'b=2; Expires=Wed, 09 Jun 2021 10:18:14 GMT'],
        });
        res.end(soap);
        return true;
      }
      if (req.method === 'GET' && req.url.startsWith('/media/query')) {
        res.writeHead(200, { 'content-type': 'text/plain; charset="utf-8"' });
        res.end(req.url);
        return true;
      }
      if (req.method === 'GET' && req.url === '/unknown-bin') {
        const payload = Buffer.alloc(2048, 0xAB);
        res.writeHead(200, { 'content-length': payload.length });
        res.end(payload);
        return true;
      }
      if (req.method === 'GET' && req.url === '/unknown-xml') {
        const xml = `\uFEFF  <Info><Host>${UPSTREAM_IP}</Host></Info>`;
        res.writeHead(200, { 'content-length': Buffer.byteLength(xml) });
        res.end(xml);
        return true;
      }
      if (req.method === 'GET' && req.url === '/unknown-206-bin') {
        const payload = Buffer.from([0x3C, 0xFF, 0xFE, 0x80, 0x00, 0x3E]);
        res.writeHead(206, {
          'content-range': 'bytes 10-15/100',
          'content-length': payload.length,
        });
        res.end(payload);
        return true;
      }
      if (req.method === 'GET' && req.url === '/mid-reset-xml') {
        res.writeHead(200, {
          'content-type': 'text/xml; charset="utf-8"',
          'set-cookie': 'leak=1',
          'x-upstream-leak': 'secret',
        });
        res.write('<partial>');
        setTimeout(() => res.socket && res.socket.destroy(), 20);
        return true;
      }
      if (req.method === 'GET' && req.url === '/mid-reset-unknown') {
        res.writeHead(200, {
          'content-length': '128',
          'set-cookie': 'leak=2',
        });
        res.write('  <partial>');
        setTimeout(() => res.socket && res.socket.destroy(), 20);
        return true;
      }
      if (req.method === 'GET' && req.url === '/head-reset-media') {
        res.writeHead(200, {
          'content-type': 'video/mp4',
          'content-length': '4096',
          'set-cookie': 'leak=stream',
        });
        res.flushHeaders();
        setTimeout(() => res.socket && res.socket.destroy(), 20);
        return true;
      }
      if (req.method === 'GET' && req.url === '/huge-xml') {
        res.writeHead(200, {
          'content-type': 'text/xml; charset="utf-8"',
          'set-cookie': 'leak=huge',
          'cache-control': 'max-age=3600',
        });
        res.end('<root>' + 'A'.repeat(8 * 1024 * 1024 + 64) + '</root>');
        return true;
      }
      if (req.method === 'SUBSCRIBE' && req.url === '/evt/nosid') {
        res.writeHead(200, { timeout: 'Second-300' });
        res.end();
        return true;
      }
      if (req.method === 'SUBSCRIBE' && req.url === '/evt/cap') {
        const sid = `uuid:cap-${mock.requests.length}`;
        setTimeout(() => {
          res.writeHead(200, { sid, timeout: 'Second-300' });
          res.end();
        }, 40);
        return true;
      }
      if (req.method === 'UNSUBSCRIBE' && req.url === '/evt/cap') {
        res.writeHead(200);
        res.end();
        return true;
      }
      if (req.method === 'SUBSCRIBE' && req.url === '/evt/expire') {
        if (req.headers.sid) {
          res.writeHead(412);
          res.end();
        } else {
          res.writeHead(200, { sid: 'uuid:expire-1', timeout: 'Second-300' });
          res.end();
        }
        return true;
      }
      return false;
    },
  });
  const fwSsdpPort = await getFreeUdpPort(SERVER_NIC);
  const fw = await startForwarder({ targetPort: mock.port, targetSsdpPort: mock.ssdpPort, ssdpPort: fwSsdpPort });

  t.after(async () => {
    await fw.stop();
    await mock.close();
  });

  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
  const upBase = `http://${UPSTREAM_IP}:${mock.port}`;

  await t.test('自闭合 res、SOAP/DIDL 命名空间保留、双转义查询串与双向 IP 脱敏', async () => {
    const resp = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/ctl/cds-edge`)}?bare=${SERVER_NIC}`, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml; charset="utf-8"',
        'x-forwarded-for': SERVER_NIC,
        'connection': 'keep-alive, x-client-hop',
        'x-client-hop': 'must-not-forward',
      },
      body: `<Req><From>${USER_IP}</From><Leak>${SERVER_NIC}</Leak></Req>`,
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers['x-upstream-hop'], undefined, '上游 Connection 声明的自定义逐跳头不得透传给用户');
    assert.ok(resp.text.includes('xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"'), 'SOAP 命名空间应保留');
    assert.ok(resp.text.includes('s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"'), 'encodingStyle 应保留');
    assert.ok(resp.text.includes('xmlns:dc="http://purl.org/dc/elements/1.1/"'), 'DIDL dc 命名空间应保留');
    assert.ok(resp.text.includes('xmlns:pv="http://www.pv.com/pvns/"'), '厂商命名空间应保留');
    assert.ok(!resp.text.includes('http://10.0.0.1/ns'), 'IP 字面量命名空间仍应屏蔽');
    assert.ok(resp.text.includes('&lt;res protocolInfo="http-get:*:video/mp4:*"/&gt;&lt;/item&gt;&lt;item id="2"&gt;'), '自闭合 res 不得吞并后续条目');
    assert.ok(resp.text.includes(`<EchoPeer>${SERVER_NIC}</EchoPeer>`), '上游回显客户端网卡 IP 应替换为服务端 IP');
    assert.equal(resp.headers['x-client-ip'], SERVER_NIC, '响应头回显客户端网卡 IP 应替换为服务端 IP');
    assert.deepEqual(resp.headers['set-cookie'], ['a=1; Path=/', 'b=2; Expires=Wed, 09 Jun 2021 10:18:14 GMT'], '多条 Set-Cookie 应保持数组形式');
    assertNoIp(resp.text, [UPSTREAM_IP, CLIENT_NIC], '边界用例响应体');
    assertNoIp(JSON.stringify(resp.headers), [UPSTREAM_IP, CLIENT_NIC], '边界用例响应头');

    const upReq = mock.requests.filter((r) => r.url.startsWith('/ctl/cds-edge')).pop();
    assert.ok(upReq);
    assert.equal(upReq.url, `/ctl/cds-edge?bare=${CLIENT_NIC}`);
    assert.equal(upReq.body, `<Req><From>${CLIENT_NIC}</From><Leak>${CLIENT_NIC}</Leak></Req>`);
    assert.equal(upReq.headers['x-client-hop'], undefined, '用户 Connection 声明的自定义逐跳头不得透传给上游');
    assertNoIp(upReq.url, [USER_IP, SERVER_NIC], '上游查询串不得泄露服务端 IP');
    assertNoIp(upReq.body, [USER_IP, SERVER_NIC], '上游请求体不得泄露服务端 IP');
    assertNoIp(JSON.stringify(upReq.headers), [USER_IP, SERVER_NIC], '上游请求头不得泄露服务端 IP');

    const mediaMatch = new RegExp(`${escRe(fw.origin)}/u/[A-Za-z0-9_-]+`).exec(resp.text);
    assert.ok(mediaMatch, '第二条目的媒体 URL 应保留并改写为代理地址');
    const fetched = await httpRequest(mediaMatch[0], { agent: false });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.text, '/media/query?api_key=abc&Static=true', '双转义 &amp;amp; 参数名不应残留 amp;');
  });

  await t.test('无 Content-Type 响应的二进制流透传与 XML 嗅探', async () => {
    const binRes = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/unknown-bin`)}`, { agent: false });
    assert.equal(binRes.status, 200);
    assert.equal(binRes.body.length, 2048);
    assert.ok(binRes.body.every((byte) => byte === 0xAB), '无 Content-Type 二进制流应完整透传');

    const xmlRes = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/unknown-xml`)}`, { agent: false });
    assert.equal(xmlRes.status, 200);
    assert.ok(xmlRes.text.includes(`<Host>${SERVER_NIC}</Host>`), 'BOM+空白开头的无类型 XML 仍应转写');
    assertNoIp(xmlRes.text, [UPSTREAM_IP, CLIENT_NIC], '无类型 XML 响应');

    const rangeBinRes = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/unknown-206-bin`)}`, {
      headers: { range: 'bytes=10-15' },
      agent: false,
    });
    assert.equal(rangeBinRes.status, 206);
    assert.deepEqual(
      rangeBinRes.body,
      Buffer.from([0x3C, 0xFF, 0xFE, 0x80, 0x00, 0x3E]),
      '无 Content-Type 的 206 分片即使首字节为 < 也不得被按 UTF-8 XML 改写损坏',
    );
  });

  await t.test('客户端超大 POST 返回 413 且保持服务端就绪', async () => {
    const declaredBig = await new Promise((resolve, reject) => {
      const u = new URL(`${fw.origin}/u/${b64(`${upBase}/ctl/avt`)}`);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        localAddress: USER_IP,
        headers: { 'content-length': String(5 * 1024 * 1024) },
        agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
        });
      });
      req.on('error', () => { /* server closes socket after 413 */ });
      req.flushHeaders();
      setTimeout(() => reject(new Error('等待声明超长 413 响应超时')), 5000).unref();
    });
    assert.equal(declaredBig.status, 413, '声明超长请求体应返回 413');
    assert.equal(declaredBig.text, 'payload too large');

    const chunkedBig = await new Promise((resolve, reject) => {
      const u = new URL(`${fw.origin}/u/${b64(`${upBase}/ctl/avt`)}`);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        localAddress: USER_IP,
        headers: { 'transfer-encoding': 'chunked' },
        agent: false,
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', () => { /* server closes socket after 413 */ });
      req.write(Buffer.alloc(3 * 1024 * 1024, 0x41));
      req.write(Buffer.alloc(2 * 1024 * 1024, 0x42));
      req.end();
      setTimeout(() => reject(new Error('等待 413 响应超时')), 5000).unref();
    });
    assert.equal(chunkedBig.status, 413, '分块超长请求体应返回 413');

    const desc = await httpRequest(`${fw.origin}/device.xml`, { agent: false });
    assert.equal(desc.status, 200, '413 客户端错误不得导致服务下线');
  });

  await t.test('控制点 NOTIFY 响应异常复位不会导致转发器崩溃', async (subT) => {
    const brokenCb = http.createServer((cReq, cRes) => {
      cReq.resume();
      cReq.on('end', () => {
        cRes.writeHead(200, { 'content-length': '100' });
        cRes.write('partial');
        setTimeout(() => cRes.socket && cRes.socket.destroy(), 10);
      });
    });
    subT.after(() => new Promise((resolve) => {
      if (brokenCb.closeAllConnections) brokenCb.closeAllConnections();
      brokenCb.close(() => resolve());
    }));
    await new Promise((resolve) => brokenCb.listen(0, USER_IP, resolve));
    const brokenCbPort = brokenCb.address().port;
    const evtUrl = `${fw.origin}/u/${b64(`${upBase}/evt/cds`)}`;
    const subBroken = await httpRequest(evtUrl, {
      method: 'SUBSCRIBE',
      headers: { callback: `<http://${USER_IP}:${brokenCbPort}/cb>`, nt: 'upnp:event', timeout: 'Second-60' },
      agent: false,
    });
    assert.equal(subBroken.status, 200);
    await delay(250);
    const aliveCheck = await httpRequest(`${fw.origin}/device.xml`, { agent: false });
    assert.equal(aliveCheck.status, 200, '控制点 NOTIFY 响应异常复位后转发器应保持运行');
    const unsub = await httpRequest(evtUrl, {
      method: 'UNSUBSCRIBE',
      headers: { sid: subBroken.headers.sid },
      agent: false,
    });
    assert.equal(unsub.status, 200);
  });

  await t.test('UNSUBSCRIBE 缺少 SID 返回 412 且订阅并发上限不泄漏上游订阅', async () => {
    const beforeSub = mock.requests.filter((r) => r.method === 'SUBSCRIBE').length;
    const badUnsub = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/evt/cap`)}`, {
      method: 'UNSUBSCRIBE',
      headers: { callback: `<http://${USER_IP}:9999/cb>` },
      agent: false,
    });
    assert.equal(badUnsub.status, 412, '无 SID 的 UNSUBSCRIBE 应返回 412');
    assert.equal(mock.requests.filter((r) => r.method === 'SUBSCRIBE').length, beforeSub, '无 SID 的 UNSUBSCRIBE 不得向服务端发起 SUBSCRIBE');

    const expireTarget = `${fw.origin}/u/${b64(`${upBase}/evt/expire`)}`;
    const subExpire = await httpRequest(expireTarget, {
      method: 'SUBSCRIBE',
      headers: { callback: `<http://${USER_IP}:9999/cb>`, nt: 'upnp:event', timeout: 'Second-300' },
      agent: false,
    });
    assert.equal(subExpire.status, 200);
    const renew1 = await httpRequest(expireTarget, {
      method: 'SUBSCRIBE',
      headers: { sid: subExpire.headers.sid, timeout: 'Second-300' },
      agent: false,
    });
    assert.equal(renew1.status, 412, '上游返回 412 应透传');
    const beforeRenew2 = mock.requests.filter((r) => r.url === '/evt/expire').length;
    const renew2 = await httpRequest(expireTarget, {
      method: 'SUBSCRIBE',
      headers: { sid: subExpire.headers.sid, timeout: 'Second-300' },
      agent: false,
    });
    assert.equal(renew2.status, 412);
    assert.equal(mock.requests.filter((r) => r.url === '/evt/expire').length, beforeRenew2, '上游已返回 412 后应清理本地订阅，不再转发续订');

    const noSid = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/evt/nosid`)}`, {
      method: 'SUBSCRIBE',
      headers: { callback: `<http://${USER_IP}:9999/cb>`, nt: 'upnp:event', timeout: 'Second-300' },
      agent: false,
    });
    assert.equal(noSid.status, 502, '上游返回 200 但缺 SID 时应返回 502');

    const capTarget = `${fw.origin}/u/${b64(`${upBase}/evt/cap`)}`;
    const subOpts = {
      method: 'SUBSCRIBE',
      headers: { callback: `<http://${USER_IP}:9999/cb>`, nt: 'upnp:event', timeout: 'Second-300' },
      agent: false,
    };

    const unsubBeforeAbort = mock.requests.filter((r) => r.method === 'UNSUBSCRIBE' && r.url === '/evt/cap').length;
    await new Promise((resolve) => {
      const u = new URL(capTarget);
      const abortReq = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'SUBSCRIBE',
        localAddress: USER_IP,
        headers: subOpts.headers,
        agent: false,
      });
      abortReq.on('error', () => {});
      abortReq.end();
      setTimeout(() => {
        abortReq.destroy();
        resolve();
      }, 10);
    });
    for (let i = 0; i < 30; i += 1) {
      if (mock.requests.filter((r) => r.method === 'UNSUBSCRIBE' && r.url === '/evt/cap').length > unsubBeforeAbort) {
        break;
      }
      await delay(20);
    }
    assert.ok(
      mock.requests.filter((r) => r.method === 'UNSUBSCRIBE' && r.url === '/evt/cap').length > unsubBeforeAbort,
      '客户端在 SUBSCRIBE 响应前断开时应向上游退订并避免泄漏本地配额',
    );

    for (let i = 0; i < 255; i += 15) {
      const batch = Array.from({ length: Math.min(15, 255 - i) }, () => httpRequest(capTarget, subOpts));
      const results = await Promise.all(batch);
      for (const r of results) assert.equal(r.status, 200);
    }

    const beforeRace = mock.requests.filter((r) => r.method === 'SUBSCRIBE' && r.url === '/evt/cap').length;
    const race = await Promise.all([httpRequest(capTarget, subOpts), httpRequest(capTarget, subOpts)]);
    const statuses = race.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 503], '并发到达 256 上限时应仅允许 1 个成功、其余 503');
    const afterRace = mock.requests.filter((r) => r.method === 'SUBSCRIBE' && r.url === '/evt/cap').length;
    assert.equal(afterRace - beforeRace, 1, '被 503 拒绝的并发订阅不应向上游多发 SUBSCRIBE');
  });

  await t.test('缓冲阶段上游断连与超限返回 502 且不泄漏上游响应头', async () => {
    const resetXml = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/mid-reset-xml`)}`, { agent: false });
    assert.equal(resetXml.status, 502, 'XML 缓冲阶段上游断连应返回 502 而非复位连接');
    assert.equal(resetXml.text, 'proxy error');
    assert.equal(resetXml.headers['set-cookie'], undefined, '502 错误响应不得泄漏上游 Set-Cookie');
    assert.equal(resetXml.headers['x-upstream-leak'], undefined, '502 错误响应不得泄漏上游自定义头');

    const resetUnknown = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/mid-reset-unknown`)}`, { agent: false });
    assert.equal(resetUnknown.status, 502, '未知类型嗅探阶段上游断连应返回 502');
    assert.equal(resetUnknown.text, 'proxy error');
    assert.equal(resetUnknown.headers['set-cookie'], undefined, '502 错误响应不得携带上游 Set-Cookie');

    const hugeXml = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/huge-xml`)}`, { agent: false });
    assert.equal(hugeXml.status, 502, '超过 8MB 限制应返回 502');
    assert.equal(hugeXml.text, 'proxy error');
    assert.equal(hugeXml.headers['set-cookie'], undefined, '超限 502 响应不得携带上游 Set-Cookie');
    assert.equal(hugeXml.headers['cache-control'], undefined, '超限 502 响应不得携带上游 Cache-Control');

    const headResetMedia = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/head-reset-media`)}`, { agent: false, timeout: 4000 });
    assert.equal(headResetMedia.status, 502, '流式透传发头前上游断连应返回 502 而非永久挂起');
    assert.equal(headResetMedia.text, 'proxy error');
    assert.equal(headResetMedia.headers['set-cookie'], undefined, '流式首字节前失败返回 502 不得泄漏上游 Set-Cookie');

    const postDesc = await httpRequest(`${fw.origin}/device.xml`, {
      method: 'POST',
      headers: { 'content-length': '4' },
      body: 'test',
      agent: false,
    });
    assert.equal(postDesc.status, 405, '带请求体访问 /device.xml 应返回 405');
    assert.equal(postDesc.headers.connection, 'close', '带体错误响应应关闭连接避免 keep-alive 错位');

    const bodySub = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/evt/cap`)}`, {
      method: 'SUBSCRIBE',
      headers: {
        callback: `<http://${USER_IP}:9999/cb>`,
        nt: 'upnp:event',
        'content-length': '4',
      },
      body: 'evil',
      agent: false,
    });
    assert.equal(bodySub.status, 400, '带请求体的 SUBSCRIBE 应返回 400');
    assert.equal(bodySub.headers.connection, 'close', '带请求体的 SUBSCRIBE 应关闭连接');

    const badToken = await httpRequest(`${fw.origin}/u/bad!token`, { agent: false });
    assert.equal(badToken.status, 400, '非法 base64url /u/ token 应返回 400');
    const emptyToken = await httpRequest(`${fw.origin}/u/`, { agent: false });
    assert.equal(emptyToken.status, 400, '空 /u/ token 应返回 400');

    const getWithBody = await httpRequest(`${fw.origin}/u/${b64(`${upBase}/unknown-bin`)}`, {
      method: 'GET',
      headers: { 'content-length': '4' },
      body: 'evil',
      agent: false,
    });
    assert.equal(getWithBody.status, 400, '带请求体的 GET 应返回 400');
    assert.equal(getWithBody.headers.connection, 'close', '带请求体的 GET 应关闭连接');

    const postBadHost = await httpRequest(`${fw.origin}/u/${b64('http://10.0.0.1/evil')}`, {
      method: 'POST',
      headers: { 'content-length': '4' },
      body: 'evil',
      agent: false,
    });
    assert.equal(postBadHost.status, 502, '非目标主机 POST 应拒绝并返回 502');
    assert.equal(postBadHost.headers.connection, 'close', '未读取请求的拒绝响应应关闭连接');
  });
});

test('单元测试：relay 令牌、跳转改写与 LRU 淘汰', () => {
  const saved = {
    ipPortMode: _test.cfg.ipPortMode,
    targetHost: _test.state.targetHost,
    configuredTargetHost: _test.state.configuredTargetHost,
    normalizedConfiguredTargetHost: _test.state.normalizedConfiguredTargetHost,
    serverAdvertiseIp: _test.state.serverAdvertiseIp,
    clientAdvertiseIp: _test.state.clientAdvertiseIp,
    relayTokens: new Map(_test.state.relayTokens),
    relayKeys: _test.state.relayKeys.slice(),
  };

  try {
    _test.cfg.ipPortMode = 'relay';
    _test.state.serverAdvertiseIp = SERVER_NIC;
    _test.state.clientAdvertiseIp = CLIENT_NIC;
    _test.state.relayTokens.clear();

    const xml = `<CurrentURI>http://${USER_IP}:9000/a.mp4</CurrentURI>`
      + `<Meta>&lt;res&gt;http://${USER_IP}:9000/a.mp4&lt;/res&gt;</Meta>`
      + `<BadPort>http://${USER_IP}:70000/bad</BadPort>`
      + `<Bare>http://${USER_IP}/bare</Bare>`;
    const rewritten = _test.rewriteUserMediaToRelay(xml, USER_IP);
    const matches = Array.from(rewritten.matchAll(new RegExp(`http://${escRe(CLIENT_NIC)}:8300/p/([A-Za-z0-9_-]+)`, 'g')));
    assert.equal(matches.length, 2, '同一端口两处地址应都改写为 relay URL');
    assert.equal(matches[0][1], matches[1][1], '同一次调用内的相同端口应复用同一令牌');
    assert.ok(rewritten.includes(`<BadPort>http://${USER_IP}:70000/bad</BadPort>`), '超范围端口不应被改写为 relay');
    assert.ok(rewritten.includes(`<Bare>http://${USER_IP}/bare</Bare>`), 'rewriteUserMediaToRelay 不处理裸 IP');

    const decoded = _test.decodeRelayTarget(matches[0][1]);
    assert.ok(decoded);
    assert.equal(decoded.ip, USER_IP);
    assert.equal(decoded.port, 9000);

    const token = matches[0][1];
    const baseUrl = `http://${USER_IP}:9000/dir/index.mp4`;
    assert.equal(
      _test.rewriteRelayLocation(`http://${USER_IP}:9000/next.mp4?k=1`, token, decoded, baseUrl),
      `http://${CLIENT_NIC}:8300/p/${token}/next.mp4?k=1`,
    );
    assert.equal(
      _test.rewriteRelayLocation('/cdn/next.mp4?k=2', token, decoded, baseUrl),
      `http://${CLIENT_NIC}:8300/p/${token}/cdn/next.mp4?k=2`,
      '根相对路径 Location 应解析并改写回 relay 前缀',
    );
    assert.equal(
      _test.rewriteRelayLocation('seg/part.ts', token, decoded, baseUrl),
      `http://${CLIENT_NIC}:8300/p/${token}/dir/seg/part.ts`,
      '目录相对路径 Location 应正确拼接目录并改写回 relay 前缀',
    );
    assert.equal(
      _test.rewriteRelayLocation(`https://${USER_IP}:9000/sec.mp4`, token, decoded, baseUrl),
      `https://${USER_IP}:9000/sec.mp4`,
      'https 跳转不得降级改写为 http relay',
    );
    assert.equal(
      _test.rewriteRelayLocation(`http://${USER_IP}:9001/other.mp4`, token, decoded, baseUrl),
      `http://${USER_IP}:9001/other.mp4`,
      '不同端口跳转不应被改写',
    );
    assert.equal(_test.rewriteRelayLocation('   ', token, decoded, baseUrl), '   ', '空白 Location 应保持原样');

    // 验证活跃续期（extendRelayToken）与 LRU 淘汰顺序
    assert.equal(_test.touchRelayToken(token, decoded.iat, decoded), true);
    assert.equal(_test.state.relayTokens.get(token).ip, USER_IP);
    assert.equal(_test.state.relayTokens.get(token).port, 9000);
    const now = Date.now();
    _test.state.relayTokens.set(token, { exp: now + 5000, cap: now + 60 * 60 * 1000, ip: USER_IP, port: 9000 });
    _test.extendRelayToken(token);
    assert.ok(_test.state.relayTokens.get(token).exp > now + 60 * 1000, '活跃流续期应延长过期时间');
    assert.equal(_test.state.relayTokens.get(token).ip, USER_IP, '续期应保留已缓存的目标 IP');
    assert.equal(_test.state.relayTokens.get(token).port, 9000, '续期应保留已缓存的目标端口');

    // 填充到 2048 上限：token 先于 dummy-0 插入，随后刷新 token，再插入 dummy-2048 应淘汰 dummy-0 而保留 token
    _test.state.relayTokens.clear();
    _test.state.relayTokens.set(token, { exp: now + 60000, cap: now + 3600000 });
    for (let i = 0; i < 2047; i += 1) {
      _test.state.relayTokens.set(`dummy-${i}`, { exp: now + 60000, cap: now + 3600000 });
    }
    assert.equal(_test.touchRelayToken(token, decoded.iat), true, '命中已存在令牌应将其移至 LRU 队尾');
    const tok2 = _test.encodeRelayTarget(USER_IP, 9001);
    const dec2 = _test.decodeRelayTarget(tok2);
    assert.equal(_test.touchRelayToken(tok2, dec2.iat), true);
    assert.equal(_test.state.relayTokens.has(token), true, '最近活跃的令牌不应被误淘汰');
    assert.equal(_test.state.relayTokens.has('dummy-0'), false, '最久未使用的条目应被 LRU 淘汰');

    // 已过期条目不可被 extendRelayToken 复活，且再次校验时会被清理
    _test.state.relayTokens.set(token, { exp: Date.now() - 10, cap: Date.now() + 60000 });
    _test.extendRelayToken(token);
    assert.equal(_test.state.relayTokens.has(token), false, '已过期令牌在 extendRelayToken 时应被删除而非复活');
    _test.state.relayTokens.set(token, { exp: Date.now() - 10, cap: Date.now() + 60000 });
    assert.equal(_test.touchRelayToken(token, decoded.iat), false);
    assert.equal(_test.state.relayTokens.has(token), false, '已过期令牌在 touchRelayToken 失败后应被清理');
  } finally {
    _test.cfg.ipPortMode = saved.ipPortMode;
    _test.state.serverAdvertiseIp = saved.serverAdvertiseIp;
    _test.state.clientAdvertiseIp = saved.clientAdvertiseIp;
    _test.state.relayTokens.clear();
    for (const [k, v] of saved.relayTokens.entries()) _test.state.relayTokens.set(k, v);
    _test.state.relayKeys.length = 0;
    _test.state.relayKeys.push(...saved.relayKeys);
  }
});

test('用户媒体反代（relay）：头部隔离、HEAD 断连韧性、相对跳转与防误触发健康检查', { timeout: 30000 }, async (t) => {
  await assertNetworkPermission();

  const saved = {
    ipPortMode: _test.cfg.ipPortMode,
    serverNic: _test.cfg.serverNic,
    clientNic: _test.cfg.clientNic,
    ready: _test.state.ready,
    targetHost: _test.state.targetHost,
    configuredTargetHost: _test.state.configuredTargetHost,
    normalizedConfiguredTargetHost: _test.state.normalizedConfiguredTargetHost,
    serverAdvertiseIp: _test.state.serverAdvertiseIp,
    clientAdvertiseIp: _test.state.clientAdvertiseIp,
    healthDebounceTimer: _test.state.healthDebounceTimer,
    relayTokens: new Map(_test.state.relayTokens),
    relayKeys: _test.state.relayKeys.slice(),
  };

  let abortedDelayedReq = false;
  let abortedDelayedResolve;
  const abortedDelayedPromise = new Promise((resolve) => { abortedDelayedResolve = resolve; });
  const receivedByUserMedia = [];

  const userMediaServer = http.createServer((req, res) => {
    receivedByUserMedia.push({
      method: req.method,
      url: req.url,
      remoteAddress: req.socket.remoteAddress,
      headers: req.headers,
    });
    if (req.url === '/media.mp4') {
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'content-range': 'bytes 0-3/10',
        'content-location': `http://${USER_IP}:${userMediaPort}/real/media.mp4`,
        'link': `<http://${USER_IP}:${userMediaPort}/sub.srt>; rel="subtitle"`,
        'connection': 'keep-alive, x-user-hop',
        'x-user-hop': 'strip-me',
        'x-user-leak': `${USER_IP} ${SERVER_NIC}`,
      });
      res.end('abcd');
      return;
    }
    if (req.url === '/rel-redirect') {
      res.writeHead(302, { location: '/cdn/next.mp4?v=1' });
      res.end();
      return;
    }
    if (req.url === '/https-redirect') {
      res.writeHead(302, { location: `https://${USER_IP}:${userMediaPort}/sec.mp4` });
      res.end();
      return;
    }
    if (req.url === '/head-reset') {
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '1024' });
      res.flushHeaders();
      setTimeout(() => { if (res.socket) res.socket.destroy(); }, 10);
      return;
    }
    if (req.url === '/pre-header-reset') {
      res.socket.destroy();
      return;
    }
    if (req.url === '/slow-abort') {
      req.on('close', () => {
        abortedDelayedReq = true;
        abortedDelayedResolve();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const relayServer = http.createServer((req, res) => {
    _test.handleRelayRequest(req, res).catch(() => { if (!res.destroyed) res.destroy(); });
  });

  await new Promise((resolve) => userMediaServer.listen(0, USER_IP, resolve));
  const userMediaPort = userMediaServer.address().port;
  await new Promise((resolve) => relayServer.listen(0, CLIENT_NIC, resolve));
  const relayPort = relayServer.address().port;

  t.after(async () => {
    await Promise.all([
      new Promise((resolve) => userMediaServer.close(resolve)),
      new Promise((resolve) => relayServer.close(resolve)),
    ]);
    _test.cfg.ipPortMode = saved.ipPortMode;
    _test.cfg.serverNic = saved.serverNic;
    _test.cfg.clientNic = saved.clientNic;
    _test.state.ready = saved.ready;
    _test.state.configuredTargetHost = saved.configuredTargetHost;
    _test.state.normalizedConfiguredTargetHost = saved.normalizedConfiguredTargetHost;
    _test.setTargetHost(saved.targetHost);
    _test.state.serverAdvertiseIp = saved.serverAdvertiseIp;
    _test.state.clientAdvertiseIp = saved.clientAdvertiseIp;
    if (_test.state.healthDebounceTimer && _test.state.healthDebounceTimer !== saved.healthDebounceTimer) {
      clearTimeout(_test.state.healthDebounceTimer);
    }
    _test.state.healthDebounceTimer = saved.healthDebounceTimer;
    _test.state.relayTokens.clear();
    for (const [k, v] of saved.relayTokens.entries()) _test.state.relayTokens.set(k, v);
    _test.state.relayKeys.length = 0;
    _test.state.relayKeys.push(...saved.relayKeys);
  });

  _test.cfg.ipPortMode = 'relay';
  _test.cfg.serverNic = SERVER_NIC;
  _test.cfg.clientNic = CLIENT_NIC;
  _test.state.configuredTargetHost = UPSTREAM_IP;
  _test.state.normalizedConfiguredTargetHost = UPSTREAM_IP;
  _test.setTargetHost(UPSTREAM_IP);
  _test.state.serverAdvertiseIp = SERVER_NIC;
  _test.state.clientAdvertiseIp = CLIENT_NIC;
  _test.state.ready = true;
  if (_test.state.healthDebounceTimer) {
    clearTimeout(_test.state.healthDebounceTimer);
    _test.state.healthDebounceTimer = null;
  }

  const token = _test.encodeRelayTarget(USER_IP, userMediaPort);
  const relayBase = `http://${CLIENT_NIC}:${relayPort}/p/${token}`;

  const getRes = await httpRequest(`${relayBase}/media.mp4`, {
    localAddress: UPSTREAM_IP,
    agent: false,
    headers: {
      range: 'bytes=0-3',
      referer: `http://${UPSTREAM_IP}:1400/ctl`,
      origin: `http://${UPSTREAM_IP}:1400`,
      connection: 'keep-alive, x-relay-req-hop',
      'x-relay-req-hop': 'strip-me',
      'user-agent': `Renderer (${UPSTREAM_IP}; via ${CLIENT_NIC})`,
    },
  });
  assert.equal(getRes.status, 206);
  assert.equal(getRes.text, 'abcd');
  assert.equal(getRes.headers['x-user-hop'], undefined, '用户媒体响应中 Connection 声明的自定义逐跳头不得透传');
  const seenReq = receivedByUserMedia.find((r) => r.url === '/media.mp4');
  assert.ok(seenReq);
  assert.equal(seenReq.remoteAddress, SERVER_NIC, '回源用户媒体连接必须绑定服务端网卡');
  assert.equal(seenReq.headers.referer, undefined, '不得向用户侧透传 Referer');
  assert.equal(seenReq.headers.origin, undefined, '不得向用户侧透传 Origin');
  assert.equal(seenReq.headers['x-relay-req-hop'], undefined, '反代请求中 Connection 声明的自定义逐跳头不得透传');
  assert.equal(seenReq.headers['user-agent'], `Renderer (${SERVER_NIC}; via ${SERVER_NIC})`, '请求头内上游与客户端网卡 IP 必须脱敏');
  assertNoIp(JSON.stringify(seenReq.headers), [UPSTREAM_IP, CLIENT_NIC], '回源请求头');

  // 后续 Range 请求应直接命中已缓存的令牌目标，无需再次解密（清空内存密钥验证）
  const activeRelayKeys = _test.state.relayKeys.slice();
  _test.state.relayKeys.length = 0;
  const cachedHitRes = await httpRequest(`${relayBase}/media.mp4`, {
    localAddress: UPSTREAM_IP,
    agent: false,
    headers: { range: 'bytes=0-3' },
  });
  assert.equal(cachedHitRes.status, 206, '已缓存 relay 令牌命中后不应再依赖密钥重复解密');

  // 模拟 --target 与设备描述均为域名（如 localhost -> 127.0.0.1），请求头里的 state.targetIp 应同样被脱敏
  _test.state.configuredTargetHost = 'localhost';
  _test.state.normalizedConfiguredTargetHost = 'localhost';
  _test.setTargetHost('localhost');
  const domainReqRes = await httpRequest(`${relayBase}/media.mp4`, {
    localAddress: UPSTREAM_IP,
    agent: false,
    headers: { 'user-agent': `Renderer (${UPSTREAM_IP})` },
  });
  assert.equal(domainReqRes.status, 206);
  const domainSeenReq = receivedByUserMedia[receivedByUserMedia.length - 1];
  assert.equal(domainSeenReq.headers['user-agent'], `Renderer (${SERVER_NIC})`, '域名目标模式下请求头里的 targetIp 应被脱敏');
  _test.state.configuredTargetHost = UPSTREAM_IP;
  _test.state.normalizedConfiguredTargetHost = UPSTREAM_IP;
  _test.setTargetHost(UPSTREAM_IP);
  _test.state.relayKeys.push(...activeRelayKeys);

  assert.equal(
    getRes.headers['content-location'],
    `http://${CLIENT_NIC}:8300/p/${token}/real/media.mp4`,
    'Content-Location 应改写回反代地址',
  );
  assert.ok(
    String(getRes.headers.link).includes(`${CLIENT_NIC}:8300/p/`),
    'Link 响应头里的用户媒体地址应改写为反代地址',
  );
  assertNoIp(JSON.stringify(getRes.headers), [USER_IP, SERVER_NIC], '反代返回给上游的响应头');

  const relRedir = await httpRequest(`${relayBase}/rel-redirect`, { localAddress: UPSTREAM_IP, agent: false });
  assert.equal(relRedir.status, 302);
  assert.equal(
    relRedir.headers.location,
    `http://${CLIENT_NIC}:8300/p/${token}/cdn/next.mp4?v=1`,
    '相对路径 302 跳转应保留 /p/<token> 前缀',
  );

  const httpsRedir = await httpRequest(`${relayBase}/https-redirect`, { localAddress: UPSTREAM_IP, agent: false });
  assert.equal(httpsRedir.status, 302);
  assert.equal(
    httpsRedir.headers.location,
    `https://${USER_IP}:${userMediaPort}/sec.mp4`,
    'https 跳转不得被错误改写为 http relay',
  );

  const headReset = await httpRequest(`${relayBase}/head-reset`, { method: 'HEAD', localAddress: UPSTREAM_IP, agent: false });
  assert.equal(headReset.status, 200);
  await delay(40); // 等待服务端 reset 触发，确认未抛出未捕获异常

  const preReset = await httpRequest(`${relayBase}/pre-header-reset`, { localAddress: UPSTREAM_IP, agent: false });
  assert.equal(preReset.status, 502);
  assert.equal(_test.state.healthDebounceTimer, null, '用户媒体断连不得误触发上游健康检查');

  // 上游在回源发头前主动断开连接时，应立即中止到用户媒体服务的请求而非等待 15 秒超时
  await new Promise((resolve, reject) => {
    const rawReq = http.request({
      hostname: CLIENT_NIC,
      port: relayPort,
      path: `/p/${token}/slow-abort`,
      method: 'GET',
      localAddress: UPSTREAM_IP,
      agent: false,
    });
    rawReq.on('error', () => resolve());
    rawReq.end();
    setTimeout(() => rawReq.destroy(), 50);
    setTimeout(() => reject(new Error('等待 rawReq 结束超时')), 3000);
  });
  await Promise.race([
    abortedDelayedPromise,
    delay(1500).then(() => { throw new Error('上游断开后未能及时取消回源请求'); }),
  ]);
  assert.equal(abortedDelayedReq, true);
});
