import * as vscode from "vscode";
import * as crypto from "crypto";
import * as child_process from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";

const MCP_SERVER_NAME = "cursor-chats";

const SUBMIT_IDS = [
  "composer.sendToAgent",
  "composer.startComposerPrompt",
  "composer.startComposerPrompt2",
  "aichat.newfollowupaction",
  "workbench.action.chat.stopListeningAndSubmit",
  "workbench.action.chat.submit",
  "workbench.action.chat.acceptInput",
  "aichat.submit",
  "cursor.chat.submit",
  "chat.submit",
];

const FOCUS_IDS = [
  "composer.focusComposer",
  "workbench.action.chat.open",
  "chatgpt.openSidebar",
  "chatgpt.sidebarView.focus",
  "workbench.panel.chat",
];

const PASTE_IDS = [
  "editor.action.clipboardPasteAction",
  "paste",
];

const CREATE_CHAT_IDS = [
  "composer.newAgentChat",
  "composer.createNew",
  "composer.createNewComposerTab",
];

type CommandRunner = (id: string, ...args: unknown[]) => Promise<unknown>;

type CommandResult = {
  command: string | null;
  ok: boolean;
};

type SubmitResult = {
  command: string | null;
  submitted: boolean;
};

type CreateChatResult = {
  createCommand: string | null;
  composerId: string | null;
  focusCommand: string | null;
  ok: boolean;
};

type ComposerEntry = {
  composerId: string;
  createdAt: number;
  isDraft: boolean;
  lastUpdatedAt: number | null;
  subtitle: string | null;
  title: string | null;
  mode: string | null;
};

type WorkspaceComposerState = {
  entries: ComposerEntry[];
  lastFocusedIds: string[];
  selectedIds: string[];
};

type ComposerResolutionBaseline = {
  selectedIds: string[];
  workspaceDbIds: string[];
  globalDbIds: string[];
};

type Logger = (message: string) => void;

const COMMAND_TIMEOUT_MS = 900;
const COMMAND_SETTLE_MS = 150;
const CREATE_RESOLUTION_TIMEOUT_MS = 1200;
const FOCUS_RESOLUTION_TIMEOUT_MS = 700;
const SQLITE_TIMEOUT_MS = 1200;
const SUBMIT_VERIFY_TIMEOUT_MS = 2500;
const SUBMIT_VERIFY_POLL_MS = 120;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return await Promise.race([
    promise,
    sleep(timeoutMs).then(() => {
      throw new Error(`Command timed out: ${label}`);
    }),
  ]);
}

async function tryCommand(run: CommandRunner, id: string, ...args: unknown[]): Promise<boolean> {
  try {
    await runWithTimeout(run(id, ...args), COMMAND_TIMEOUT_MS, id);
    return true;
  } catch {
    return false;
  }
}

async function getAvailableCommandIds(): Promise<Set<string>> {
  try {
    return new Set(await vscode.commands.getCommands(true));
  } catch {
    return new Set();
  }
}

function filterKnownCommands(ids: string[], availableCommandIds: Set<string>): string[] {
  const seen = new Set<string>();
  return ids.filter((id) => {
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return availableCommandIds.size === 0 || availableCommandIds.has(id);
  });
}

async function focusComposer(
  run: CommandRunner,
  availableCommandIds: Set<string>,
  log?: Logger,
): Promise<CommandResult> {
  for (const id of filterKnownCommands(FOCUS_IDS, availableCommandIds)) {
    if (await tryCommand(run, id)) {
      log?.(`focus succeeded via ${id}`);
      await sleep(COMMAND_SETTLE_MS);
      return { command: id, ok: true };
    }
    log?.(`focus failed via ${id}`);
  }
  return { command: null, ok: false };
}

function normalizeComposerIds(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && item.length > 0);
  }
  if (typeof value === "string" && value.length > 0) {
    return [value];
  }
  return [];
}

