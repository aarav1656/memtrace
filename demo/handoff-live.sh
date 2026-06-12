#!/usr/bin/env bash
# demo/handoff-live.sh
#
# Live Dual-Agent Handoff Demo (ROADMAP-V2 item 4).
#
# On-camera split-screen moment:
#   - Agent A runs visibly (appending decisions/observations every 2s)
#   - Gets SIGKILLed mid-work in front of the audience
#   - Agent B starts in a CLEAN directory (machine B simulation)
#   - Within ~30s prints "resumed: N entries, session S, restored state {...}"
#   - B continues the same work loop, appending entries to the live trace
#
# Usage:
#   bash demo/handoff-live.sh            # split-screen (tmux) or sequential with banners
#   bash demo/handoff-live.sh --verify   # only run final verify step (skip demo)
#
# Requirements:
#   - .env in memtrace root with TRACE_ANCHOR_ID, TRACE_CAP_ID, MEMTRACE_PACKAGE_ID, etc.
#   - SDK and demo already built (pnpm -r build from root, or cd demo && pnpm build)
#   - tmux optional: if absent, runs A then kills it and runs B sequentially with banners

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEMO_DIR="$REPO_ROOT/demo"
AGENT_JS="$DEMO_DIR/dist/handoff-agent.js"
CLI_JS="$REPO_ROOT/cli/dist/index.js"
NODE="${NODE:-$(command -v node || echo "/Users/kamal/.nvm/versions/node/v23.10.0/bin/node")}"

# ── Colors ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
MAGENTA='\033[0;35m'
BOLD='\033[1m'
RESET='\033[0m'

# ── Helpers ──────────────────────────────────────────────────────────────────
ts() { date '+%H:%M:%S'; }
banner() { echo ""; echo -e "${BOLD}${CYAN}══════════════════════════════════════════════════════${RESET}"; echo -e "${BOLD}${CYAN}  $1${RESET}"; echo -e "${BOLD}${CYAN}══════════════════════════════════════════════════════${RESET}"; echo ""; }
die() { echo -e "${RED}[handoff-live] FATAL: $1${RESET}" >&2; exit 1; }

# ── Preflight ────────────────────────────────────────────────────────────────
[ -f "$AGENT_JS" ]  || die "demo not built. Run: cd demo && pnpm build"
[ -f "$CLI_JS" ]    || die "CLI not built. Run: pnpm -r build from repo root"
[ -f "$REPO_ROOT/.env" ] || die ".env not found in $REPO_ROOT"

# Verify-only mode
if [ "${1:-}" = "--verify" ]; then
  banner "MemTrace verify (standalone)"
  cd "$REPO_ROOT"
  "$NODE" "$CLI_JS" verify
  exit $?
fi

