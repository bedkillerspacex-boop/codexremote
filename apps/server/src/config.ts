import "dotenv/config";

export type ServerConfig = {
  port: number;
  host: string;
  publicOrigin: string;
  jwtSecret: string;
  adminUsername: string;
  adminPassword: string;
  databasePath: string;
  pairingCodeTtlSeconds: number;
};

export function loadConfig(): ServerConfig {
  return {
    port: Number(process.env.PORT ?? 8787),
    host: process.env.HOST ?? "0.0.0.0",
    publicOrigin: process.env.PUBLIC_ORIGIN ?? "http://localhost:5173",
    jwtSecret: process.env.JWT_SECRET ?? "dev-only-change-me",
    adminUsername: process.env.ADMIN_USERNAME ?? "admin",
    adminPassword: process.env.ADMIN_PASSWORD ?? "admin",
    databasePath: process.env.DATABASE_PATH ?? "./data/codexremote.db",
    pairingCodeTtlSeconds: Number(process.env.PAIRING_CODE_TTL_SECONDS ?? 600)
  };
}
