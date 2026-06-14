import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./index.js";
import { Store } from "./db.js";
import type { ServerConfig } from "./config.js";

let tempDir: string;
let store: Store;
let app: Awaited<ReturnType<typeof createApp>>;

const config: ServerConfig = {
  port: 0,
  host: "127.0.0.1",
  publicOrigin: "*",
  jwtSecret: "test-secret",
  adminUsername: "admin",
  adminPassword: "password123",
  databasePath: "",
  pairingCodeTtlSeconds: 600
};

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "codexremote-"));
  store = new Store(join(tempDir, "test.db"));
  store.ensureAdmin(config.adminUsername, config.adminPassword);
  app = await createApp(store, { ...config, databasePath: join(tempDir, "test.db") });
});

afterEach(async () => {
  await app.close();
  store.close();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("server api", () => {
  it("logs in and rejects unauthenticated sessions", async () => {
    const denied = await app.inject({ method: "GET", url: "/api/sessions" });
    expect(denied.statusCode).toBe(401);

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "password123" }
    });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toHaveProperty("token");
  });

  it("creates a pairing code and registers a device token", async () => {
    const token = await loginToken();
    const pairing = await app.inject({
      method: "POST",
      url: "/api/pairing-codes",
      headers: auth(token),
      payload: {}
    });
    expect(pairing.statusCode).toBe(200);

    const registered = await app.inject({
      method: "POST",
      url: "/api/devices/register",
      payload: { pairingCode: pairing.json().code, deviceName: "desktop" }
    });
    expect(registered.statusCode).toBe(200);
    expect(registered.json().deviceToken).toMatch(/^dev_/);
  });

  it("stores hook event and creates pending approval", async () => {
    const token = await loginToken();
    const pairing = await app.inject({ method: "POST", url: "/api/pairing-codes", headers: auth(token), payload: {} });
    const registered = await app.inject({
      method: "POST",
      url: "/api/devices/register",
      payload: { pairingCode: pairing.json().code, deviceName: "desktop" }
    });
    const deviceToken = registered.json().deviceToken;

    const hook = await app.inject({
      method: "POST",
      url: "/api/hooks/events",
      headers: { authorization: `Bearer ${deviceToken}` },
      payload: {
        eventId: "evt-1",
        sessionId: "sess-1",
        hookName: "PreToolUse",
        timestamp: new Date().toISOString(),
        payload: { tool: "shell" },
        requiresDecision: true
      }
    });
    expect(hook.statusCode).toBe(200);

    const events = await app.inject({ method: "GET", url: "/api/sessions/sess-1/events", headers: auth(token) });
    expect(events.json().events).toHaveLength(1);
    expect(events.json().approvals[0].status).toBe("pending");
  });
});

async function loginToken(): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: "admin", password: "password123" }
  });
  return response.json().token;
}

function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}
