// Общий клиент локального моста (127.0.0.1) для CLI и MCP-адаптера.
// При отсутствии моста поднимает bridge/server.mjs сам (detached, без шедулера).
import fs from 'node:fs'
import http from 'node:http'
import crypto from 'node:crypto'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..')
const TOKEN_FILE = path.join(ROOT, 'bridge', '.token')
const PID_FILE = path.join(ROOT, 'bridge', '.pid')
const START_LOCK = path.join(ROOT, 'bridge', '.start.lock')
const SERVER = path.join(ROOT, 'bridge', 'server.mjs')

export function bridgeConfig() {
  const port = Number(process.env.BRIDGE_PORT || 17321)
  const timeoutMs = Number(process.env.BRIDGE_WAIT_MS || 115000)
  const startTimeoutMs = Number(process.env.BRIDGE_START_TIMEOUT_MS || 8000)
  const markerWaitMs = Number(process.env.BRIDGE_MARKER_WAIT_MS || 20000)
  const mode = process.env.BRIDGE_MODE || 'debug'
  const scope = process.env.BRIDGE_SCOPE || 'harness-bridge only; NO sravni-ai-dsh-plugin, catalog, compaction'
  let token = process.env.BRIDGE_TOKEN || ''
  if (!token && fs.existsSync(TOKEN_FILE)) token = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
  if (!token) {
    token = crypto.randomBytes(18).toString('hex')
    fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 })
  }
  return { token, port, timeoutMs, startTimeoutMs, markerWaitMs, mode, scope }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e?.code === 'EPERM' }
}

function readPid(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch { return null }
}

function health(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 400 }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve(null); return }
        try { resolve(JSON.parse(body)) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
  })
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

let starting = null // один in-flight на процесс: две гонки не плодят сервер

/** Поднять мост, если он не отвечает, и дождаться готовности порта. */
export function ensureBridge() {
  if (starting) return starting
  starting = startOnce().finally(() => { starting = null })
  return starting
}

async function startOnce() {
  const cfg = bridgeConfig()
  // Уже работает (в том числе запущенный другим процессом) — ничего не делаем.
  const ready = await health(cfg.port)
  if (ready) return ready

  // Если живой процесс моста есть, но /health не отвечает — не плодить второй.
  const pid = readPid(PID_FILE)
  if (pid !== null && alive(pid)) {
    throw new Error(`bridge PID ${pid} жив, но 127.0.0.1:${cfg.port} не отвечает`)
  }

  let holder = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(START_LOCK, 'wx')
      fs.writeFileSync(fd, String(process.pid) + '\n')
      fs.closeSync(fd)
      holder = process.pid
      break
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      const lockPid = readPid(START_LOCK)
      if (lockPid !== null && alive(lockPid)) {
        // Другой адаптер уже поднимает мост — ждём его.
        const ok = await waitHealth(cfg.port, cfg.startTimeoutMs)
        if (ok) return ok
        throw new Error(`другой процесс (PID ${lockPid}) поднимает мост, но порт не готов`)
      }
      try { fs.unlinkSync(START_LOCK) } catch {}
    }
  }
  if (holder === null) throw new Error('не удалось захватить блокировку запуска моста')

  try {
    const child = spawn(process.execPath, [SERVER], {
      cwd: ROOT,
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, BRIDGE_TOKEN: cfg.token, BRIDGE_PORT: String(cfg.port) },
    })
    child.unref()
    const ok = await waitHealth(cfg.port, cfg.startTimeoutMs)
    if (!ok) throw new Error(`мост не поднялся за ${cfg.startTimeoutMs} мс на 127.0.0.1:${cfg.port}`)
    return ok
  } finally {
    try { if (readPid(START_LOCK) === process.pid) fs.unlinkSync(START_LOCK) } catch {}
  }
}

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await health(port)
    if (ok) return ok
    await sleep(150)
  }
  return null
}

