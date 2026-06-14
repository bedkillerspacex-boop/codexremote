import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Check, KeyRound, LogOut, Monitor, Plus, Send, Server, Smartphone, UserPlus, X } from "lucide-react";
import {
  api,
  clearToken,
  getServerUrl,
  getToken,
  setServerUrl,
  setToken,
  wsUrl,
  type Approval,
  type Device,
  type EventItem,
  type Session,
  type User
} from "./api";
import "./styles.css";

type View = "sessions" | "devices" | "users";

function App() {
  const [token, setAuthToken] = useState(getToken());
  const [view, setView] = useState<View>("sessions");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [selected, setSelected] = useState<Session | null>(null);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [toast, setToast] = useState("");

  async function refresh() {
    if (!getToken()) return;
    const [sessionData, deviceData] = await Promise.all([
      api<{ sessions: Session[] }>("/api/sessions"),
      api<{ devices: Device[] }>("/api/devices")
    ]);
    setSessions(sessionData.sessions);
    setDevices(deviceData.devices);
    if (selected) await loadSession(selected.id, sessionData.sessions);
  }

  async function loadSession(id: string, sessionSource = sessions) {
    const session = sessionSource.find((item) => item.id === id) ?? selected;
    if (session) setSelected(session);
    const data = await api<{ events: EventItem[]; approvals: Approval[] }>(`/api/sessions/${id}/events`);
    setEvents(data.events);
    setApprovals(data.approvals);
  }

  useEffect(() => {
    if (!token) return;
    refresh().catch((error) => setToast(error.message));
    const socket = new WebSocket(wsUrl("/ws/client"));
    socket.onmessage = (message) => {
      const data = JSON.parse(message.data);
      if (data.type === "sessionEvent") {
        setEvents((items) => (selected?.id === data.event.sessionId ? [...items, data.event] : items));
        refresh().catch(() => undefined);
      }
      if (data.type === "deviceStatus") refresh().catch(() => undefined);
      if (data.type === "approvalUpdated" && selected) loadSession(selected.id).catch(() => undefined);
      if (data.type === "commandResult") setToast(data.ok ? "命令已发送到 Codex" : data.error ?? "命令失败");
    };
    socket.onclose = () => setToast("实时连接已断开");
    return () => socket.close();
  }, [token, selected?.id]);

  if (!token) {
    return <Login onLogin={(nextToken) => { setToken(nextToken); setAuthToken(nextToken); }} />;
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Codex Remote</p>
          <h1>{view === "sessions" ? "会话" : view === "devices" ? "设备" : "用户"}</h1>
        </div>
        <button className="icon-btn" onClick={() => { clearToken(); setAuthToken(""); }}>
          <LogOut size={20} />
        </button>
      </header>

      {view === "sessions" && (
        <main className="content">
          <SessionList sessions={sessions} selected={selected} onSelect={(session) => loadSession(session.id)} />
          {selected ? (
            <SessionDetail
              session={selected}
              events={events}
              approvals={approvals}
              onSend={async (prompt) => {
                await api(`/api/sessions/${selected.id}/messages`, { method: "POST", body: JSON.stringify({ prompt }) });
                setToast("已发送");
              }}
              onApproval={async (approval, approved) => {
                await api(`/api/approvals/${approval.id}/decision`, { method: "POST", body: JSON.stringify({ approved }) });
                await loadSession(selected.id);
              }}
            />
          ) : <EmptyState icon={<Monitor />} title="选择一个 Codex 会话" />}
        </main>
      )}

      {view === "devices" && <Devices devices={devices} />}
      {view === "users" && <Users onToast={setToast} />}

      <nav className="tabbar">
        <button className={view === "sessions" ? "active" : ""} onClick={() => setView("sessions")}><Monitor size={19} />会话</button>
        <button className={view === "devices" ? "active" : ""} onClick={() => setView("devices")}><Smartphone size={19} />设备</button>
        <button className={view === "users" ? "active" : ""} onClick={() => setView("users")}><UserPlus size={19} />用户</button>
      </nav>
      {toast && <button className="toast" onClick={() => setToast("")}>{toast}</button>}
    </div>
  );
}

function Login({ onLogin }: { onLogin: (token: string, user: User) => void }) {
  const [server, setServer] = useState(getServerUrl());
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="login">
      <div className="brand">
        <Server size={34} />
        <h1>Codex Remote</h1>
      </div>
      <form onSubmit={async (event) => {
        event.preventDefault();
        setError("");
        try {
          setServerUrl(server);
          const data = await api<{ token: string; user: User }>("/api/auth/login", { method: "POST", body: JSON.stringify({ username, password }) });
          onLogin(data.token, data.user);
        } catch (e) {
          setError(e instanceof Error ? e.message : "登录失败");
        }
      }}>
        <label>服务器地址<input value={server} onChange={(event) => setServer(event.target.value)} placeholder="https://codex.example.com" /></label>
        <label>用户名<input value={username} onChange={(event) => setUsername(event.target.value)} /></label>
        <label>密码<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        <button className="primary">登录</button>
        {error && <p className="error">{error}</p>}
      </form>
    </div>
  );
}

function SessionList({ sessions, selected, onSelect }: { sessions: Session[]; selected: Session | null; onSelect: (session: Session) => void }) {
  return (
    <section className="list">
      {sessions.map((session) => (
        <button key={session.id} className={selected?.id === session.id ? "row selected" : "row"} onClick={() => onSelect(session)}>
          <span>{session.title}</span>
          <small>{session.status}</small>
        </button>
      ))}
      {!sessions.length && <EmptyState icon={<Monitor />} title="等待 Codex 会话事件" />}
    </section>
  );
}

