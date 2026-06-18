"""
Parity test: the Python chain must reproduce, byte-for-byte, the hashes in the
TS-generated golden fixture (sdk/fixtures/chain-golden.jsonl). If this passes, a
Python/LangGraph agent and a TypeScript agent produce the SAME verifiable chain
and the SAME on-chain anchor root — true cross-language parity, which is the
whole point of the adapter.

Run: python3 -m pytest adapters/python/tests/test_parity.py  (or run as a script)
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from memtrace.chain import (  # noqa: E402
    GENESIS_PREV,
    build_entry,
    compute_entry_hash,
    verify_chain,
)

FIXTURE = os.path.join(
    os.path.dirname(__file__), "..", "..", "..", "sdk", "fixtures", "chain-golden.jsonl"
)


def _load_golden():
    with open(FIXTURE, "r", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def test_hash_parity_per_entry():
    """Every golden entry's hash must recompute identically in Python."""
    golden = _load_golden()
    assert len(golden) == 20, f"expected 20 golden entries, got {len(golden)}"
    for e in golden:
        recomputed = compute_entry_hash(
            e["seq"], e["ts"], e["session"], e["kind"], e["body"], e["prev"]
        )
        assert recomputed == e["hash"], (
            f"seq {e['seq']}: TS={e['hash']} PY={recomputed}"
        )


def test_rebuild_chain_from_scratch():
    """Rebuilding the chain from bodies alone must yield the TS hashes + links."""
    golden = _load_golden()
    last = GENESIS_PREV
    for e in golden:
        built = build_entry(
            e["seq"], e["ts"], e["session"], e["kind"], e["body"], last
        )
        assert built["hash"] == e["hash"], f"seq {e['seq']} hash drift"
        assert built["prev"] == e["prev"], f"seq {e['seq']} prev drift"
        last = built["hash"]


def test_verify_chain_accepts_golden():
    golden = _load_golden()
    res = verify_chain(golden)
    assert res.get("ok"), res


def test_verify_chain_rejects_tamper():
    golden = _load_golden()
    golden[5]["body"]["confidence"] = 0.99  # tamper one entry
    res = verify_chain(golden)
    assert not res.get("ok")
    assert res.get("bad_seq") == 5


if __name__ == "__main__":
    test_hash_parity_per_entry()
    test_rebuild_chain_from_scratch()
    test_verify_chain_accepts_golden()
    test_verify_chain_rejects_tamper()
    print("ALL PARITY TESTS PASSED — Python chain is byte-identical to TS SDK")
