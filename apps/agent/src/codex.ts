import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import WebSocket from "ws";
import { nanoid } from "nanoid";
import type { ClientCommand, HookEvent } from "@codexremote/shared";

export class CodexBridge {
  private process?: ChildProcessWithoutNullStreams;
  private socket?: WebSocket;
  private activeSessionId = "codex-app-server";
  private nextRequestId = 1;
  private initialized = false;
  private readonly threadIds = new Map<string, string>();
  private readonly sessionIdsByThreadId = new Map<string, string>();
  private readonly syncedThreadIds = new Set<string>();
  private readonly activeTurnIdsByThreadId = new Map<string, string>();
  private readonly approvalRequests = new Map<string, { rpcId: string; method: string; sessionId: string; threadId?: string; params: unknown }>();
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  constructor(
    private readonly appServerUrl: string,
    private readonly listenUrl: string,
    private readonly autoStart: boolean,
    private readonly onEvent: (event: HookEvent) => void
  ) {}

  async start(): Promise<void> {
    try {
      await this.connect();
      return;
    } catch {
      if (!this.autoStart) throw new Error("codex_app_server_unavailable");
    }

    if (this.autoStart) {
      this.process = spawn("codex", ["app-server", "--listen", this.listenUrl], {
        stdio: "pipe",
        shell: process.platform === "win32"
      });
      this.process.stdout.on("data", (chunk) => process.stdout.write(`[codex] ${chunk}`));
      this.process.stderr.on("data", (chunk) => process.stderr.write(`[codex] ${chunk}`));
      await delay(1200);
    }
    await this.connect();
  }

