#!/usr/bin/env bash
# artifact-pipeline.sh: ArtifactChain demo
#
# Runs three real agent stages sequentially, verifying artifact lineage across
# Walrus blobs and Sui testnet anchors. Finishes with a tamper detection beat.
#
# Usage: bash demo/artifact-pipeline.sh
#
# Requirements: .env with MEMTRACE_PACKAGE_ID, SUI_KEYSTORE_PATH (or default),
# WALRUS_PUBLISHER, WALRUS_AGGREGATOR, WALRUS_EPOCHS set.
# Network: Sui testnet + Walrus testnet.
#
# Honest claim: proves blob identity across pipeline stages; does NOT prove
# data quality or decision correctness.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(ls -d ~/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
CLI_BIN="$REPO_ROOT/cli/dist/index.js"
DEMO_DIST="$REPO_ROOT/demo/dist/pipeline"

GREEN='\033[0;32m'
RED='\033[0;31m'
CYAN='\033[0;36m'
BOLD='\033[1m'
RESET='\033[0m'

log() { echo -e "${CYAN}${BOLD}[pipeline]${RESET} $*"; }
ok()  { echo -e "${GREEN}[ok]${RESET} $*"; }
err() { echo -e "${RED}[fail]${RESET} $*"; }

# ──────────────────────────────────────────────────────────────────────────────
# Load .env from repo root
# ──────────────────────────────────────────────────────────────────────────────
if [[ -f "$REPO_ROOT/.env" ]]; then
  set -o allexport
  # shellcheck disable=SC1090
  source "$REPO_ROOT/.env"
  set +o allexport
fi

PACKAGE_ID="${MEMTRACE_PACKAGE_ID:?MEMTRACE_PACKAGE_ID not set}"
WALRUS_PUBLISHER="${WALRUS_PUBLISHER:-https://publisher.walrus-testnet.walrus.space}"
WALRUS_AGGREGATOR="${WALRUS_AGGREGATOR:-https://aggregator.walrus-testnet.walrus.space}"

echo ""
echo -e "${BOLD}============================================================${RESET}"
echo -e "${BOLD}  MemTrace ArtifactChain: 3-stage verified pipeline demo    ${RESET}"
echo -e "${BOLD}============================================================${RESET}"
echo ""

# ──────────────────────────────────────────────────────────────────────────────
# Step 1: Create three fresh anchors C1/C2/C3
# ──────────────────────────────────────────────────────────────────────────────
log "Creating anchor C1 (collector)..."
C1_JSON=$("$NODE_BIN" "$CLI_BIN" --json init \
  --agent-id "artifact-collector-$(date +%s)" \
  --package-id "$PACKAGE_ID")
C1_ANCHOR=$(echo "$C1_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.anchorId);});")
C1_CAP=$(echo "$C1_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.capId);});")
ok "C1 anchor=${C1_ANCHOR}"
ok "C1 cap=${C1_CAP}"

log "Creating anchor C2 (analyzer)..."
C2_JSON=$("$NODE_BIN" "$CLI_BIN" --json init \
  --agent-id "artifact-analyzer-$(date +%s)" \
  --package-id "$PACKAGE_ID")
C2_ANCHOR=$(echo "$C2_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.anchorId);});")
C2_CAP=$(echo "$C2_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.capId);});")
ok "C2 anchor=${C2_ANCHOR}"
ok "C2 cap=${C2_CAP}"

log "Creating anchor C3 (reporter)..."
C3_JSON=$("$NODE_BIN" "$CLI_BIN" --json init \
  --agent-id "artifact-reporter-$(date +%s)" \
  --package-id "$PACKAGE_ID")
C3_ANCHOR=$(echo "$C3_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.anchorId);});")
C3_CAP=$(echo "$C3_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.capId);});")
ok "C3 anchor=${C3_ANCHOR}"
ok "C3 cap=${C3_CAP}"

echo ""
echo -e "${BOLD}Stage anchors:${RESET}"
echo "  C1 (collector): $C1_ANCHOR"
echo "  C2 (analyzer):  $C2_ANCHOR"
echo "  C3 (reporter):  $C3_ANCHOR"
echo ""

