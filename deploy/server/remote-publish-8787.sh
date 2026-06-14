#!/usr/bin/env sh
set -eu

cd /opt/codexremote/current/deploy/server

if grep -q '^PUBLISHED_HOST=' .env; then
  sed -i 's/^PUBLISHED_HOST=.*/PUBLISHED_HOST=0.0.0.0/' .env
else
  printf '\nPUBLISHED_HOST=0.0.0.0\n' >> .env
fi

python3 - <<'PY'
from pathlib import Path

p = Path("docker-compose.yml")
s = p.read_text()
s = s.replace("127.0.0.1:8787:8787", "${PUBLISHED_HOST:-127.0.0.1}:8787:8787")
p.write_text(s)
PY

docker compose up -d