/** Один вызов к мосту: status | read | ask. Возвращает сообщение reply/status. */
export async function bridgeCall(command, { id, text, target, onStreaming } = {}) {
  await ensureBridge()
  const { token, port, timeoutMs } = bridgeConfig()
  const requestId = id ?? `${command}-${Date.now().toString(36)}`
  const resolvedTarget = target === 'gemini' || target === 'deepseek' || target === 'chatgpt' || target === 'google-ai'
    ? target
    : /(?:^|\|\s*)TO=(gemini|deepseek|chatgpt|google-ai)/i.exec(String(text ?? '').slice(0, 400))?.[1]?.toLowerCase()
  return new Promise((resolve, reject) => {
    let settled = false
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`)
    const timer = setTimeout(() => finish(new Error(`таймаут ожидания ответа (${timeoutMs} мс)`)), timeoutMs)
    function finish(err, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch {}
      if (err) reject(err); else resolve(value)
    }
    ws.onerror = () => { if (!settled) finish(new Error(`не удалось подключиться к мосту 127.0.0.1:${port}`)) }
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', role: 'dsh' }))
      ws.send(JSON.stringify(command === 'status'
        ? { type: 'status' }
        : command === 'read'
          ? { type: 'read', id: requestId, ...resolvedTarget === undefined ? {} : { target: resolvedTarget } }
          : { type: 'ask', id: requestId, text: String(text ?? ''), ...resolvedTarget === undefined ? {} : { target: resolvedTarget } }))
    }
    ws.onmessage = (ev) => {
      let msg
      try { msg = JSON.parse(ev.data) } catch { return }
      if (msg.type === 'error') { finish(new Error(msg.error)); return }
      if (msg.type === 'status' && command === 'status') { finish(null, msg); return }
      if (msg.type !== 'reply' || msg.id !== requestId) return
      if (msg.status === 'streaming') {
        if (onStreaming) onStreaming(msg)
        return
      }
      finish(null, msg)
    }
  })
}

/** Быстрый reqId: r- + 6 байт случайности (12 hex-символов). */
export function makeReqId() {
  return 'r-' + crypto.randomBytes(6).toString('hex')
}

export function formatDshMessage(text, reqId, {
  agent = 'DeepSeek Harness',
  dshVer = '0.4.0-rc.1',
  model = 'deepseek/deepseek-v4.1-flash-1214@RouterAI',
  mode = 'debug',
} = {}) {
  // Минимальный естественный конверт: кто мы (Harness+версия), модель, id
  // запроса, затем тело и просьба закончить ответ строкой `answer:<id>`.
  const ver = typeof dshVer === 'string' && /^[0-9][0-9A-Za-z.+-]*$/.test(dshVer) ? ` ${dshVer}` : ''
  const lang = mode === 'debug' ? '' : ' Ответь по-русски.'
  const body = String(text ?? '').trim()
  return `[DSH] ${agent}${ver} · модель ${model} · запрос ${reqId}\n\n${body}\n\n${lang ? lang.trim() + ' ' : ''}В конце ответа отдельной последней строкой напиши: answer:${reqId}`
}

function hasEndMarker(text, reqId) {
  // Маркер приходит в конце ответа; в UI-рендере он может склеиться с текстом
  // без переноса — ищем подстроку `answer:<id>` в хвосте, а не точную строку.
  const raw = String(text ?? '').trim()
  const marker = `answer:${reqId}`
  if (raw === marker || raw.endsWith(marker)) return true
  const tail = raw.slice(-200)
  return tail.includes(marker)
}

/** Убрать маркер из текста перед показом пользователю. */
function stripEndMarker(text, reqId) {
  return String(text ?? '').replace(new RegExp(`\\s*answer:${reqId}\\s*$`), '').trim()
}

/**
 * Отправить вопрос в обёртке DSH_MSG_V1 и дождаться закрывающего маркера
 * DSH_END_V1 REQ_ID=<id>. Если маркер не пришёл до таймаута — вернуть текст
 * как есть с `incomplete_marker: true`.
 */
export async function askGemini(text, { agent, model, mode, dshVer, target, onStreaming } = {}) {
  const cfg = bridgeConfig()
  const reqId = makeReqId()
  const envelope = formatDshMessage(text, reqId, { agent, model, dshVer, mode: mode ?? cfg.mode })
  const reply = await bridgeCall('ask', { text: envelope, onStreaming, target })
  if (reply.status === 'error') return { ...reply, reqId }
  if (hasEndMarker(reply.text, reqId)) {
    return { ...reply, text: stripEndMarker(reply.text, reqId), reqId, incomplete_marker: false }
  }

  // Маркер мог прийти чуть позже стабилизации текста: подождём, опрашивая
  // последний ответ, но не дольше markerWaitMs.
  const deadline = Date.now() + cfg.markerWaitMs
  let latest = reply
  while (Date.now() < deadline) {
    await sleep(500)
    let read
    try { read = await bridgeCall('read') } catch { break }
    if (read?.status === 'done' && typeof read.text === 'string') {
      latest = read
      if (hasEndMarker(read.text, reqId)) {
        return { ...read, text: stripEndMarker(read.text, reqId), reqId, incomplete_marker: false }
      }
    }
  }
  const tail = String(latest?.text ?? '')
  console.error(`[ask_gemini] incomplete_marker=true reqId=${reqId} hash=${latest?.hash ?? ''} tailLength=${tail.length} tail=${JSON.stringify(tail.slice(-160))}`)
  return { ...latest, reqId, incomplete_marker: true }
}
