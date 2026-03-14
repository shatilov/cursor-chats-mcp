"use strict";
const path = require("path");
const crypto = require("crypto");
const { fileURLToPath, pathToFileURL } = require("url");
const { z } = require("zod");
const Database = require("better-sqlite3");
const fs = require("fs");

const CURSOR_STATE_VSCDB = process.env.CURSOR_STATE_VSCDB || "";
const CURSOR_USER_DATA = process.env.CURSOR_USER_DATA || "";
const CURSOR_PROJECT_PATH = process.env.CURSOR_PROJECT_PATH || "";

function getProjectMetadataSuffix(projectPath) {
  if (!projectPath) return "";
  return `-${crypto.createHash("md5").update(projectPath).digest("hex")}`;
}

function getExtensionMetadataPath(projectPath) {
  if (!CURSOR_USER_DATA) return null;
  return path.join(CURSOR_USER_DATA, "globalStorage", "cursor-chats", `extension-http${getProjectMetadataSuffix(projectPath)}.json`);
}

function getExtensionHttpUrl() {
  if (process.env.EXTENSION_HTTP_URL) {
    return process.env.EXTENSION_HTTP_URL;
  }
  const projectPath = getTargetProjectPath();
  const metadataPaths = [
    getExtensionMetadataPath(projectPath),
    getExtensionMetadataPath(),
  ].filter(Boolean);
  for (const metadataPath of metadataPaths) {
    if (!metadataPath || !fs.existsSync(metadataPath)) {
      continue;
    }
    try {
      const raw = fs.readFileSync(metadataPath, "utf8");
      const parsed = JSON.parse(raw);
      if (typeof parsed.extensionHttpUrl === "string" && parsed.extensionHttpUrl) {
        return parsed.extensionHttpUrl;
      }
    } catch {
      continue;
    }
  }
  return "";
}

function getChatDbSignal(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%chat%' OR key LIKE '%aichat%' OR key = 'aiService.prompts' OR key = 'composer.composerData'").all();
    const promptsRow = rows.find((row) => row.key === "aiService.prompts");
    let promptsSize = 0;
    if (promptsRow && typeof promptsRow.value === "string") {
      promptsSize = promptsRow.value.length;
    }
    return {
      rows: rows.length,
      promptsSize,
    };
  } catch {
    return {
      rows: 0,
      promptsSize: 0,
    };
  } finally {
    db.close();
  }
}

function normalizeFsPath(fsPath) {
  if (!fsPath || typeof fsPath !== "string") return null;
  try {
    return fs.realpathSync.native(fsPath);
  } catch {
    return path.resolve(fsPath);
  }
}

function getTargetProjectPath() {
  return normalizeFsPath(CURSOR_PROJECT_PATH || process.cwd());
}

