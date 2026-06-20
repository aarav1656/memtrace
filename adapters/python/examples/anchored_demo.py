#!/usr/bin/env python3
"""
Fully Sui-ANCHORED Python/LangGraph trace (real Walrus + real Sui testnet tx),
with ZERO third-party dependencies and NO `sui` CLI required.

Closes the gap a critic flagged: the Python adapter published to Walrus but did not
commit the root on Sui, so the Python path gave tamper-evident hashes WITHOUT the
on-chain "operator can't rewrite history" guarantee that the TS SDK has. Now it does,
and it does so from pure Python:

  1. A LangGraph-style agent records hash-chained entries.
  2. Publish the segment to real Walrus -> blobId + rootHash.
  3. Commit the root on Sui via the deployed trace::checkpoint, signing the PTB with
     a pure-stdlib Ed25519 signer (memtrace.suikey, RFC 8032) and submitting it over
     sui_executeTransactionBlock. No `sui` CLI, no @mysten/sui, no native crypto dep.
  4. Read the TraceAnchor back from Sui and assert its root_hash == the Python rootHash.

This is the distribution wedge: `pip install memtrace-sui && python anchored_demo.py`
produces a real on-chain commitment with nothing installed but Python, matching a
TuskPoint-style distribution AND beating it on integrity (Sui-anchored, not Walrus-only).

The signer reads SUI_PRIVATE_KEY from the environment (the bech32 `suiprivkey1...`
form that `sui keytool export` emits, or base64/hex). It is never printed. If
SUI_PRIVATE_KEY is absent the demo honest-skips the on-chain anchor and still
publishes the verifiable Walrus blob.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from memtrace import WalrusConfig, read_anchor  # noqa: E402
from memtrace.langgraph import MemTraceCallbackHandler  # noqa: E402

WALRUS = WalrusConfig()

# Deployed memtrace v3 package + a FRESH anchor/cap created for this Python demo.
# The live feeder anchors are deliberately untouched. Override via argv: pkg anchor cap.
# Note: the Move monotonic/anti-substitution guard rejects re-committing the same
# range twice, so a clean repeat run wants a fresh anchor:
#   sui client call --package <PKG> --module trace --function create --args "py-anchored-demo" 0x6
# then pass the new anchor/cap as argv. Each run records a new on-chain checkpoint.
PKG = "0xf181d06a3e440db35a96c77269859f0ca3031c688a168da67c91ac45ef154ba7"
ANCHOR = "0x2990e8a37ffa8e77f33b30889b8f40e86f269fb09fc9fce2678ceea71ab17002"
CAP = "0x2b2f4106fd0f1317300e9f960965dc8bd42391d6d77407f8619f82eb0a8fef3e"


def main() -> int:
    pkg = sys.argv[1] if len(sys.argv) > 1 else PKG
    anchor_id = sys.argv[2] if len(sys.argv) > 2 else ANCHOR
    cap_id = sys.argv[3] if len(sys.argv) > 3 else CAP

    print("MemTrace Python adapter: real Walrus + pure-stdlib Sui anchor (no sui CLI)")
    # Wire the anchor config into the session: checkpoint() will publish to Walrus AND
    # submit the on-chain checkpoint when SUI_PRIVATE_KEY is set.
    h = MemTraceCallbackHandler(
        "py-anchored-demo",
        walrus=WALRUS,
        package_id=pkg,
        anchor_id=anchor_id,
        cap_id=cap_id,
        network="testnet",
    )

    # LangGraph-style run (same callbacks LangChain invokes).
    h.on_chain_start({"name": "router"}, {"goal": "rebalance SUI/USDC"})
    h.on_llm_start({"name": "planner"}, ["Should we rebalance given the funding rate?"])
    h.on_llm_end(type("R", (), {"generations": [[type("G", (), {"text": "Yes, shift 10% to USDC"})()]]})())
    h.on_tool_start({"name": "deepbook_quote"}, "SUI/USDC")
    h.on_tool_end('{"mid": 3.41}')
    h.on_chain_end({"result": "rebalanced"})

    cp = h.checkpoint()
    assert cp, "checkpoint returned None"
    print("  Walrus blob:", cp["blobId"])
    print("  root hash:  ", cp["rootHash"])

    anchor_tx = cp.get("anchorTx")
    if not anchor_tx:
        print("\nSUI_PRIVATE_KEY not set: published a verifiable Walrus blob, honest-skipped the on-chain anchor.")
        print("Set SUI_PRIVATE_KEY (suiprivkey1... from `sui keytool export`) to commit the root on Sui.")
        print("BLOB_ID=" + cp["blobId"])
        print("ROOT_HASH=" + cp["rootHash"])
        return 0

    print("  Sui checkpoint tx:", anchor_tx)

    # Read the anchor back from Sui and confirm the on-chain root matches.
    state = read_anchor(anchor_id, "testnet")
    print("  on-chain root_hash:", state.root_hash)
    print("  on-chain blob_id:  ", state.latest_blob_id)
    match = state.root_hash == cp["rootHash"] and state.latest_blob_id == cp["blobId"]
    print("\nSUI-ANCHORED PYTHON TRACE:", "PASS" if match else "FAIL")
    print("BLOB_ID=" + cp["blobId"])
    print("ROOT_HASH=" + cp["rootHash"])
    print("ANCHOR_TX=" + str(anchor_tx))
    if not match:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
