import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import websocket from "@fastify/websocket";
import type { MessageEvent as WsMessageEvent, WebSocket as WsSocket } from "ws";
import { z } from "zod";
import { agentEventSchema, hookEventSchema, type ClientCommand, type ServerToAgentMessage, type ServerToClientMessage } from "@codexremote/shared";
import { loadConfig, type ServerConfig } from "./config.js";
import { Store, verifySecret } from "./db.js";

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; username: string; role: "admin" | "user" };
    user: { sub: string; username: string; role: "admin" | "user" };
  }
}

export async function createApp(store: Store, config: ServerConfig) {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  const clientSockets = new Set<WsSocket>();
  const agentSockets = new Map<string, WsSocket>();

  await app.register(cors, {
    origin: config.publicOrigin === "*" ? true : [config.publicOrigin],
    credentials: true
  });
  await app.register(jwt, { secret: config.jwtSecret });
  await app.register(websocket);

  app.get("/api/health", async () => ({ ok: true }));

  app.post("/api/auth/login", async (request, reply) => {
    const body = z.object({ username: z.string(), password: z.string() }).parse(request.body);
    const user = store.getUserByUsername(body.username);
    if (!user || !verifySecret(body.password, user.password_hash)) {
      return reply.code(401).send({ error: "invalid_credentials" });
    }
    return {
      token: app.jwt.sign({ sub: user.id, username: user.username, role: user.role }),
      user: { id: user.id, username: user.username, role: user.role }
    };
  });

  app.post("/api/users", { preHandler: [requireAuth, requireAdmin] }, async (request) => {
    const body = z.object({
      username: z.string().min(2),
      password: z.string().min(6),
      role: z.enum(["admin", "user"]).default("user")
    }).parse(request.body);
    const user = store.createUser(body.username, body.password, body.role);
    return { id: user.id, username: user.username, role: user.role, createdAt: user.created_at };
  });

  app.post("/api/pairing-codes", { preHandler: [requireAuth] }, async (request) => {
    const ttl = z.object({ ttlSeconds: z.number().int().positive().optional() }).parse(request.body ?? {}).ttlSeconds;
    const code = store.createPairingCode(request.user.sub, ttl ?? config.pairingCodeTtlSeconds);
    return { code: code.code, expiresAt: code.expires_at };
  });

  app.post("/api/devices/register", async (request, reply) => {
    const body = z.object({ pairingCode: z.string().min(4), deviceName: z.string().min(1) }).parse(request.body);
    const registration = store.registerDevice(body.pairingCode, body.deviceName);
    if (!registration) return reply.code(400).send({ error: "invalid_or_expired_pairing_code" });
    return { device: publicDevice(registration.device), deviceToken: registration.token };
  });

  app.get("/api/devices", { preHandler: [requireAuth] }, async () => {
    return { devices: store.listDevices().map(publicDevice) };
  });

  app.get("/api/sessions", { preHandler: [requireAuth] }, async () => {
    return { sessions: store.listSessions().map((session) => ({ ...publicSession(session), cwd: store.getLatestSessionCwd(session.id) })) };
  });

  app.post("/api/sessions/sync", { preHandler: [requireAuth] }, async (request) => {
    const body = z.object({ deviceId: z.string().optional() }).parse(request.body ?? {});
    const devices = body.deviceId ? store.listDevices().filter((device) => device.id === body.deviceId) : store.listDevices();
    const commandIds: string[] = [];
    for (const device of devices) {
      if (!device.online) continue;
      const commandMeta = store.createCommand(device.id, "__sync__", {});
      commandIds.push(commandMeta.id);
      sendCommand(device.id, {
        type: "syncThreads",
        commandId: commandMeta.id,
        sessionId: "__sync__",
        sequence: commandMeta.sequence
      });
    }
    return { commandIds };
  });

  app.get("/api/sessions/:id/events", { preHandler: [requireAuth] }, async (request) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const query = z.object({ limit: z.coerce.number().int().positive().max(200).optional() }).parse(request.query);
    return {
      events: store.listEvents(id, query.limit).map(publicEvent),
      approvals: store.listApprovals(id).map(publicApproval)
    };
  });

  app.post("/api/sessions/:id/messages", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z.object({ prompt: z.string().min(1) }).parse(request.body);
    const session = store.getSession(id);
    if (!session) return reply.code(404).send({ error: "session_not_found" });
    const commandMeta = store.createCommand(session.device_id, id, { prompt: body.prompt });
    const command: ClientCommand = {
      type: "sendPrompt",
      commandId: commandMeta.id,
      sessionId: id,
      prompt: body.prompt,
      sequence: commandMeta.sequence
    };
    sendCommand(session.device_id, command);
    return { commandId: command.commandId, sequence: command.sequence };
  });

  app.post("/api/sessions/:id/interrupt", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const session = store.getSession(id);
    if (!session) return reply.code(404).send({ error: "session_not_found" });
    const commandMeta = store.createCommand(session.device_id, id, { type: "interruptTurn" });
    const command: ClientCommand = {
      type: "interruptTurn",
      commandId: commandMeta.id,
      sessionId: id,
      sequence: commandMeta.sequence
    };
    sendCommand(session.device_id, command);
    return { commandId: command.commandId, sequence: command.sequence };
  });

  app.post("/api/approvals/:id/decision", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = z.object({ id: z.string() }).parse(request.params);
    const body = z.object({ approved: z.boolean(), reason: z.string().optional() }).parse(request.body);
    const approval = store.decideApproval(id, body.approved, body.reason);
    if (!approval) return reply.code(404).send({ error: "approval_not_found" });
    const session = store.getSession(approval.session_id);
    if (session) {
      const commandMeta = store.createCommand(session.device_id, approval.session_id, {
        approvalId: id,
        approved: body.approved,
        reason: body.reason
      });
      sendCommand(session.device_id, {
        type: "approvalDecision",
        commandId: commandMeta.id,
        sessionId: approval.session_id,
        approvalId: id,
        approved: body.approved,
        reason: body.reason,
        sequence: commandMeta.sequence
      });
    }
    broadcastClient({ type: "approvalUpdated", approvalId: id, approved: body.approved, reason: body.reason });
    return { approval: publicApproval(approval) };
  });

  app.post("/api/hooks/events", async (request, reply) => {
    const device = authenticateDeviceRequest(request);
    if (!device) return reply.code(401).send({ error: "invalid_device_token" });
    const body = hookEventSchema.parse(request.body);
    const event = store.insertEvent({
      id: body.eventId,
      sessionId: body.sessionId,
      deviceId: device.id,
      hookName: body.hookName,
      payload: body.payload,
      requiresDecision: body.requiresDecision
    });
    const hookEvent = {
      eventId: event.id,
      deviceId: event.device_id,
      sessionId: event.session_id,
      hookName: event.hook_name,
      timestamp: event.created_at,
      payload: JSON.parse(event.payload_json),
      requiresDecision: Boolean(event.requires_decision)
    };
    broadcastClient({ type: "sessionEvent", event: hookEvent });
    return { ok: true, eventId: event.id };
  });

  app.get("/ws/client", { websocket: true }, async (socket, request) => {
    try {
      const token = getToken(request);
      const decoded = app.jwt.verify<{ sub: string }>(token);
      socket.send(JSON.stringify({ type: "hello", userId: decoded.sub } satisfies ServerToClientMessage));
      clientSockets.add(socket);
      socket.addEventListener("close", () => clientSockets.delete(socket));
    } catch {
      socket.close(1008, "unauthorized");
    }
  });

  app.get("/ws/agent", { websocket: true }, async (socket, request) => {
    const device = authenticateDeviceRequest(request);
    if (!device) {
      socket.close(1008, "unauthorized");
      return;
    }
    agentSockets.set(device.id, socket);
    store.setDeviceOnline(device.id, true);
    socket.send(JSON.stringify({ type: "hello", deviceId: device.id } satisfies ServerToAgentMessage));
    broadcastClient({ type: "deviceStatus", deviceId: device.id, online: true });

    socket.addEventListener("message", (message: WsMessageEvent) => {
      const event = agentEventSchema.parse(JSON.parse(String(message.data)));
      if (event.type === "agentStatus") {
        store.setDeviceOnline(device.id, event.status !== "offline");
        broadcastClient({ type: "deviceStatus", deviceId: device.id, online: event.status !== "offline", detail: event.detail });
      }
      if (event.type === "codexEvent") {
        const inserted = store.insertEvent({
          id: event.event.eventId,
          sessionId: event.event.sessionId,
          deviceId: device.id,
          hookName: event.event.hookName,
          payload: event.event.payload,
          requiresDecision: event.event.requiresDecision
        });
        const title = extractSessionTitle(event.event);
        if (title) store.updateSessionTitle(event.event.sessionId, title);
        broadcastClient({ type: "sessionEvent", event: { ...event.event, deviceId: device.id, timestamp: inserted.created_at } });
      }
      if (event.type === "commandResult") {
        store.markCommandCompleted(event.commandId);
        broadcastClient({
          type: "commandResult",
          commandId: event.commandId,
          sessionId: event.sessionId,
          ok: event.ok,
          output: event.output,
          error: event.error
        });
      }
    });

    socket.addEventListener("close", () => {
      agentSockets.delete(device.id);
      store.setDeviceOnline(device.id, false);
      broadcastClient({ type: "deviceStatus", deviceId: device.id, online: false });
    });
  });

  return app;

  async function requireAuth(request: FastifyRequest): Promise<void> {
    await request.jwtVerify();
  }

  async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (request.user.role !== "admin") reply.code(403).send({ error: "admin_required" });
  }

  function sendCommand(deviceId: string, command: ClientCommand): void {
    const socket = agentSockets.get(deviceId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: "command", command } satisfies ServerToAgentMessage));
    store.markCommandDelivered(command.commandId);
  }

  function broadcastClient(message: ServerToClientMessage): void {
    const payload = JSON.stringify(message);
    for (const socket of clientSockets) {
      if (socket.readyState === socket.OPEN) socket.send(payload);
    }
  }

  function authenticateDeviceRequest(request: FastifyRequest) {
    const token = getToken(request);
    if (!token) return undefined;
    return store.verifyDeviceToken(token);
  }
}