async function getSelectedComposerIds(run: CommandRunner): Promise<string[]> {
  try {
    const result = await runWithTimeout(run("composer.getOrderedSelectedComposerIds"), COMMAND_TIMEOUT_MS, "composer.getOrderedSelectedComposerIds");
    return normalizeComposerIds(result);
  } catch {
    return [];
  }
}

function pickComposerId(beforeIds: string[], afterIds: string[]): string | null {
  const before = new Set(beforeIds);
  const newId = afterIds.find((id) => !before.has(id));
  return newId || afterIds[0] || null;
}

function readComposerDataFromDb(dbPath: string | null): Record<string, unknown> | null {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return null;
  }
  try {
    const raw = child_process.execFileSync(
      "sqlite3",
      [dbPath, "select value from ItemTable where key='composer.composerData';"],
      {
        encoding: "utf8",
        timeout: SQLITE_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      },
    ).trim();
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function extractComposerEntries(data: Record<string, unknown> | null): ComposerEntry[] {
  if (!data) {
    return [];
  }
  const allComposers = Array.isArray(data.allComposers) ? data.allComposers : [];
  return allComposers
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && typeof item.composerId === "string")
    .map((item) => ({
      composerId: item.composerId as string,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : 0,
      isDraft: item.isDraft === true,
      lastUpdatedAt: typeof item.lastUpdatedAt === "number" ? item.lastUpdatedAt : null,
      subtitle: typeof item.subtitle === "string" ? item.subtitle : null,
      title: typeof item.name === "string" ? item.name : null,
      mode: typeof item.unifiedMode === "string" ? item.unifiedMode : null,
    }));
}

function getWorkspaceComposerStateFromDb(dbPath: string | null): WorkspaceComposerState {
  const composerData = readComposerDataFromDb(dbPath);
  if (!composerData) {
    return { entries: [], lastFocusedIds: [], selectedIds: [] };
  }
  return {
    entries: extractComposerEntries(composerData),
    lastFocusedIds: normalizeComposerIds(composerData.lastFocusedComposerIds),
    selectedIds: normalizeComposerIds(composerData.selectedComposerIds),
  };
}

function pickNewComposerId(beforeIds: string[], afterEntries: ComposerEntry[]): string | null {
  const before = new Set(beforeIds);
  const newEntries = afterEntries
    .filter((entry) => !before.has(entry.composerId))
    .sort((a, b) => b.createdAt - a.createdAt);
  const preferred = newEntries.find((entry) => entry.mode === "agent") || newEntries[0];
  return preferred?.composerId || null;
}

function pickSelectedAgentComposerId(selectedIds: string[], afterEntries: ComposerEntry[]): string | null {
  const byId = new Map(afterEntries.map((entry) => [entry.composerId, entry]));
  for (const id of selectedIds) {
    const entry = byId.get(id);
    if (entry?.mode === "agent") {
      return id;
    }
  }
  return null;
}

async function resolveComposerId(
  run: CommandRunner,
  workspaceDbPath: string | null,
  _globalDbPath: string | null,
  beforeSelectedIds: string[],
  beforeWorkspaceDbIds: string[],
  _beforeGlobalDbIds: string[],
  requireNewChat: boolean,
  timeoutMs = 8000,
): Promise<string | null> {
  const beforeSelected = new Set(beforeSelectedIds);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const selectedIdsAfter = await getSelectedComposerIds(run);
    const workspaceState = getWorkspaceComposerStateFromDb(workspaceDbPath);
    const workspaceEntries = workspaceState.entries;
    const focusedAfter = Array.from(new Set([
      ...selectedIdsAfter,
      ...workspaceState.lastFocusedIds,
      ...workspaceState.selectedIds,
    ]));

    const newFocusedAgentComposerId = pickSelectedAgentComposerId(
      focusedAfter.filter((id) => !beforeSelected.has(id)),
      workspaceEntries,
    );
    if (newFocusedAgentComposerId) {
      return newFocusedAgentComposerId;
    }

    const newFocusedComposerId = focusedAfter.find((id) => !beforeSelected.has(id)) || null;
    if (newFocusedComposerId) {
      return newFocusedComposerId;
    }

    const workspaceComposerId = pickNewComposerId(beforeWorkspaceDbIds, workspaceEntries);
    if (workspaceComposerId) {
      return workspaceComposerId;
    }

    if (!requireNewChat) {
      const selectedComposerId = pickSelectedAgentComposerId(focusedAfter, workspaceEntries);
      if (selectedComposerId) {
        return selectedComposerId;
      }
      if (focusedAfter[0]) {
        return focusedAfter[0];
      }
    }

    await sleep(250);
  }
  return null;
}

