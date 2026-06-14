import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { nanoid } from "nanoid";

export type UserRow = {
  id: string;
  username: string;
  password_hash: string;
  role: "admin" | "user";
  created_at: string;
};

export type DeviceRow = {
  id: string;
  name: string;
  token_hash: string;
  owner_user_id: string;
  online: number;
  last_seen_at: string | null;
  created_at: string;
};

export type SessionRow = {
  id: string;
  device_id: string;
  title: string;
  status: string;
  created_at: string;
  updated_at: string;
};

export type EventRow = {
  id: string;
  session_id: string;
  device_id: string;
  hook_name: string;
  payload_json: string;
  requires_decision: number;
  created_at: string;
};

export type ApprovalRow = {
  id: string;
  session_id: string;
  event_id: string;
  status: "pending" | "approved" | "rejected";
  reason: string | null;
  created_at: string;
  decided_at: string | null;
};

export type PairingCodeRow = {
  code: string;
  created_by_user_id: string;
  expires_at: string;
  used_at: string | null;
};

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        created_by_user_id TEXT NOT NULL REFERENCES users(id),
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        owner_user_id TEXT NOT NULL REFERENCES users(id),
        online INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES devices(id),
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        hook_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        requires_decision INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        completed_at TEXT,
        UNIQUE(device_id, sequence)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  ensureAdmin(username: string, password: string): void {
    const existing = this.getUserByUsername(username);
    if (existing) return;
    this.db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)")
      .run(nanoid(), username, hashSecret(password), now());
  }

  getUserByUsername(username: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as UserRow | undefined;
  }

  getUserById(id: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  }

  createUser(username: string, password: string, role: "admin" | "user" = "user"): UserRow {
    const user: UserRow = { id: nanoid(), username, password_hash: hashSecret(password), role, created_at: now() };
    this.db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(user.id, user.username, user.password_hash, user.role, user.created_at);
    return user;
  }

  createPairingCode(userId: string, ttlSeconds: number): PairingCodeRow {
    const code = randomDigits(6);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    this.db.prepare("INSERT INTO pairing_codes (code, created_by_user_id, expires_at) VALUES (?, ?, ?)")
      .run(code, userId, expiresAt);
    return { code, created_by_user_id: userId, expires_at: expiresAt, used_at: null };
  }

  registerDevice(code: string, name: string): { device: DeviceRow; token: string } | undefined {
    const pairing = this.db.prepare("SELECT * FROM pairing_codes WHERE code = ?").get(code) as PairingCodeRow | undefined;
    if (!pairing || pairing.used_at || new Date(pairing.expires_at).getTime() < Date.now()) return undefined;
    const token = `dev_${randomBytes(32).toString("base64url")}`;
    const device: DeviceRow = {
      id: nanoid(),
      name,
      token_hash: hashSecret(token),
      owner_user_id: pairing.created_by_user_id,
      online: 0,
      last_seen_at: null,
      created_at: now()
    };
    const tx = this.db.prepare("INSERT INTO devices (id, name, token_hash, owner_user_id, online, last_seen_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    tx.run(device.id, device.name, device.token_hash, device.owner_user_id, device.online, device.last_seen_at, device.created_at);
    this.db.prepare("UPDATE pairing_codes SET used_at = ? WHERE code = ?").run(now(), code);
    return { device, token };
  }

  verifyDeviceToken(token: string): DeviceRow | undefined {
    const rows = this.db.prepare("SELECT * FROM devices").all() as DeviceRow[];
    return rows.find((row) => verifySecret(token, row.token_hash));
  }

  setDeviceOnline(deviceId: string, online: boolean): void {
    this.db.prepare("UPDATE devices SET online = ?, last_seen_at = ? WHERE id = ?").run(online ? 1 : 0, now(), deviceId);
  }

  listDevices(): DeviceRow[] {
    return this.db.prepare("SELECT * FROM devices ORDER BY created_at DESC").all() as DeviceRow[];
  }

  upsertSession(deviceId: string, sessionId: string, title = "Codex Session", status = "active"): SessionRow {
    const existing = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as SessionRow | undefined;
    const stamp = now();
    if (existing) {
      this.db.prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?").run(status, stamp, sessionId);
    } else {
      this.db.prepare("INSERT INTO sessions (id, device_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionId, deviceId, title, status, stamp, stamp);
    }
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as SessionRow;
  }

  listSessions(): SessionRow[] {
    return this.db.prepare("SELECT * FROM sessions ORDER BY updated_at DESC").all() as SessionRow[];
  }

  getLatestSessionCwd(sessionId: string): string | undefined {
    const row = this.db.prepare("SELECT payload_json FROM events WHERE session_id = ? AND hook_name = 'SessionTitle' ORDER BY created_at DESC LIMIT 1").get(sessionId) as { payload_json: string } | undefined;
    if (!row) return undefined;
    try {
      const payload = JSON.parse(row.payload_json) as { cwd?: unknown; raw?: { thread?: { cwd?: unknown } } };
      const cwd = typeof payload.cwd === "string" ? payload.cwd : typeof payload.raw?.thread?.cwd === "string" ? payload.raw.thread.cwd : undefined;
      return cwd?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
  }

  updateSessionTitle(sessionId: string, title: string): void {
    this.db.prepare("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, now(), sessionId);
  }

  insertEvent(input: { id: string; sessionId: string; deviceId: string; hookName: string; payload: unknown; requiresDecision: boolean }): EventRow {
    this.upsertSession(input.deviceId, input.sessionId);
    const createdAt = now();
    this.db.prepare("INSERT OR IGNORE INTO events (id, session_id, device_id, hook_name, payload_json, requires_decision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(input.id, input.sessionId, input.deviceId, input.hookName, JSON.stringify(input.payload), input.requiresDecision ? 1 : 0, createdAt);
    if (input.requiresDecision) {
      this.db.prepare("INSERT OR IGNORE INTO approvals (id, session_id, event_id, status, created_at) VALUES (?, ?, ?, 'pending', ?)")
        .run(input.id, input.sessionId, input.id, createdAt);
    }
    return this.db.prepare("SELECT * FROM events WHERE id = ?").get(input.id) as EventRow;
  }

  listEvents(sessionId: string, limit?: number): EventRow[] {
    if (limit && limit > 0) {
      return this.db.prepare("SELECT * FROM events WHERE session_id = ? ORDER BY created_at DESC LIMIT ?").all(sessionId, limit).reverse() as EventRow[];
    }
    return this.db.prepare("SELECT * FROM events WHERE session_id = ? ORDER BY created_at ASC").all(sessionId) as EventRow[];
  }

  listApprovals(sessionId?: string): ApprovalRow[] {
    if (sessionId) {
      return this.db.prepare("SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at DESC").all(sessionId) as ApprovalRow[];
    }
    return this.db.prepare("SELECT * FROM approvals ORDER BY created_at DESC").all() as ApprovalRow[];
  }

  decideApproval(id: string, approved: boolean, reason?: string): ApprovalRow | undefined {
    const approval = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | undefined;
    if (!approval) return undefined;
    this.db.prepare("UPDATE approvals SET status = ?, reason = ?, decided_at = ? WHERE id = ?")
      .run(approved ? "approved" : "rejected", reason ?? null, now(), id);
    return this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow;
  }

  createCommand(deviceId: string, sessionId: string, payload: unknown): { id: string; sequence: number } {
    const sequenceRow = this.db.prepare("SELECT COALESCE(MAX(sequence), -1) + 1 AS next FROM commands WHERE device_id = ?").get(deviceId) as { next: number };
    const id = nanoid();
    this.db.prepare("INSERT INTO commands (id, session_id, device_id, sequence, payload_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)")
      .run(id, sessionId, deviceId, sequenceRow.next, JSON.stringify(payload), now());
    return { id, sequence: sequenceRow.next };
  }

  markCommandDelivered(id: string): void {
    this.db.prepare("UPDATE commands SET status = 'delivered', delivered_at = ? WHERE id = ?").run(now(), id);
  }

  markCommandCompleted(id: string): void {
    this.db.prepare("UPDATE commands SET status = 'completed', completed_at = ? WHERE id = ?").run(now(), id);
  }
}

export function hashSecret(secret: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(secret, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifySecret(secret: string, stored: string): boolean {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const candidate = scryptSync(secret, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return expected.length === candidate.length && timingSafeEqual(candidate, expected);
}

export function now(): string {
  return new Date().toISOString();
}

function randomDigits(length: number): string {
  let code = "";
  while (code.length < length) code += String(Math.floor(Math.random() * 10));
  return code;
}
