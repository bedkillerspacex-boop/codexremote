# Codex Remote

Self-hosted remote control for Codex: a relay server, Android/PWA client, local desktop agent, and Codex hook bridge.

The local Codex app-server stays private on the desktop machine. The desktop agent connects outward to your relay server, and phones connect to the relay over HTTPS/WSS.

## Packages

- `apps/server`: Fastify HTTP/WebSocket relay with SQLite storage.
- `apps/web`: mobile-first React app, packaged with Capacitor for Android.
- `apps/agent`: desktop bridge from the relay to the local Codex app-server.
- `hooks`: Codex hook forwarder for lifecycle events and approvals.
- `scripts/pair_agent.py`: pairing helper that writes `apps/agent/.env`.

## Development

```powershell
npm install
npm run build
npm run test --if-present
```

Create `apps/server/.env`:

```env
PORT=8787
HOST=0.0.0.0
PUBLIC_ORIGIN=http://localhost:5173
JWT_SECRET=replace-with-64-random-chars
ADMIN_USERNAME=admin
ADMIN_PASSWORD=replace-this-password
DATABASE_PATH=./data/codexremote.db
PAIRING_CODE_TTL_SECONDS=600
```

Start the relay:

```powershell
npm run dev -w @codexremote/server
```

Start the web client:

```powershell
npm run dev -w @codexremote/web
```

## Pair A Desktop

1. Log in to the web or Android app.
2. Open Devices and generate a pairing code.
3. Run:

```powershell
python scripts/pair_agent.py --server https://codex.example.com --code 123456 --name "Windows Codex"
npm run dev -w @codexremote/agent
```

The pairing script writes `apps/agent/.env` with:

```env
SERVER_URL=https://codex.example.com
DEVICE_TOKEN=dev_xxx
DEVICE_NAME=Windows Codex
CODEX_APP_SERVER_URL=ws://127.0.0.1:17654
AUTO_START_CODEX_APP_SERVER=true
CODEX_APP_SERVER_LISTEN=ws://127.0.0.1:17654
```

## Codex Hook

Set these environment variables before running the hook:

```env
CODEX_REMOTE_SERVER_URL=https://codex.example.com
CODEX_REMOTE_DEVICE_TOKEN=dev_xxx
```

On Windows, configure Codex to run:

```powershell
hooks\codex-remote-hook.cmd
```

Or call the Node script directly:

```powershell
node hooks/codex-remote-hook.mjs
```

## Android Build

Install Android Studio, then run:

```powershell
npm run build -w @codexremote/web
npm run android:sync -w @codexremote/web
npm run android:open -w @codexremote/web
```

The login screen asks for the relay server URL, so one APK can be used with different deployments.

## Server Deployment

Copy the repository to a server and use Docker:

```bash
cd /opt/codexremote
cp deploy/server/.env.example deploy/server/.env
nano deploy/server/.env
sh deploy/server/install-docker.sh
```

Then put `deploy/server/nginx.codexremote.conf` under `/etc/nginx/conf.d/`, replace `YOUR_DOMAIN_HERE`, reload Nginx, and configure HTTPS with your normal ACME tool.

## Security Notes

- Do not expose the local Codex app-server to the public internet.
- Use HTTPS/WSS for public deployments.
- Change `JWT_SECRET` and `ADMIN_PASSWORD` before exposing the relay.
- Treat `DEVICE_TOKEN` as a secret.
