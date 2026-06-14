import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.codexremote.app",
  appName: "Codex Remote",
  webDir: "dist",
  server: {
    androidScheme: "http"
  }
};

export default config;
