# Harness Bridge — локальный мост Chrome (MV3) ↔ DeepSeek Harness для открытых вкладок

Прототип: три компонента, обмен строго по явной команде, без фоновых авто-циклов и скрытой автоотправки.

## Протокол (JSON по WebSocket `ws://127.0.0.1:17321/?token=<TOKEN>`)

Первое сообщение каждой стороны — приветствие с ролью:

```json
{ "type": "hello", "role": "extension" | "dsh" }
```

Одна активная роль каждого типа. Токен проверяется на WebSocket-upgrade (401 при неверном).

### Команды (dsh → bridge → extension)

```json
{ "type": "read", "id": "r-1" }
{ "type": "ask", "id": "a-1", "text": "ping" }
```

### Ответы (extension → bridge → dsh)

```json
{ "type": "reply", "id": "a-1", "status": "done", "text": "...", "hash": "1a2b3c4d" }
{ "type": "reply", "id": "a-1", "status": "streaming" }
{ "type": "reply", "id": "a-1", "status": "error", "error": "send disabled" }
```

`status`: `done` | `streaming` | `error`. `hash` — FNV-1a 32-bit от нормализованного текста последнего ответа; вместе с `turnCount` служит признаком нового завершённого ответа.

### Состояние моста

```json
{ "type": "status", "connected": { "extension": true, "dsh": true }, "busy": false }
```

Рассылается при подключениях/отключениях, захвате/освобождении busy lock и по запросу `{ "type": "status" }`.

### Heartbeat (живость сокета)

```json
{ "type": "ping" }
{ "type": "pong" }
```

Клиент (extension) шлёт `ping` каждые 15 с и ждёт `pong`; нет `pong` дольше 45 с — сокет
считается half-open и пересоздаётся. Сервер шлёт JSON `ping` каждые 20 с (extension отвечает
`pong`) и рвёт соединение без активности дольше 60 с. Only JSON-уровень: WS-контрольный ping
(opcode 0x9) рвал Node-клиент 1006 — не использовать. Без heartbeat MV3 service worker засыпал,
сокет «залипал» до таймаута моста.

### Busy lock и таймаут

Пока в работе один `read`/`ask`, вторая команда получает `{ "type": "reply", "id": "...", "status": "error", "error": "bridge busy" }`.
Таймаут (`BRIDGE_TIMEOUT_MS`, по умолчанию 120000 мс) снимает lock, шлёт dsh ошибку и отправляет extension `{ "type": "cancel", "id": "..." }`.

## Файлы

- `bridge/server.mjs` — loopback-сервер, токен, маршрутизация, busy lock.
- `extension/` — Chrome MV3: service worker, content script, popup.
- `dsh-adapter/cli.mjs` — CLI: `status`, `read_last_reply`, `ask_gemini` (с `target`).
