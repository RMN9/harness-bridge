// Адаптеры сайтов для локального моста: автоопределение агента по домену.
// Каждый адаптер задаёт селекторы ввода/ответа/отправки/генерации и identity
// агента на этой стороне. Общий протокол (REQ_ID / DSH_END_V1) одинаков.
(() => {
  const ADAPTERS = [
    {
      provider: 'gemini',
      label: 'Gemini',
      hosts: ['gemini.google.com'],
      userSel: 'user-query, [data-test-id="user-query"], .user-message',
      replySel: 'model-response, [data-test-id="model-response"], .model-response, [role="assistant"]',
      textSel: '.markdown, message-content, [data-test-id="response-content"], .response-content',
      composerSel: 'rich-textarea [contenteditable="true"], [contenteditable="true"][role="textbox"], .input-area [contenteditable="true"], textarea',
      sendSel: 'button[aria-label*="Send" i], button[data-test-id="send-button"], button[aria-label*="Отправить" i], button[aria-label*="Submit" i]',
      genSel: [
        'button[aria-label*="Stop generating" i]',
        'button[aria-label*="Остановить" i]',
        'button[data-test-id="stop-button"]',
        '[data-response-state="streaming"]',
        '[data-test-id="loading-container"]',
        '.loading-indicator',
        '.generating',
      ].join(', '),
      excludeSel: 'button, svg, .response-buttons, [data-test-id="response-actions"]',
    },
    {
      provider: 'deepseek',
      label: 'DeepSeek',
      hosts: ['chat.deepseek.com'],
      // По ответу DeepSeek (REQ_ID=ask-my84n6j9): .ds-message — стабильный контейнер,
      //final body — .ds-markdown ВНЕ .ds-think-content; Stop = кнопка с текстом stop/stop.
      userSel: '.ds-message:not(:has(.ds-markdown))',
      replySel: '.ds-message:has(.ds-markdown:not(.ds-think-content .ds-markdown))',
      textSel: '.ds-markdown:not(.ds-think-content .ds-markdown)',
      composerSel: 'textarea, [contenteditable="true"][role="textbox"], [contenteditable="true"], #chat-input',
      sendSel: 'button[aria-label*="Send" i], button[title*="Send" i], button[aria-label*="send" i], button[title*="send" i], button[data-test-id="send-button"], [class*="send-button"]',
      // genSel не используется для deepseek: isGenerating() проверяет текст кнопки Stop.
      genSel: '',
      stopButtonText: /stop|stopping|stop|abort/i,
      continueButtonText: /continue generating|continue/i,
      excludeSel: 'button, svg, .ds-think-content, [class*="toolbar"]',
      stableMs: 200,
    },
    {
      provider: 'chatgpt',
      label: 'ChatGPT',
      hosts: ['chatgpt.com', 'www.chatgpt.com'],
      // ChatGPT осень 2026: сообщения — `[data-conversation-role="user|assistant"]`
      // / `[data-transcript-key^="…-message-"]`; ответ — `[data-chatgpt-assistant-response]`;
      // текст — `[data-d-component="text"]`; ввод — ProseMirror `[data-composer-markdown]`.
      // Старые `data-message-author-role` / `.markdown` остаются фолбэком.
      userSel: '[data-transcript-key^="user-message"], [data-message-author-role="user"]',
      replySel: '[data-chatgpt-assistant-response], [data-transcript-key^="assistant-message"], [data-message-author-role="assistant"]',
      textSel: '[data-response-body], .markdown',
      composerSel: '#prompt-textarea, [contenteditable="true"][data-composer-markdown], [contenteditable="true"].ProseMirror, [contenteditable="true"][role="textbox"], textarea',
      sendSel: '[data-testid="send-button"], button[aria-label*="Send" i]',
      genSel: '[data-testid="stop-button"], button[aria-label*="Stop" i]',
      excludeSel: 'button, svg, .md-actions, [data-testid="message-actions"], h4[data-conversation-role]',
      stableMs: 300,
    },
    {
      provider: 'google-ai',
      label: 'Google AI Mode',
      hosts: ['www.google.com'],
      // Google AI Mode (udm=50): ходы помечены data-scope-id="turn", последний —
      // data-last-turn="true"; ответ модели — data-subtree="aimc". Это НЕ Gemini.
      userSel: '[data-scope-id="turn"] h2.iMqumd',
      replySel: '[data-scope-id="turn"] [data-subtree="aimc"]',
      textSel: '[data-subtree="aimc"]',
      composerSel: 'textarea.ITIRGe, textarea[placeholder="Задайте вопрос"]',
      sendSel: 'button[aria-label*="Send" i], button[aria-label*="Отправить" i], [data-send-button]',
      genSel: '[data-complete="false"], [data-scope-id="turn"] button[aria-label*="Stop" i]',
      excludeSel: 'button, svg, [data-ignore-copy], [data-test-id="response-actions"]',
      excludeTexts: [/^(Поделиться|Хороший ответ|Плохой ответ|Ещё|Скопировано|Не удалось скопировать|Копировать|Об этом ответе|О вашем местоположении)$/],
      stableMs: 900,
    },
  ]

  const GENERIC = {
    provider: 'unknown',
    label: 'Unknown chat',
    hosts: [],
    userSel: '[data-role="user"], .user-message',
    replySel: '[role="assistant"], [data-role="assistant"], .assistant-message',
    textSel: '.markdown, .message-content',
    composerSel: 'textarea, [contenteditable="true"]',
    sendSel: 'button[aria-label*="Send" i], button[aria-label*="send" i]',
    genSel: 'button[aria-label*="Stop" i], .generating',
    excludeSel: 'button, svg',
  }

  function matches(host, selector) {
    if (!selector) return 0
    let count = 0
    for (const part of selector.split(',')) {
      try { if (document.querySelector(part.trim())) count += 1 } catch { /* невалидный селектор */ }
    }
    return count
  }

  /** С evaluator-оценкой: сначала точный домен, затем эвристика по DOM. */
  function resolve(host = location.hostname) {
    const exact = ADAPTERS.find(a => a.hosts.includes(host))
    if (exact) return { ...exact, host, matchedBy: 'host' }
    let best = GENERIC
    let score = -1
    for (const adapter of ADAPTERS) {
      const s = matches(host, adapter.composerSel) + matches(host, adapter.replySel) + matches(host, adapter.sendSel)
      if (s > score) { score = s; best = adapter }
    }
    return { ...best, host, matchedBy: score > 0 ? 'dom' : 'generic' }
  }

  function providerOfHost(host = '') {
    return ADAPTERS.find(a => a.hosts.includes(host))?.provider ?? 'unknown'
  }

  window.__bridgeAdapters = { ADAPTERS, resolve, providerOfHost }
})()
