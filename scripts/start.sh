#!/bin/sh
# Container entry point: the public page first, then the night if it has not ended yet.
# Safe to run again after a crash or a machine restart: the ledger under $DATA_DIR resumes the night.
set -eu

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
export DATA_DIR="${DATA_DIR:-/data}"
export TIRION_DISABLE_TELEMETRY=1 TIRION_DISABLE_TRACE_UPLOADS=1
mkdir -p "$DATA_DIR"

# As root (the container), the crew keeps the keys and starts installs and suites as "runner" and Tirion as
# "night" (src/process.ts runAs). Files we create stay writable by the group "work" both of them are in.
if [ "$(id -u)" = 0 ] && id runner >/dev/null 2>&1 && id night >/dev/null 2>&1; then
  umask 002
  export RUNNER_ACCOUNT="$(id -u runner):$(id -g runner):/home/runner"
  export NIGHT_ACCOUNT="$(id -u night):$(id -g night):/home/night"
  export TIRION_HOME=/home/night/.tirion
  # The ledger and the logs are ours alone; clones, worktrees, venvs and caches are shared with "work".
  install -d -m 0700 "$DATA_DIR/state"
  install -d -m 0755 "$DATA_DIR/runs"
  for dir in "$DATA_DIR/work" "$DATA_DIR/cache"; do
    install -d -g work -m 2775 "$dir"
    chgrp -R work "$dir" && chmod -R g+rwX "$dir"
  done
else
  export TIRION_HOME="${TIRION_HOME:-$HOME/.tirion}"
fi
mkdir -p "$TIRION_HOME/config"

# Tirion talks to the model through this server's local shim (src/server.ts), never to the relay directly.
cat > "$TIRION_HOME/config/user-settings.toml" <<EOF
[provider_profiles.shim]
service = "openai_compatible"
base_url = "http://127.0.0.1:${PORT:-8080}/v1"
authentication = { primary = { source = "none" } }

[model_profiles.night]
provider_profile = "shim"
base_model = "${OMEGA_MODEL:-gpt-6-luna}"
max_output_tokens = 8000

[roles]
build = "night"
utility = "night"

[mcp.servers.sonarqube]
enabled = true
transport = "http"
url = "http://127.0.0.1:${PORT:-8080}/mcp/sonarqube"
required = false

[mcp.servers.sonarqube.permissions]
default = "allow"

[telemetry]
enabled = false

[traces]
uploads_enabled = false
EOF
[ -n "${NIGHT_ACCOUNT:-}" ] && chown -R night:work "$TIRION_HOME"

# git pushes to our forks go through the gh credential helper (root only; GITHUB_TOKEN never reaches "runner" or "night").
if [ -n "${GITHUB_TOKEN:-}" ]; then
  gh auth setup-git >/dev/null 2>&1 || echo "start.sh: gh auth setup-git failed"
  git config --global user.name "Time Bomb Night"
  git config --global user.email "ToukoUrsin@users.noreply.github.com"
fi

node "$APP_DIR/src/server.ts" &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' INT TERM

# True when $1 is an ISO time still in the future (false when empty or not a time).
in_future() {
  [ -n "$1" ] && node -e 'process.exit(Date.parse(process.argv[1]) > Date.now() ? 0 : 1)' "$1"
}

# Sleep until the ISO time $1, in steps no longer than setTimeout's limit (about 24 days).
sleep_until() {
  node -e 'const at = Date.parse(process.argv[1]); const tick = () => { const ms = at - Date.now(); if (ms > 0) setTimeout(tick, Math.min(ms, 2 ** 31 - 1)); }; tick();' "$1"
}

if in_future "${NIGHT_UNTIL:-}"; then
  # NIGHT_FROM (sunset): the page is already up; the crew starts only when the night does.
  if in_future "${NIGHT_FROM:-}"; then
    echo "start.sh: waiting for sunset at $NIGHT_FROM"
    sleep_until "$NIGHT_FROM"
  fi
  # The watchman supervises the crew; a failed night still leaves the page up.
  NODE_OPTIONS="--max-old-space-size=900" node "$APP_DIR/src/cli.ts" night --fleet "${FLEET_FILE:-$APP_DIR/fleet.json}" --until "$NIGHT_UNTIL" --chaos "${NIGHT_CHAOS:-0}" \
    || echo "start.sh: the night ended with exit code $?"
else
  echo "start.sh: no night ahead (NIGHT_UNTIL=${NIGHT_UNTIL:-unset}); serving the page only"
fi

wait "$SERVER_PID"
