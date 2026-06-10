#!/usr/bin/env bash
# demo/kill-resume.sh - On-camera kill-and-resume demo script.
#
# This script is the live demo artifact for MemTrace's core claim:
# "an agent can survive death with its memory intact, and that memory lives on Walrus."
#
# Usage: bash demo/kill-resume.sh
# Requirements: NODE set to node binary, .env in memtrace root, SDK built (sdk/dist/)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${NODE:-$(which node 2>/dev/null || echo "/Users/kamal/.nvm/versions/node/v20.18.0/bin/node")}"
SCRIPTS_DIR="$REPO_ROOT/scripts"
META_FILE="$SCRIPTS_DIR/.demo-kill-resume-meta.json"
SPILL_FILE="$SCRIPTS_DIR/.demo-spill.jsonl"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
RESET='\033[0m'

echo ""
echo -e "${BOLD}${CYAN}=== MemTrace: Kill-and-Resume Demo ===${RESET}"
echo ""
echo -e "${CYAN}This demo proves that an AI agent survives a hard kill (SIGKILL)${RESET}"
echo -e "${CYAN}with its memory intact, stored on Walrus, anchored on Sui.${RESET}"
echo ""

# Clean up from previous run
rm -f "$META_FILE" "$SPILL_FILE"

# Step 1: Start the agent, append entries, checkpoint
echo -e "${BOLD}Step 1: Starting agent (appending 100 decisions, then checkpointing to Walrus + Sui)...${RESET}"
echo ""

"$NODE" "$SCRIPTS_DIR/e2e-roundtrip-appender.js" "$META_FILE" &
AGENT_PID=$!
echo -e "${YELLOW}  Agent PID: $AGENT_PID${RESET}"

# Wait for checkpoint to complete (meta file written)
TIMEOUT=300
ELAPSED=0
echo -n "  Waiting for checkpoint..."
while [ ! -f "$META_FILE" ]; do
  if [ $ELAPSED -ge $TIMEOUT ]; then
    echo ""
    echo -e "${RED}  FAIL: Timed out waiting for checkpoint${RESET}"
    kill -9 $AGENT_PID 2>/dev/null || true
    exit 1
  fi
  sleep 1
  ELAPSED=$((ELAPSED + 1))
  echo -n "."
done
sleep 0.5  # let file flush
echo ""

# Read meta
BLOB_ID=$(python3 -c "import json,sys; d=json.load(open('$META_FILE')); print(d['blobId'])" 2>/dev/null || node -e "const d=require('fs').readFileSync('$META_FILE'); const m=JSON.parse(d); console.log(m.blobId)")
DIGEST=$(python3 -c "import json,sys; d=json.load(open('$META_FILE')); print(d['digest'])" 2>/dev/null || node -e "const d=require('fs').readFileSync('$META_FILE'); const m=JSON.parse(d); console.log(m.digest)")
ENTRY_COUNT=$(python3 -c "import json,sys; d=json.load(open('$META_FILE')); print(d['entryCount'])" 2>/dev/null || node -e "const d=require('fs').readFileSync('$META_FILE'); const m=JSON.parse(d); console.log(m.entryCount)")

echo ""
echo -e "${GREEN}  Checkpoint complete!${RESET}"
echo -e "  ${BOLD}Walrus blob ID:${RESET} $BLOB_ID"
echo -e "  ${BOLD}Sui tx digest:${RESET}  $DIGEST"
echo -e "  ${BOLD}Entry count:${RESET}    $ENTRY_COUNT"
echo ""

# Step 2: Hard kill the agent
echo -e "${BOLD}Step 2: SIGKILL the agent (simulating crash)...${RESET}"
echo ""
echo -e "${RED}  kill -9 $AGENT_PID${RESET}"
kill -9 $AGENT_PID 2>/dev/null || true
sleep 0.5
echo -e "${RED}  Agent is dead.${RESET}"
echo ""

# Step 3: Resume from checkpoint in a fresh process
echo -e "${BOLD}Step 3: Resuming agent from Walrus + Sui (fresh process, no shared state)...${RESET}"
echo ""

"$NODE" "$SCRIPTS_DIR/e2e-roundtrip-verifier.js" "$META_FILE"
VERIFY_EXIT=$?

echo ""
if [ $VERIFY_EXIT -eq 0 ]; then
  echo -e "${GREEN}${BOLD}=== DEMO PASSED ===${RESET}"
  echo ""
  echo -e "  The agent survived death. Its last ${ENTRY_COUNT} decisions are on Walrus"
  echo -e "  (blob: ${BLOB_ID}),"
  echo -e "  anchored on Sui (tx: ${DIGEST}),"
  echo -e "  and the hash chain is verified intact."
  echo ""
  echo -e "  ${CYAN}Aggregator URL:${RESET}"
  echo -e "  https://aggregator.walrus-testnet.walrus.space/v1/blobs/${BLOB_ID}"
else
  echo -e "${RED}${BOLD}=== DEMO FAILED ===${RESET}"
  exit 1
fi

# Clean up
rm -f "$META_FILE" "$SPILL_FILE"
