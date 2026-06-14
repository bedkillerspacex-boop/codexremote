import WebSocket from "ws";
import type { AgentEvent, ServerToAgentMessage } from "@codexremote/shared";
import { loadConfig } from "./config.js";
import { CodexBridge } from "./codex.js";

const config = loadConfig();
let relaySocket: WebSocket | undefined;
const codex = new CodexBridge(config.codexAppServerUrl, config.codexAppServerListen, config.autoStartCodexAppServer, (event) => {
  if (relaySocket) send(relaySocket, { type: "codexEvent", event });
});

await codex.start().catch((error) => {
  console.error("Codex app-server is not connected yet:", error.message);
});

connectRelay();

function connectRelay(): void {
  const wsUrl = new URL("/ws/agent", config.serverUrl);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  wsUrl.searchParams.set("token", config.deviceToken);

  const socket = new WebSocket(wsUrl);

  socket.on("open", () => {
    relaySocket = socket;
    send(socket, { type: "agentStatus", deviceId: config.deviceToken, status: "online", detail: config.deviceName });
  });

  socket.on("message", async (data) => {
    const message = JSON.parse(String(data)) as ServerToAgentMessage;
    if (message.type !== "command") return;
    const result = await codex.execute(message.command);
    send(socket, {
      type: "commandResult",
      commandId: message.command.commandId,
      sessionId: message.command.sessionId,
      ok: result.ok,
      output: result.output,
      error: result.error
    });
  });

  socket.on("close", () => {
    if (relaySocket === socket) relaySocket = undefined;
    setTimeout(connectRelay, 3000);
  });

  socket.on("error", (error) => {
    console.error("Relay websocket error:", error.message);
  });
}

function send(socket: WebSocket, event: AgentEvent): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
}

process.on("SIGINT", () => {
  codex.stop();
  process.exit(0);
});
