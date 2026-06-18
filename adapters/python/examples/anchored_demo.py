#!/usr/bin/env python3
"""
Fully Sui-ANCHORED Python/LangGraph trace (real Walrus + real Sui testnet tx).

Closes the gap a critic flagged: the Python adapter previously published to Walrus
but did not commit the root on Sui, so the Python path was not actually "Sui-anchored"
like the TypeScript SDK. Now it is:

  1. A LangGraph-style agent records hash-chained entries.
  2. Publish the segment to real Walrus -> blobId + rootHash.
  3. Commit the root on Sui via the deployed trace::checkpoint (real signed tx).
  4. Read the TraceAnchor back from Sui and assert its root_hash == the Python rootHash.

This makes a Python agent's memory verifiable AND anchored on Sui with the same
contract the TS SDK uses, which is the wedge over LangGraph-only competitors.

Prereqs (same as the TS path): the `sui` CLI with a configured signer, and a
TraceAnchor + matching TraceCap owned by that signer. Pass them below or via argv.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from memtrace import WalrusConfig, AnchorConfig, anchor_checkpoint, read_anchor  # noqa: E402
from memtrace.langgraph import MemTraceCallbackHandler  # noqa: E402

WALRUS = WalrusConfig()

# Deployed memtrace package + a FRESH anchor/cap created for this Python demo (the live
# feeder anchor is deliberately untouched). Override via argv: pkg anchor cap.
PKG = "0x8299d1d2860de44e3cf94397da2972ad511a9018e1a1efdcee5dc41e4e8f773b"
ANCHOR = "0x801cdf1ce2f116b0c2fb2c31308995d944e0aa1fc1b0b0b1860d375f1367c2a8"
CAP = "0x11d3fd30e32e9438981b0cc5e0c113aaf45ab84736be386cf22087f238320404"


def main() -> int:
    pkg = sys.argv[1] if len(sys.argv) > 1 else PKG
    anchor_id = sys.argv[2] if len(sys.argv) > 2 else ANCHOR
    cap_id = sys.argv[3] if len(sys.argv) > 3 else CAP

    print("MemTrace Python adapter: real Walrus + real Sui anchor")
    h = MemTraceCallbackHandler("py-anchored-demo", walrus=WALRUS)

    # LangGraph-style run (same callbacks LangChain invokes).
    h.on_chain_start({"name": "router"}, {"goal": "rebalance SUI/USDC"})
    h.on_llm_start({"name": "planner"}, ["Should we rebalance given the funding rate?"])
    h.on_llm_end(type("R", (), {"generations": [[type("G", (), {"text": "Yes, shift 10% to USDC"})()]]})())
    h.on_tool_start({"name": "deepbook_quote"}, "SUI/USDC")
    h.on_tool_end('{"mid": 3.41}')
    h.on_chain_end({"result": "rebalanced"})

    start_seq = h.session.buffer()[0]["seq"]
    cp = h.checkpoint()
    assert cp, "checkpoint returned None"
    end_seq = h.session.buffer()[-1]["seq"] if h.session.buffer() else start_seq
    # buffer was reset only if checkpoint_every fired; recompute from the published blob
    to_seq = end_seq + 1  # entry_count = count of entries committed
    print("  Walrus blob:", cp["blobId"])
    print("  root hash:  ", cp["rootHash"])

    cfg = AnchorConfig(package_id=pkg, anchor_id=anchor_id, cap_id=cap_id)
    res = anchor_checkpoint(cfg, cp["blobId"], from_seq=start_seq, to_seq=to_seq, root_hash_hex=cp["rootHash"])
    print("  Sui checkpoint tx:", res["digest"])

    # Read the anchor back from Sui and confirm the on-chain root matches.
    state = read_anchor(anchor_id, "testnet")
    print("  on-chain root_hash:", state.root_hash)
    print("  on-chain blob_id:  ", state.latest_blob_id)
    match = state.root_hash == cp["rootHash"] and state.latest_blob_id == cp["blobId"]
    print("\nSUI-ANCHORED PYTHON TRACE:", "PASS" if match else "FAIL")
    print("BLOB_ID=" + cp["blobId"])
    print("ROOT_HASH=" + cp["rootHash"])
    print("ANCHOR_TX=" + str(res["digest"]))
    if not match:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
