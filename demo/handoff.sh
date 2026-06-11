#!/usr/bin/env bash
# demo/handoff.sh - Agent handoff demo (multi-agent coordination, PRD section 2.4).
#
# Proves memory portability: an agent's full decision history and resume state
# are reconstructed in a CLEAN directory using only public data (anchor ID +
# package ID). Nothing is read from the original agent's working directory,
# simulating a brand-new machine picking up where a dead agent left off.
#
# Usage: bash demo/handoff.sh

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${NODE:-$(command -v node || echo /Users/kamal/.nvm/versions/node/v23.10.0/bin/node)}"
CLI="$REPO_ROOT/cli/dist/index.js"

GREEN='\033[0;32m'; CYAN='\033[0;36m'; BOLD='\033[1m'; RED='\033[0;31m'; RESET='\033[0m'

# Public coordinates only: what a second machine would be given.
ANCHOR_ID=$("$NODE" -e "console.log(JSON.parse(require('fs').readFileSync('$REPO_ROOT/deployment.json')).anchorId)")
PACKAGE_ID=$("$NODE" -e "console.log(JSON.parse(require('fs').readFileSync('$REPO_ROOT/deployment.json')).packageId)")

echo ""
echo -e "${BOLD}${CYAN}=== MemTrace: Agent Handoff Demo ===${RESET}"
echo ""
echo -e "Machine A's agent is dead. Machine B knows only two public IDs:"
echo -e "  anchor:  $ANCHOR_ID"
echo -e "  package: $PACKAGE_ID"
echo ""

WORKDIR=$(mktemp -d /tmp/memtrace-handoff-XXXXXX)
cd "$WORKDIR"
echo -e "${BOLD}Step 1: Clean directory on 'machine B': $WORKDIR${RESET}"
echo -e "  (no .env, no config file, no state from machine A)"
echo ""

echo -e "${BOLD}Step 2: Resume the trace from public data...${RESET}"
RESUME_JSON=$(env -u TRACE_ANCHOR_ID -u TRACE_CAP_ID -u MEMTRACE_PACKAGE_ID \
  "$NODE" "$CLI" --json --anchor "$ANCHOR_ID" --package "$PACKAGE_ID" resume)
ENTRIES=$(echo "$RESUME_JSON" | "$NODE" -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).entryCount))")
SESSIONS=$(echo "$RESUME_JSON" | "$NODE" -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).sessionCount))")
STATE=$(echo "$RESUME_JSON" | "$NODE" -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.stringify(JSON.parse(d).state)))")
echo -e "  entries: ${BOLD}$ENTRIES${RESET}  sessions: ${BOLD}$SESSIONS${RESET}"
echo -e "  restored agent state: $STATE"
echo ""

echo -e "${BOLD}Step 3: Independently verify the chain machine A claims...${RESET}"
if env -u TRACE_ANCHOR_ID -u TRACE_CAP_ID -u MEMTRACE_PACKAGE_ID \
  "$NODE" "$CLI" --anchor "$ANCHOR_ID" --package "$PACKAGE_ID" verify; then
  echo ""
  echo -e "${GREEN}${BOLD}=== HANDOFF DEMO PASSED ===${RESET}"
  echo -e "  Machine B reconstructed the dead agent's memory, verified nobody"
  echo -e "  tampered with it, and holds the state needed to continue the work."
  echo -e "  The memory lives on Walrus and Sui, not on the machine that died."
  cd / && rm -rf "$WORKDIR"
  exit 0
else
  echo -e "${RED}${BOLD}=== HANDOFF DEMO FAILED ===${RESET}"
  cd / && rm -rf "$WORKDIR"
  exit 1
fi
