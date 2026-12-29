// Content script для открытой вкладки поддерживаемого чата (Gemini / DeepSeek / автоопределение).
// Чтение последнего завершённого ответа + turnCount + hash; отправка — только
// при включённом в popup тумблере и по явной команде ask.
(() => {
  const ADAPTER = window.__bridgeAdapters?.resolve(location.hostname) ?? {
    provider: 'unknown', label: 'Chat',
    userSel: '[data-role="user"], .user-message',
    replySel: '[role="assistant"], [data-role="assistant"], .assistant-message',
    textSel: '.markdown, .message-content',
    composerSel: 'textarea, [contenteditable="true"]', sendSel: 'button[aria-label*="Send" i]',
    genSel: '.generating', excludeSel: 'button, svg',
  }
  const STABLE_MS = 1400
  const stableMs = ADAPTER.stableMs ?? STABLE_MS
  const POLL_MS = 250

  /** Сохраняем переносы строк: убираем только лишние пробелы и пустые строки. */
  function cleanText(text) {
    return String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map(line => line.replace(/[ \t]+/g, ' ').trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  function hash(text) {
    const s = cleanText(text)
    let h = 0x811c9dc5
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    return h.toString(16).padStart(8, '0')
  }

  function replyText(node) {
    // Адаптеры с textSel === контейнеру самого ответа (Google AI Mode: replySel
    // и textSel оба указывают на [data-subtree="aimc"]) — текстом является весь узел.
    const isRootText = (() => { try { return node.matches(ADAPTER.textSel) } catch { return false } })()
    const main = isRootText ? node : node.querySelector(ADAPTER.textSel)
    // Если адаптерный textSel не нашёл (DOM ChatGPT/Сайта меняется) — берём
    // сам узел ответа целиком, а не пустую строку.
    const root = main ?? node
    const clone = root.cloneNode(true)
    for (const junk of clone.querySelectorAll(ADAPTER.excludeSel)) junk.remove()
    // Google AI Mode печатает экшен-кнопки DIV'ами без role/button: чистим по
    // точному тексту листьев, чтобы они не приклеивались к ответу.
    if (Array.isArray(ADAPTER.excludeTexts)) {
      for (const leaf of [...clone.querySelectorAll('*')]) {
        const txt = (leaf.textContent || '').trim()
        if (txt.length > 0 && leaf.children.length === 0 && ADAPTER.excludeTexts.some(rx => rx.test(txt))) leaf.remove()
      }
    }
    return cleanText(clone.innerText ?? clone.textContent ?? '')
  }

  function isGenerating() {
    if (ADAPTER.stopButtonText) {
      return [...document.querySelectorAll('[role="button"], button')]
        .some(b => ADAPTER.stopButtonText.test(b.textContent ?? ''))
    }
    return document.querySelector(ADAPTER.genSel) !== null
  }

  /** DeepSeek: «continue generating» / «server busy» означает неполный ответ. */
  function isIncomplete() {
    if (!ADAPTER.continueButtonText) return false
    return [...document.querySelectorAll('[role="button"], button')]
      .some(b => ADAPTER.continueButtonText.test(b.textContent ?? ''))
  }

  function snapshot() {
    const replies = [...document.querySelectorAll(ADAPTER.replySel)]
    const users = [...document.querySelectorAll(ADAPTER.userSel)]
    const generating = isGenerating()
    const debug = {
      provider: ADAPTER.provider,
      replySel: ADAPTER.replySel,
      usersSel: ADAPTER.userSel,
      dsMessages: document.querySelectorAll('.ds-message').length,
      dsMarkdowns: document.querySelectorAll('.ds-markdown').length,
      dsThink: document.querySelectorAll('.ds-think-content').length,
      counts: {
        replies: document.querySelectorAll(ADAPTER.replySel).length,
        users: document.querySelectorAll(ADAPTER.userSel).length,
        textSel: document.querySelectorAll(ADAPTER.textSel).length,
        generating: isGenerating(),
        articles: document.querySelectorAll('article').length,
        mainLen: (document.querySelector('main')?.innerText || '').length,
        roleAttrs: [...new Set([...document.querySelectorAll('[data-message-author-role]')].map(e => e.getAttribute('data-message-author-role')))].slice(0, 5),
        mainText: (document.querySelector('main')?.innerText || '').slice(0, 600),
        testIds: [...new Set([...document.querySelectorAll('[data-testid]')].map(e => e.getAttribute('data-testid')))].slice(0, 20),
        landmarks: [...document.querySelectorAll('[role]')].map(e => e.getAttribute('role')).filter((v, i, a) => a.indexOf(v) === i).slice(0, 12),
        mainHtml: (document.querySelector('main')?.innerHTML || '').slice(0, 900),
        classes: [...new Set([...document.querySelectorAll('main *')].map(e => (e.className || '').toString()).filter(Boolean))].slice(0, 30),
        who: [...document.querySelectorAll('*')]
          .filter(e => (e.textContent || '').trim().startsWith('ChatGPT сказал'))
          .slice(-1)
          .map(e => ({ tag: e.tagName, cls: String(e.className || '').slice(0, 200), parent: e.parentElement ? e.parentElement.tagName + '.' + String(e.parentElement.className || '').slice(0, 120) : null }))[0] ?? null,
        whoChain: (() => {
          const el = [...document.querySelectorAll('*')].filter(e => (e.textContent || '').trim().startsWith('ChatGPT сказал')).slice(-1)[0]
          if (!el) return []
          const out = []
          let cur = el
          for (let i = 0; i < 8 && cur; i += 1) {
            const attrs = cur.attributes ? [...cur.attributes].filter(a => /^data-|^id$|^role$/.test(a.name)).map(a => `${a.name}=${String(a.value).slice(0, 40)}`).join(' ') : ''
            out.push(`${cur.tagName}${attrs ? ' [' + attrs + ']' : ''} .${String(cur.className || '').split(' ').filter(Boolean).slice(0, 3).join('.')}`.slice(0, 200))
            cur = cur.parentElement
          }
          return out
        })(),
        bodyHas: {
          youSaid: document.body.innerText.includes('Вы сказали'),
          chatSaid: document.body.innerText.includes('ChatGPT сказал'),
          mainInBody: Boolean(document.body.querySelector('main')),
        },
        // Google AI Mode (www.google.com/search?…&udm=50): разметка не Gemini.
        aiMode: (() => {
          const hit = (needle) => [...document.querySelectorAll('body *')]
            .filter(e => (e.textContent || '').trim().startsWith(needle))
            .slice(-3)
            .map(e => {
              const chain = []
              let cur = e
              for (let i = 0; i < 8 && cur; i += 1) {
                const a = cur.attributes ? [...cur.attributes].filter(x => /^(data-|id$|role$|aria-label$|jsname$)/.test(x.name)).map(x => `${x.name}=${String(x.value).slice(0, 60)}`).join(' ') : ''
                chain.push(`${cur.tagName}${a ? ' [' + a + ']' : ''} .${String(cur.className || '').split(' ').filter(Boolean).slice(0, 3).join('.')}`.slice(0, 240))
                cur = cur.parentElement
              }
              return chain
            })
          const turns = [...document.querySelectorAll('[data-scope-id="turn"]')]
          const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null
          return {
            youSaid: hit('Вы сказали'),
            aiAnswer: hit('Ответ в режиме ИИ'),
            turnCount: turns.length,
            lastTurnHtml: lastTurn ? (lastTurn.innerHTML || '').slice(0, 1200) : '',
            lastTurnText: lastTurn ? (lastTurn.innerText || '').slice(0, 600) : '',
            lastTurnAttrs: lastTurn ? [...lastTurn.attributes].map(a => `${a.name}=${String(a.value).slice(0, 80)}`).join(' ') : '',
            answerBlocks: (() => {
              if (!lastTurn) return []
              const out = []
              for (const el of lastTurn.querySelectorAll('*')) {
                const t = (el.textContent || '').trim()
                if (t.startsWith('Ответ в режиме ИИ')) {
                  const chain = []
                  let cur = el
                  for (let i = 0; i < 6 && cur; i += 1) {
                    const a = cur.attributes ? [...cur.attributes].filter(x => /^(data-|id$|role$|aria-label$|jsname$|jsuid$)/.test(x.name)).map(x => `${x.name}=${String(x.value).slice(0, 50)}`).join(' ') : ''
                    chain.push(`${cur.tagName}${a ? ' [' + a + ']' : ''} .${String(cur.className || '').split(' ').filter(Boolean).slice(0, 3).join('.')}`.slice(0, 200))
                    cur = cur.parentElement
                  }
                  out.push({ len: t.length, chain })
                }
              }
              return out.slice(0, 4)
            })(),
            answerContainers: (() => {
              if (!lastTurn) return []
              return [...lastTurn.querySelectorAll('[data-subtree], [data-rfsp], .iMqumd, [data-ved]')].slice(0, 12).map(e => `${e.tagName}.${String(e.className || '').split(' ').filter(Boolean).slice(0, 2).join('.')} [subtree=${e.getAttribute('data-subtree') || ''}] [rfsp=${e.getAttribute('data-rfsp') || ''}] len=${(e.textContent || '').length}`.slice(0, 180))
            })(),
            answerTailNodes: (() => {
              const aimc = lastTurn ? lastTurn.querySelector('[data-subtree="aimc"]') : null
              if (!aimc) return []
              const out = []
              for (const el of aimc.querySelectorAll('*')) {
                const txt = (el.textContent || '').trim()
                if (txt.length > 0 && txt.length < 60 && el.children.length === 0) {
                  out.push(`${el.tagName} [aria-label=${el.getAttribute('aria-label') || ''}] [role=${el.getAttribute('role') || ''}] [class=${String(el.className || '').split(' ').slice(0, 2).join('.')}] text=${txt.slice(0, 30)}`)
                }
              }
              return out.slice(-14)
            })(),
            testIds: [...new Set([...document.querySelectorAll('[data-testid], [data-test-id], [data-turn-id], [data-message-id], [data-ved]')].map(e => {
              const t = e.getAttribute('data-testid') || e.getAttribute('data-test-id')
              const turn = e.getAttribute('data-turn-id')
              const msg = e.getAttribute('data-message-id')
              return [t && 'testid=' + t, turn && 'turn=' + turn, msg && 'msg=' + msg].filter(Boolean).join('|')
            }).filter(Boolean))].slice(0, 30),
            chatContainers: [...document.querySelectorAll('[data-turn-id], [data-message-id], [jsname]')].map(e => `${e.tagName}.${String(e.className || '').split(' ').filter(Boolean).slice(0, 2).join('.')} [jsname=${e.getAttribute('jsname') || ''}] [turn=${e.getAttribute('data-turn-id') || ''}]`).slice(0, 20),
            inputCandidates: [...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], [role="combobox"]')].map(e => `${e.tagName} .${String(e.className || '').split(' ').filter(Boolean).slice(0, 3).join('.')} [role=${e.getAttribute('role') || ''}] [placeholder=${e.getAttribute('placeholder') || ''}] [aria-label=${(e.getAttribute('aria-label') || '').slice(0, 40)}]`).slice(0, 15),
            buttonLabels: [...new Set([...document.querySelectorAll('button, [role="button"]')].map(e => e.getAttribute('aria-label') || (e.textContent || '').trim()).filter(Boolean))].slice(0, 40),
            bodyClasses: [...new Set([...document.querySelectorAll('body *')].map(e => String(e.className || '')).filter(Boolean))].slice(0, 30),
          }
        })(),
      },
      buttons: [...document.querySelectorAll('button, [role="button"]')].map(b => (b.textContent ?? '').trim()).filter(Boolean).slice(0, 12),
    }
    if (ADAPTER.provider === 'chatgpt') {
      const probeNodes = [...document.querySelectorAll('[data-chatgpt-assistant-response]')]
      const pn = probeNodes.at(-1)
      if (pn) {
        debug.lastAssistantProbe = {
          tag: pn.tagName,
          dataResponseBodyCount: pn.querySelectorAll('[data-response-body]').length,
          markdownCount: pn.querySelectorAll('.markdown').length,
          h4Count: pn.querySelectorAll('h4').length,
          textNodes: pn.querySelectorAll('[data-d-component="text"], [data-d-text-flow]').length,
          rawLen: (pn.innerText || '').length,
          rawHead: (pn.innerText || '').slice(0, 200),
          cleaned: replyText(pn).slice(0, 200),
        }
      }
    }    const items = replies.map((node, index) => {
      const text = replyText(node)
      const active = generating && index === replies.length - 1
      return { text, hash: hash(text), active }
    })
    const last = items.length === 0 ? null : items[items.length - 1]
    return {
      provider: ADAPTER.provider,
      label: ADAPTER.label,
      host: location.hostname,
      turnCount: users.length + replies.length,
      replyCount: replies.length,
      generating,
      debug,
      text: last?.text ?? '',
      hash: last?.hash ?? '',
      lastCompleted: [...items].reverse().find(item => item.text !== '' && !item.active) ?? null,
    }
  }

  /** DeepSeek (REQ_ID=ask-my84w9wn): пятикратная проверка «новаяreply is complete». */
  function deepseekBefore() {
    const bodies = [...document.querySelectorAll('.ds-markdown.ds-assistant-message-main-content')]
      .filter(el => (el.textContent ?? '').trim().length > 0)
    const keyOf = (el) => {
      const row = el.closest('[data-virtual-list-item-key]')
      return row === null ? -1 : Number(row.getAttribute('data-virtual-list-item-key'))
    }
    return {
      msgCount: document.querySelectorAll('.ds-message').length,
      assistantBodies: bodies.length,
      lastKey: bodies.length === 0 ? -1 : keyOf(bodies[bodies.length - 1]),
      lastAssistantText: bodies.length === 0 ? '' : cleanText(bodies[bodies.length - 1].textContent ?? ''),
    }
  }

  function deepseekNewReplyComplete(before) {
    // Виртуализированный список (.ds-virtual-list-visible-items) перерисовывает
    // узлы и меняет их количество, поэтому не опираемся на msgCount / key /
    // bodies.length. Достаточно: новый непустой основной .ds-markdown с текстом
    // отличным от before.lastAssistantText, без Stop/continue и с .ds-flex рядом.
    const bodies = [...document.querySelectorAll('.ds-markdown.ds-assistant-message-main-content')]
      .filter(el => (el.textContent ?? '').trim().length > 0)
    if (bodies.length === 0) return null
    if (isGenerating()) return null
    if (isIncomplete()) return null
    const last = bodies[bodies.length - 1]
    const row = last.closest('[data-virtual-list-item-key]')
    // .ds-flex — брат .ds-message в той же строке виртуального списка (или в родителе).
    if (!(row?.querySelector('.ds-flex') ?? last.parentElement?.parentElement?.querySelector('.ds-flex'))) return null
    const text = cleanText(last.textContent ?? '')
    if (text === before.lastAssistantText || text === '') return null
    return { text, hash: hash(text), turnCount: document.querySelectorAll('.ds-message').length }
  }

  function readLastReply() {
    const snap = snapshot()
    const done = snap.lastCompleted
    if (!done) return { status: 'error', error: `no completed ${ADAPTER.label} reply found`, debug: snap.debug }
    return {
      status: 'done',
      text: done.text,
      hash: done.hash,
      turnCount: snap.turnCount,
      provider: ADAPTER.provider,
      ...(ADAPTER.provider === 'deepseek' || ADAPTER.provider === 'chatgpt' ? { debug: snap.debug } : {}),
    }
  }

  function composer() {
    return document.querySelector(ADAPTER.composerSel) ?? null
  }

  function insertText(el, text) {
    if (el.tagName === 'TEXTAREA') {
      // React-контролируемая textarea: нативный setter value, иначе React
      // перехватывает присваивание и не видит введённого текста.
      const proto = Object.getPrototypeOf(el)
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        ?? Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      el.focus()
      if (typeof setter === 'function') setter.call(el, text)
      else el.value = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    }
    el.focus()
    const range = document.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    let ok = false
    try { ok = document.execCommand('insertText', false, text) } catch { ok = false }
    if (!ok) {
      el.innerText = text
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    return true
  }

  function clickSend(el) {
    const buttons = [...document.querySelectorAll(ADAPTER.sendSel)]
    const enabled = buttons.find(b => !b.disabled && b.getAttribute('aria-disabled') !== 'true')
    if (enabled) { enabled.click(); return true }
    el.focus()
    // React-обработчики слушают keydown/keypress/keyup: отправляем все три.
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }))
    }
    return false
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms))

  // ---- ChatGPT (логика пакета dsh-chatgpt-bridge-ws, встроенная в наш мост) ----
  function chatgptStopButton() {
    return document.querySelector('button[data-testid="stop-button"]')
      || [...document.querySelectorAll('button')].find(b => {
        const a = (b.getAttribute('aria-label') || '').toLowerCase()
        return a.includes('stop generating') || a.includes('остановить')
      }) || null
  }
  function chatgptLastAssistant() {
    const nodes = [...document.querySelectorAll(ADAPTER.replySel)]
    const node = nodes.at(-1)
    return { text: node ? replyText(node) : '', count: nodes.length }
  }
  function chatgptComposer() {
    return document.querySelector('#prompt-textarea')
      || document.querySelector('div[contenteditable="true"][role="textbox"]')
      || document.querySelector('[contenteditable="true"]')
  }
  function chatgptSendButton() {
    const selectors = ['button[data-testid="send-button"]', 'button[aria-label="Send prompt"]',
      'button[aria-label="Send message"]']
    for (const s of selectors) {
      const b = document.querySelector(s)
      if (b && !b.disabled) return b
    }
    return [...document.querySelectorAll('button')].find(b => {
      const a = (b.getAttribute('aria-label') || '').toLowerCase()
      return !b.disabled && (a.includes('send') || a.includes('отправ'))
    }) || null
  }
  function chatgptInsertText(el, text) {
    el.focus()
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.execCommand('insertText', false, text)
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
  }
  /** Ждать завершённый ответ ChatGPT: новый lastAssistant + нет Stop + стабильно stableMs. */
  async function chatgptWaitForResponse({ timeoutMs = 170000, stableMs: chatStable = 1800 } = {}) {
    const started = Date.now()
    let lastText = ''
    let changedAt = Date.now()
    let sawChange = false
    let sawStreaming = false
    while (Date.now() - started < timeoutMs) {
      const current = chatgptLastAssistant()
      const streaming = Boolean(chatgptStopButton())
      if (streaming) sawStreaming = true
      if (current.text && current.text !== lastText) {
        lastText = current.text
        changedAt = Date.now()
        sawChange = true
      }
      const c = chatgptComposer()
      const empty = !c || !(c.innerText || c.textContent || '').trim()
      if (sawChange && !streaming && Date.now() - changedAt >= chatStable && (sawStreaming || (chatgptSendButton() && empty))) {
        return { text: current.text, complete: true, assistantMessageCount: current.count, elapsedMs: Date.now() - started }
      }
      await sleep(250)
    }
    throw new Error(`Timed out waiting for ChatGPT response after ${timeoutMs}ms`)
  }
  async function chatgptSendAndWait(text, { timeoutMs = 170000, stableMs: chatStable = 1800 } = {}) {
    const el = chatgptComposer()
    if (!el) throw new Error('ChatGPT composer not found')
    if ((el.innerText || el.textContent || '').trim()) throw new Error('Composer is not empty; refusing to overwrite')
    const before = chatgptLastAssistant()
    chatgptInsertText(el, text)
    let button = null
    for (let i = 0; i < 50; i++) {
      button = chatgptSendButton()
      if ((el.innerText || el.textContent || '').trim() && button) break
      await sleep(100)
    }
    if (!button) throw new Error('Send button not found or disabled')
    button.click()
    const start = Date.now()
    while (Date.now() - start < 15000) {
      const now = chatgptLastAssistant()
      if (now.count > before.count || now.text !== before.text || chatgptStopButton()) break
      await sleep(150)
    }
    return await chatgptWaitForResponse({ timeoutMs, stableMs: chatStable })
  }

  async function ask(text, id, notify) {
    const { sendEnabled } = await chrome.storage.local.get({ sendEnabled: true })
    if (sendEnabled !== true) return { status: 'error', error: 'send disabled in extension popup' }
    if (ADAPTER.provider === 'chatgpt') {
      const markerC = `[dsh-bridge #${id}]`
      console.log('[harness-bridge] ask chatgpt', markerC, text)
      try {
        const done = await chatgptSendAndWait(`${text}\n\n${markerC}`)
        return { status: 'done', text: done.text, hash: hash(done.text), turnCount: done.assistantMessageCount ?? 0, provider: 'chatgpt' }
      } catch (e) {
        return { status: 'error', error: String(e?.message ?? e) }
      }
    }
    const el = composer()
    if (!el) return { status: 'error', error: `${ADAPTER.label} input box not found` }
    const marker = `[dsh-bridge #${id}]`
    // DSH-запрос несёт инструкцию закончить ответ строкой `answer:<reqId>`.
    // Gemini не эхо-ит `[dsh-bridge #id]`, но этот маркер в ответе ставит сам.
    const endMarker = /answer:(r-[a-z0-9]+)/i.exec(text)?.[1] ?? null
    console.log('[harness-bridge] ask', marker, text)
    const before = snapshot()
    const dsBefore = ADAPTER.provider === 'deepseek' ? deepseekBefore() : null
    insertText(el, `${text}\n\n${marker}`)
    await sleep(150)
    clickSend(el)

    const deadline = Date.now() + 110000
    let appeared = false
    let stableSince = null
    let lastHash = ''
    while (Date.now() < deadline) {
      await sleep(POLL_MS)
      if (dsBefore !== null) {
        const done = deepseekNewReplyComplete(dsBefore)
        if (done === null) continue
        return { status: 'done', text: done.text, hash: done.hash, turnCount: done.turnCount, provider: ADAPTER.provider }
      }
      const snap = snapshot()
      const hasNew = snap.replyCount > before.replyCount
        || (snap.turnCount > before.turnCount && snap.text !== before.text)
      if (hasNew && !appeared) {
        appeared = true
        if (notify) notify({ type: 'reply', id, status: 'streaming' })
      }
      if (!appeared || snap.generating || !snap.lastCompleted) {
        stableSince = null
        lastHash = ''
        continue
      }
      // Если в запросе был reqId — ждём его `answer:<reqId>` в новом ответе:
      // это единственный надёжный признак готовности для Google AI Mode, где
      // generating не ловится селектором. Пока маркера нет — ждём.
      if (endMarker !== null && !String(snap.lastCompleted.text || '').includes(`answer:${endMarker}`)) {
        stableSince = null
        lastHash = ''
        continue
      }
      if (isIncomplete()) {
        stableSince = null
        lastHash = ''
        continue
      }
      const done = snap.lastCompleted
      if (done.hash !== lastHash) {
        lastHash = done.hash
        stableSince = Date.now()
        continue
      }
      if (stableSince !== null && Date.now() - stableSince >= Math.min(stableMs, 250)) {
        return { status: 'done', text: done.text, hash: done.hash, turnCount: snap.turnCount, provider: ADAPTER.provider }
      }
    }
    return { status: 'error', error: `timeout waiting for ${ADAPTER.label} reply` }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false
    if (msg.type === 'read') {
      try { sendResponse({ type: 'reply', id: msg.id, ...readLastReply() }) }
      catch (e) { sendResponse({ type: 'reply', id: msg.id, status: 'error', error: String(e?.message ?? e) }) }
      return false
    }
    if (msg.type === 'ask') {
      void ask(msg.text, String(msg.id ?? ''), (partial) => chrome.runtime.sendMessage(partial).catch(() => {}))
        .then(result => sendResponse({ type: 'reply', id: msg.id, ...result }))
        .catch(e => sendResponse({ type: 'reply', id: msg.id, status: 'error', error: String(e?.message ?? e) }))
      return true
    }
    if (msg.type === 'snapshot') {
      try { sendResponse(snapshot()) } catch (e) { sendResponse({ error: String(e?.message ?? e) }) }
      return false
    }
    return false
  })

  window.__geminiBridge = { snapshot, readLastReply, ask, hash, cleanText, norm: cleanText }
})()
