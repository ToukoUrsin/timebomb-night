#!/bin/sh
# Container entry point: the public page first, then the night if it has not ended yet.
# Safe to run again after a crash or a machine restart: the ledger under $DATA_DIR resumes the night.
set -eu

APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
export DATA_DIR="${DATA_DIR:-/data}"
export TIRION_HOME="${TIRION_HOME:-$HOME/.tirion}"
export TIRION_DISABLE_TELEMETRY=1 TIRION_DISABLE_TRACE_UPLOADS=1
mkdir -p "$DATA_DIR" "$TIRION_HOME/config"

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

[telemetry]
enabled = false

[traces]
uploads_enabled = false
EOF

node "$APP_DIR/src/server.ts" &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' INT TERM

night_ahead() {
  [ -n "${NIGHT_UNTIL:-}" ] && node -e 'process.exit(Date.parse(process.argv[1]) > Date.now() ? 0 : 1)' "$NIGHT_UNTIL"
}

if night_ahead; then
  # The watchman supervises the crew; a failed night still leaves the page up.
  node "$APP_DIR/src/cli.ts" night --fleet "${FLEET_FILE:-$APP_DIR/fleet.json}" --until "$NIGHT_UNTIL" --chaos "${NIGHT_CHAOS:-0}" \
    || echo "start.sh: the night ended with exit code $?"
else
  echo "start.sh: no night ahead (NIGHT_UNTIL=${NIGHT_UNTIL:-unset}); serving the page only"
fi

wait "$SERVER_PID"