# ──────────────────────────────────────────────────────────────────────────────
# Step 2: Run pipeline stages
# ──────────────────────────────────────────────────────────────────────────────
log "Stage 1: collector fetching real SUI price data from CoinGecko..."
C1_OUT=$(C1_ANCHOR_ID="$C1_ANCHOR" C1_CAP_ID="$C1_CAP" \
  timeout 120 "$NODE_BIN" "$DEMO_DIST/collector.js" \
  | tail -1)
ok "collector output: $C1_OUT"

C1_BLOB=$(echo "$C1_OUT" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.blobId);});")
C1_HASH=$(echo "$C1_OUT" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.contentHash);});")
C1_SEQ=$(echo "$C1_OUT"  | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.seq);});")
echo ""
echo "  Dataset blob: $C1_BLOB"
echo "  Content hash: $C1_HASH"
echo ""

log "Stage 2: analyzer computing stats from collector output..."
C2_OUT=$(C2_ANCHOR_ID="$C2_ANCHOR" C2_CAP_ID="$C2_CAP" \
  timeout 120 "$NODE_BIN" "$DEMO_DIST/analyzer.js" \
  --from-json "$C1_OUT" \
  --c1-anchor "$C1_ANCHOR" \
  | tail -1)
ok "analyzer output: $C2_OUT"

C2_BLOB=$(echo "$C2_OUT" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.blobId);});")
C2_HASH=$(echo "$C2_OUT" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.contentHash);});")
C2_SEQ=$(echo "$C2_OUT"  | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.seq);});")
echo ""
echo "  Summary blob: $C2_BLOB"
echo "  Content hash: $C2_HASH"
echo ""

log "Stage 3: reporter generating markdown from analyzer output..."
C3_OUT=$(C3_ANCHOR_ID="$C3_ANCHOR" C3_CAP_ID="$C3_CAP" \
  timeout 120 "$NODE_BIN" "$DEMO_DIST/reporter.js" \
  --from-json "$C2_OUT" \
  --c2-anchor "$C2_ANCHOR" \
  | tail -1)
ok "reporter output: $C3_OUT"

C3_BLOB=$(echo "$C3_OUT" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.blobId);});")
C3_HASH=$(echo "$C3_OUT" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.contentHash);});")
echo ""
echo "  Report blob: $C3_BLOB"
echo "  Content hash: $C3_HASH"
echo ""

# ──────────────────────────────────────────────────────────────────────────────
# Step 3: Run lineage command from C3 (walks back to C1)
# ──────────────────────────────────────────────────────────────────────────────
echo ""
# Wait for Sui indexer to catch up after C3 reporter checkpoint (KNOWN-RPC-ISSUES.md #1)
log "Waiting 5s for Sui indexer lag after reporter checkpoint..."
sleep 5

log "Running: memtrace lineage --anchor C3 (expects verified 3-node DAG)"
echo ""

"$NODE_BIN" "$CLI_BIN" \
  --anchor "$C3_ANCHOR" \
  --package "$PACKAGE_ID" \
  lineage || {
  err "lineage command exited non-zero - see above for broken edges"
  # Don't exit here - continue to tamper beat
  true
}

echo ""

# ──────────────────────────────────────────────────────────────────────────────
# Step 4: Tamper beat - flip a byte in C1's blob, re-run lineage with mutated
# hash, show detection. We do this by patching a local copy of C2's input
# artifact body without going through the real pipeline (simulates an attacker
# that tries to substitute a different blob while keeping the same blobId).
#
# The lineage command fetches C2's trace from Walrus and resolves the
# producedByAnchor/producedBySeq reference back to C1's artifact entry.
# Mismatch = broken edge printed in red.
#
# We demonstrate this by creating a separate C2-tamper anchor whose input
# artifact has the same blobId as C1's output but a mutated contentHash
# (one hex char flipped), then running lineage from C2-tamper.
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo -e "${BOLD}============================================================${RESET}"
echo -e "${BOLD}  Tamper beat: detecting hash mismatch on a forged input    ${RESET}"
echo -e "${BOLD}============================================================${RESET}"
echo ""

