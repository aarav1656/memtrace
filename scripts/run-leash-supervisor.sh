#!/usr/bin/env bash
# run-leash-supervisor.sh: Supervised run of the Leash adapter feeder.
#
# The run-leash-adapter.mjs process exits on any unhandled RPC/network error
# (transient Sui fullnode socket close, Walrus DNS blip). This bash supervisor
# restarts it on exit so a transient error never permanently kills the 24/7
# feeder, mirroring run-showcase.sh.
#
# Usage:
#   nohup bash scripts/run-leash-supervisor.sh >> leash-adapter.log 2>&1 &
#
# Writes its PID to leash-supervisor.pid. To stop:
#   kill $(cat leash-supervisor.pid)

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_FILE="$REPO_ROOT/leash-adapter.log"
PID_FILE="$REPO_ROOT/leash-supervisor.pid"

echo $$ > "$PID_FILE"
echo "[leash-supervisor] supervisor PID: $$" | tee -a "$LOG_FILE"
echo "[leash-supervisor] agent log: $LOG_FILE" | tee -a "$LOG_FILE"

cleanup() {
  echo "[leash-supervisor] supervisor exiting" | tee -a "$LOG_FILE"
  rm -f "$PID_FILE"
  exit 0
}
trap cleanup SIGINT SIGTERM

while true; do
  echo "[leash-supervisor] $(date -u +%Y-%m-%dT%H:%M:%SZ) starting leash adapter..." | tee -a "$LOG_FILE"
  node "$REPO_ROOT/scripts/run-leash-adapter.mjs" >> "$LOG_FILE" 2>&1 || true
  EXIT_CODE=$?
  echo "[leash-supervisor] $(date -u +%Y-%m-%dT%H:%M:%SZ) adapter exited with code $EXIT_CODE; restarting in 15s..." | tee -a "$LOG_FILE"
  sleep 15
done
