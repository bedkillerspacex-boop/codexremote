export type User = { id: string; username: string; role: "admin" | "user" };
export type Device = { id: string; name: string; online: boolean; lastSeenAt: string | null; createdAt: string };
export type Session = { id: string; deviceId: string; title: string; status: string; createdAt: string; updatedAt: string };
export type EventItem = {
  eventId: string;
  sessionId: string;
  deviceId: string;
  hookName: string;
  timestamp: string;
  payload: unknown;
  requiresDecision: boolean;
};
export type Approval = {
  id: string;
  sessionId: string;
  eventId: string;
  status: "pending" | "approved" | "rejected";
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
};

const fallbackBaseUrl = import.meta.env.VITE_API_BASE_URL ?? "";

export function getServerUrl(): string {
  return localStorage.getItem("codexremote.serverUrl") || fallbackBaseUrl;
}

export function setServerUrl(url: string): void {
  localStorage.setItem("codexremote.serverUrl", normalizeServerUrl(url));
}

export function getToken(): string {
  return localStorage.getItem("codexremote.token") ?? "";
}

export function setToken(token: string): void {
  localStorage.setItem("codexremote.token", token);
}

export function clearToken(): void {
  localStorage.removeItem("codexremote.token");
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json");
  const token = getToken();
  if (token) headers.set("authorization", `Bearer ${token}`);
  const response = await fetch(`${getServerUrl()}${path}`, { ...init, headers });
  if (!response.ok) throw new Error((await response.text()) || response.statusText);
  return response.json() as Promise<T>;
}

export function wsUrl(path: string): string {
  const token = getToken();
  const url = new URL(path, getServerUrl() || window.location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("token", token);
  return url.toString();
}

function normalizeServerUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withProtocol.replace(/\/+$/, "");
}
