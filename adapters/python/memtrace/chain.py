"""
chain.py: canonical hash-chain for MemTrace entries — Python port.

Byte-for-byte compatible with the TypeScript SDK (sdk/src/chain.ts). The frozen
spec (PRD 4.1):
  - Canonical JSON: object keys sorted, no whitespace, UTF-8
  - Hash: blake2b-256 (hashlib.blake2b digest_size=32)
  - Genesis prev: 32 zero bytes as 64-char hex
  - Entry hash: blake2b-256 over canonical JSON of the entry WITHOUT `hash`
  - prev: hex of previous entry's hash

Parity is enforced by tests/test_parity.py against sdk/fixtures/chain-golden.jsonl.
Do NOT change these constants without regenerating that fixture on the TS side.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Dict, List, Optional, TypedDict

GENESIS_PREV = "0" * 64

# Entry kinds mirror the TS EntryKind union.
ENTRY_KINDS = (
    "decision",
    "observation",
    "action",
    "error",
    "state",
    "handoff",
    "artifact",
)


def _js_dumps(value: Any) -> str:
    """JS JSON.stringify equivalent for a single value: compact separators,
    raw UTF-8 (ensure_ascii=False matches V8 which does not \\u-escape)."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def canonical_json(value: Any) -> str:
    """Canonical JSON: sorted keys at every object level, compact, UTF-8.

    Mirrors the TS implementation exactly: only dict (object) levels are
    key-sorted recursively. Lists and primitives go through JS-stringify as a
    whole (so nested objects inside arrays keep insertion order — same as TS,
    which calls JSON.stringify on the array). The frozen spec relies on this.
    """
    if value is None or not isinstance(value, (dict, list)):
        return _js_dumps(value)
    if isinstance(value, list):
        return _js_dumps(value)
    keys = sorted(value.keys())
    pairs = [f"{_js_dumps(k)}:{canonical_json(value[k])}" for k in keys]
    return "{" + ",".join(pairs) + "}"


def blake2b256_hex(data: str) -> str:
    """blake2b-256 over a UTF-8 string, lowercase hex."""
    return hashlib.blake2b(data.encode("utf-8"), digest_size=32).hexdigest()


class TraceEntry(TypedDict):
    seq: int
    ts: int
    session: str
    kind: str
    body: Dict[str, Any]
    prev: str
    hash: str


def compute_entry_hash(
    seq: int, ts: int, session: str, kind: str, body: Dict[str, Any], prev: str
) -> str:
    """Hash over canonical JSON of {seq, ts, session, kind, body, prev}."""
    for_hash = {
        "seq": seq,
        "ts": ts,
        "session": session,
        "kind": kind,
        "body": body,
        "prev": prev,
    }
    return blake2b256_hex(canonical_json(for_hash))


def build_entry(
    seq: int,
    ts: int,
    session: str,
    kind: str,
    body: Dict[str, Any],
    previous_hash: str,
) -> TraceEntry:
    """Build a complete TraceEntry, computing prev and hash."""
    prev = GENESIS_PREV if seq == 0 else previous_hash
    h = compute_entry_hash(seq, ts, session, kind, body, prev)
    return {
        "seq": seq,
        "ts": ts,
        "session": session,
        "kind": kind,
        "body": body,
        "prev": prev,
        "hash": h,
    }


class VerifyResult(TypedDict, total=False):
    ok: bool
    bad_seq: Optional[int]
    reason: Optional[str]


def verify_chain(entries: List[TraceEntry]) -> VerifyResult:
    """Verify seq monotonicity, prev links, and recomputed hashes."""
    for i, e in enumerate(entries):
        if i > 0:
            prev = entries[i - 1]
            if e["seq"] != prev["seq"] + 1:
                return {
                    "ok": False,
                    "bad_seq": e["seq"],
                    "reason": f"seq gap: expected {prev['seq'] + 1}, got {e['seq']}",
                }
            if e["prev"] != prev["hash"]:
                return {
                    "ok": False,
                    "bad_seq": e["seq"],
                    "reason": f"prev mismatch at seq {e['seq']}: expected {prev['hash']}, got {e['prev']}",
                }
        else:
            if e["seq"] == 0 and e["prev"] != GENESIS_PREV:
                return {
                    "ok": False,
                    "bad_seq": e["seq"],
                    "reason": f"genesis entry (seq=0) must have prev={GENESIS_PREV}, got {e['prev']}",
                }
        expected = compute_entry_hash(
            e["seq"], e["ts"], e["session"], e["kind"], e["body"], e["prev"]
        )
        if e["hash"] != expected:
            return {
                "ok": False,
                "bad_seq": e["seq"],
                "reason": f"hash mismatch at seq {e['seq']}: expected {expected}, got {e['hash']}",
            }
    return {"ok": True}


def verify_chain_with_root(
    entries: List[TraceEntry], expected_root_hash: str
) -> VerifyResult:
    """Verify a chain segment then confirm the tail hash matches an on-chain root."""
    res = verify_chain(entries)
    if not res.get("ok"):
        return res
    if not entries:
        return {"ok": False, "reason": "empty entry list"}
    actual_root = entries[-1]["hash"]
    if actual_root != expected_root_hash:
        return {
            "ok": False,
            "bad_seq": entries[-1]["seq"],
            "reason": f"root hash mismatch: on-chain={expected_root_hash}, computed={actual_root}",
        }
    return {"ok": True}
