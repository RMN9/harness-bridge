// Минимальный CLI для dsh: status | read_last_reply | ask_gemini <text>
import { askGemini, bridgeCall } from './bridge-client.mjs'

const [cmd, ...rest] = process.argv.slice(2)

function usage() {
  console.log('Использование: node dsh-adapter/cli.mjs status | read_last_reply | ask_gemini "<text>"')
  process.exitCode = 2
}

if (!cmd) { usage(); process.exit() }

try {
  if (cmd === 'status') {
    console.log(JSON.stringify(await bridgeCall('status'), null, 2))
  } else if (cmd === 'read_last_reply') {
    const reply = await bridgeCall('read', { onStreaming: () => {} })
    if (reply.status === 'error') { console.error('Ошибка:', reply.error); process.exitCode = 1 }
    else { console.log(reply.text ?? ''); console.error(`[${reply.status}] hash=${reply.hash ?? ''} turnCount=${reply.turnCount ?? '?'}`) }
  } else if (cmd === 'ask_gemini') {
    const text = rest.join(' ').trim()
    if (!text) { console.error('Пустой текст вопроса'); usage(); process.exit() }
    const reply = await askGemini(text, { onStreaming: () => console.error('[streaming] Gemini генерирует…') })
    if (reply.status === 'error') { console.error('Ошибка:', reply.error); process.exitCode = 1 }
    else {
      console.log(reply.text ?? '')
      console.error(`[${reply.status}] reqId=${reply.reqId} hash=${reply.hash ?? ''} turnCount=${reply.turnCount ?? '?'} incomplete_marker=${reply.incomplete_marker === true}`)
    }
  } else {
    console.error('Неизвестная команда: ' + cmd)
    usage()
  }
} catch (e) {
  console.error(String(e?.message ?? e))
  process.exitCode = 1
}
