#!/usr/bin/env python3
import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
AGENT_ENV = ROOT / "apps" / "agent" / ".env"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Pair this computer with Codex Remote and write apps/agent/.env"
    )
    parser.add_argument(
        "--server",
        required=True,
        help="Codex Remote server URL, for example https://codex.example.com",
    )
    parser.add_argument("--code", help="6-digit pairing code from the app")
    parser.add_argument("--name", default="My computer", help="Device name shown in the app")
    parser.add_argument(
        "--codex-ws",
        default="ws://127.0.0.1:17654",
        help="Local Codex app-server websocket URL",
    )
    args = parser.parse_args()

    server = normalize_server(args.server)
    code = args.code or input("Pairing code: ").strip()
    name = args.name or input("Device name: ").strip()

    if not code:
        print("Pairing code cannot be empty", file=sys.stderr)
        return 2

    payload = json.dumps({"pairingCode": code, "deviceName": name}).encode("utf-8")
    request = urllib.request.Request(
        f"{server}/api/devices/register",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            data = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        print(f"Pairing failed HTTP {exc.code}: {body}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"Connection failed: {exc}", file=sys.stderr)
        return 1

    token = data.get("deviceToken")
    device = data.get("device", {})
    if not token:
        print(f"Server did not return deviceToken: {data}", file=sys.stderr)
        return 1

    AGENT_ENV.parent.mkdir(parents=True, exist_ok=True)
    AGENT_ENV.write_text(
        "\n".join(
            [
                f"SERVER_URL={server}",
                f"DEVICE_TOKEN={token}",
                f"DEVICE_NAME={device.get('name') or name}",
                f"CODEX_APP_SERVER_URL={args.codex_ws}",
                "AUTO_START_CODEX_APP_SERVER=true",
                f"CODEX_APP_SERVER_LISTEN={args.codex_ws}",
                "",
            ]
        ),
        encoding="utf-8",
    )

    print("Pairing succeeded")
    print(f"Device: {device.get('name') or name}")
    print(f"Wrote: {AGENT_ENV}")
    print("Next step:")
    print("npm run dev -w @codexremote/agent")
    return 0


def normalize_server(value: str) -> str:
    value = value.strip().rstrip("/")
    if not value:
        raise SystemExit("Server URL cannot be empty")
    if not value.startswith(("http://", "https://")):
        value = f"http://{value}"
    return value


if __name__ == "__main__":
    raise SystemExit(main())
