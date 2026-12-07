#!/usr/bin/env node
'use strict';

const dgram = require('dgram');

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const DEFAULT_TIMEOUT_MS = 3000;

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      throw new Error(`未知参数：${argument}`);
    }
    const name = argument.slice(2);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`参数 --${name} 需要提供值`);
    }
    options[name] = value;
    index += 1;
  }
  return options;
}

function printUsage() {
  console.log([
    '用法：',
    '  node dlna-discover.js [--interface <本机IPv4>] [--timeout <毫秒>]',
    '',
    '示例：',
    '  node dlna-discover.js',
    '  node dlna-discover.js --interface 192.168.1.20',
    '  node dlna-discover.js --timeout 5000',
  ].join('\n'));
}

function parseHeaders(message) {
  const lines = message.split(/\r?\n/);
  const headers = {};
  for (const line of lines.slice(1)) {
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const name = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    headers[name] = value;
  }
  return {
    status: lines[0] ? lines[0].trim() : '',
    headers,
  };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    printUsage();
    return;
  }

  const timeoutMs = options.timeout === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeout);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    console.error('--timeout 必须是正整数');
    process.exitCode = 1;
    return;
  }

  const interfaceAddress = options.interface || '';
  const socket = dgram.createSocket('udp4');
  const responses = new Map();
  let timer;
  let finished = false;

  const finish = (exitCode = 0) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    try {
      socket.close(() => {
        if (responses.size === 0) console.log('未发现 DLNA 服务器');
        else console.log(`共发现 ${responses.size} 个 DLNA 服务器`);
        process.exitCode = exitCode;
      });
    } catch {
      process.exitCode = exitCode;
    }
  };

  socket.on('error', (error) => {
    console.error(`SSDP 客户端错误：${error.message}`);
    finish(1);
  });

  socket.on('message', (message, remote) => {
    const text = message.toString('utf8');
    if (!/^HTTP\/1\.1\s+\d+/i.test(text)) return;

    const response = parseHeaders(text);
    const headers = response.headers;
    const key = headers.location || headers.usn || `${remote.address}:${remote.port}:${headers.st || ''}`;
    if (responses.has(key)) return;
    responses.set(key, true);

    console.log(`发现 DLNA 服务器：${headers.location || `${remote.address}:${remote.port}`}`);
    console.log(`  来源：${remote.address}:${remote.port}`);
    console.log(`  ST：${headers.st || '(未提供)'}`);
    console.log(`  USN：${headers.usn || '(未提供)'}`);
    console.log(`  SERVER：${headers.server || '(未提供)'}`);
  });

  socket.bind({ address: interfaceAddress || '0.0.0.0', port: 0 }, () => {
    try {
      if (interfaceAddress) socket.setMulticastInterface(interfaceAddress);
      const query = [
        'M-SEARCH * HTTP/1.1',
        `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
        'MAN: "ssdp:discover"',
        'MX: 1',
        'ST: ssdp:all',
        '',
        '',
      ].join('\r\n');
      const data = Buffer.from(query, 'ascii');
      socket.send(data, 0, data.length, SSDP_PORT, SSDP_ADDRESS, (error) => {
        if (error) {
          console.error(`发送 SSDP 查询失败：${error.message}`);
          finish(1);
          return;
        }
        console.log(`已发送 SSDP 查询${interfaceAddress ? `（网卡 ${interfaceAddress}）` : ''}，等待 ${timeoutMs} 毫秒...`);
      });
      timer = setTimeout(() => finish(0), timeoutMs);
    } catch (error) {
      console.error(`初始化 SSDP 查询失败：${error.message}`);
      finish(1);
    }
  });
}

main();