async function captureComposerResolutionBaseline(
  run: CommandRunner,
  workspaceDbPath: string | null,
  _globalDbPath: string | null,
): Promise<ComposerResolutionBaseline> {
  const selectedBefore = await getSelectedComposerIds(run);
  const workspaceStateBefore = getWorkspaceComposerStateFromDb(workspaceDbPath);
  return {
    selectedIds: Array.from(new Set([
      ...selectedBefore,
      ...workspaceStateBefore.selectedIds,
      ...workspaceStateBefore.lastFocusedIds,
    ])),
    workspaceDbIds: workspaceStateBefore.entries.map((entry) => entry.composerId),
    globalDbIds: [],
  };
}

async function pastePrompt(run: CommandRunner, text: string): Promise<CommandResult> {
  for (const id of PASTE_IDS) {
    if (await tryCommand(run, id)) {
      await sleep(COMMAND_SETTLE_MS);
      return { command: id, ok: true };
    }
  }
  if (await tryCommand(run, "type", { text })) {
    await sleep(COMMAND_SETTLE_MS);
    return { command: "type", ok: true };
  }
  return { command: null, ok: false };
}

function runAppleScript(lines: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform !== "darwin") {
      resolve(false);
      return;
    }
    const args = lines.flatMap((line) => ["-e", line]);
    child_process.execFile(
      "osascript",
      args,
      { timeout: 3000 },
      (err) => resolve(!err),
    );
  });
}

function simulateKeyCode(keyCode: number, modifiers: string[] = []): Promise<boolean> {
  const usingClause = modifiers.length === 0
    ? ""
    : modifiers.length === 1
      ? ` using ${modifiers[0]} down`
      : ` using {${modifiers.map((modifier) => `${modifier} down`).join(", ")}}`;
  return runAppleScript([
    "tell application \"Cursor\" to activate",
    "delay 0.2",
    `tell application \"System Events\" to key code ${keyCode}${usingClause}`,
  ]);
}

function simulateCommandEnterKey(): Promise<boolean> {
  return simulateKeyCode(36, ["command"]);
}

function simulateEnterKey(): Promise<boolean> {
  return simulateKeyCode(36);
}

function getComposerEntryFromDb(dbPath: string | null, composerId: string | null): ComposerEntry | null {
  if (!composerId) {
    return null;
  }
  return getWorkspaceComposerStateFromDb(dbPath).entries.find((entry) => entry.composerId === composerId) ?? null;
}

async function waitForSubmittedComposer(
  dbPath: string | null,
  composerId: string | null,
  timeoutMs = SUBMIT_VERIFY_TIMEOUT_MS,
): Promise<boolean> {
  if (!composerId) {
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entry = getComposerEntryFromDb(dbPath, composerId);
    if (entry && entry.isDraft === false) {
      return true;
    }
    await sleep(SUBMIT_VERIFY_POLL_MS);
  }
  return false;
}