  async execute(command: ClientCommand): Promise<{ ok: boolean; output?: string; error?: string }> {
    this.activeSessionId = command.sessionId;
    try {
      await this.ensureConnected();
      if (command.type === "sendPrompt") {
        const threadId = await this.ensureThread(command.sessionId);
        await this.startTurnWithRetry(command.sessionId, threadId, command.commandId, command.prompt);
        return { ok: true, output: "Prompt sent to Codex" };
      }

      if (command.type === "approvalDecision") {
        const request = this.approvalRequests.get(command.approvalId);
        if (!request) return { ok: false, error: "approval_request_not_found" };
        this.respondToServerRequest(request.rpcId, approvalResponseFor(request.method, command.approved, request.params));
        this.approvalRequests.delete(command.approvalId);
        return { ok: true, output: "Approval sent to Codex" };
      }

      if (command.type === "interruptTurn") {
        const threadId = await this.ensureThread(command.sessionId);
        const turnId = this.activeTurnIdsByThreadId.get(threadId);
        if (!turnId) return { ok: false, error: "no_active_turn" };
        await this.request("turn/interrupt", { threadId, turnId });
        return { ok: true, output: "Turn interrupted" };
      }

      if (command.type === "syncThreads") {
        await this.syncThreads();
        return { ok: true, output: "Threads synced" };
      }

      if (command.type === "readThread") {
        const threadId = await this.ensureThread(command.sessionId);
        await this.readThread(threadId);
        return { ok: true, output: "Thread read" };
      }

      return { ok: false, error: "unsupported_command" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  stop(): void {
    this.socket?.close();
    this.process?.kill();
  }

  private async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.appServerUrl);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error("codex_app_server_connect_timeout"));
      }, 5000);
      socket.once("open", () => {
        clearTimeout(timer);
        this.socket = socket;
        this.initialized = false;
        resolve();
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      socket.on("message", (data) => {
        const rawText = String(data);
        process.stdout.write(`[codex-event] ${rawText}\n`);
        if (this.handleServerRequest(rawText)) return;
        this.handleRpcMessage(rawText);
        if (!isRpcResponse(rawText)) this.onEvent(this.toHookEvent(rawText));
      });
      socket.once("close", () => {
        if (this.socket === socket) this.socket = undefined;
        this.initialized = false;
      });
    });
  }

  private async ensureConnected(): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
    if (!this.initialized) {
      await this.request("initialize", {
        clientInfo: { name: "codexremote-agent", version: "0.1.0" },
        capabilities: {}
      });
      this.initialized = true;
      await this.syncThreads();
    }
  }

  private async syncThreads(): Promise<void> {
    try {
      const response = await this.request("thread/list", { limit: 100, archived: false });
      const threads = extractThreads(response);
      for (const thread of threads) {
        const threadId = stringValue(thread.id);
        if (!threadId) continue;
        this.syncedThreadIds.add(threadId);
        this.sessionIdsByThreadId.set(threadId, threadId);
        const name = stringValue(thread.name) || stringValue(thread.preview) || "Codex Session";
        this.onEvent({
          eventId: nanoid(),
          sessionId: threadId,
          hookName: "SessionTitle",
          timestamp: new Date().toISOString(),
          payload: {
            name,
            preview: stringValue(thread.preview),
            cwd: stringValue(thread.cwd),
            status: stringValue(thread.status),
            updatedAt: numberValue(thread.updatedAt),
            displayText: name,
            raw: { thread }
          },
          requiresDecision: false
        });
      }
    } catch (error) {
      process.stderr.write(`[codexremote] unable to sync Codex threads: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  private async readThread(threadId: string): Promise<void> {
    try {
      const response = await this.request("thread/read", { threadId, includeTurns: true });
      this.onEvent({
        eventId: nanoid(),
        sessionId: threadId,
        hookName: "ThreadSnapshot",
        timestamp: new Date().toISOString(),
        payload: { displayText: "Thread snapshot loaded", raw: response },
        requiresDecision: false
      });
    } catch (error) {
      process.stderr.write(`[codexremote] unable to read thread ${threadId}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  private async startTurnWithRetry(sessionId: string, threadId: string, commandId: string, prompt: string): Promise<void> {
    try {
      await this.startTurn(threadId, commandId, prompt);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("thread not found")) throw error;
      this.threadIds.delete(sessionId);
      this.threadIds.delete(threadId);
      const resumed = await this.resumeThread(sessionId);
      await this.startTurn(resumed, commandId, prompt);
    }
  }

  private async startTurn(threadId: string, commandId: string, prompt: string): Promise<void> {
    await this.request("turn/start", {
      threadId,
      clientUserMessageId: commandId,
      input: [{ type: "text", text: prompt, text_elements: [] }]
    });
  }

  private async ensureThread(sessionId: string): Promise<string> {
    const existing = this.threadIds.get(sessionId);
    if (existing) return existing;

    try {
      return await this.resumeThread(sessionId);
    } catch (error) {
      process.stderr.write(`[codexremote] unable to resume thread ${sessionId}: ${error instanceof Error ? error.message : String(error)}\n`);
    }

    if (this.syncedThreadIds.has(sessionId)) {
      throw new Error(`thread_resume_failed:${sessionId}`);
    }

    const response = await this.request("thread/start", {
      cwd: process.cwd(),
      serviceName: "Codex Remote",
      ephemeral: false
    });
    const threadId = extractThreadIdFromResponse(response);
    if (!threadId) throw new Error("codex_thread_start_missing_thread_id");
    this.threadIds.set(sessionId, threadId);
    this.sessionIdsByThreadId.set(threadId, sessionId);
    return threadId;
  }

  private async resumeThread(sessionId: string): Promise<string> {
    const response = await this.request("thread/resume", { threadId: sessionId });
    const resumedThreadId = extractThreadIdFromResponse(response) ?? sessionId;
    this.threadIds.set(sessionId, resumedThreadId);
    this.sessionIdsByThreadId.set(resumedThreadId, sessionId);
    return resumedThreadId;
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error("codex_app_server_unavailable");
    const id = String(this.nextRequestId++);
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex_request_timeout:${method}`));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      socket.send(payload);
    });
  }

  private handleRpcMessage(rawText: string): void {
    const message = parseJson(rawText);
    if (!message || typeof message !== "object") return;
    const record = message as Record<string, unknown>;
    const id = typeof record.id === "string" || typeof record.id === "number" ? String(record.id) : undefined;
    if (!id) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (record.error) {
      pending.reject(new Error(safeString(record.error)));
    } else {
      pending.resolve(record.result);
    }
  }

  private handleServerRequest(rawText: string): boolean {
    const message = parseJson(rawText);
    if (!isRecord(message)) return false;
    const method = stringValue(message.method);
    const rpcId = typeof message.id === "string" || typeof message.id === "number" ? String(message.id) : undefined;
    if (!method || !rpcId || !isServerRequestMethod(method)) return false;

    const params = isRecord(message.params) ? message.params : {};
    const threadId = extractOfficialThreadId(message);
    if (threadId) {
      this.threadIds.set(threadId, threadId);
      this.sessionIdsByThreadId.set(threadId, threadId);
    }
    const sessionId = threadId ?? extractSessionId(message) ?? this.activeSessionId;
    const approvalId = stringValue(params.approvalId) || stringValue(params.itemId) || `${method}:${rpcId}`;
    this.approvalRequests.set(approvalId, { rpcId, method, sessionId, threadId, params });
    this.onEvent({
      eventId: approvalId,
      sessionId,
      hookName: "ApprovalRequest",
      timestamp: new Date().toISOString(),
      payload: {
        method,
        requestId: rpcId,
        approvalId,
        displayText: approvalDisplayText(method, params),
        raw: message
      },
      requiresDecision: true
    });
    return true;
  }

  private respondToServerRequest(id: string, result: unknown): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error("codex_app_server_unavailable");
    socket.send(JSON.stringify({ id, result }));
  }

  private toHookEvent(rawText: string): HookEvent {
    const payload = parseJson(rawText);
    const threadId = extractOfficialThreadId(payload);
    if (threadId) {
      this.threadIds.set(threadId, threadId);
      this.sessionIdsByThreadId.set(threadId, threadId);
    }
    this.trackTurn(payload, threadId);
    const toolEvent = extractToolEvent(payload);
    const titleEvent = extractTitleEvent(payload);
    const text = extractAppServerText(payload) ?? (typeof payload === "string" ? payload : "");
    const appThreadId = threadId ?? extractSessionId(payload);
    const sessionId = (appThreadId ? this.sessionIdsByThreadId.get(appThreadId) : undefined) ?? appThreadId ?? this.activeSessionId;
    const hookName = titleEvent?.hookName ?? toolEvent?.hookName ?? appServerHookName(payload, text);
    return {
      eventId: nanoid(),
      sessionId,
      hookName,
      timestamp: new Date().toISOString(),
      payload: titleEvent?.payload ?? toolEvent?.payload ?? {
        displayText: text,
        text,
        raw: payload
      },
      requiresDecision: false
    };
  }

  private trackTurn(payload: unknown, threadId?: string): void {
    if (!isRecord(payload)) return;
    const method = stringValue(payload.method);
    const params = isRecord(payload.params) ? payload.params : undefined;
    if (!method || !params) return;
    const actualThreadId = threadId ?? extractOfficialThreadId(payload);
    if (!actualThreadId) return;
    const turn = isRecord(params.turn) ? params.turn : undefined;
    const turnId = stringValue(turn?.id) || stringValue(params.turnId) || stringValue(params.turn_id);
    if (method === "turn/started" && turnId) this.activeTurnIdsByThreadId.set(actualThreadId, turnId);
    if (method === "turn/completed") this.activeTurnIdsByThreadId.delete(actualThreadId);
  }
}

function extractTitleEvent(value: unknown): { hookName: string; payload: Record<string, unknown> } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const method = typeof record.method === "string" ? record.method : "";
  const params = record.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;
  if (!params) return undefined;

  if (method === "thread/name/updated") {
    const name = stringValue(params.threadName);
    if (!name) return undefined;
    return { hookName: "SessionTitle", payload: { name, displayText: name, raw: value } };
  }

  if (method === "thread/started" && params.thread && typeof params.thread === "object") {
    const thread = params.thread as Record<string, unknown>;
    const name = stringValue(thread.name) || stringValue(thread.preview);
    if (!name) return undefined;
    return { hookName: "SessionTitle", payload: { name, preview: stringValue(thread.preview), displayText: name, raw: value } };
  }

  return undefined;
}

function extractToolEvent(value: unknown): { hookName: string; payload: Record<string, unknown> } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const method = typeof record.method === "string" ? record.method : "";
  const params = record.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;
  if (!params) return undefined;

  if (method === "item/commandExecution/outputDelta") {
    const itemId = stringValue(params.itemId);
    const delta = stringValue(params.delta);
    if (!itemId || !delta) return undefined;
    return {
      hookName: "ToolOutputDelta",
      payload: {
        kind: "tool",
        itemId,
        outputDelta: delta,
        displayText: delta,
        raw: value
      }
    };
  }

  if ((method === "item/started" || method === "item/completed") && params.item && typeof params.item === "object") {
    const item = params.item as Record<string, unknown>;
    if (item.type === "commandExecution") {
      return {
        hookName: method === "item/started" ? "ToolStarted" : "ToolCompleted",
        payload: {
          kind: "tool",
          itemId: stringValue(item.id),
          toolType: "command",
          command: stringValue(item.command),
          cwd: stringValue(item.cwd),
          status: stringValue(item.status),
          source: stringValue(item.source),
          exitCode: numberValue(item.exitCode),
          durationMs: numberValue(item.durationMs),
          output: stringValue(item.aggregatedOutput),
          startedAtMs: numberValue(params.startedAtMs),
          completedAtMs: numberValue(params.completedAtMs),
          displayText: stringValue(item.command) || "Command",
          raw: value
        }
      };
    }

    if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
      const tool = stringValue(item.tool) || stringValue(item.namespace) || "tool";
      return {
        hookName: method === "item/started" ? "ToolStarted" : "ToolCompleted",
        payload: {
          kind: "tool",
          itemId: stringValue(item.id),
          toolType: stringValue(item.type),
          command: tool,
          cwd: "",
          status: stringValue(item.status),
          exitCode: successToExitCode(item.success),
          durationMs: numberValue(item.durationMs),
          output: stringValue(item.result) || stringValue(item.error),
          startedAtMs: numberValue(params.startedAtMs),
          completedAtMs: numberValue(params.completedAtMs),
          displayText: tool,
          raw: value
        }
      };
    }
  }

  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function isRpcResponse(rawText: string): boolean {
  const value = parseJson(rawText);
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (typeof record.id === "string" || typeof record.id === "number") && !record.method;
}

function extractThreads(value: unknown): Array<Record<string, unknown>> {
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const data = Array.isArray(record.data) ? record.data : Array.isArray(record.threads) ? record.threads : [];
  return data.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
}

function extractThreadIdFromResponse(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const thread = record.thread;
  if (thread && typeof thread === "object") {
    const threadRecord = thread as Record<string, unknown>;
    for (const key of ["id", "threadId", "thread_id"]) {
      if (typeof threadRecord[key] === "string" && threadRecord[key]) return threadRecord[key];
    }
  }
  for (const key of ["threadId", "thread_id"]) {
    if (typeof record[key] === "string" && record[key]) return record[key];
  }
  return undefined;
}

function safeString(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function successToExitCode(value: unknown): number | undefined {
  if (typeof value !== "boolean") return undefined;
  return value ? 0 : 1;
}

function isServerRequestMethod(method: string): boolean {
  return [
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
    "item/tool/requestUserInput",
    "mcpServer/elicitation/request",
    "applyPatchApproval",
    "execCommandApproval"
  ].includes(method);
}

function approvalResponseFor(method: string, approved: boolean, params: unknown): unknown {
  if (method === "item/commandExecution/requestApproval") {
    return { decision: approved ? "accept" : "decline" };
  }
  if (method === "item/fileChange/requestApproval") {
    return { decision: approved ? "accept" : "decline" };
  }
  if (method === "applyPatchApproval" || method === "execCommandApproval") {
    return { decision: approved ? "approved" : "denied" };
  }
  if (method === "item/permissions/requestApproval") {
    return approved ? { permissions: inferGrantedPermissions(params), scope: "turn" } : { permissions: {}, scope: "turn" };
  }
  return approved ? { decision: "accept" } : { decision: "decline" };
}

function inferGrantedPermissions(params: unknown): Record<string, unknown> {
  if (!isRecord(params)) return {};
  const permissions = params.permissions ?? params.additionalPermissions ?? params.requestedPermissions;
  return isRecord(permissions) ? permissions : {};
}

function approvalDisplayText(method: string, params: Record<string, unknown>): string {
  const command = stringValue(params.command) || stringValue(params.cmd) || stringValue(params.script);
  const cwd = stringValue(params.cwd);
  const reason = stringValue(params.reason);
  const files = stringValue(params.files) || stringValue(params.changes) || stringValue(params.fileChanges);
  const lines = [
    method,
    command ? `command: ${command}` : undefined,
    cwd ? `cwd: ${cwd}` : undefined,
    files ? `files: ${files}` : undefined,
    reason ? `reason: ${reason}` : undefined
  ].filter(Boolean);
  return lines.join("\n");
}

function extractSessionId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.params && typeof record.params === "object") {
    const fromParams = extractSessionId(record.params);
    if (fromParams) return fromParams;
  }
  for (const key of ["sessionId", "session_id", "conversationId", "conversation_id"]) {
    if (typeof record[key] === "string" && record[key]) return record[key];
  }
  return undefined;
}

function extractOfficialThreadId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const params = record.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;
  if (params) {
    const direct = stringValue(params.threadId) || stringValue(params.thread_id);
    if (direct) return direct;
    const thread = params.thread && typeof params.thread === "object" ? (params.thread as Record<string, unknown>) : undefined;
    const fromThread = stringValue(thread?.id) || stringValue(thread?.threadId) || stringValue(thread?.thread_id);
    if (fromThread) return fromThread;
  }
  const direct = stringValue(record.threadId) || stringValue(record.thread_id);
  if (direct) return direct;
  const thread = record.thread && typeof record.thread === "object" ? (record.thread as Record<string, unknown>) : undefined;
  return stringValue(thread?.id) || stringValue(thread?.threadId) || stringValue(thread?.thread_id);
}

function extractAppServerText(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const method = typeof record.method === "string" ? record.method : "";
  const params = record.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;

  if (method === "item/agentMessage/delta" && typeof params?.delta === "string") {
    return params.delta;
  }

  if (method === "item/completed" && params?.item && typeof params.item === "object") {
    const item = params.item as Record<string, unknown>;
    if (item.type === "agentMessage" && typeof item.text === "string") return item.text;
    if (item.type === "userMessage") return extractUserMessageText(item);
  }

  if (method === "turn/completed") return "完成";
  if (method === "thread/status/changed" && params?.status) return `状态: ${safeString(params.status)}`;
  if (method === "error") return extractText(params) ?? "Codex 错误";
  return undefined;
}

function appServerHookName(value: unknown, text: string): string {
  if (!value || typeof value !== "object") return text ? "AssistantReply" : "CodexEvent";
  const method = typeof (value as Record<string, unknown>).method === "string" ? String((value as Record<string, unknown>).method) : "";
  if (method === "item/agentMessage/delta") return "AssistantDelta";
  if (method === "item/completed") {
    const params = (value as Record<string, unknown>).params;
    const item = params && typeof params === "object" ? (params as Record<string, unknown>).item : undefined;
    if (item && typeof item === "object" && (item as Record<string, unknown>).type === "agentMessage") return "AssistantReply";
    if (item && typeof item === "object" && (item as Record<string, unknown>).type === "userMessage") return "UserPromptSubmit";
  }
  if (method === "turn/completed") return "Stop";
  return text ? "CodexEvent" : "CodexEvent";
}

function extractText(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["displayText", "text", "message", "content", "delta", "output"]) {
    const direct = record[key];
    if (typeof direct === "string" && direct.trim()) return direct;
  }
  for (const child of Object.values(record)) {
    if (Array.isArray(child)) {
      const text = child.map(extractText).filter(Boolean).join("");
      if (text.trim()) return text;
    } else {
      const text = extractText(child);
      if (text) return text;
    }
  }
  return undefined;
}

function extractUserMessageText(item: Record<string, unknown>): string | undefined {
  for (const key of ["text", "message", "content", "prompt"]) {
    const value = item[key];
    if (typeof value === "string" && value.trim() && value !== "userMessage") return value.trim();
    if (Array.isArray(value)) {
      const text = value.map(extractUserContentPart).filter(Boolean).join("");
      if (text.trim()) return text.trim();
    }
  }
  return undefined;
}

function extractUserContentPart(value: unknown): string | undefined {
  if (typeof value === "string") return value === "userMessage" ? undefined : value;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["text", "content", "message"]) {
    const direct = record[key];
    if (typeof direct === "string" && direct.trim() && direct !== "userMessage") return direct;
  }
  return undefined;
}
