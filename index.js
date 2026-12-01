/**
 * dsh-plugin-dshgo-phone — 让 DSH 通过手机端 DSH Go 的无障碍手机桥操作手机。
 *
 * 通道：adb → su → su <app_uid> → proot(rootfs) → node → abstract unix socket → DSH Go 手机桥(MCP)。
 * 读屏拿到的是「文字 + 编号 + 坐标」，不是截图，所以一次看屏约 300~500 tokens。
 *
 * 依赖纪律：只 import Node 内建模块，不依赖 @deepseek-ai/* 运行时包。
 */

import { execFileSync } from 'node:child_process'
import { writeFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-plugin-dshgo-phone'
export const inject = ['tools']

const DEFAULTS = {
  serial: '',
  adb: '',
  deviceDir: '/sdcard/.dshgo',
  timeoutMs: 90000,
  autoStart: true,
  port: 18765,
}

const PKG = 'io.github.ccch1mneyyy.dsh_app'

/** 随包分发的设备侧脚本：装在手机 ${deviceDir} 下，缺失就自动推。 */
const DEVICE_FILES = [
  ['daemon/phone-daemon.js', 'phone-daemon.js'],
  ['daemon/start.sh', 'start-daemon.sh'],
  ['daemon/stop.sh', 'stop-daemon.sh'],
  ['client/bridge-client.js', 'bridge-client.js'],
  ['client/run.sh', 'run.sh'],
]

const state = {
  adb: '',
  serial: '',
  dir: DEFAULTS.deviceDir,
  timeoutMs: DEFAULTS.timeoutMs,
  autoStart: DEFAULTS.autoStart,
  port: 18765,
  lastScreen: '',
  ready: false,
}

/**
 * 常驻连接：手机上有一个 phone-daemon 长住，adb forward 把它的 127.0.0.1:port
 * 映射到本机。每次调用只是一次 TCP 往返（实测 8–14ms），不再 adb shell + proot + node。
 */
const tcp = { sock: null, buf: '', id: 0, pending: new Map(), ready: false }

// ---------------------------------------------------------------- adb plumbing

function candidatesAdb(cfg) {
  return [
    cfg.adb,
    process.env.ADB,
    'adb',
    'D:/AI Tools/platform-tools/adb.exe',
    '/usr/local/bin/adb',
    '/opt/homebrew/bin/adb',
  ].filter((x) => typeof x === 'string' && x.trim())
}

function probeAdb(cfg) {
  for (const candidate of candidatesAdb(cfg)) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore', timeout: 8000 })
      return candidate
    } catch {
      /* try next */
    }
  }
  // 不要把整块插件拖垮：工具照挂，调用时报错。
  return ''
}

function adb(args, timeoutMs = 30000) {
  if (!state.adb) {
    const found = probeAdb({ adb: '', serial: '', deviceDir: '', timeoutMs: 0, autoStart: false })
    if (!found) {
      throw new Error('找不到 adb：在插件配置 adb 里填可执行文件路径，或把 adb 放进 PATH')
    }
    state.adb = found
  }
  try {
    return execFileSync(state.adb, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    const text = `${err?.stderr ?? ''}${err?.stdout ?? ''}${err?.message ?? ''}`
    if (/device not found|no devices\/emulators found|device offline/i.test(text)) {
      throw new Error('adb 里没有可用设备：先 `adb connect <ip:port>`（或插 USB），再重试')
    }
    throw err
  }
}

let provisioned = false

/** 首次使用时把随包发布的设备侧脚本推到手机，免掉手工 adb push。 */
function provision() {
  if (provisioned) return
  ensureSerial()
  adb(['shell', `mkdir -p ${state.dir}`], 15000)
  for (const [relative, name] of DEVICE_FILES) {
    const source = fileURLToPath(new URL(relative, import.meta.url))
    adb(['push', source, `${state.dir}/${name}`], 30000)
  }
  provisioned = true
}

function onlineDevices() {
  const raw = adb(['devices'])
  return raw
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [id, status] = line.split(/\s+/)
      return { id, status }
    })
    .filter((d) => d.status === 'device')
}

function ensureSerial() {
  if (state.serial) return state.serial
  const devices = onlineDevices()
  if (devices.length === 1) {
    state.serial = devices[0].id
    return state.serial
  }
  if (!devices.length) {
    throw new Error('没有在线的 adb 设备：先 `adb connect <ip:port>`，或在插件配置里填 serial')
  }
  throw new Error(`检测到多台设备（${devices.map((d) => d.id).join(', ')}），请在插件配置里指定 serial`)
}