async function trySubmit(
  run: CommandRunner,
  workspaceDbPath: string | null,
  composerId: string | null,
  availableCommandIds: Set<string>,
  log?: Logger,
): Promise<SubmitResult> {
  await sleep(200);
  if (await simulateCommandEnterKey()) {
    if (!composerId || await waitForSubmittedComposer(workspaceDbPath, composerId)) {
      return { command: "keyboard:cmd+enter", submitted: true };
    }
    log?.("keyboard:cmd+enter executed but composer remained draft");
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await sleep(150);
    for (const id of filterKnownCommands(SUBMIT_IDS, availableCommandIds)) {
      if (await tryCommand(run, id)) {
        if (!composerId || await waitForSubmittedComposer(workspaceDbPath, composerId)) {
          return { command: id, submitted: true };
        }
        log?.(`${id} executed but composer remained draft`);
      }
    }
    await sleep(250);
  }

  if (await simulateEnterKey()) {
    if (!composerId || await waitForSubmittedComposer(workspaceDbPath, composerId)) {
      return { command: "keyboard:enter", submitted: true };
    }
    log?.("keyboard:enter executed but composer remained draft");
  }

  for (const id of filterKnownCommands(SUBMIT_IDS, availableCommandIds)) {
    if (await tryCommand(run, id)) {
      if (!composerId || await waitForSubmittedComposer(workspaceDbPath, composerId)) {
        return { command: id, submitted: true };
      }
      log?.(`${id} executed but composer remained draft`);
    }
  }

  return { command: null, submitted: false };
}

async function focusExistingChat(
  run: CommandRunner,
  workspaceDbPath: string | null,
  globalDbPath: string | null,
  availableCommandIds: Set<string>,
  log?: Logger,
): Promise<CreateChatResult> {
  const baseline = await captureComposerResolutionBaseline(run, workspaceDbPath, globalDbPath);
  const focusResult = await focusComposer(run, availableCommandIds, log);
  const composerId = (await resolveComposerId(
    run,
    workspaceDbPath,
    globalDbPath,
    baseline.selectedIds,
    baseline.workspaceDbIds,
    baseline.globalDbIds,
    false,
    FOCUS_RESOLUTION_TIMEOUT_MS,
  )) ?? baseline.selectedIds[0] ?? null;

  return {
    createCommand: null,
    composerId,
    focusCommand: focusResult.command,
    ok: focusResult.ok,
  };
}

async function createChat(
  run: CommandRunner,
  workspaceDbPath: string | null,
  globalDbPath: string | null,
  availableCommandIds: Set<string>,
  log?: Logger,
): Promise<CreateChatResult> {
  const baseline = await captureComposerResolutionBaseline(run, workspaceDbPath, globalDbPath);
  const createIds = filterKnownCommands(CREATE_CHAT_IDS, availableCommandIds);

  for (const id of createIds) {
    const commandOk = await tryCommand(run, id);
    log?.(`create candidate ${id}: ${commandOk ? "completed" : "failed or timed out"}`);
    await sleep(COMMAND_SETTLE_MS);

    const composerId = await resolveComposerId(
      run,
      workspaceDbPath,
      globalDbPath,
      baseline.selectedIds,
      baseline.workspaceDbIds,
      baseline.globalDbIds,
      true,
      CREATE_RESOLUTION_TIMEOUT_MS,
    );

    if (composerId) {
      return {
        createCommand: id,
        composerId,
        focusCommand: null,
        ok: true,
      };
    }

    if (commandOk) {
      return {
        createCommand: id,
        composerId: null,
        focusCommand: null,
        ok: true,
      };
    }
  }

  return {
    createCommand: null,
    composerId: null,
    focusCommand: null,
    ok: false,
  };
}

async function focusChatById(
  run: CommandRunner,
  chatId: string,
  availableCommandIds: Set<string>,
  log?: Logger,
): Promise<CreateChatResult> {
  const candidateIds = filterKnownCommands([
    `workbench.panel.aichat.view.${chatId}.focus`,
    `workbench.panel.aichat.view.${chatId}.open`,
  ], availableCommandIds);

  for (const id of candidateIds) {
    if (await tryCommand(run, id)) {
      log?.(`focused chat ${chatId} via ${id}`);
      await sleep(COMMAND_SETTLE_MS);
      return {
        createCommand: null,
        composerId: chatId,
        focusCommand: id,
        ok: true,
      };
    }
    log?.(`failed to focus chat ${chatId} via ${id}`);
  }

  return {
    createCommand: null,
    composerId: null,
    focusCommand: null,
    ok: false,
  };
}