function getToken(request: FastifyRequest): string {
  const auth = request.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice("Bearer ".length);
  const url = new URL(request.url, "http://localhost");
  return url.searchParams.get("token") ?? "";
}

function publicDevice(device: { id: string; name: string; online: number; last_seen_at: string | null; created_at: string }) {
  return {
    id: device.id,
    name: device.name,
    online: Boolean(device.online),
    lastSeenAt: device.last_seen_at,
    createdAt: device.created_at
  };
}

function publicSession(session: { id: string; device_id: string; title: string; status: string; created_at: string; updated_at: string }) {
  return {
    id: session.id,
    deviceId: session.device_id,
    title: session.title,
    status: session.status,
    createdAt: session.created_at,
    updatedAt: session.updated_at
  };
}

function publicEvent(event: { id: string; session_id: string; device_id: string; hook_name: string; payload_json: string; requires_decision: number; created_at: string }) {
  const payload = summarizePayload(JSON.parse(event.payload_json));
  return {
    eventId: event.id,
    sessionId: event.session_id,
    deviceId: event.device_id,
    hookName: event.hook_name,
    timestamp: event.created_at,
    payload,
    requiresDecision: Boolean(event.requires_decision)
  };
}

function summarizePayload(payload: unknown) {
  const raw = isRecord(payload) && isRecord(payload.raw) ? payload.raw : payload;
  const toolName = findString(raw, ["tool_name", "toolName", "tool", "name"]);
  const cwd = findString(raw, ["cwd", "workingDirectory", "working_directory"]);
  const command = findString(raw, ["command", "cmd", "script", "query", "path", "file_path", "tool_input"]);
  const response = findString(raw, ["tool_response", "response", "output", "result"]);
  const text = findString(payload, ["displayText", "text", "message", "content", "prompt"]) ?? command ?? response ?? toolName ?? "";
  const cleanText = isUserMessageLabel(text) ? "" : text;
  return {
    displayText: truncate(cleanText, 4000),
    text: truncate(cleanText, 4000),
    raw: {
      tool_name: toolName,
      cwd,
      tool_input: command ? { command: truncate(command, 4000) } : undefined,
      tool_response: response ? truncate(response, 4000) : undefined
    }
  };
}