log "Creating tampered anchor (C2-tamper)..."
CTAMPER_JSON=$("$NODE_BIN" "$CLI_BIN" --json init \
  --agent-id "artifact-tamper-demo-$(date +%s)" \
  --package-id "$PACKAGE_ID")
CTAMPER_ANCHOR=$(echo "$CTAMPER_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.anchorId);});")
CTAMPER_CAP=$(echo "$CTAMPER_JSON" | "$NODE_BIN" -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{const o=JSON.parse(d);console.log(o.capId);});")
ok "tamper anchor=${CTAMPER_ANCHOR}"

# Compute a tampered hash: flip first char of C1_HASH
if [[ "${C1_HASH:0:1}" == "a" ]]; then
  TAMPERED_HASH="b${C1_HASH:1}"
else
  TAMPERED_HASH="a${C1_HASH:1}"
fi
log "Original C1 hash:  $C1_HASH"
log "Tampered C1 hash:  $TAMPERED_HASH"

# Build a forged input artifact entry using the compiled tamper-demo script
TAMPER_OUT=$(
  CTAMPER_ANCHOR_ID="$CTAMPER_ANCHOR" \
  CTAMPER_CAP_ID="$CTAMPER_CAP" \
  C1_BLOB="$C1_BLOB" \
  TAMPERED_HASH="$TAMPERED_HASH" \
  C1_ANCHOR="$C1_ANCHOR" \
  C1_SEQ="$C1_SEQ" \
  timeout 60 "$NODE_BIN" "$DEMO_DIST/tamper-demo.js" \
  | tail -1
)

ok "tamper anchor checkpointed: $TAMPER_OUT"
echo ""

# Wait for the Sui indexer to catch up after checkpoint tx (KNOWN-RPC-ISSUES.md #1)
log "Waiting 5s for Sui indexer lag after tamper checkpoint..."
sleep 5

log "Running: memtrace lineage --anchor C2-tamper (expects BROKEN edge)"
echo ""

set +e
"$NODE_BIN" "$CLI_BIN" \
  --anchor "$CTAMPER_ANCHOR" \
  --package "$PACKAGE_ID" \
  lineage
LINEAGE_EXIT=$?
set -e

echo ""
if [[ "$LINEAGE_EXIT" -ne 0 ]]; then
  ok "lineage correctly detected broken edge and exited $LINEAGE_EXIT"
else
  err "lineage returned 0 but expected non-zero for tampered pipeline - check output above"
fi

echo ""
echo -e "${BOLD}============================================================${RESET}"
echo -e "${BOLD}  Pipeline summary                                          ${RESET}"
echo -e "${BOLD}============================================================${RESET}"
echo ""
echo "  C1 anchor (collector):  $C1_ANCHOR"
echo "  C2 anchor (analyzer):   $C2_ANCHOR"
echo "  C3 anchor (reporter):   $C3_ANCHOR"
echo "  C1 dataset blob:        $C1_BLOB"
echo "  C2 summary blob:        $C2_BLOB"
echo "  C3 report blob:         $C3_BLOB"
echo ""
echo "  Tamper anchor:          $CTAMPER_ANCHOR"
echo "  Tampered hash:          $TAMPERED_HASH"
echo ""
echo "  Walrus aggregator: $WALRUS_AGGREGATOR"
echo ""
ok "ArtifactChain demo complete."
echo ""

# Emit JSON summary for deployment.json update
cat <<SUMMARY
PIPELINE_ANCHORS_JSON={
  "c1Anchor":"$C1_ANCHOR","c1Cap":"$C1_CAP","c1Blob":"$C1_BLOB",
  "c2Anchor":"$C2_ANCHOR","c2Cap":"$C2_CAP","c2Blob":"$C2_BLOB",
  "c3Anchor":"$C3_ANCHOR","c3Cap":"$C3_CAP","c3Blob":"$C3_BLOB",
  "tamperAnchor":"$CTAMPER_ANCHOR",
  "tamperOrigHash":"$C1_HASH","tamperMutatedHash":"$TAMPERED_HASH"
}
SUMMARY