function SessionDetail({ session, events, approvals, onSend, onApproval }: {
  session: Session;
  events: EventItem[];
  approvals: Approval[];
  onSend: (prompt: string) => Promise<void>;
  onApproval: (approval: Approval, approved: boolean) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState("");
  const eventById = useMemo(() => new Map(events.map((event) => [event.eventId, event])), [events]);
  const pending = approvals.filter((approval) => approval.status === "pending");
  return (
    <section className="detail">
      <h2>{session.title}</h2>
      {pending.map((approval) => (
        <ApprovalCard
          key={approval.id}
          approval={approval}
          event={eventById.get(approval.eventId)}
          onApproval={onApproval}
        />
      ))}
      <div className="events">
        {events.map((event) => (
          <article key={event.eventId} className={`event-card ${eventClass(event)}`}>
            <header><span>{eventTitle(event)}</span><time>{new Date(event.timestamp).toLocaleString()}</time></header>
            <pre>{eventText(event)}</pre>
          </article>
        ))}
      </div>
      <form className="composer" onSubmit={async (event) => {
        event.preventDefault();
        const value = prompt.trim();
        if (!value) return;
        setPrompt("");
        await onSend(value);
      }}>
        <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="发送给 Codex..." />
        <button><Send size={18} /></button>
      </form>
    </section>
  );
}

function ApprovalCard({ approval, event, onApproval }: {
  approval: Approval;
  event?: EventItem;
  onApproval: (approval: Approval, approved: boolean) => Promise<void>;
}) {
  const details = approvalDetails(event);
  return (
    <div className="approval">
      <strong>需要审批</strong>
      <div className="approval-summary">
        <span>{details.title}</span>
        {details.cwd && <small>{details.cwd}</small>}
        <pre>{details.body}</pre>
      </div>
      <div className="approval-actions">
        <button onClick={() => onApproval(approval, true)}><Check size={18} />批准</button>
        <button onClick={() => onApproval(approval, false)}><X size={18} />拒绝</button>
      </div>
    </div>
  );
}

function Devices({ devices }: { devices: Device[] }) {
  const [code, setCode] = useState("");
  return (
    <main className="content single">
      <button className="primary" onClick={async () => {
        const data = await api<{ code: string; expiresAt: string }>("/api/pairing-codes", { method: "POST", body: JSON.stringify({}) });
        setCode(data.code);
      }}><KeyRound size={18} />生成配对码</button>
      {code && <div className="pair-code">{code}</div>}
      <section className="list">
        {devices.map((device) => (
          <div className="row static" key={device.id}>
            <span>{device.name}</span>
            <small>{device.online ? "在线" : "离线"}</small>
          </div>
        ))}
      </section>
    </main>
  );
}

function Users({ onToast }: { onToast: (value: string) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  return (
    <main className="content single">
      <form className="panel" onSubmit={async (event) => {
        event.preventDefault();
        await api("/api/users", { method: "POST", body: JSON.stringify({ username, password, role: "user" }) });
        setUsername("");
        setPassword("");
        onToast("用户已创建");
      }}>
        <label>新用户名<input value={username} onChange={(event) => setUsername(event.target.value)} /></label>
        <label>初始密码<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
        <button className="primary"><Plus size={18} />创建用户</button>
      </form>
    </main>
  );
}

function EmptyState({ icon, title }: { icon: React.ReactNode; title: string }) {
  return <div className="empty">{icon}<span>{title}</span></div>;
}

function eventTitle(event: EventItem): string {
  if (event.hookName === "UserPromptSubmit") return "用户输入";
  if (event.hookName === "AssistantReply") return "Codex 回复";
  if (event.hookName === "PreToolUse") return "请求审批";
  if (event.hookName === "PostToolUse") return "工具结果";
  return event.hookName;
}

function eventClass(event: EventItem): string {
  if (event.hookName === "AssistantReply") return "assistant";
  if (event.hookName === "UserPromptSubmit") return "user";
  if (event.requiresDecision) return "approval-needed";
  return "";
}

function eventText(event: EventItem): string {
  const payload = event.payload;
  const text = stringField(payload, ["displayText", "text", "message", "content", "prompt"]);
  if (text) return text;
  const raw = objectField(payload, "raw") ?? payload;
  const rawText = stringField(raw, ["displayText", "text", "message", "content", "prompt", "command", "tool_input"]);
  if (rawText) return rawText;
  return JSON.stringify(raw, null, 2);
}

function approvalDetails(event?: EventItem): { title: string; body: string; cwd?: string } {
  if (!event) return { title: "等待事件详情", body: "手机端还没收到对应的审批事件，请刷新会话。" };
  const payload = event.payload;
  const raw = objectField(payload, "raw") ?? payload;
  const tool = stringField(raw, ["tool", "toolName", "tool_name", "name"]) ?? event.hookName;
  const command = stringField(raw, ["command", "cmd", "script", "query", "path", "file_path", "tool_input"]);
  const cwd = stringField(raw, ["cwd", "workingDirectory", "working_directory"]) ?? stringField(payload, ["cwd"]);
  const display = eventText(event);
  return {
    title: tool,
    cwd,
    body: command || display || JSON.stringify(raw, null, 2)
  };
}

function stringField(value: unknown, keys: string[]): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const direct = record[key];
    if (typeof direct === "string" && direct.trim()) return direct;
  }
  for (const child of Object.values(record)) {
    if (Array.isArray(child)) {
      for (const item of child) {
        const found = stringField(item, keys);
        if (found) return found;
      }
    } else if (child && typeof child === "object") {
      const found = stringField(child, keys);
      if (found) return found;
    }
  }
  return undefined;
}

function objectField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  return (value as Record<string, unknown>)[key];
}

createRoot(document.getElementById("root")!).render(<App />);