function getCursorUserDataPath(): string {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "Cursor", "User");
  }
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || "", "Cursor", "User");
  }
  return path.join(home, ".config", "Cursor", "User");
}

function normalizeFsPath(fsPath: string | undefined | null): string | null {
  if (!fsPath) {
    return null;
  }
  try {
    return fs.realpathSync.native(fsPath);
  } catch {
    return path.resolve(fsPath);
  }
}

function getWorkspaceFoldersFromJson(workspaceJsonPath: string): string[] {
  try {
    const raw = fs.readFileSync(workspaceJsonPath, "utf8");
    const parsed = JSON.parse(raw) as {
      folder?: string;
      folders?: Array<string | { path?: string; uri?: string }>;
    };
    const folders: string[] = [];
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
          try {
            folders.push(vscode.Uri.parse(folder.uri).fsPath);
          } catch {
            //
          }
        }
      }
    }
    return folders
      .map((folder) => normalizeFsPath(folder))
      .filter((folder): folder is string => typeof folder === "string" && folder.length > 0);
  } catch {
    return [];
  }
}

function findWorkspaceStateVscdbPath(userData: string, workspaceFolder?: string): string | null {
  const wsStorage = path.join(userData, "workspaceStorage");
  if (!fs.existsSync(wsStorage)) {
    return null;
  }

  const targetProjectPath = normalizeFsPath(workspaceFolder);
  const candidates = fs.readdirSync(wsStorage)
    .map((entry) => {
      const workspaceDir = path.join(wsStorage, entry);
      const dbPath = path.join(workspaceDir, "state.vscdb");
      const workspaceJsonPath = path.join(workspaceDir, "workspace.json");
      if (!fs.existsSync(dbPath)) {
        return null;
      }
      return {
        dbPath,
        mtimeMs: fs.statSync(dbPath).mtimeMs,
        workspaceFolders: fs.existsSync(workspaceJsonPath) ? getWorkspaceFoldersFromJson(workspaceJsonPath) : [],
      };
    })
    .filter((candidate): candidate is { dbPath: string; mtimeMs: number; workspaceFolders: string[] } => candidate !== null);

  if (targetProjectPath) {
    const matched = candidates.find((candidate) => candidate.workspaceFolders.includes(targetProjectPath));
    if (matched) {
      return matched.dbPath;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.dbPath ?? null;
}

function getStateVscdbPath(context: vscode.ExtensionContext): string | null {
  if (context.storageUri) {
    return path.join(context.storageUri.fsPath, "state.vscdb");
  }
  const userData = getCursorUserDataPath();
  return path.join(userData, "globalStorage", "state.vscdb");
}

function getGlobalStateVscdbPath(): string {
  return path.join(getCursorUserDataPath(), "globalStorage", "state.vscdb");
}

function getProjectMetadataSuffix(projectPath?: string): string {
  if (!projectPath) {
    return "";
  }
  return `-${crypto.createHash("md5").update(projectPath).digest("hex")}`;
}

function getExtensionMetadataPath(userData: string, projectPath?: string): string {
  return path.join(userData, "globalStorage", "cursor-chats", `extension-http${getProjectMetadataSuffix(projectPath)}.json`);
}

function persistExtensionHttpUrl(userData: string, extensionHttpUrl: string, projectPath?: string): void {
  const metadataPaths = [
    getExtensionMetadataPath(userData),
    getExtensionMetadataPath(userData, projectPath),
  ];
  for (const metadataPath of new Set(metadataPaths)) {
    fs.mkdirSync(path.dirname(metadataPath), { recursive: true });
    fs.writeFileSync(metadataPath, JSON.stringify({
      extensionHttpUrl,
      updatedAt: Date.now(),
      pid: process.pid,
      projectPath: projectPath || null,
    }, null, 2));
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const userData = getCursorUserDataPath();
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const stateVscdb = findWorkspaceStateVscdbPath(userData, workspaceFolder) ?? getStateVscdbPath(context);
  const globalStateVscdb = getGlobalStateVscdbPath();
  const output = vscode.window.createOutputChannel("Cursor Chats MCP");
  const log: Logger = (message) => {
    output.appendLine(`[${new Date().toISOString()}] ${message}`);
  };
  log(`activate workspaceFolder=${workspaceFolder ?? "<none>"} stateVscdb=${stateVscdb ?? "<none>"} globalStateVscdb=${globalStateVscdb}`);
  const executeCommand = (id: string, ...args: unknown[]) =>
    (vscode.commands as unknown as { executeCommand(command: string, ...a: unknown[]): Promise<unknown> }).executeCommand(id, ...args);

  const server = http.createServer((req, res) => {
    const allowOrigin = (): void => {
      res.setHeader("Access-Control-Allow-Origin", "*");
    };
    if (req.method === "OPTIONS") {
      allowOrigin();
      res.setHeader("Access-Control-Allow-Methods", "POST, GET");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && req.url === "/list-chat-commands") {
      allowOrigin();
      void (async () => {
        try {
          const all = await vscode.commands.getCommands();
          const chatKeywords = /chat|conversation|composer|aichat/i;
          const submitKeywords = /submit|acceptInput|send/i;
          const chatIds = all.filter((id) => chatKeywords.test(id) && !id.startsWith("_")).sort();
          const submitIds = all.filter((id) => submitKeywords.test(id) && chatKeywords.test(id) && !id.startsWith("_")).sort();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ commands: chatIds, submitCommands: submitIds }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(e) }));
        }
      })();
      return;
    }
    if (req.method === "POST" && req.url === "/execute-command") {
      allowOrigin();
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        void (async () => {
          try {
            const parsed = JSON.parse(body || "{}");
            const id = typeof parsed.id === "string" ? parsed.id : "";
            const args = Array.isArray(parsed.args) ? parsed.args : [];
            if (!id) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "missing command id" }));
              return;
            }
            const result = await executeCommand(id, ...args);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, id, result }));
          } catch (error) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: String(error) }));
          }
        })();
      });
      return;
    }
    if (req.method === "POST" && req.url === "/send-prompt") {
      allowOrigin();
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        void (async () => {
          let text = "";
          let chatId: string | null = null;
          let createNewChat = false;
          try {
            const j = JSON.parse(body || "{}");
            text = typeof j.text === "string" ? j.text : "";
            chatId = typeof j.chatId === "string" && j.chatId.length > 0 ? j.chatId : null;
            createNewChat = j.createNewChat === true;
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "invalid JSON or missing text" }));
            return;
          }
          log(`/send-prompt chatId=${chatId ?? "<auto>"} createNewChat=${createNewChat} textLength=${text.length}`);
          const run = (id: string, ...args: unknown[]) => executeCommand(id, ...args);
          const availableCommandIds = await getAvailableCommandIds();
          const baseline = await captureComposerResolutionBaseline(run, stateVscdb, globalStateVscdb);
          let targetResult: CreateChatResult;
          if (chatId) {
            targetResult = await focusChatById(run, chatId, availableCommandIds, log);
          } else if (createNewChat) {
            targetResult = await createChat(run, stateVscdb, globalStateVscdb, availableCommandIds, log);
          } else {
            const existingFocusResult = await focusExistingChat(run, stateVscdb, globalStateVscdb, availableCommandIds, log);
            targetResult = existingFocusResult.ok
              ? existingFocusResult
              : await createChat(run, stateVscdb, globalStateVscdb, availableCommandIds, log);
          }
          const createCommand = targetResult.createCommand;
          const focusCommand = targetResult.focusCommand;
          if (!targetResult.ok) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: false,
              error: chatId
                ? `unable to focus chat ${chatId}`
                : "unable to focus or create a chat composer",
            }));
            return;
          }
          await sleep(500);

          let clipboardBefore = "";
          try {
            clipboardBefore = await vscode.env.clipboard.readText();
            await vscode.env.clipboard.writeText(text);
          } catch {
            //
          }
          await sleep(250);
          const pasteResult = await pastePrompt(run, text);
          try {
            await vscode.env.clipboard.writeText(clipboardBefore);
          } catch {
            //
          }
          if (!pasteResult.ok) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: false,
              error: "paste failed",
              createCommand,
            }));
            return;
          }

          const activeComposerId = targetResult.composerId
            ?? pickComposerId(baseline.selectedIds, await getSelectedComposerIds(run))
            ?? null;
          await sleep(300);
          const submitResult = await trySubmit(run, stateVscdb, activeComposerId, availableCommandIds, log);
          const ok = submitResult.submitted;
          const composerId = submitResult.submitted
            ? (targetResult.composerId ?? activeComposerId ?? (!createCommand ? baseline.selectedIds[0] ?? null : null))
            : null;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok,
            composerId: targetResult.composerId ?? composerId,
            inClipboard: true,
            submitted: submitResult.submitted,
            createCommand,
            focusCommand,
            pasteCommand: pasteResult.command,
            submitCommand: submitResult.command,
            error: submitResult.submitted ? undefined : "message created but not submitted",
          }));
        })();
      });
      return;
    }
    if (req.method === "POST" && req.url === "/create-chat") {
      allowOrigin();
      void (async () => {
        log("/create-chat");
        const run = (id: string) => executeCommand(id);
        const availableCommandIds = await getAvailableCommandIds();
        const createResult = await createChat(run, stateVscdb, globalStateVscdb, availableCommandIds, log);
        if (!createResult.ok) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "create-chat failed" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          createCommand: createResult.createCommand,
          composerId: createResult.composerId,
          focusCommand: createResult.focusCommand,
        }));
      })();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const extensionHttpUrl = `http://127.0.0.1:${port}`;
    persistExtensionHttpUrl(userData, extensionHttpUrl, workspaceFolder);

    const env: Record<string, string> = {
      EXTENSION_HTTP_URL: extensionHttpUrl,
      CURSOR_USER_DATA: userData,
    };
    if (workspaceFolder) {
      env.CURSOR_PROJECT_PATH = workspaceFolder;
    }
    if (stateVscdb) {
      env.CURSOR_STATE_VSCDB = stateVscdb;
    }

    const serverPath = context.asAbsolutePath(path.join("out", "mcp-server.js"));
    const cursor = (vscode as unknown as { cursor?: { mcp?: { registerServer: (c: unknown) => void } } }).cursor;
    if (cursor?.mcp?.registerServer) {
      cursor.mcp.registerServer({
        name: MCP_SERVER_NAME,
        server: {
          command: "node",
          args: [serverPath],
          env: { ...process.env, ...env },
        },
      });
    }
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("cursor-chats.triggerSubmit", async () => {
      const run: CommandRunner = (id: string, ...args: unknown[]) => executeCommand(id, ...args);
      const availableCommandIds = await getAvailableCommandIds();
      const selectedIds = await getSelectedComposerIds(run);
      await trySubmit(run, stateVscdb, selectedIds[0] ?? null, availableCommandIds, log);
    })
  );
  context.subscriptions.push({
    dispose: () => {
      output.dispose();
      server.close();
      const cursor = (vscode as unknown as { cursor?: { mcp?: { unregisterServer: (n: string) => void } } }).cursor;
      if (cursor?.mcp?.unregisterServer) {
        cursor.mcp.unregisterServer(MCP_SERVER_NAME);
      }
    },
  });
}

export function deactivate(): void {}