function getWorkspaceFoldersFromJson(workspaceJsonPath) {
  try {
    const raw = fs.readFileSync(workspaceJsonPath, "utf8");
    const parsed = JSON.parse(raw);
    const folders = [];
    if (typeof parsed.folder === "string") {
      folders.push(parsed.folder);
    }
    if (Array.isArray(parsed.folders)) {
      for (const folder of parsed.folders) {
        if (typeof folder === "string") {
          folders.push(folder);
        } else if (folder && typeof folder.path === "string") {
          folders.push(folder.path);
        } else if (folder && typeof folder.uri === "string") {
          folders.push(folder.uri);
        }
      }
    }
    return folders.map((folder) => {
      try {
        if (folder.startsWith("file://")) {
          return normalizeFsPath(fileURLToPath(folder));
        }
      } catch {
        return null;
      }
      return normalizeFsPath(folder);
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function extractComposerEntries(data) {
  if (!data || typeof data !== "object") return [];
  const arr = Array.isArray(data.allComposers) ? data.allComposers : [];
  return arr
    .filter((item) => item && typeof item === "object" && typeof item.composerId === "string")
    .map((item) => ({
      id: item.composerId,
      title: item.name || item.subtitle || item.unifiedMode || "Untitled chat",
      updated: item.lastUpdatedAt || item.createdAt || 0,
      createdAt: item.createdAt || 0,
      subtitle: item.subtitle,
      isDraft: item.isDraft === true,
      mode: item.unifiedMode || null,
      raw: item,
    }));
}

async function loadMcpSdk() {
  const sdkRoot = path.join(__dirname, "..", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm", "server");
  const [{ McpServer }, { StdioServerTransport }] = await Promise.all([
    import(pathToFileURL(path.join(sdkRoot, "mcp.js")).href),
    import(pathToFileURL(path.join(sdkRoot, "stdio.js")).href),
  ]);
  return { McpServer, StdioServerTransport };
}

function findStateVscdb() {
  if (CURSOR_STATE_VSCDB && fs.existsSync(CURSOR_STATE_VSCDB)) {
    return CURSOR_STATE_VSCDB;
  }
  if (!CURSOR_USER_DATA) return null;
  const wsStorage = path.join(CURSOR_USER_DATA, "workspaceStorage");
  if (fs.existsSync(wsStorage)) {
    const targetProjectPath = getTargetProjectPath();
    const candidates = fs.readdirSync(wsStorage).map((d) => {
      const workspaceDir = path.join(wsStorage, d);
      const dbPath = path.join(workspaceDir, "state.vscdb");
      const workspaceJsonPath = path.join(workspaceDir, "workspace.json");
      if (!fs.existsSync(dbPath)) {
        return null;
      }
        const stat = fs.statSync(dbPath);
        const signal = getChatDbSignal(dbPath);
        return {
          workspaceDir,
          workspaceJsonPath,
          dbPath,
          mtimeMs: stat.mtimeMs,
          rows: signal.rows,
          promptsSize: signal.promptsSize,
          workspaceFolders: fs.existsSync(workspaceJsonPath) ? getWorkspaceFoldersFromJson(workspaceJsonPath) : [],
        };
      })
      .filter(Boolean);

    if (targetProjectPath) {
      const matchedCandidate = candidates.find((candidate) =>
        candidate.workspaceFolders.includes(targetProjectPath)
      );
      if (matchedCandidate) {
        return matchedCandidate.dbPath;
      }
    }

    candidates
      .sort((a, b) => {
        return b.mtimeMs - a.mtimeMs;
      });

    const best = candidates.find((candidate) => candidate.rows > 2 || candidate.promptsSize > 2);
    if (best) {
      return best.dbPath;
    }

    if (candidates.length > 0) {
      return candidates[0].dbPath;
    }
  }
  const globalPath = path.join(CURSOR_USER_DATA, "globalStorage", "state.vscdb");
  return fs.existsSync(globalPath) ? globalPath : null;
}

function findGlobalStateVscdb() {
  if (!CURSOR_USER_DATA) return null;
  const globalPath = path.join(CURSOR_USER_DATA, "globalStorage", "state.vscdb");
  return fs.existsSync(globalPath) ? globalPath : null;
}

function getAllKeysFromDb(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT key FROM ItemTable ORDER BY key").all();
    return rows.map((r) => r.key);
  } finally {
    db.close();
  }
}

function getChatsFromDb(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%chat%' OR key LIKE '%aichat%' OR key = 'aiService.prompts' OR key = 'composer.composerData'").all();
    const result = [];
    const seen = new Set();
    for (const row of rows) {
      try {
        const data = JSON.parse(row.value);
        if (data && typeof data === "object") {
          if (row.key === "composer.composerData") {
            const entries = extractComposerEntries(data);
            for (const entry of entries) {
              if (!seen.has(entry.id)) {
                seen.add(entry.id);
                result.push({
                  id: entry.id,
                  title: entry.title,
                  updated: entry.updated,
                  createdAt: entry.createdAt,
                  subtitle: entry.subtitle,
                  isDraft: entry.isDraft,
                  mode: entry.mode,
                });
              }
            }
            continue;
          }
          if (Array.isArray(data)) {
            data.forEach((item, idx) => {
              if (item && typeof item === "object" && "id" in item) {
                const id = item.id || `${row.key}[${idx}]`;
                if (!seen.has(id)) {
                  seen.add(id);
                  result.push({ id, title: item.title, updated: item.updated });
                }
              }
            });
          } else if ("id" in data) {
            if (!seen.has(data.id)) {
              seen.add(data.id);
              result.push({ id: data.id, title: data.title, updated: data.updated });
            }
          } else if (typeof data === "object" && Object.keys(data).length > 0) {
            Object.entries(data).forEach(([k, v]) => {
              if (v && typeof v === "object" && "id" in v) {
                const id = v.id || `${row.key}.${k}`;
                if (!seen.has(id)) {
                  seen.add(id);
                  result.push({ id, title: v.title, updated: v.updated });
                }
              }
            });
          }
        }
      } catch (_) {}
    }
    result.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
    return result;
  } finally {
    db.close();
  }
}

function getComposerEntriesFromDb(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'").get();
    if (!row || typeof row.value !== "string") return [];
    const data = JSON.parse(row.value);
    return extractComposerEntries(data);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function getComposerEntryFromDb(dbPath, chatId) {
  return getComposerEntriesFromDb(dbPath).find((entry) => entry.id === chatId) ?? null;
}

function getGlobalComposerData(dbPath, chatId) {
  if (!dbPath) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get(`composerData:${chatId}`);
    if (!row || typeof row.value !== "string") return null;
    return JSON.parse(row.value);
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function getGlobalBubbleRows(dbPath, chatId) {
  if (!dbPath) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE ? ORDER BY key").all(`bubbleId:${chatId}:%`);
    return rows.map((row) => {
      try {
        const parsed = JSON.parse(row.value);
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function getBubbleText(bubble) {
  if (!bubble || typeof bubble !== "object") return null;
  if (typeof bubble.text === "string" && bubble.text.trim()) return bubble.text;
  if (typeof bubble.plainText === "string" && bubble.plainText.trim()) return bubble.plainText;
  if (typeof bubble.markdown === "string" && bubble.markdown.trim()) return bubble.markdown;
  if (typeof bubble.content === "string" && bubble.content.trim()) return bubble.content;
  return null;
}

function getGlobalChatSnapshot(dbPath, chatId) {
  const composerData = getGlobalComposerData(dbPath, chatId);
  if (!composerData || typeof composerData !== "object") return null;

  const bubbles = getGlobalBubbleRows(dbPath, chatId);
  const bubbleMap = new Map(
    bubbles
      .filter((bubble) => bubble && typeof bubble.bubbleId === "string")
      .map((bubble) => [bubble.bubbleId, bubble])
  );
  const headers = Array.isArray(composerData.fullConversationHeadersOnly) ? composerData.fullConversationHeadersOnly : [];

  let latestAssistantBubble = null;
  for (let i = headers.length - 1; i >= 0; i -= 1) {
    const header = headers[i];
    if (!header || header.type !== 2 || typeof header.bubbleId !== "string") continue;
    const bubble = bubbleMap.get(header.bubbleId);
    if (bubble) {
      latestAssistantBubble = bubble;
      break;
    }
  }
  if (!latestAssistantBubble) {
    for (let i = bubbles.length - 1; i >= 0; i -= 1) {
      const bubble = bubbles[i];
      if (bubble?.type === 2) {
        latestAssistantBubble = bubble;
        break;
      }
    }
  }

  const assistantBubbles = bubbles.filter((bubble) => bubble?.type === 2);
  const reply = getBubbleText(latestAssistantBubble);

  return {
    id: chatId,
    title: composerData.name || composerData.subtitle || composerData.unifiedMode || "Untitled chat",
    subtitle: composerData.subtitle ?? null,
    updated: composerData.lastUpdatedAt ?? null,
    createdAt: composerData.createdAt ?? null,
    status: composerData.status ?? null,
    mode: composerData.unifiedMode ?? null,
    latestChatGenerationUUID: composerData.latestChatGenerationUUID ?? null,
    generatingBubbleIds: Array.isArray(composerData.generatingBubbleIds) ? composerData.generatingBubbleIds : [],
    bubbleCount: headers.length || bubbles.length,
    assistantBubbleCount: assistantBubbles.length,
    reply,
    raw: composerData,
  };
}

function getChatContent(dbPath, chatId) {
  const globalDbPath = findGlobalStateVscdb();
  const globalComposerData = getGlobalComposerData(globalDbPath, chatId);
  if (globalComposerData) {
    return JSON.stringify({
      composerData: globalComposerData,
      bubbles: getGlobalBubbleRows(globalDbPath, chatId),
    }, null, 2);
  }

  const composerEntry = getComposerEntryFromDb(dbPath, chatId);
  if (composerEntry) {
    return JSON.stringify(composerEntry.raw, null, 2);
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%chat%' OR key LIKE '%aichat%' OR key = 'aiService.prompts' OR key = 'composer.composerData'").all();
    for (const row of rows) {
      try {
        const data = JSON.parse(row.value);
        const search = (obj) => {
          if (obj && typeof obj === "object" && "id" in obj && obj.id === chatId) return obj;
          if (obj && typeof obj === "object" && "composerId" in obj && obj.composerId === chatId) return obj;
          if (Array.isArray(obj)) {
            for (const item of obj) {
              const found = search(item);
              if (found) return found;
            }
          }
          if (obj && typeof obj === "object") {
            for (const v of Object.values(obj)) {
              const found = search(v);
              if (found) return found;
            }
          }
          return null;
        };
        const found = search(data);
        if (found) return JSON.stringify(found, null, 2);
      } catch (_) {}
    }
    return null;
  } finally {
    db.close();
  }
}

function getChatContentParsed(dbPath, chatId) {
  const raw = getChatContent(dbPath, chatId);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractLastAssistantReply(chatObj) {
  if (chatObj && typeof chatObj === "object" && Array.isArray(chatObj.bubbles)) {
    for (let i = chatObj.bubbles.length - 1; i >= 0; i -= 1) {
      const bubble = chatObj.bubbles[i];
      if (bubble?.type === 2) {
        const text = getBubbleText(bubble);
        if (text) return text;
      }
    }
  }
  if (!chatObj || typeof chatObj !== "object") return null;
  const arr = chatObj.messages ?? chatObj.turns ?? chatObj.conversation ?? chatObj.parts ?? [];
  if (!Array.isArray(arr)) return null;
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (!m || typeof m !== "object") continue;
    const role = (m.role ?? m.type ?? m.kind ?? "").toLowerCase();
    const isAssistant = role === "assistant" || role === "model" || role === "bot";
    if (isAssistant) {
      const text = m.text ?? m.content ?? m.message ?? (typeof m.parts === "string" ? m.parts : null);
      if (text != null) return typeof text === "string" ? text : JSON.stringify(text);
    }
  }
  if (chatObj.lastReply) return typeof chatObj.lastReply === "string" ? chatObj.lastReply : JSON.stringify(chatObj.lastReply);
  if (chatObj.subtitle && !chatObj.isDraft) return chatObj.subtitle;
  return null;
}

function getChatStateSnapshot(dbPath, chatId) {
  const globalDbPath = findGlobalStateVscdb();
  const globalSnapshot = getGlobalChatSnapshot(globalDbPath, chatId);
  if (globalSnapshot) {
    return globalSnapshot;
  }

  const entry = getComposerEntryFromDb(dbPath, chatId);
  if (!entry) return null;
  return {
    id: entry.id,
    title: entry.title,
    subtitle: entry.subtitle ?? null,
    updated: entry.updated ?? null,
    createdAt: entry.createdAt ?? null,
    isDraft: entry.isDraft === true,
    mode: entry.mode ?? null,
  };
}

function snapshotToKey(value) {
  return value == null ? "" : JSON.stringify(value);
}

function isPromptSnapshot(state, reply, promptText) {
  if (!promptText) return false;
  return (
    reply === promptText ||
    state?.title === promptText ||
    state?.subtitle === promptText
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildHandshakePrompt(marker) {
  return [
    marker,
    "",
    "Это первое сообщение в новом чате.",
    `Ответь ровно этим UUID без изменений: ${marker}`,
  ].join("\n");
}

function escapeSqlLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function extractChatIdFromBubbleKey(key) {
  if (typeof key !== "string") return null;
  const match = /^bubbleId:([^:]+):/.exec(key);
  return match ? match[1] : null;
}

function findChatsByText(dbPath, text) {
  if (!dbPath || !text) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const likePattern = `%${escapeSqlLike(text)}%`;
    const rows = db.prepare(
      "SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%' AND value LIKE ? ESCAPE '\\' ORDER BY key DESC"
    ).all(likePattern);

    const matches = [];
    const seen = new Set();
    for (const row of rows) {
      const chatId = extractChatIdFromBubbleKey(row.key);
      if (!chatId || seen.has(chatId)) continue;
      try {
        const bubble = JSON.parse(row.value);
        const bubbleText = getBubbleText(bubble);
        if (!bubbleText || !bubbleText.includes(text)) {
          continue;
        }
        seen.add(chatId);
        matches.push({
          chatId,
          bubble,
          bubbleText,
          state: getGlobalChatSnapshot(dbPath, chatId),
        });
      } catch {
        continue;
      }
    }

    return matches.sort((a, b) => (b.state?.updated ?? 0) - (a.state?.updated ?? 0));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

async function waitForChatByText(dbPath, text, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matches = findChatsByText(dbPath, text);
    if (matches.length > 0) {
      return matches[0];
    }
    await sleep(pollMs);
  }
  return null;
}

async function bootstrapChatViaUuid(timeoutSeconds = 8, pollIntervalMs = 200) {
  const globalDbPath = findGlobalStateVscdb();
  if (!globalDbPath) {
    return { ok: false, error: "global state.vscdb не найден" };
  }

  const marker = crypto.randomUUID();
  const prompt = buildHandshakePrompt(marker);
  const sendResult = await sendPromptViaExtension(prompt, { createNewChat: true });
  if (!sendResult.ok) {
    return { ok: false, error: sendResult.error || "handshake send failed", marker, send_result: sendResult };
  }

  const match = await waitForChatByText(globalDbPath, marker, timeoutSeconds * 1000, pollIntervalMs);
  if (!match) {
    return {
      ok: false,
      error: "chat not found by handshake marker",
      marker,
      send_result: sendResult,
    };
  }

  const replyState = typeof match.state?.reply === "string" && match.state.reply.includes(marker)
    ? match.state
    : null;

  return {
    ok: true,
    chat_id: match.chatId,
    marker,
    reply_confirmed: Boolean(replyState),
    reply: replyState?.reply ?? null,
    state: replyState ?? match.state ?? getGlobalChatSnapshot(globalDbPath, match.chatId),
    send_result: sendResult,
  };
}

async function createChatViaExtension() {
  const extensionHttpUrl = getExtensionHttpUrl();
  if (!extensionHttpUrl) {
    return { ok: false, error: "EXTENSION_HTTP_URL not set" };
  }
  const url = `${extensionHttpUrl.replace(/\/$/, "")}/create-chat`;
  const res = await fetch(url, { method: "POST" });
  const text = await res.text();
  if (!res.ok) {
    try {
      const j = JSON.parse(text);
      return { ok: false, error: j.error || text };
    } catch {
      return { ok: false, error: text };
    }
  }
  try {
    const j = JSON.parse(text);
    return {
      ok: j.ok === true,
      composerId: typeof j.composerId === "string" ? j.composerId : null,
      error: j.error,
    };
  } catch {
    return { ok: true };
  }
}

async function listChatCommandsViaExtension() {
  const extensionHttpUrl = getExtensionHttpUrl();
  if (!extensionHttpUrl) {
    return { error: "EXTENSION_HTTP_URL not set", commands: [] };
  }
  const url = `${extensionHttpUrl.replace(/\/$/, "")}/list-chat-commands`;
  const res = await fetch(url);
  const text = await res.text();
  try {
    const j = JSON.parse(text);
    return { commands: j.commands || [], error: j.error };
  } catch {
    return { error: text, commands: [] };
  }
}

async function sendPromptViaExtension(messageText, options = {}) {
  const extensionHttpUrl = getExtensionHttpUrl();
  if (!extensionHttpUrl) {
    return { ok: false, error: "EXTENSION_HTTP_URL not set" };
  }
  const url = `${extensionHttpUrl.replace(/\/$/, "")}/send-prompt`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: messageText,
      chatId: typeof options.chatId === "string" ? options.chatId : undefined,
      createNewChat: options.createNewChat === true,
    }),
  });
  const text = await res.text();
  try {
    const j = JSON.parse(text);
    return {
      ok: j.ok === true,
      composerId: typeof j.composerId === "string" ? j.composerId : null,
      chatId: typeof j.composerId === "string" ? j.composerId : (typeof options.chatId === "string" ? options.chatId : null),
      error: j.error,
      inClipboard: j.inClipboard,
      submitted: j.submitted,
      openCommand: j.openCommand,
      focusCommand: j.focusCommand,
      pasteCommand: j.pasteCommand,
      submitCommand: j.submitCommand,
    };
  } catch {
    return { ok: false, error: text };
  }
}

async function waitForNextAssistantReply(globalDbPath, workspaceDbPath, chatId, baselineState, promptText, timeoutMs, pollMs) {
  let baselineStateKey = snapshotToKey(baselineState);
  let baselineAssistantBubbleCount = baselineState?.assistantBubbleCount ?? 0;
  let baselineReply = baselineState?.reply ?? null;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const state = getGlobalChatSnapshot(globalDbPath, chatId) || getChatStateSnapshot(workspaceDbPath, chatId);
    const stateKey = snapshotToKey(state);
    const changed = stateKey !== baselineStateKey;
    const reply = state?.reply || null;
    const assistantBubbleCount = state?.assistantBubbleCount ?? 0;
    const newAssistantBubble = assistantBubbleCount > baselineAssistantBubbleCount;
    const replyChanged = reply != null && reply !== baselineReply;
    const usableReply = reply && !isPromptSnapshot(state, reply, promptText);

    if ((newAssistantBubble || replyChanged || state?.status === "completed") && usableReply) {
      return { ok: true, reply, state };
    }

    if (changed) {
      baselineStateKey = stateKey;
      baselineAssistantBubbleCount = assistantBubbleCount;
      baselineReply = reply;
    }

    await sleep(pollMs);
  }

  const state = getGlobalChatSnapshot(globalDbPath, chatId) || getChatStateSnapshot(workspaceDbPath, chatId);
  return { ok: false, state };
}

async function main() {
  const { McpServer, StdioServerTransport } = await loadMcpSdk();
  const server = new McpServer({ name: "cursor-chats", version: "0.1.0" }, {});

  server.registerTool("list_state_keys", {
    description: "Отладка: список всех ключей в state.vscdb (чтобы понять, где хранятся чаты)",
    inputSchema: z.object({}).strict(),
  }, async () => {
    const dbPath = findStateVscdb();
    if (!dbPath) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "state.vscdb не найден", keys: [] }) }] };
    }
    const keys = getAllKeysFromDb(dbPath);
    return { content: [{ type: "text", text: JSON.stringify({ dbPath, count: keys.length, keys }, null, 2) }] };
  });

  server.registerTool("list_chats", {
    description: "Список чатов агентов Cursor в текущем workspace",
    inputSchema: z.object({}).strict(),
  }, async () => {
    const dbPath = findStateVscdb();
    if (!dbPath) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "state.vscdb не найден", chats: [] }, null, 2) }] };
    }
    const chats = getChatsFromDb(dbPath);
    return { content: [{ type: "text", text: JSON.stringify({ chats }, null, 2) }] };
  });

  server.registerTool("get_chat", {
    description: "Получить содержимое чата по id",
    inputSchema: z.object({ chat_id: z.string().describe("ID чата из list_chats") }).strict(),
  }, async (args) => {
    const dbPath = findStateVscdb();
    if (!dbPath) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "state.vscdb не найден" }) }] };
    }
    const content = getChatContent(dbPath, args.chat_id);
    if (!content) {
      return { content: [{ type: "text", text: JSON.stringify({ error: "Чат не найден", chat_id: args.chat_id }) }] };
    }
    return { content: [{ type: "text", text: content }] };
  });

  server.registerTool("create_chat", {
    description: "Рекомендуемый первый шаг: создать новый чат в текущем проекте через UUID-handshake и вернуть стабильный реальный chat_id. После этого chat_id нужно сохранить и использовать для всех следующих сообщений в этом чате.",
    inputSchema: z.object({}).strict(),
  }, async () => {
    const result = await bootstrapChatViaUuid(8, 200);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("list_chat_commands", {
    description: "Список command id в Cursor, связанных с чатом (для отладки create_chat)",
    inputSchema: z.object({}).strict(),
  }, async () => {
    const result = await listChatCommandsViaExtension();
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  });

  server.registerTool("send_chat_message", {
    description: "Отправить текст в уже известный chat_id без ожидания ответа. Предпочтительный flow: сначала вызвать create_chat, сохранить chat_id и затем переиспользовать его здесь. Если chat_id не передан, будет автоматически создан новый чат.",
    inputSchema: z.object({
      text: z.string().describe("Текст сообщения или бизнес-запрос, который нужно отправить в чат"),
      chat_id: z.string().optional().describe("Стабильный chat_id, обычно полученный из create_chat; если не передан, будет создан новый чат"),
    }).strict(),
  }, async (args) => {
    let chatId = args.chat_id ?? null;
    let bootstrap = null;
    if (!chatId) {
      bootstrap = await bootstrapChatViaUuid(8, 200);
      if (!bootstrap.ok) {
        return { content: [{ type: "text", text: JSON.stringify(bootstrap, null, 2) }] };
      }
      chatId = bootstrap.chat_id;
    }

    const result = await sendPromptViaExtension(args.text, { chatId });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ...result,
          chat_id: chatId,
          bootstrap: bootstrap ? {
            marker: bootstrap.marker,
            reply_confirmed: bootstrap.reply_confirmed,
          } : undefined,
        }, null, 2),
      }],
    };
  });

  server.registerTool("send_message_and_wait", {
    description: "Рекомендуемый инструмент для основного бизнес-flow: отправить сообщение в уже известный chat_id, дождаться нового ответа ассистента и вернуть его по MCP. Предпочтительный сценарий: create_chat -> сохранить chat_id -> send_message_and_wait(chat_id, text) -> вернуть поле reply пользователю.",
    inputSchema: z.object({
      text: z.string().describe("Бизнес-запрос или сообщение, на которое нужно получить ответ ассистента"),
      chat_id: z.string().optional().describe("Стабильный chat_id, обычно полученный из create_chat; если не передан, будет создан новый чат"),
      timeout_seconds: z.number().optional().describe("Макс. время ожидания в секундах"),
      poll_interval_ms: z.number().optional().describe("Интервал опроса в мс"),
    }).strict(),
  }, async (args) => {
    const timeoutSec = args.timeout_seconds ?? 90;
    const pollMs = args.poll_interval_ms ?? 2000;
    const dbPath = findStateVscdb();
    const globalDbPath = findGlobalStateVscdb();
    if (!dbPath) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "state.vscdb не найден" }) }] };
    }
    if (!globalDbPath) {
      return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "global state.vscdb не найден" }) }] };
    }

    let chatId = args.chat_id ?? null;
    let bootstrap = null;
    if (!chatId) {
      bootstrap = await bootstrapChatViaUuid(8, 200);
      if (!bootstrap.ok) {
        return { content: [{ type: "text", text: JSON.stringify(bootstrap, null, 2) }] };
      }
      chatId = bootstrap.chat_id;
    }

    const baselineState = getGlobalChatSnapshot(globalDbPath, chatId) || getChatStateSnapshot(dbPath, chatId);
    const sendResult = await sendPromptViaExtension(args.text, { chatId });
    if (!sendResult.ok) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ ok: false, error: sendResult.error, chat_id: chatId }, null, 2),
        }],
      };
    }

    const waitResult = await waitForNextAssistantReply(
      globalDbPath,
      dbPath,
      chatId,
      baselineState,
      args.text,
      timeoutSec * 1000,
      pollMs,
    );
    if (waitResult.ok) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            ok: true,
            chat_id: chatId,
            reply: waitResult.reply,
            state: waitResult.state,
            send_result: sendResult,
            bootstrap: bootstrap ? {
              marker: bootstrap.marker,
              reply_confirmed: bootstrap.reply_confirmed,
            } : undefined,
          }, null, 2),
        }],
      };
    }

    const state = waitResult.state || getGlobalChatSnapshot(globalDbPath, chatId) || getChatStateSnapshot(dbPath, chatId);
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: false,
          error: "timeout",
          chat_id: chatId,
          state,
          send_result: sendResult,
          bootstrap: bootstrap ? {
            marker: bootstrap.marker,
            reply_confirmed: bootstrap.reply_confirmed,
          } : undefined,
        }, null, 2),
      }],
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
