#!/usr/bin/env bash
set -euo pipefail

main() {
  APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  cd "$APP_DIR"

  echo "==> [1/5] Backing up SQLite database..."
  if [ -f "data/rgil.sqlite" ]; then
    mkdir -p backups
    STAMP="$(date +%Y%m%d-%H%M%S)"
    if command -v sqlite3 >/dev/null 2>&1; then
      sqlite3 data/rgil.sqlite ".backup 'backups/rgil-${STAMP}.sqlite'"
    else
      cp -a data/rgil.sqlite "backups/rgil-${STAMP}.sqlite"
    fi
    # Keep last 20 backups automatically
    ls -1t backups/rgil-*.sqlite 2>/dev/null | tail -n +21 | xargs -r rm -f
    echo "    Backup saved: backups/rgil-${STAMP}.sqlite"
  fi

  echo "==> [2/5] Pulling latest code from main..."
  git fetch origin main
  git checkout main
  git pull --ff-only origin main

  echo "==> [3/5] Installing dependencies..."
  npm ci

  echo "==> [4/5] Building frontend production bundle..."
  npm run build

  echo "==> [5/5] Restarting systemd service & verifying health..."
  sudo systemctl restart rgil-records
  sleep 2

  for i in 1 2 3 4 5; do
    if curl -fsS http://127.0.0.1:3000/api/health >/dev/null; then
      echo "Deployment succeeded! Server is healthy on port 3000."
      return 0
    fi
    sleep 2
  done

  echo "ERROR: Health check failed after restart. Inspect logs with: sudo journalctl -u rgil-records -n 50"
  return 1
}

# Whole script is parsed before running, so 'git pull' can safely replace this file mid-run.
main "$@"
exit $?
