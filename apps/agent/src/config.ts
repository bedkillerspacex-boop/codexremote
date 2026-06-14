import "dotenv/config";

export type AgentConfig = {
  serverUrl: string;
  deviceToken: string;
  deviceName: string;
  codexAppServerUrl: string;
  autoStartCodexAppServer: boolean;
  codexAppServerListen: string;
};

export function loadConfig(): AgentConfig {
  const serverUrl = required("SERVER_URL");
  const deviceToken = required("DEVICE_TOKEN");
  return {
    serverUrl,
    deviceToken,
    deviceName: process.env.DEVICE_NAME ?? "Codex Desktop",
    codexAppServerUrl: process.env.CODEX_APP_SERVER_URL ?? "ws://127.0.0.1:17654",
    autoStartCodexAppServer: (process.env.AUTO_START_CODEX_APP_SERVER ?? "true") === "true",
    codexAppServerListen: process.env.CODEX_APP_SERVER_LISTEN ?? "ws://127.0.0.1:17654"
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}
