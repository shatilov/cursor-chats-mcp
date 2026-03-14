# Cursor Chats MCP

Расширение Cursor: управление чатами агентов через MCP.

При активации регистрирует MCP-сервер `cursor-chats` с инструментами:

- **list_chats** — список чатов в текущем workspace (читает `state.vscdb`), без аргументов
- **get_chat** — содержимое чата по `chat_id` из list_chats
- **create_chat** — быстро создать новый чат через UUID-handshake: первым сообщением отправляет UUID и просьбу повторить его, затем сразу находит чат по этому маркеру и возвращает реальный `chat_id`
- **send_chat_message** — отправить текст в конкретный `chat_id`; если `chat_id` не передан, сначала создаёт новый чат через UUID-handshake
- **send_message_and_wait** — отправить текст в конкретный `chat_id` и дождаться нового ответа ассистента; если `chat_id` не передан, сначала создаёт новый чат через UUID-handshake. Аргументы: `text`, опционально `chat_id`, `timeout_seconds`, `poll_interval_ms`
- **list_chat_commands** — список command id, связанных с чатом (для отладки)

Для bootstrap нового чата используется служебное первое сообщение вида `UUID + инструкция повторить UUID`, после чего сервер сразу ищет реальный чат в `cursorDiskKV` по тексту маркера, не ожидая полного ответа модели. Дальнейшие сообщения отправляются уже в найденный `chat_id`.

На стороне расширения для отправки текста используются команды фокуса/создания чата и буфер обмена. Для повторного взаимодействия с уже созданным чатом используется его реальный `chat_id`.

## Установка

### Сборка и запуск в режиме разработки

1. `npm install && npm run compile`
2. В Cursor: открыть папку `cursor-chats-mcp` → Run and Debug → Run Extension (F5)

### Установка в Cursor из .vsix

1. `npm run compile`
2. Упаковать **с зависимостями** (без `--no-dependencies`, иначе MCP-сервер падает при запуске):
   ```bash
   npx @vscode/vsce package
   ```
3. Установить:
   ```bash
   cursor --install-extension ./cursor-chats-mcp-0.1.0.vsix
   ```
   или через Cursor: Command Palette → «Install from VSIX...» → выбрать `.vsix`.
4. Перезагрузить окно Cursor (Developer: Reload Window).

В настройках MCP сервер отображается как **extension-cursor-chats** (или с префиксом `user-airetry.cursor-chats-mcp-extension-cursor-chats`).

## Требования

- Cursor с поддержкой MCP Extension API
- Node.js в PATH (для запуска MCP-процесса)

Формат `state.vscdb` не документирован и может измениться в новых версиях Cursor.