function remember(text) {
  const found = /屏幕\s+(s\d+)/.exec(text)
  if (found) state.lastScreen = found[1]
}

/** 桥是否在监听（引擎活着才有这个 socket）。 */
function bridgeListening() {
  try {
    const out = adb(['shell', 'su -c "grep -c dsh-app.phone /proc/net/unix"'], 15000)
    return Number(String(out).trim()) > 0
  } catch {
    return false
  }
}

/**
 * 拉起 DSH Go 让它的引擎重新建立手机桥。
 * 引擎只在 App 启动后运行，所以桥断了要先开 App。
 */
function startEngine() {
  console.log('[dshgo-phone] 手机桥未监听，尝试拉起 DSH Go')
  try {
    adb(['shell', `monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`], 20000)
  } catch {
    /* 下面统一按轮询结果判断 */
  }
  const deadline = Date.now() + 40000
  while (Date.now() < deadline) {
    sleepSync(1500)
    if (bridgeListening()) return true
  }
  return false
}

/** 常驻连接：连上就发一次 initialize，之后每次调用只是一次 TCP 往返。 */
const dbg = (...a) => {
  if (process.env.DSHGO_DEBUG) console.error('[dshgo-phone]', ...a)
}

function onTcpData(chunk) {
  tcp.buf += chunk.toString('utf8')
  let at
  while ((at = tcp.buf.indexOf('\n')) >= 0) {
    const line = tcp.buf.slice(0, at)
    tcp.buf = tcp.buf.slice(at + 1)
    if (!line.trim()) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    const settle = tcp.pending.get(msg.id)
    if (settle) {
      tcp.pending.delete(msg.id)
      settle(msg)
    }
  }
}

function rpc(method, params, timeoutMs = state.timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!tcp.sock || tcp.sock.destroyed) return reject(new Error('连接已断'))
    const id = ++tcp.id
    const timer = setTimeout(() => {
      tcp.pending.delete(id)
      reject(new Error(`${method} 超时`))
    }, timeoutMs)
    tcp.pending.set(id, (msg) => {
      clearTimeout(timer)
      resolve(msg)
    })
    tcp.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (err) => {
      if (err) {
        clearTimeout(timer)
        tcp.pending.delete(id)
        reject(err)
      }
    })
  })
}

function attachTcp(sock) {
  return new Promise((resolve, reject) => {
    sock.setTimeout(5000, () => reject(new Error('连接超时')))
    sock.once('error', reject)
    sock.once('connect', async () => {
      sock.setTimeout(0)
      sock.removeListener('error', reject)
      tcp.sock = sock
      tcp.buf = ''
      sock.on('data', onTcpData)
      sock.on('error', () => { tcp.ready = false })
      sock.on('close', () => { tcp.ready = false; tcp.sock = null })
      try {
        // 握手必须用短超时：adb forward 会在设备端口没人监听时"连上"却不回应
        await rpc(
          'initialize',
          {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'dsh-plugin-dshgo-phone', version: '1' },
          },
          1200,
        )
        tcp.ready = true
        // MCP 服务端要收到 initialized 通知后才受理 tools/call
        sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
        resolve(true)
      } catch (err) {
        sock.destroy()
        tcp.sock = null
        tcp.ready = false
        reject(err)
      }
    })
  })
}

/** 连上常驻守护；连不上就试着把守护拉起来再连一次。 */
async function ensureTcp() {
  if (tcp.ready && tcp.sock && !tcp.sock.destroyed) return true
  if (tcp.pending.size > 0) return false
  let t0 = Date.now()
  try {
    await attachTcp(net.connect(state.port, '127.0.0.1'))
    dbg('首次连接 ok', Date.now() - t0, 'ms')
    return true
  } catch (err) {
    dbg('首次连接 失败', Date.now() - t0, 'ms', err.message)
  }
  if (!state.autoStart) return false
  try {
    ensureSerial()
    provision()
    t0 = Date.now()
    adb(['forward', `tcp:${state.port}`, `tcp:${state.port}`], 20000)
    dbg('forward', Date.now() - t0, 'ms')
    t0 = Date.now()
    adb(['shell', `su -c 'sh ${state.dir}/start-daemon.sh'`], 40000)
    dbg('start-daemon', Date.now() - t0, 'ms')
    sleepSync(1200)
    t0 = Date.now()
    await attachTcp(net.connect(state.port, '127.0.0.1'))
    dbg('二次连接 ok', Date.now() - t0, 'ms')
    return true
  } catch (err) {
    dbg('启动路径 失败', err.message)
    return false
  }
}

