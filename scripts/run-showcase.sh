#!/usr/bin/env bash
# run-showcase.sh: Supervised run of the SUI market-watch showcase agent.
#
# Mirrors the supervisor pattern used by run-leash-adapter.mjs:
# a while-true bash loop that restarts the agent on exit, appending
# all output to showcase-agent.log in the repo root.
#
# Usage:
#   bash scripts/run-showcase.sh           # foreground (for testing)
#   nohup bash scripts/run-showcase.sh &   # background (production)
#
# The process writes its PID to showcase-agent.pid.
# To stop: kill $(cat showcase-agent.pid)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_FILE="$REPO_ROOT/showcase-agent.log"
PID_FILE="$REPO_ROOT/showcase-agent.pid"

echo $$ > "$PID_FILE"
echo "[run-showcase] supervisor PID: $$" | tee -a "$LOG_FILE"
echo "[run-showcase] agent log: $LOG_FILE" | tee -a "$LOG_FILE"
echo "[run-showcase] starting market-watch loop..." | tee -a "$LOG_FILE"

cleanup() {
  echo "[run-showcase] supervisor exiting" | tee -a "$LOG_FILE"
  rm -f "$PID_FILE"
  exit 0
}
trap cleanup SIGINT SIGTERM

while true; do
  echo "[run-showcase] $(date -u +%Y-%m-%dT%H:%M:%SZ) starting showcase-agent..." | tee -a "$LOG_FILE"
  node "$REPO_ROOT/demo/dist/showcase-agent.js" >> "$LOG_FILE" 2>&1 || true
  EXIT_CODE=$?
  echo "[run-showcase] $(date -u +%Y-%m-%dT%H:%M:%SZ) agent exited with code $EXIT_CODE; restarting in 10s..." | tee -a "$LOG_FILE"
  sleep 10
done
