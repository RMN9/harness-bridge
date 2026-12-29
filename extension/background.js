// MV3 service worker: держит WebSocket к локальному мосту и маршрутизирует
// команды в открытую вкладку Gemini. Без фоновой автоотправки.
const DEFAULT_PORT = 17321
let ws = null
let reconnectTimer = null
let keepAliveTimer = null
let lastPongAt = 0
let lastStatus = { connected: { extension: false, dsh: false }, busy: false }
let bridgeError = ''
// Периодический JSON-ping для живости сокета: ответ pong обновляет lastPongAt.
const PING_INTERVAL_MS = 15000
const PONG_TIMEOUT_MS = 45000

function log(...a) { console.log('[harness-bridge]', ...a) }

async function config() {
  const cfg = await chrome.storage.local.get({ token: '', port: DEFAULT_PORT, sendEnabled: true })
  return cfg
}

/** Подхватить токен из локального моста (только 127.0.0.1) и запомнить в storage. */
async function fetchBridgeToken(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/token`, { cache: 'no-store' })
    if (!res.ok) return ''
    const data = await res.json()
    const token = typeof data?.token === 'string' ? data.token.trim() : ''
    if (token) {
      await chrome.storage.local.set({ token })
      return token
    }
  } catch { /* мост ещё не поднят */ }
  return ''
}

function setStatus(s) {
  lastStatus = s
  chrome.runtime.sendMessage({ type: 'statusChanged', status: s, error: bridgeError }).catch(() => {})
}

function sendWs(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return true }
  return false
}

const HOSTS = {
  'gemini.google.com': 'gemini',
  'www.google.com': 'google-ai',
  'chat.deepseek.com': 'deepseek',
  'chatgpt.com': 'chatgpt',
  'www.chatgpt.com': 'chatgpt',
}

function providerOfUrl(url = '') {
  try {
    return HOSTS[new URL(url).hostname] ?? null
  } catch { return null }
}

function isBridgeUrl(url = '') {
  return providerOfUrl(url) !== null
}

/** Целевой агент задаётся полем TO= в заголовке DSH_MSG_V1, без смены схемы TOOLS. */
function targetProviderOf(text = '') {
  const m = /(?:^|\|\s*)TO=([a-z0-9_-]+)/i.exec(String(text).slice(0, 400))
  return m ? m[1].toLowerCase() : null
}

const lockedByProvider = new Map()
const inflightByTab = new Map()

function isInjectableUrl(url = '') {
  return /^https?:\/\//.test(url)
}

function isConnectionError(e) {
  const m = String(e?.message ?? e)
  return /Receiving end does not exist|Could not establish connection/i.test(m)
}

/** Активная вкладка приоритетнее, но только если content script реально отвечает. */
async function probeTab(tab) {
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'snapshot' })
    return true
  } catch { return false }
}

async function injectContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['adapters.js', 'content.js'] })
    return true
  } catch { return false }
}

/** Выбрать живую вкладку нужного провайдера среди всех окон. */
async function targetTab(provider = null) {
  const all = await chrome.tabs.query({})
  const locked = provider === null ? undefined : lockedByProvider.get(provider)
  if (locked !== undefined) {
    const tab = all.find(t => t.id === locked && providerOfUrl(t.url) === provider)
    if (tab && (await probeTab(tab) || (await injectContent(tab.id) && await probeTab(tab)))) return tab
    if (tab) lockedByProvider.delete(provider)
  }
  const candidates = all.filter(t => isBridgeUrl(t.url) && (provider === null || providerOfUrl(t.url) === provider))
  const [active] = all.filter(t => t.active)
  const ordered = [
    ...(active && isBridgeUrl(active.url) && (provider === null || providerOfUrl(active.url) === provider) ? [active] : []),
    ...candidates.filter(t => t.id !== active?.id).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)),
  ]
  for (const tab of ordered) {
    if (tab.discarded || !isInjectableUrl(tab.url)) continue
    if (await probeTab(tab)) return tab
    if (await injectContent(tab.id) && await probeTab(tab)) return tab
  }
  // Целевой провайдер не найден: не подставляем чужую вкладку (иначе запрос
  // к ChatGPT уйдёт в Gemini) — возвращаем null и ошибку с диагностикой.
  return null
}

async function deliverToTab(msg, provider = null) {
  const tab = await targetTab(provider)
  if (!tab) {
    const all = await chrome.tabs.query({})
    const visible = all.map(t => providerOfUrl(t.url)).filter(Boolean)
    return {
      type: 'reply', id: msg.id, status: 'error',
      error: `no open ${provider ?? 'chat'} tab (bridge tabs: ${visible.join(', ') || 'none'})`,
    }
  }
  const actualProvider = providerOfUrl(tab.url)
  if (provider !== null && actualProvider !== provider) {
    return { type: 'reply', id: msg.id, status: 'error', error: `provider mismatch: requested ${provider}, tab is ${actualProvider}` }
  }
  const send = () => chrome.tabs.sendMessage(tab.id, msg)
  // Сериализуем ask на одном табе: два параллельных вопроса не должны смешать ответы.
  const run = async () => {
    if (msg.type !== 'ask') return send()
    const prev = inflightByTab.get(tab.id) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(send)
    inflightByTab.set(tab.id, next)
    try { return await next } finally {
      if (inflightByTab.get(tab.id) === next) inflightByTab.delete(tab.id)
    }
  }
  const wrap = async (fn) => {
    try {
      const reply = await fn()
      if (reply && typeof reply === 'object') {
        if (actualProvider) lockedByProvider.set(actualProvider, tab.id)
        return { ...reply, provider: reply.provider ?? actualProvider, host: new URL(tab.url).hostname, tabId: tab.id, tabUrl: tab.url }
      }
      return reply
    } catch (e) {
      return { type: 'reply', id: msg.id, status: 'error', error: `content script error: ${String(e?.message ?? e)}` }
    }
  }
  try {
    return await wrap(run)
  } catch (e) {
    if (!isConnectionError(e)) {
      return { type: 'reply', id: msg.id, status: 'error', error: `content script error: ${String(e?.message ?? e)}` }
    }
    // Инъекция и один повтор только если сообщение не доставлено (ошибка соединения).
    if (!isInjectableUrl(tab.url) || !(await injectContent(tab.id))) {
      return { type: 'reply', id: msg.id, status: 'error', error: `content script unavailable: ${String(e?.message ?? e)}` }
    }
    try {
      return await wrap(send)
    } catch (e2) {
      return { type: 'reply', id: msg.id, status: 'error', error: `content script unavailable: ${String(e2?.message ?? e2)}` }
    }
  }
}

async function onBridgeMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'pong') { lastPongAt = Date.now(); return }
  // Сервер шлёт JSON ping — отвечаем pong, чтобы he засчитал сокет живым.
  if (msg.type === 'ping') { sendWs({ type: 'pong' }); return }
  if (msg.type === 'status') { setStatus(msg); return }
  if (msg.type === 'read' || msg.type === 'ask') {
    if (msg.type === 'ask') {
      const { sendEnabled } = await config()
      if (sendEnabled !== true) {
        sendWs({ type: 'reply', id: msg.id, status: 'error', error: 'send disabled in extension popup' })
        return
      }
    }
    // TO= в заголовке конверта или явный msg.target; по умолчанию Gemini.
    const reply = await deliverToTab(msg, targetProviderOf(msg.text) ?? msg.target ?? 'gemini')
    if (reply) sendWs(reply)
    return
  }
  // Диагностика: вернуть snapshot() активной вкладки (только чтение).
  if (msg.type === 'snapshot') {
    const tab = await targetTab(msg.target ?? null)
    if (!tab) {
      sendWs({ type: 'reply', id: msg.id, status: 'error', error: 'no open bridge tab' })
      return
    }
    try {
      let snap = await chrome.tabs.sendMessage(tab.id, { type: 'snapshot' })
      // Старый content script (без debug) — переинжектить свежий и спросить ещё раз.
      if (snap && snap.debug === undefined) {
        await injectContent(tab.id)
        snap = await chrome.tabs.sendMessage(tab.id, { type: 'snapshot' })
      }
      sendWs({ type: 'reply', id: msg.id, status: 'done', snap, provider: providerOfUrl(tab.url), host: new URL(tab.url).hostname, tabId: tab.id, tabUrl: tab.url })
    } catch (e) {
      sendWs({ type: 'reply', id: msg.id, status: 'error', error: String(e?.message ?? e) })
    }
    return
  }
  if (msg.type === 'cancel') {
    const tab = await targetTab(targetProviderOf(msg.text) ?? msg.target)
    if (tab) chrome.tabs.sendMessage(tab.id, msg).catch(() => {})
  }
}

function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
  config().then(cfg => {
    void (async () => {
      let token = cfg.token
      if (!token) token = await fetchBridgeToken(cfg.port)
      if (!token) {
        bridgeError = 'token not available — start bridge/ or enter it in the popup'
        setStatus({ connected: { extension: false, dsh: false }, busy: false })
        reconnectTimer = setTimeout(connect, 5000)
        return
      }
      await openSocket(cfg.port, token)
    })().catch(e => {
      bridgeError = String(e?.message ?? e)
      reconnectTimer = setTimeout(connect, 3000)
    })
  }).catch(e => {
    bridgeError = String(e?.message ?? e)
    reconnectTimer = setTimeout(connect, 3000)
  })
}

function openSocket(port, token) {
  const url = `ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`
  let socket
  try { socket = new WebSocket(url) }
  catch (e) {
    bridgeError = String(e?.message ?? e)
    reconnectTimer = setTimeout(connect, 2000)
    return
  }
  ws = socket
  lastPongAt = Date.now()
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null }
  // MV3 SW засыпает; TCP-сокет может стать half-open (readyState=OPEN, но
  // сообщения не доходят). Периодический JSON-ping и проверка pong: нет
  // ответа дольше 2 интервалов — пересоздаём соединение, иначе у dsh
  // запросы «залипают» до таймаута моста.
  keepAliveTimer = setInterval(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (Date.now() - lastPongAt > PONG_TIMEOUT_MS) {
      try { ws.close() } catch {}
      ws = null
      if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null }
      connect()
      return
    }
    sendWs({ type: 'ping' })
  }, PING_INTERVAL_MS)
  socket.onopen = () => {
    lastPongAt = Date.now()
    bridgeError = ''
    socket.send(JSON.stringify({ type: 'hello', role: 'extension' }))
    log('connected to bridge')
  }
  socket.onmessage = (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    void onBridgeMessage(msg)
  }
  socket.onerror = () => { bridgeError = 'bridge connection error' }
  socket.onclose = () => {
    if (ws === socket) ws = null
    if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null }
    setStatus({ connected: { extension: false, dsh: false }, busy: false })
    reconnectTimer = setTimeout(connect, 2000)
  }
}

// WebSocket к локальному мосту сам держит соединение, пока вкладка активна;
// искусственный keep-alive таймер мешает Chrome выгрузить обновлённый service worker.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg) return false
  if (msg.type === 'reply') { sendWs(msg); return false }
  if (msg.type === 'getStatus') {
    // Свежий статус с /health: iframe/popup не должны показывать застарелый
    // lastStatus (например, после отключения MCP dsh по-прежнему «Connected»).
    void config().then(async (cfg) => {
      try {
        const res = await fetch(`http://127.0.0.1:${cfg.port}/health`, { signal: AbortSignal.timeout(1500) })
        if (res.ok) {
          const fresh = await res.json()
          if (fresh && fresh.connected) { lastStatus = fresh; sendResponse({ status: fresh, error: bridgeError }); return }
        }
      } catch { /* мост недоступен — отдаём последнее известное */ }
      sendResponse({ status: lastStatus, error: bridgeError })
    })
    return true
  }
  if (msg.type === 'reconnect') {
    void config().then(async (cfg) => {
      await fetchBridgeToken(cfg.port) // освежить токен после перезапуска моста
      if (ws) { try { ws.close() } catch {} ws = null }
      connect()
    })
    sendResponse({ ok: true })
    return false
  }
  return false
})

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.token || changes.port)) connect()
})

connect()