function isUserMessageLabel(value: string): boolean {
  return /^(userMessage|UserMessage|UserPromptSubmit)$/i.test(value.trim());
}

function extractSessionTitle(event: { hookName: string; payload?: unknown }): string | undefined {
  const payload = event.payload;
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const raw = isRecord(record.raw) ? record.raw : record;
  if (typeof raw.name === "string" && raw.name.trim()) return raw.name.trim();
  if (typeof raw.threadName === "string" && raw.threadName.trim()) return raw.threadName.trim();
  if (typeof raw.preview === "string" && raw.preview.trim()) return raw.preview.trim();
  if (event.hookName === "UserPromptSubmit") {
    const text = findString(record, ["displayText", "text", "message", "content", "prompt"]);
    if (text) return truncate(text.replace(/\s+/g, " ").trim(), 80);
  }
  return undefined;
}

function findString(value: unknown, keys: string[], seen = new Set<unknown>()): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!isRecord(value) || seen.has(value)) return undefined;
  seen.add(value);
  for (const key of keys) {
    const direct = value[key];
    if (typeof direct === "string" && direct.trim()) return direct;
    if (key === "tool_input" && isRecord(direct)) {
      const nested = findString(direct, ["command", "cmd", "script", "query", "path", "file_path"], seen);
      if (nested) return nested;
    }
  }
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) {
      for (const item of child) {
        const found = findString(item, keys, seen);
        if (found) return found;
      }
    } else {
      const found = findString(child, keys, seen);
      if (found) return found;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

function publicApproval(approval: { id: string; session_id: string; event_id: string; status: string; reason: string | null; created_at: string; decided_at: string | null }) {
  return {
    id: approval.id,
    sessionId: approval.session_id,
    eventId: approval.event_id,
    status: approval.status,
    reason: approval.reason,
    createdAt: approval.created_at,
    decidedAt: approval.decided_at
  };
}

if (process.env.NODE_ENV !== "test") {
  const config = loadConfig();
  const store = new Store(config.databasePath);
  store.ensureAdmin(config.adminUsername, config.adminPassword);
  const app = await createApp(store, config);
  await app.listen({ port: config.port, host: config.host });
}
