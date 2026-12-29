const $ = (id) => document.getElementById(id)

function setState(stateEl, dotEl, textEl, on, yes, no) {
  const state = stateEl
  const dot = dotEl
  const text = textEl
  state.classList.toggle('ok', on)
  state.classList.toggle('err', !on && yes === no)
  dot.classList.toggle('ok', on)
  dot.classList.toggle('err', !on)
  text.textContent = on ? yes : no
}

async function refresh() {
  let status = null
  let error = ''
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'getStatus' })
    status = reply?.status ?? null
    error = reply?.error ?? ''
  } catch { /* service worker не ответил — берём статус напрямую с /health */ }
  // Свежий статус напрямую с /health: старое service-worker'овское lastStatus
  // может показывать «Connected» после отключения MCP уже нет.
  let fresh = status
  try {
    const cfg = await chrome.storage.local.get({ port: 17321 })
    const res = await fetch(`http://127.0.0.1:${Number(cfg.port) || 17321}/health`, { signal: AbortSignal.timeout(1500) })
    if (res.ok) {
      const data = await res.json()
      if (data && data.connected) fresh = data
    }
  } catch { /* мост недоступен — используем статус от background'а */ }
  const ext = fresh?.connected?.extension === true
  const dsh = fresh?.connected?.dsh === true
  setState($('bridgeState'), $('bridgeDot'), $('bridgeText'), ext, 'Connected', 'Disconnected')
  setState($('dshState'), $('dshDot'), $('dshText'), dsh, 'Connected', 'Offline')
  // Без DSH-клиента в покое busy быть не может: строка серая, «no».
  const busy = fresh?.busy === true && dsh
  const busyState = $('busyState')
  busyState.classList.toggle('ok', !busy && dsh)
  $('busyDot').classList.toggle('ok', !busy && dsh)
  $('busyDot').classList.toggle('err', busy)
  $('busyText').textContent = busy ? 'yes' : 'no'
  $('error').textContent = error || ''
}

chrome.storage.local.get({ token: '', port: 17321, sendEnabled: true }, (cfg) => {
  $('token').value = cfg.token
  $('port').value = String(cfg.port)
  $('sendEnabled').checked = cfg.sendEnabled !== false
})

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    token: $('token').value.trim(),
    port: Number($('port').value) || 17321,
    sendEnabled: $('sendEnabled').checked === true,
  })
  await refresh()
})

$('reconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' })
  const cfg = await chrome.storage.local.get({ token: '' })
  $('token').value = cfg.token || ''
  await refresh()
})

$('reloadExt').addEventListener('click', () => chrome.runtime.reload())

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'statusChanged') void refresh()
})

void refresh()
