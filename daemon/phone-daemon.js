'use strict'
// 常驻手机桥守护：一次启动，之后每来一个 TCP 连接就转给 abstract socket。
const net = require('node:net')
const fs = require('node:fs')

const CFG = '/var/lib/dsh-app/phone/bridge.json'
const PORT = Number(process.env.PHONE_PORT || 18765)

net
  .createServer((client) => {
    let cfg
    try {
      // 每次连接都重读：引擎重启后 socket 名和 token 都会变
      cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'))
    } catch {
      client.destroy()
      return
    }
    const up = net.connect({ path: '\0' + cfg.abstract })
    up.on('connect', () => {
      up.write(JSON.stringify({ dshPhone: 1, token: String(cfg.token || '') }) + '\n')
      client.pipe(up)
      up.pipe(client)
    })
    const kill = () => {
      client.destroy()
      up.destroy()
    }
    up.on('error', kill)
    up.on('close', kill)
    client.on('error', kill)
    client.on('close', kill)
  })
  .listen(PORT, '127.0.0.1', () => console.error('[phone-daemon] listening 127.0.0.1:' + PORT))
