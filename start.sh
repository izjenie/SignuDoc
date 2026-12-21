#!/usr/bin/env bash
# Run SignuDoc locally on the dev branch, with Postgres in Docker.
#
#   ./start.sh            start Postgres, apply migrations, run `next dev`
#   ./start.sh --reset    wipe the local database first and start fresh
#
# Postgres keeps running after you stop the dev server (Ctrl+C).
# Stop it with `npm run db:stop`.
#
# The script refuses to run when the app would connect to a database that is
# not on this machine, so it can never migrate or write to production.
#
# The dev server listens on APP_URL's port (3000 if APP_URL has none).
# Whatever holds that port, 8000 or 5001 is stopped first: a Docker container
# with `docker stop`, any other process with SIGTERM, then SIGKILL if it
# lingers.

set -euo pipefail

cd "$(dirname "$0")"

RESET=0
for arg in "$@"; do
  case "$arg" in
    --reset) RESET=1 ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 1 ;;
  esac
done

info() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }

# --- 1. Branch ---------------------------------------------------------------
branch="$(git branch --show-current)"
if [[ "$branch" != "dev" ]]; then
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    fail "You are on '$branch' with uncommitted changes. Commit or stash them, then switch to dev."
  fi
  info "Switching from '$branch' to dev"
  git switch dev
fi
info "Branch: dev ($(git log -1 --format='%h %s'))"

# --- 2. Node -----------------------------------------------------------------
want_node="$(cat .nvmrc 2>/dev/null || echo 24)"
have_node="$(node -v 2>/dev/null | sed 's/^v//; s/\..*//')" || true
if [[ -z "$have_node" ]]; then
  fail "Node.js is not installed. Install Node $want_node."
elif [[ "$have_node" != "$want_node" ]]; then
  warn "Node $(node -v) is running; this project expects Node $want_node (.nvmrc)."
fi

# --- 3. Environment file -----------------------------------------------------
if [[ ! -f .env ]]; then
  info "Creating .env from .env.example"
  cp .env.example .env
fi

# Resolve the database URL exactly as the app and db/migrate.mjs do
# (shell env, then .env.local, then .env) and make sure it is local.
node --input-type=module -e '
  import { existsSync } from "node:fs";
  import { resolveDatabaseUrl, resolveMigrationDatabaseUrl } from "./db/database-url.mjs";
  for (const f of [".env.local", ".env"]) if (existsSync(f)) process.loadEnvFile(f);
  const local = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  for (const target of [resolveDatabaseUrl(), resolveMigrationDatabaseUrl()]) {
    if (!target) { console.error("No DATABASE_URL is set in .env"); process.exit(1); }
    const host = new URL(target.value).hostname;
    if (!local.has(host)) {
      console.error(`${target.name} points at ${host}, not this machine.`);
      console.error("Refusing to start: this script only runs against the local Docker database.");
      console.error("Check .env and .env.local (vercel env pull writes production values there).");
      process.exit(1);
    }
  }
' || fail "Database check failed (see above)."
info "Database URL is local"

# --- 4. Docker ---------------------------------------------------------------
command -v docker >/dev/null || fail "Docker is not installed. Install Docker Desktop."
if ! docker info >/dev/null 2>&1; then
  if [[ "$(uname)" == "Darwin" ]]; then
    info "Starting Docker Desktop"
    open -a Docker
  else
    fail "Docker is not running. Start it and run this script again."
  fi
  printf '    waiting for Docker'
  for _ in $(seq 1 90); do
    docker info >/dev/null 2>&1 && break
    printf '.'
    sleep 2
  done
  echo
  docker info >/dev/null 2>&1 || fail "Docker did not start within 3 minutes."
fi
info "Docker is running"

# --- 5. Free the app's port, 8000 and 5001 ----------------------------------
# Sign-in and the links in emails use APP_URL, so the server must listen on
# exactly that port: whatever holds it is stopped, rather than moving to
# another port.
app_url="$(node -e '
  const fs = require("node:fs");
  for (const f of [".env.local", ".env"]) if (fs.existsSync(f)) process.loadEnvFile(f);
  console.log(process.env.APP_URL || "http://localhost:3000");
')"
port="$(node -e 'const u = new URL(process.argv[1]); console.log(u.port || 3000)' "$app_url")"

FREE_PORTS=("$port" 8000 5001)

# ss sees every listener, also root's; lsof only this user's, but runs on macOS.
listening() {
  if command -v ss >/dev/null; then
    [[ -n "$(ss -Hltn "sport = :$1" 2>/dev/null)" ]]
  else
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  fi
}
listener_pids() { lsof -t -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null | sort -u; }
wait_until_free() {
  for _ in $(seq 1 20); do
    listening "$1" || return 0
    sleep 0.5
  done
  return 1
}

for p in "${FREE_PORTS[@]}"; do
  listening "$p" || { info "Port $p is free"; continue; }

  # A published container port is held by root's docker-proxy, which this
  # user cannot kill, so stop the container itself.
  for id in $(docker ps -q --filter "publish=$p"); do
    warn "Port $p is held by Docker container $(docker inspect -f '{{.Name}}' "$id" | sed 's#^/##'): stopping it"
    docker stop "$id" >/dev/null
  done

  pids="$(listener_pids "$p")"
  if [[ -n "$pids" ]]; then
    for pid in $pids; do
      warn "Port $p is held by $(ps -o comm= -p "$pid" 2>/dev/null || echo '?') (pid $pid): stopping it"
    done
    # shellcheck disable=SC2086
    kill $pids 2>/dev/null || true
    if ! wait_until_free "$p"; then
      pids="$(listener_pids "$p")"
      # shellcheck disable=SC2086
      [[ -n "$pids" ]] && kill -9 $pids 2>/dev/null || true
    fi
  fi

  wait_until_free "$p" ||
    fail "Port $p is still in use by a process this user cannot stop. Find it with 'sudo lsof -nP -iTCP:$p -sTCP:LISTEN', stop it, and run this script again."
  info "Port $p is free"
done

# --- 6. Dependencies ---------------------------------------------------------
stamp="node_modules/.package-lock.json"
if [[ ! -d node_modules || ! -f "$stamp" || package-lock.json -nt "$stamp" ]]; then
  info "Installing dependencies (npm ci)"
  npm ci
fi

# --- 7. Postgres + migrations ------------------------------------------------
if [[ "$RESET" == 1 ]]; then
  info "Resetting the local database (all local data is wiped)"
  npm run db:reset
else
  info "Starting Postgres and applying migrations"
  npm run db:start
fi

# --- 8. Dev server -----------------------------------------------------------
# Keep APP_URL's host: opened at another address than this one, sign-in is
# refused with "Invalid origin".
export APP_URL="$(node -e '
  const u = new URL(process.argv[1]);
  u.port = process.argv[2];
  console.log(u.origin);
' "$app_url" "$port")"

info "Starting the dev server on $APP_URL"
info "Email is captured to .data/outbox, files are kept in .data/storage"
info "Stop with Ctrl+C. Postgres keeps running: stop it with 'npm run db:stop'."
exec npm run dev -- --port "$port"
