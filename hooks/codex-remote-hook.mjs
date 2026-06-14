#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import process from "node:process";

const serverUrl = process.env.CODEX_REMOTE_SERVER_URL;
const deviceToken = process.env.CODEX_REMOTE_DEVICE_TOKEN;

if (!serverUrl || !deviceToken) {
  process.exit(0);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);

let input = {};
try {
  input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
} catch {
  input = { raw: Buffer.concat(chunks).toString("utf8") };
}

const hookName = String(input.hookName ?? input.hook_event_name ?? process.env.CODEX_HOOK_NAME ?? "UnknownHook");
const sessionId = String(
  input.sessionId ??
  input.session_id ??
  input.threadId ??
  input.thread_id ??
  input.conversationId ??
  findStringByKey(input, "sessionId", new Set()) ??
  findStringByKey(input, "session_id", new Set()) ??
  findStringByKey(input, "threadId", new Set()) ??
  findStringByKey(input, "thread_id", new Set()) ??
  findStringByKey(input, "conversationId", new Set()) ??
  input.cwd ??
  "default"
);
const requiresDecision = Boolean(
  input.requiresDecision ||
  input.requires_decision ||
  input.permissionDecision ||
  input.permission_decision ||
  input.approvalId ||
  input.approval_id
);
const displayText = extractDisplayText(input);

const event = {
  eventId: String(input.eventId ?? randomUUID()),
  sessionId,
  hookName,
  timestamp: new Date().toISOString(),
  cwd: typeof input.cwd === "string" ? input.cwd : process.cwd(),
  payload: {
    displayText,
    text: displayText,
    raw: input
  },
  requiresDecision
};

try {
  const response = await fetch(new URL("/api/hooks/events", serverUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${deviceToken}`
    },
    body: JSON.stringify(event)
  });
  if (!response.ok) process.exit(0);
} catch {
  process.exit(0);
}

function extractDisplayText(value) {
  if (!value || typeof value !== "object") return "";
  const directKeys = ["prompt", "message", "text", "input", "content", "userPrompt"];
  for (const key of directKeys) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  for (const key of directKeys) {
    const candidate = findStringByKey(value, key, new Set());
    if (candidate) return candidate;
  }
  if (hookName === "PreToolUse" || hookName === "PostToolUse") {
    const tool = findStringByKey(value, "tool", new Set()) ?? findStringByKey(value, "tool_name", new Set());
    const command = findStringByKey(value, "command", new Set());
    return [tool, command].filter(Boolean).join(": ");
  }
  return "";
}

function findStringByKey(value, key, seen) {
  if (!value || typeof value !== "object" || seen.has(value)) return undefined;
  seen.add(value);
  if (typeof value[key] === "string" && value[key].trim()) return value[key];
  for (const child of Object.values(value)) {
    if (Array.isArray(child)) {
      for (const item of child) {
        const found = findStringByKey(item, key, seen);
        if (found) return found;
      }
    } else if (child && typeof child === "object") {
      const found = findStringByKey(child, key, seen);
      if (found) return found;
    }
  }
  return undefined;
}
