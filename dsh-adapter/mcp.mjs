// Минимальный MCP stdio-сервер для подключения моста к dsh как внешнего инструмента.
// JSON-RPC 2.0, newline-delimited JSON; stdout — только протокол, логи — stderr.
// По docs/subsystems/mcp.md и packages/mcp/mcp-client/README.md:
// инструменты регистрируются как mcp__<serverName>__<tool>.
import readline from 'node:readline'
import { askGemini, bridgeCall, ensureBridge } from './bridge-client.mjs'

const SERVER_INFO = { name: 'harness-bridge', version: '1.0.14' }

const TOOLS = [
  {
    name: 'read_last_reply',
    description: 'Прочитать последний завершённый ответ из открытой вкладки агента (Gemini по умолчанию). Только чтение.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['gemini', 'google-ai', 'deepseek', 'chatgpt'], description: 'Целевой агент по домену; по умолчанию gemini' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ask_gemini',
    description: 'Отправить вопрос в открытую вкладку агента (Gemini; target=deepseek для chat.deepseek.com, target=chatgpt для chatgpt.com) и дождаться завершённого ответа.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Вопрос для агента' },
        mode: { type: 'string', description: 'debug — тест (ответ на языке вопроса); иначе ответ на русском' },
        scope: { type: 'string', description: 'Необязательная метка области (не влияет на текст)' },
        target: { type: 'string', enum: ['gemini', 'google-ai', 'deepseek', 'chatgpt'], description: 'Целевой агент по домену; по умолчанию gemini' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
]

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function reply(id, result) {
  out({ jsonrpc: '2.0', id, result })
}

function error(id, code, message) {
  out({ jsonrpc: '2.0', id, error: { code, message } })
}

async function dispatch(msg) {
  const { id, method, params } = msg
  if (method === 'initialize') {
    // Поднимаем мост, но не роняем initialize: набор tools в запросе dsh
    // должен оставаться стабильным даже при недоступном мосте — ошибка
    // приходит внутри tools/call, не меняя схему запроса.
    await ensureBridge().catch(e => { console.error('ensureBridge at initialize:', e?.message ?? e) })
    // Отвечаем поддерживаемой версией, согласованной с клиентом (SDK сам ведёт negotiation).
    reply(id, {
      protocolVersion: params?.protocolVersion ?? '2026-07-28',
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    })
    return
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return
  if (method === 'ping') { reply(id, {}); return }
  if (method === 'tools/list') { reply(id, { tools: TOOLS }); return }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    try {
      if (name === 'read_last_reply') {
        const r = await bridgeCall('read', { target: args.target })
        if (r.status === 'error') { reply(id, { content: [{ type: 'text', text: `Ошибка: ${r.error}` }], isError: true }); return }
        reply(id, { content: [{ type: 'text', text: r.text ?? '' }] })
        return
      }
      if (name === 'ask_gemini') {
        if (typeof args.text !== 'string' || args.text.trim() === '') {
          reply(id, { content: [{ type: 'text', text: 'Параметр text обязателен' }], isError: true }); return
        }
        const r = await askGemini(args.text.trim(), { mode: args.mode, target: args.target })
        if (r.status === 'error') { reply(id, { content: [{ type: 'text', text: `Ошибка: ${r.error}` }], isError: true }); return }
        reply(id, {
          content: [{ type: 'text', text: r.text ?? '' }],
          _meta: {
            reqId: r.reqId,
            hash: r.hash ?? null,
            incomplete_marker: r.incomplete_marker === true,
          },
        })
        return
      }
      error(id, -32602, `Unknown tool: ${name}`)
    } catch (e) {
      reply(id, { content: [{ type: 'text', text: `Ошибка моста: ${String(e?.message ?? e)}` }], isError: true })
    }
    return
  }
  if (id !== undefined) error(id, -32601, `Method not found: ${method}`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let queue = Promise.resolve()
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  queue = queue.then(() => dispatch(msg)).catch(e => {
    if (msg?.id !== undefined) error(msg.id, -32603, String(e?.message ?? e))
  })
})
