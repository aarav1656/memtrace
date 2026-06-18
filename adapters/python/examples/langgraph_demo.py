#!/usr/bin/env python3
"""
End-to-end cross-language demo (real Walrus testnet):

  1. A Python agent runs through LangGraph-style lifecycle events.
  2. MemTraceCallbackHandler records each as a hash-chained entry.
  3. checkpoint() publishes the trace to REAL Walrus → blobId + rootHash.
  4. We fetch the blob back and verify the chain in Python.
  5. examples/verify-from-ts.mts fetches the SAME blobId and verifies it with
     the TypeScript SDK — proving the Python-written trace is readable and valid
     in the JS ecosystem (and vice-versa).

With langchain installed you would instead pass the handler to a real graph:
    handler = MemTraceCallbackHandler("s-1")
    graph.invoke(state, config={"callbacks": [handler]})
The methods invoked below are exactly the ones LangGraph/LangChain call.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from memtrace import WalrusConfig, walrus_fetch_text, verify_chain  # noqa: E402
from memtrace.chain import TraceEntry  # noqa: E402
from memtrace.langgraph import MemTraceCallbackHandler  # noqa: E402

WALRUS = WalrusConfig()  # walrus-testnet defaults


def main() -> int:
    print("MemTrace Python ↔ TypeScript cross-language demo · Walrus testnet")
    h = MemTraceCallbackHandler("py-langgraph-demo")
    print("  langchain_core installed:", h.langchain_available)

    # A realistic trading-agent graph run (same event shapes LangGraph emits).
    h.on_chain_start({"name": "router"}, {"goal": "evaluate BTC entry"})
    h.on_llm_start({"name": "planner"}, ["Should we open a BTC long given the spread?"])
    h.on_llm_end(type("R", (), {"generations": [[type("G", (), {"text": "Yes, spread tightening; size 0.1"})()]]})())
    h.on_tool_start({"name": "pyth_price"}, "BTC/USD")
    h.on_tool_end("67342.5")
    h.on_agent_action(type("A", (), {"tool": "place_order", "tool_input": {"side": "bid", "qty": 0.1}})())
    h.on_tool_start({"name": "deepbook_order"}, '{"side":"bid","qty":0.1}')
    h.on_tool_end('{"order_id":"ord-001","status":"open"}')
    h.on_chain_end({"result": "order placed"})

    entries = h.session.buffer()
    print(f"  recorded {len(entries)} hash-chained entries")
    local = verify_chain(entries)
    assert local.get("ok"), f"local chain invalid: {local}"
    print("  local chain verify: PASS")

    cp = h.checkpoint()
    assert cp, "checkpoint returned None"
    print("  Walrus blob:", cp["blobId"])
    print("  root hash:  ", cp["rootHash"])

    # Round-trip: fetch the blob back from Walrus and re-verify.
    text = walrus_fetch_text(WALRUS, cp["blobId"])
    import json

    fetched: list[TraceEntry] = [json.loads(l) for l in text.splitlines() if l.strip()]
    rt = verify_chain(fetched)
    assert rt.get("ok"), f"round-trip chain invalid: {rt}"
    assert fetched[-1]["hash"] == cp["rootHash"], "root hash drift after round-trip"
    print("  Walrus round-trip verify: PASS")

    print("\nBLOB_ID=" + cp["blobId"])
    print("ROOT_HASH=" + cp["rootHash"])
    print("\nPython side PASSED. Now verify the SAME blob with the TS SDK:")
    print(f"  node --import tsx/esm examples/verify-from-ts.mts {cp['blobId']} {cp['rootHash']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