# ── Load anchor ID for display (public data only) ────────────────────────────
ANCHOR_ID=$("$NODE" -e "
  const fs = require('fs');
  const env = fs.readFileSync('$REPO_ROOT/.env','utf-8');
  const m = env.match(/^TRACE_ANCHOR_ID=(.+)$/m);
  if (!m) throw new Error('TRACE_ANCHOR_ID missing from .env');
  console.log(m[1].trim());
")

# ── Temp dir for Agent B (machine B simulation) ───────────────────────────────
# Only .env is copied in; nothing else from machine A.
MACHINE_B_DIR=$(mktemp -d /tmp/memtrace-machine-B-XXXXXX)
cp "$REPO_ROOT/.env" "$MACHINE_B_DIR/.env"

# Status file: Agent A writes its last seq here; used to confirm B resumes further
STATUS_FILE=$(mktemp /tmp/memtrace-agent-a-status-XXXXXX)
mv "$STATUS_FILE" "${STATUS_FILE}.json"; STATUS_FILE="${STATUS_FILE}.json"

# Log files (used when tmux is absent)
LOG_A=$(mktemp /tmp/memtrace-agent-a-XXXXXX)
mv "$LOG_A" "${LOG_A}.log"; LOG_A="${LOG_A}.log"
LOG_B=$(mktemp /tmp/memtrace-agent-b-XXXXXX)
mv "$LOG_B" "${LOG_B}.log"; LOG_B="${LOG_B}.log"

# Cleanup on exit
cleanup() {
  kill "$AGENT_A_PID" 2>/dev/null || true
  kill "$AGENT_B_PID" 2>/dev/null || true
  rm -f "$STATUS_FILE" "$LOG_A" "$LOG_B"
  rm -rf "$MACHINE_B_DIR"
}
trap cleanup EXIT

AGENT_A_PID=0
AGENT_B_PID=0

# ── Check tmux ───────────────────────────────────────────────────────────────
HAS_TMUX=0
if command -v tmux &>/dev/null; then HAS_TMUX=1; fi

# ── Agent env vars ────────────────────────────────────────────────────────────
# Checkpoint every 45s (short for demo); append every 2s
AGENT_ENV=(
  "HANDOFF_AGENT_MODE=A"
  "HANDOFF_STATUS_FILE=$STATUS_FILE"
  "HANDOFF_CHECKPOINT_INTERVAL_MS=45000"
  "HANDOFF_APPEND_INTERVAL_MS=2000"
)

AGENT_B_ENV=(
  "HANDOFF_AGENT_MODE=B"
  "HANDOFF_STATUS_FILE=$STATUS_FILE"
  "HANDOFF_CHECKPOINT_INTERVAL_MS=45000"
  "HANDOFF_APPEND_INTERVAL_MS=2000"
  "HANDOFF_B_MAX_ENTRIES=20"
)

# ─────────────────────────────────────────────────────────────────────────────
# TMUX split-screen path
# ─────────────────────────────────────────────────────────────────────────────
if [ "$HAS_TMUX" -eq 1 ]; then

  SESSION="memtrace-handoff-$$"
  # Kill any stale session
  tmux kill-session -t "$SESSION" 2>/dev/null || true

  # Create session with two horizontal panes
  tmux new-session -d -s "$SESSION" -x 220 -y 50
  tmux split-window -h -t "$SESSION"

  # Left pane (0): Agent A banner + process
  tmux send-keys -t "$SESSION:0.0" "
    printf '\\033[1m\\033[36m══ MACHINE A: Agent Running ══\\033[0m\\n'
    printf '  anchor: ${ANCHOR_ID}\\n'
    printf '  Each line = one entry appended to the live Walrus trace.\\n\\n'
    env ${AGENT_ENV[*]} NODE_PATH=$REPO_ROOT/node_modules \\
      '$NODE' '$AGENT_JS'
    " Enter

  # Right pane (1): Agent B will appear after the kill
  tmux send-keys -t "$SESSION:0.1" "
    printf '\\033[1m\\033[35m══ MACHINE B: Cold Start (waiting for kill signal) ══\\033[0m\\n'
    printf '  Will start after A is killed.\\n\\n'
    " Enter

  # Attach the session (this blocks until the session ends)
  # The orchestration runs in background via a sub-shell
  (
    # Wait for Agent A to make at least 5 appends visible in its log
    A_WAIT=0
    while [ $A_WAIT -lt 60 ]; do
      if [ -f "$STATUS_FILE" ]; then
        A_SEQ=$("$NODE" -e "try{console.log(JSON.parse(require('fs').readFileSync('$STATUS_FILE','utf-8')).seq)}catch(e){console.log(0)}")
        if [ "$A_SEQ" -ge 5 ] 2>/dev/null; then break; fi
      fi
      sleep 1
      A_WAIT=$((A_WAIT + 1))
    done

    # Give audience a moment to see A working
    sleep 5

    # Find and kill agent A
    A_PID=$(pgrep -f "handoff-agent.*AGENT_A_MODE" 2>/dev/null || echo "")
    # Fallback: use tmux pane PID
    TMUX_A_PID=$(tmux list-panes -t "$SESSION" -F '#{pane_pid}' | head -1)
    # Kill the node process in pane 0
    PANE0_CHILDREN=$(pgrep -P "$TMUX_A_PID" 2>/dev/null || echo "")
    for p in $PANE0_CHILDREN; do kill -9 "$p" 2>/dev/null || true; done

    # Snapshot A's final seq
    A_FINAL_SEQ=0
    if [ -f "$STATUS_FILE" ]; then
      A_FINAL_SEQ=$("$NODE" -e "try{console.log(JSON.parse(require('fs').readFileSync('$STATUS_FILE','utf-8')).seq)}catch(e){console.log(0)}")
    fi

    # Banner in right pane
    tmux send-keys -t "$SESSION:0.1" "
      printf '\\033[1m\\033[31m  AGENT A KILLED (seq=%s)\\033[0m\\n' '$A_FINAL_SEQ'
      printf '  Starting Machine B cold start...\\n\\n'
      cd '$MACHINE_B_DIR' && env ${AGENT_B_ENV[*]} NODE_PATH=$REPO_ROOT/node_modules \\
        '$NODE' '$AGENT_JS'
      " Enter

  ) &

  tmux attach-session -t "$SESSION"
  exit 0
fi

# ─────────────────────────────────────────────────────────────────────────────
# Sequential fallback (no tmux): banners + foreground output
# ─────────────────────────────────────────────────────────────────────────────

banner "MemTrace Live Dual-Agent Handoff Demo"
echo -e "  Anchor:  ${BOLD}${ANCHOR_ID}${RESET}"
echo -e "  Machine B dir: ${MACHINE_B_DIR}"
echo -e "  (tmux not found - running in sequential mode with banners)"
echo ""

# ── Beat 1: Agent A starts ────────────────────────────────────────────────────
banner "BEAT 1: Agent A - Machine A, live session running"
echo -e "${CYAN}  Appending decisions/observations every 2s.${RESET}"
echo -e "${CYAN}  Checkpoint every 45s. Watch the seq counter climb.${RESET}"
echo ""

# Run Agent A in background, tee to log and stdout
env "${AGENT_ENV[@]}" \
  NODE_PATH="$REPO_ROOT/node_modules" \
  "$NODE" "$AGENT_JS" 2>&1 | tee "$LOG_A" &
AGENT_A_PID=$!

echo -e "${YELLOW}  Agent A PID: $AGENT_A_PID  ($(ts))${RESET}"
echo ""

# Wait until A has appended at least 8 entries (visible progress)
echo -n "  Waiting for Agent A to build visible progress..."
A_WAIT=0
REQUIRED_SEQ=8
while true; do
  if [ $A_WAIT -ge 120 ]; then
    echo ""
    die "Agent A never reached seq $REQUIRED_SEQ within 120s"
  fi
  if [ -f "$STATUS_FILE" ]; then
    A_SEQ=$("$NODE" -e "try{console.log(JSON.parse(require('fs').readFileSync('$STATUS_FILE','utf-8')).seq)}catch(e){console.log(0)}" 2>/dev/null || echo "0")
    if [ "$A_SEQ" -ge "$REQUIRED_SEQ" ] 2>/dev/null; then
      echo ""
      echo -e "${GREEN}  Agent A at seq ${A_SEQ} ($(ts)) - ready for kill${RESET}"
      break
    fi
  fi
  sleep 1
  A_WAIT=$((A_WAIT + 1))
  echo -n "."
done

# Give audience 3 more seconds to see it running
sleep 3

# ── Beat 2: KILL ──────────────────────────────────────────────────────────────
banner "BEAT 2: SIGKILL Agent A (on-camera kill)"

A_FINAL_SEQ=0
if [ -f "$STATUS_FILE" ]; then
  A_FINAL_SEQ=$("$NODE" -e "try{console.log(JSON.parse(require('fs').readFileSync('$STATUS_FILE','utf-8')).seq)}catch(e){console.log(0)}" 2>/dev/null || echo "0")
fi

echo -e "${RED}${BOLD}  kill -9 ${AGENT_A_PID}   (seq was ${A_FINAL_SEQ} at $(ts))${RESET}"
kill -9 "$AGENT_A_PID" 2>/dev/null || true
wait "$AGENT_A_PID" 2>/dev/null || true
AGENT_A_PID=0

echo -e "${RED}  Agent A is dead. Process ${AGENT_A_PID} gone. $(ts)${RESET}"
echo ""
echo -e "  Machine A's working directory: ${REPO_ROOT}"
echo -e "  Machine B's clean directory:   ${MACHINE_B_DIR}"
echo -e "  Machine B has ONLY the .env file. Memory lives on Walrus+Sui."
echo ""

# Pause so audience registers the kill
sleep 2

# ── Beat 3: Agent B cold start ────────────────────────────────────────────────
banner "BEAT 3: Agent B - CLEAN machine, cold start ($(ts))"
echo -e "${MAGENTA}  Starting from anchor ID only + credentials in .env.${RESET}"
echo -e "${MAGENTA}  No state from Machine A. Reconstructing from Walrus.${RESET}"
echo ""

B_START_TS=$(date +%s)

cd "$MACHINE_B_DIR"
env "${AGENT_B_ENV[@]}" \
  NODE_PATH="$REPO_ROOT/node_modules" \
  "$NODE" "$AGENT_JS" 2>&1 | tee "$LOG_B" &
AGENT_B_PID=$!

echo -e "${MAGENTA}  Agent B PID: $AGENT_B_PID  ($(ts))${RESET}"

# Wait for B to print "resumed:" line
echo -n "  Waiting for B to print resumed line..."
B_RESUME_WAIT=0
RESUMED_LINE=""
while true; do
  if [ $B_RESUME_WAIT -ge 120 ]; then
    echo ""
    die "Agent B never printed 'resumed:' within 120s. Log: $LOG_B"
  fi
  RESUMED_LINE=$(grep "resumed:" "$LOG_B" 2>/dev/null | head -1 || echo "")
  if [ -n "$RESUMED_LINE" ]; then
    echo ""
    break
  fi
  sleep 1
  B_RESUME_WAIT=$((B_RESUME_WAIT + 1))
  echo -n "."
done

B_RESUME_TS=$(date +%s)
RESUME_ELAPSED=$((B_RESUME_TS - B_START_TS))

echo -e "${GREEN}${BOLD}  Resume elapsed: ${RESUME_ELAPSED}s${RESET}"
echo -e "${GREEN}  ${RESUMED_LINE}${RESET}"
echo ""

# ── Beat 4: B continues, wait for 5+ new entries ─────────────────────────────
banner "BEAT 4: Agent B continuing - watching for 5+ new entries"
echo -e "${MAGENTA}  B picks up the work loop at the next seq.${RESET}"
echo ""

B_WAIT=0
while true; do
  if [ $B_WAIT -ge 120 ]; then
    die "Agent B never appended 5+ new entries within 120s"
  fi
  # Count [B] lines with seq= in log (excluding resumed/cold-start/checkpoint lines)
  B_ENTRY_LINES=$(grep -c "\[B\].*seq=" "$LOG_B" 2>/dev/null || echo "0")
  if [ "$B_ENTRY_LINES" -ge 5 ] 2>/dev/null; then
    echo -e "${GREEN}  Agent B has appended ${B_ENTRY_LINES} new entries ($(ts))${RESET}"
    break
  fi
  sleep 2
  B_WAIT=$((B_WAIT + 2))
  echo -n "."
done
echo ""

# Let B run a bit more so audience sees the work loop clearly
sleep 6

# Stop B
echo -e "${YELLOW}  Stopping Agent B (demo complete)...${RESET}"
kill -9 "$AGENT_B_PID" 2>/dev/null || true
wait "$AGENT_B_PID" 2>/dev/null || true
AGENT_B_PID=0

# ── Beat 5: verify ────────────────────────────────────────────────────────────
banner "BEAT 5: Verify - independent chain check ($(ts))"
echo -e "${CYAN}  Running memtrace verify against the live anchor...${RESET}"
echo ""

cd "$REPO_ROOT"
if timeout 120 "$NODE" "$CLI_JS" verify; then
  VERIFY_EXIT=0
else
  VERIFY_EXIT=$?
fi

echo ""
if [ "$VERIFY_EXIT" -eq 0 ]; then
  echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════${RESET}"
  echo -e "${BOLD}${GREEN}  HANDOFF DEMO PASSED${RESET}"
  echo -e "${BOLD}${GREEN}══════════════════════════════════════════════════════${RESET}"
  echo ""
  echo -e "  Agent A ran, was killed at seq ~${A_FINAL_SEQ}."
  echo -e "  Agent B cold-started on a CLEAN machine, resumed in ${RESUME_ELAPSED}s,"
  echo -e "  continued the work loop, and the hash chain verifies clean."
  echo -e "  Memory lived on Walrus+Sui, not on the machine that died."
  echo ""
  echo -e "  Aggregator URL (latest blob):"
  BLOB_ID=$("$NODE" "$CLI_JS" --json resume 2>/dev/null | "$NODE" -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log(JSON.parse(d).blobId)}catch(e){console.log('(unavailable)')}})" 2>/dev/null || echo "(unavailable)")
  echo -e "  https://aggregator.walrus-testnet.walrus.space/v1/blobs/${BLOB_ID}"
  echo ""
else
  echo -e "${BOLD}${RED}  HANDOFF DEMO FAILED (verify exit $VERIFY_EXIT)${RESET}"
  exit 1
fi

# Cleanup temp dirs (trap handles it)