async function tcpTool(tool, args) {
  let msg
  try {
    msg = await rpc('tools/call', { name: tool, arguments: args ?? {} }, 20000)
  } catch (err) {
    throw new Error(
      `${err.message}。手机上可能还卡着上一轮任务（通知栏「DSH 正在操作手机」）或无残疾人服务掉线：` +
        '点通知里的「停止手机操控」，或重新打开 DSH Go 的无障碍开关。',
    )
  }
  if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error))
  const parts = msg.result?.content ?? []
  return parts
    .map((p) => (p.type === 'text' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
    .trim()
}

/** 慢路径：每次 adb push + su + proot + node。守护没起来时才用。 */
function spawnBridge(tool, args) {
  ensureSerial()
  provision()
  const reqPath = join(tmpdir(), `dshgo-phone-${process.pid}.json`)
  writeFileSync(reqPath, JSON.stringify({ tool, args: args ?? {} }), 'utf8')
  try {
    adb(['push', reqPath, `${state.dir}/req.json`], 30000)
  } finally {
    try {
      rmSync(reqPath, { force: true })
    } catch {
      /* ignore */
    }
  }

  const invoke = () => {
    try {
      return adb(['shell', `su -c 'sh ${state.dir}/run.sh'`], state.timeoutMs).trim()
    } catch (err) {
      // adb shell 把远端退出码带回来，失败时 execFileSync 直接抛，这里取回真实输出
      const parts = [err?.stdout, err?.stderr].filter(Boolean).map((x) => String(x).trim())
      const text = parts.join('\n').trim()
      return text || String(err?.message || '').trim()
    }
  }

  let out = invoke()
  if (/ECONNREFUSED|ENOENT|EPIPE|socket error|No such file/i.test(out) && state.autoStart) {
    if (startEngine()) out = invoke()
  }
  return out
}

/** 调一次手机桥上的 MCP 工具，返回原始文本。 */
async function bridge(tool, args) {
  let out
  if (await ensureTcp().catch(() => false)) {
    try {
      out = await tcpTool(tool, args)
    } catch (err) {
      throw new Error(`手机桥调用失败：${err.message}`)
    }
  } else {
    out = spawnBridge(tool, args)
  }

  remember(out)
  if (!out) throw new Error('手机桥没有返回内容')
  if (/ECONNREFUSED|ENOENT|EPIPE|socket error/i.test(out)) {
    throw new Error(
      `手机桥未就绪：${out}\n` +
        `已在手机上拉起 ${PKG} 但仍连不上。请确认：DSH Go 的「设置 › 手机操控」开关是开的、` +
        `${state.dir}/run.sh 与 bridge-client.js 还在、设备有 root。`,
    )
  }
  if (/Permission denied/i.test(out)) {
    throw new Error(`手机桥拒绝访问：${out}\n需要 root（脚本里用 su 切到 App 的 uid 才能连桥）。`)
  }
  // 这三句是 App 的正常文本返回，但都不是"操作成功"，必须让调用方看见
  const blocked = BLOCKED_STATES.find(([re]) => re.test(out))
  if (blocked) throw new Error(blocked[1])
  return out
}

const BLOCKED_STATES = [
  [
    /上次手机任务中断|未能保存结束状态/,
    '手机上还挂着一个中断的手机任务：打开 DSH Go ›「手机操控」，点一次「已核对中断提示」，再继续。',
  ],
  [
    /本轮不再执行手机动作|你停止了本轮手机操作/,
    '这一轮已被停止——熄屏、锁屏、无障碍掉线或被手动停止都会这样，桥大约 25 秒后自动恢复。' +
      '先确认手机已点亮并解锁，再用 phone_screen 试探；不要连续重试。',
  ],
  [
    /手机操控被系统中断/,
    '手机操控被系统中断（熄屏或无障碍断开）：点亮屏幕、确认 DSH Go 的无障碍服务在线，等恢复后再试。',
  ],
  [
    /手机锁着屏|手机已锁屏|已锁屏|DSH 不在锁屏状态|屏幕已关闭|只在亮屏、解锁时操作/,
    '手机处于锁屏或熄屏状态：请点亮并解锁手机，再继续。',
  ],
]

/** 界面在两次调用之间刷新会让屏幕号过期；App 会附带一张新屏幕，用它重试一次。 */
async function callTool(tool, args) {
  const out = await bridge(tool, args)
  // 两种拒绝：界面变过（附新屏幕）/ 编号根本不属本任务（不附新屏幕，用缓存的那张）
  const stale = /已经过期|按下面的新屏幕重新选/.test(out)
  const foreign = /不属于本任务的当前观察|请本任务重新 screen/.test(out)
  if ((stale || foreign) && state.lastScreen && args.screen !== state.lastScreen) {
    return bridge(tool, { ...args, screen: state.lastScreen })
  }
  return out
}

async function screenId(explicit) {
  if (explicit) return explicit
  if (state.lastScreen) return state.lastScreen
  await bridge('screen', { detail: false })
  if (!state.lastScreen) throw new Error('拿不到屏幕号，先调用 phone_screen')
  return state.lastScreen
}

/**
 * 应用名先自己解析成包名：App 的 open 工具是模糊匹配，「微信」会同时命中
 * 企业微信(com.tencent.wework) 和微信(com.tencent.mm)，直接把名字丢过去可能开错。
 */
async function resolveApp(name) {
  if (/^[A-Za-z][\w]*(\.[\w]+)+$/.test(name)) return name // 已经是包名
  let out
  try {
    out = await bridge('apps', { query: name })
  } catch {
    return name
  }
  const rows = []
  for (const line of out.split('\n')) {
    const at = line.lastIndexOf(' · ')
    if (at < 0 || line.trimEnd().endsWith('：')) continue
    rows.push({ label: line.slice(0, at).trim(), pkg: line.slice(at + 3).trim() })
  }
  const exact = rows.filter((r) => r.label === name)
  if (exact.length === 1) return exact[0].pkg
  if (rows.length === 1) return rows[0].pkg
  if (rows.length > 1) {
    throw new Error(
      `「${name}」匹配到 ${rows.length} 个应用：${rows.map((r) => `${r.label}(${r.pkg})`).join('、')}。请直接传包名。`,
    )
  }
  return name
}

function shellTap(x, y, long) {
  const ms = long ? 800 : 60
  adb(['shell', 'input', 'swipe', String(x), String(y), String(x), String(y), String(ms)], 20000)
}

/** 同步等待，给通知栏展开/收起留时间。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// ---------------------------------------------------------------- tool shape

const OK_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['text'],
    properties: { text: { type: 'string' } },
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

function tool(name, description, properties, required, run) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required,
      properties,
    },
    output: OK_OUTPUT,
    async execute(args) {
      return { text: await run(args ?? {}) }
    },
  }
}

const P_SCREEN = {
  type: 'string',
  description: '屏幕号（如 s21）。省略时用最近一次读屏得到的屏幕号。',
}

// ---------------------------------------------------------------- tools

function buildTools() {
  return [
    tool(
      'phone_screen',
      '读手机当前屏幕：每行一个元素，带编号、类型、文字和坐标。用于看界面、找可点的元素，不产生截图。',
      {
        detail: {
          type: 'boolean',
          description: '给每个元素附带坐标（@x,y）。默认 true，只关心文字时可以设 false 省 token。',
        },
      },
      [],
      (args) => bridge('screen', { detail: args.detail !== false }),
    ),

    tool(
      'phone_tap',
      '点手机上的元素或坐标，返回点击后的新屏幕。优先用元素编号，编号来自最近一次 phone_screen。',
      {
        id: { type: 'integer', description: '元素编号。与 x、y 二选一。' },
        x: { type: 'integer', description: '直接点击的横坐标。与 id 二选一。' },
        y: { type: 'integer', description: '直接点击的纵坐标。与 id 二选一。' },
        long: { type: 'boolean', description: '长按。默认 false。' },
        screen: P_SCREEN,
      },
      [],
      async (args) => {
        const hasId = Number.isInteger(args.id)
        const hasPoint = Number.isInteger(args.x) && Number.isInteger(args.y)
        if (!hasId && !hasPoint) throw new Error('参数错误：给 id，或者同时给 x 和 y')
        if (hasPoint && !hasId) {
          shellTap(args.x, args.y, args.long === true)
          return bridge('screen', { detail: true })
        }
        const payload = { screen: await screenId(args.screen), id: args.id }
        if (args.long === true) payload.long = true
        return callTool('tap', payload)
      },
    ),

    tool(
      'phone_type',
      '在某一行输入框里写文字，返回回读和新屏幕。id 取自 phone_screen 里可输入的那一项。',
      {
        id: { type: 'integer', description: '输入框的元素编号。' },
        text: { type: 'string', description: '要写入的文字，会替换原有内容。' },
        submit: { type: 'boolean', description: '写完后按回车或发送。默认 false。' },
        screen: P_SCREEN,
      },
      ['id', 'text'],
      async (args) => {
        if (!Number.isInteger(args.id)) throw new Error('参数错误：id 必须是整数')
        if (typeof args.text !== 'string') throw new Error('参数错误：text 必须是字符串')
        const payload = { screen: await screenId(args.screen), id: args.id, text: args.text }
        if (args.submit === true) payload.submit = true
        const out = callTool('type', payload)
        if (args.submit !== true) return out

        // 回车未必等于发送（微信就是另起一行）。输入框还留着原文时，改点界面上的发送按钮。
        try {
          const view = await bridge('screen', { detail: false })
          const head = args.text.replace(/\s+/g, ' ').slice(0, 8)
          if (!head || !view.includes(head)) return out
          const screenNow = /屏幕\s+(s\d+)/.exec(view)?.[1]
          // 元素行形如「[20] 按钮 发送」；输入框里的正文也可能含“发送”，所以要吃住类型词
          const sendId = /\[(\d+)\]\s+\S+\s+发送(?=\s|@|$)/.exec(view)?.[1]
          if (!screenNow || !sendId) return out
          await bridge('tap', { screen: screenNow, id: Number(sendId) })
          return `${out}\n（回车没发出去，已改点「发送」按钮）`
        } catch {
          return out
        }
      },
    ),

    tool(
      'phone_key',
      '按系统键并返回新屏幕。',
      {
        key: {
          type: 'string',
          enum: ['back', 'home', 'recents', 'notifications'],
          description: '要按的系统键。',
        },
      },
      ['key'],
      (args) => {
        const allowed = ['back', 'home', 'recents', 'notifications']
        if (!allowed.includes(args.key)) throw new Error(`参数错误：key 只能是 ${allowed.join(' / ')}`)
        return bridge('key', { key: args.key })
      },
    ),

    tool(
      'phone_scroll',
      '滚动列表或页面，返回新屏幕。',
      {
        direction: { type: 'string', enum: ['up', 'down'], description: '滚动方向。' },
        id: { type: 'integer', description: '要滚动的列表编号。省略时滚主列表。' },
        screen: P_SCREEN,
      },
      ['direction'],
      async (args) => {
        if (!['up', 'down'].includes(args.direction)) throw new Error('参数错误：direction 只能是 up 或 down')
        const payload = { screen: await screenId(args.screen), direction: args.direction }
        if (Number.isInteger(args.id)) payload.id = args.id
        return callTool('scroll', payload)
      },
    ),

    tool(
      'phone_open',
      '打开手机上的应用或链接，返回新屏幕。',
      {
        app: { type: 'string', description: '应用名称或包名，与 url 二选一。' },
        url: { type: 'string', description: '要打开的链接，与 app 二选一。' },
        background: { type: 'boolean', description: '在后台屏打开，需要手机开通「不打扰」模式。默认 false。' },
      },
      [],
      async (args) => {
        if (!args.app && !args.url) throw new Error('参数错误：app 和 url 至少给一个')
        const payload = {}
        if (args.app) payload.app = await resolveApp(args.app)
        if (args.url) payload.url = args.url
        if (args.background === true) payload.background = true
        return bridge('open', payload)
      },
    ),

    tool(
      'phone_apps',
      '列出手机上能打开的应用（名称 · 包名），用于给 phone_open 找准确名称。',
      {
        query: { type: 'string', description: '按名称或包名过滤，省略时列出全部。' },
      },
      [],
      (args) => bridge('apps', args.query ? { query: args.query } : {}),
    ),

    tool(
      'phone_shutdown',
      '彻底收尾：停掉手机上的常驻守护、撤掉 adb 转发。remove 为 true 时连手机侧脚本一起删，手机上就不留东西了。',
      {
        remove: {
          type: 'boolean',
          description: '同时删除手机 deviceDir 下的脚本。默认 false，下次使用会自动重新部署。',
        },
      },
      [],
      (args) => {
        ensureSerial()
        const root = `/data/data/${PKG}/files/runtime/rootfs`
        try {
          adb(['shell', `su -c 'sh ${state.dir}/stop-daemon.sh'`], 20000)
        } catch {
          /* 脚本没部署过就退回到 pid 文件直杀 */
          try {
            adb(['shell', `su -c 'kill -9 $(cat ${root}/tmp/phone-daemon.pid 2>/dev/null) 2>/dev/null'`], 15000)
          } catch {
            /* 没在跑 */
          }
        }
        if (tcp.sock) tcp.sock.destroy()
        tcp.sock = null
        tcp.ready = false
        try {
          adb(['forward', '--remove', `tcp:${state.port}`], 15000)
        } catch {
          /* 本来就没有转发 */
        }
        if (args.remove === true) {
          adb(['shell', `rm -rf ${state.dir}`], 15000)
          adb(['shell', `su -c 'rm -f ${root}/tmp/phone-daemon.js'`], 15000)
          provisioned = false
          return '已停止守护、撤掉转发，并删除手机侧脚本。'
        }
        return '已停止守护并撤掉转发（脚本保留，下次用会自动拉起）。'
      },
    ),

    tool(
      'phone_stop',
      '收尾：结束手机上「DSH 正在操作手机」的悬浮条和常驻通知。一批手机操作做完就调一次。',
      {},
      [],
      async () => {
        const overlayCount = () => {
          // grep -c 在计数为 0 时退出码是 1，不能当失败处理
          try {
            return Number(String(adb(['shell', "dumpsys window windows | grep -c 'DSH 手机操控'"], 15000)).trim() || 0) || 0
          } catch (err) {
            return Number(String(err?.stdout || '').trim() || 0) || 0
          }
        }

        if (overlayCount() === 0) return '当前没有手机操作在跑。'

        // 通知栏只在亮屏解锁时可用，先把屏点亮
        try {
          adb(['shell', 'input keyevent KEYCODE_WAKEUP'], 10000)
          adb(['shell', 'wm dismiss-keyguard'], 10000)
        } catch {
          /* 继续尝试 */
        }

        for (let attempt = 1; attempt <= 2; attempt++) {
          adb(['shell', 'cmd statusbar expand-notifications'], 15000)
          sleepSync(900)

          let tapped = false
          try {
            const view = await bridge('screen', { detail: true })
            const hit = /停止手机操控\s*@(-?\d+),(-?\d+)/.exec(view)
            if (hit) {
              shellTap(Number(hit[1]), Number(hit[2]), false)
              tapped = true
            }
          } catch {
            /* 读屏失败就靠重试 */
          }

          for (let i = 0; i < 5; i++) {
            sleepSync(700)
            if (overlayCount() === 0) break
          }
          adb(['shell', 'cmd statusbar collapse'], 15000)

          if (overlayCount() === 0) return '已结束本轮手机操作。'
          if (!tapped) {
            sleepSync(600)
            continue
          }
        }

        throw new Error(
          '没能在通知栏里结束手机操作。已试 2 轮仍看到悬浮条。\n' +
            '可以改用熄屏：`adb shell input keyevent 223`，任务会结束，但这一轮桥会被标记为中断，' +
            '之后要等手机引擎开新回合才恢复。',
        )
      },
    ),
  ]
}

// ---------------------------------------------------------------- plugin

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  state.dir = String(cfg.deviceDir || DEFAULTS.deviceDir).replace(/\/+$/, '')
  state.timeoutMs = Number(cfg.timeoutMs) > 0 ? Number(cfg.timeoutMs) : DEFAULTS.timeoutMs
  state.autoStart = cfg.autoStart !== false
  state.port = Number(cfg.port) > 0 ? Number(cfg.port) : DEFAULTS.port
  state.serial = typeof cfg.serial === 'string' ? cfg.serial.trim() : ''
  state.adb = probeAdb(cfg)

  if (!state.serial) {
    try {
      ensureSerial()
      console.log(`[dshgo-phone] 使用设备 ${state.serial}`)
    } catch (err) {
      console.warn(`[dshgo-phone] ${err.message}`)
    }
  }

  if (typeof ctx?.tools?.register !== 'function') {
    console.warn('[dshgo-phone] ctx.tools.register 不可用，工具未注册')
    return
  }

  const disposers = buildTools().map((definition) => ctx.tools.register(definition))
  console.log(`[dshgo-phone] 已注册 ${disposers.length} 个 phone_* 工具（adb=${state.adb}）`)

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
}
