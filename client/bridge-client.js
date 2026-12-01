'use strict';
// 在手机 rootfs 的 node 里运行：连 DSH Go 手机桥，走 MCP 调 screen
const net = require('net');
const fs = require('fs');

const cfg = JSON.parse(fs.readFileSync('/var/lib/dsh-app/phone/bridge.json', 'utf8'));
const req = JSON.parse(fs.readFileSync('/tmp/dshgo-req.json', 'utf8')); // {tool,args}
const sock = net.connect({ path: '\0' + cfg.abstract });

let buf = '';
const send = (o) => sock.write(JSON.stringify(o) + '\n');

sock.on('connect', () => {
  send({ dshPhone: 1, token: String(cfg.token || '') });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-desktop', version: '1' } } });
  setTimeout(() => send({ jsonrpc: '2.0', method: 'notifications/initialized' }), 120);
  setTimeout(() => send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: req.tool, arguments: req.args || {} } }), 240);
});

sock.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === 3) {
      for (const part of (m.result?.content || [])) {
        process.stdout.write((part.type === 'text' ? part.text : '[非文本:' + part.type + ']') + '\n');
      }
      if (m.error) process.stdout.write('ERROR ' + JSON.stringify(m.error) + '\n');
      sock.end(); process.exit(0);
    }
  }
});

sock.on('error', (e) => { console.error('socket ' + (e.code || e.message)); process.exit(1); });
setTimeout(() => { console.error('timeout'); process.exit(1); }, 45000);
