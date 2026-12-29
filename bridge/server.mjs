// Локальный loopback-мост: 127.0.0.1:17321, WebSocket, токен, busy lock.
// Без внешних зависимостей: RFC 6455 поверх node:http (Node 24).
import http from 'node:http'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOST = '127.0.0.1'
const PORT = Number(process.env.BRIDGE_PORT || 17321)
const TIMEOUT_MS = Number(process.env.BRIDGE_TIMEOUT_MS || 120000)
const TOKEN_FILE = path.join(HERE, '.token')
const PID_FILE = path.join(HERE, '.pid')
const LOG_FILE = path.join(HERE, 'bridge.log')
const MAX_LOG_BYTES = 512 * 1024

function logLine(text) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      fs.copyFileSync(LOG_FILE, LOG_FILE + '.1')
      fs.truncateSync(LOG_FILE, 0)
    }
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${text}\n`)
  } catch { /* лог не должен ронять мост */ }
}
const origError = console.error.bind(console)
console.error = (...args) => {
  logLine(args.map(a => a instanceof Error ? a.stack ?? a.message : String(a)).join(' '))
  origError(...args)
}
process.on('uncaughtException', (err) => {
  logLine(`uncaughtException: ${err?.stack ?? err}`)
  origError(err)
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  logLine(`unhandledRejection: ${reason?.stack ?? reason}`)
})
process.on('warning', (warn) => {
  logLine(`warning: ${warn?.stack ?? warn}`)
})
function loadToken() {
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN
  if (fs.existsSync(TOKEN_FILE)) return fs.readFileSync(TOKEN_FILE, 'utf8').trim()
  const token = crypto.randomBytes(18).toString('hex')
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 })
  return token
}
const TOKEN = loadToken()
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const clients = { extension: null, dsh: null }
let busy = null // { id, kind, startedAt, timer }
/** Последний раз шевельнулся сокет (данные/pong): для отсечения half-open. */
const lastSeen = new WeakMap()
const HEARTBEAT_INTERVAL_MS = 20000
const HEARTBEAT_TIMEOUT_MS = 60000

function send(sock, obj) {
  if (!sock || sock.destroyed) return false
  try {
    const payload = Buffer.from(JSON.stringify(obj))
    const len = payload.length
    let header
    if (len < 126) header = Buffer.from([0x81, len])
    else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2) }
    else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2) }
    sock.write(Buffer.concat([header, payload]))
    return true
  } catch { return false }
}

/** WS-контрольный ping (opcode 0x9) — браузерный клиент отвечает pong автоматически. */
function pingSocket(sock) {
  if (!sock || sock.destroyed) return
  try { sock.write(Buffer.from([0x99, 0x00])) } catch {}
}

// Сервер сам пингует клиентов: half-open TCP сокет (клиент «заснул», MV3 SW
// засыпал) не даёт close, и dsh ждёт ответа до таймаута. Нет активности
// дольше HEARTBEAT_TIMEOUT_MS — рвём соединение, клиент переподключится.
setInterval(() => {
  const now = Date.now()
  for (const key of ['extension', 'dsh']) {
    const sock = clients[key]
    if (!sock) continue
    const seen = lastSeen.get(sock) ?? 0
    if (seen > 0 && now - seen > HEARTBEAT_TIMEOUT_MS) {
      console.log(`[bridge] ${key} heartbeat timeout — closing`)
      sock.destroy()
      continue
    }
    // JSON-уровневый ping (не WS opcode 0x9: браузерный/Node WebSocket на
    // него отвечает ненадёжно и рвёт соединение 1006). Клиент отвечает pong.
    send(sock, { type: 'ping' })
  }
}, HEARTBEAT_INTERVAL_MS).unref?.()

function status() {
  return {
    type: 'status',
    connected: { extension: !!clients.extension, dsh: !!clients.dsh },
    busy: busy !== null,
  }
}
function broadcastStatus() {
  for (const sock of [clients.extension, clients.dsh]) send(sock, status())
}

function clearBusy() {
  if (busy?.timer) clearTimeout(busy.timer)
  busy = null
  broadcastStatus()
}

function failBusy(id, reason) {
  send(clients.dsh, { type: 'reply', id, status: 'error', error: reason })
}

function startBusy(msg, kind) {
  if (busy !== null) {
    failBusy(msg.id, 'bridge busy: another request is in flight')
    return false
  }
  if (!clients.extension) {
    failBusy(msg.id, 'extension not connected')
    return false
  }
  const id = String(msg.id ?? '')
  busy = { id, kind, startedAt: Date.now(), timer: null }
  busy.timer = setTimeout(() => {
    const current = busy
    clearBusy()
    if (current && current.id === id) {
      send(clients.dsh, { type: 'reply', id, status: 'error', error: `bridge timeout after ${TIMEOUT_MS} ms` })
      send(clients.extension, { type: 'cancel', id })
    }
  }, TIMEOUT_MS)
  broadcastStatus()
  return true
}

function handleMessage(role, sock, raw) {
  let msg
  try { msg = JSON.parse(raw) } catch { return }
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'hello') {
    if (msg.role !== 'extension' && msg.role !== 'dsh') {
      send(sock, { type: 'error', error: 'unknown role' }); sock.destroy(); return
    }
    const other = clients[msg.role]
    if (other && other !== sock && !other.destroyed) {
      if (busy !== null) {
        send(sock, { type: 'error', error: 'bridge busy: cannot replace client while a request is in flight' })
        sock.destroy()
        return null
      }
      other.close(1000, 'replaced')
    }
    clients[msg.role] = sock
    console.log(`[bridge] ${msg.role} connected`)
    broadcastStatus()
    return msg.role
  }

  if (msg.type === 'status') { send(sock, status()); return }

  // Прикладной heartbeat: extension/dsh шлют ping, сервер отвечает pong.
  // Браузерный WebSocket не даёт клиенту отправлять WS-контрольные ping,
  // поэтому живость канала проверяется на уровне JSON-протокола.
  if (msg.type === 'ping') { send(sock, { type: 'pong' }); return }

  if (role === 'dsh' && (msg.type === 'read' || msg.type === 'ask')) {
    if (msg.type === 'ask' && typeof msg.text !== 'string') {
      failBusy(msg.id, 'ask requires text'); return
    }
    if (!startBusy(msg, msg.type)) return
    const target = msg.target === 'gemini' || msg.target === 'deepseek' || msg.target === 'chatgpt' || msg.target === 'google-ai'
      ? msg.target
      : /(?:^|\|\s*)TO=(gemini|deepseek|chatgpt|google-ai)/i.exec(String(msg.text ?? '').slice(0, 400))?.[1]?.toLowerCase()
    send(clients.extension, {
      type: msg.type,
      id: String(msg.id ?? ''),
      ...(msg.type === 'ask' ? { text: msg.text } : {}),
      ...(target === undefined ? {} : { target }),
    })
    return
  }

  // Диагностика: сырой snapshot() из активной вкладки (только чтение).
  if (role === 'dsh' && msg.type === 'snapshot') {
    send(clients.extension, {
      type: 'snapshot',
      id: String(msg.id ?? ''),
      ...(msg.target === 'gemini' || msg.target === 'deepseek' || msg.target === 'chatgpt' || msg.target === 'google-ai'
        ? { target: msg.target } : {}),
    })
    return
  }

  if (role === 'extension' && msg.type === 'reply') {
    const id = String(msg.id ?? '')
    if (busy && busy.id === id && (msg.status === 'done' || msg.status === 'error')) clearBusy()
    send(clients.dsh, msg)
    return
  }
}

function attachSocket(sock) {
  lastSeen.set(sock, Date.now())
  let buf = Buffer.alloc(0)
  let role = null
  sock.on('data', (chunk) => {
    lastSeen.set(sock, Date.now())
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const b0 = buf[0], b1 = buf[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4 }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10 }
      if (len > 4 * 1024 * 1024) { sock.destroy(); return }
      let mask = null
      if (masked) { if (buf.length < offset + 4) return; mask = buf.subarray(offset, offset + 4); offset += 4 }
      if (buf.length < offset + len) return
      let payload = buf.subarray(offset, offset + len)
      buf = buf.subarray(offset + len)
      if (opcode === 0x8) { sock.destroy(); return }
      if (opcode === 0x9) { // ping → pong
        const head = Buffer.from([0x8a, payload.length])
        sock.write(Buffer.concat([head, payload]))
        continue
      }
      if (opcode === 0xA) continue // pong
      if (opcode !== 0x1) continue
      if (masked) {
        const out = Buffer.allocUnsafe(len)
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3]
        payload = out
      }
      const nextRole = handleMessage(role, sock, payload.toString('utf8'))
      if (nextRole) role = nextRole
    }
  })
  sock.on('close', () => {
    for (const key of ['extension', 'dsh']) {
      if (clients[key] === sock) {
        clients[key] = null
        console.log(`[bridge] ${key} disconnected`)
        if (busy) {
          const current = busy
          clearBusy()
          if (key === 'extension') send(clients.dsh, { type: 'reply', id: current.id, status: 'error', error: 'extension disconnected' })
        }
      }
    }
    broadcastStatus()
  })
  sock.on('error', () => {})
}

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    res.end(JSON.stringify(status()))
    return
  }
  // Loopback-only выдача токена для авто-подхвата расширением (WS auth не ослабляется).
  if (req.url === '/token') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    res.end(JSON.stringify({ token: TOKEN }))
    return
  }
  res.writeHead(404); res.end('not found')
})

server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`)
  const supplied = url.searchParams.get('token')
  const expected = crypto.timingSafeEqual
    ? (() => {
        const a = Buffer.from(String(supplied ?? ''))
        const b = Buffer.from(TOKEN)
        return a.length === b.length && crypto.timingSafeEqual(a, b)
      })()
    : false
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !expected) {
    sock.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    sock.destroy()
    logLine('rejected upgrade (bad token)')
    return
  }
  const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + GUID).digest('base64')
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`)
  attachSocket(sock)
})

server.listen(PORT, HOST, () => {
  fs.writeFileSync(PID_FILE, String(process.pid) + '\n')
  logLine(`listening on ws://${HOST}:${PORT}/?token=${TOKEN}`)
  console.log(`[bridge] listening on ws://${HOST}:${PORT}/?token=${TOKEN}`)
  console.log(`[bridge] token: ${TOKEN}`)
})
server.on('error', (err) => {
  logLine(`server error: ${err?.stack ?? err}`)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { logLine(`signal ${sig}`); process.exit(0) })
}
process.on('exit', (code) => {
  logLine(`exit code=${code}`)
  try { fs.unlinkSync(PID_FILE) } catch {}
})
