"""
anchor.py: read a MemTrace on-chain anchor object from Sui RPC (stdlib-only).

Mirrors sdk/src/anchor.ts readAnchor: sui_getObject with showContent, decode the
vector<u8> root_hash to hex, return entry_count / root_hash / latest_blob_id /
session_count. Read-only — no signer needed — so a Python agent can confirm its
locally rebuilt chain root matches what Sui committed (verify_chain_with_root).
"""

from __future__ import annotations

import json
import subprocess
import urllib.request
from dataclasses import dataclass
from typing import Optional

FULLNODE = {
    "mainnet": "https://fullnode.mainnet.sui.io:443",
    "testnet": "https://fullnode.testnet.sui.io:443",
    "devnet": "https://fullnode.devnet.sui.io:443",
}


@dataclass
class AnchorState:
    anchor_id: str
    agent_id: str
    entry_count: int
    root_hash: str  # hex
    latest_blob_id: str
    session_count: int
    created_ms: int


def _bytes_to_hex(arr) -> str:
    if isinstance(arr, list):
        return "".join(format(int(b) & 0xFF, "02x") for b in arr)
    return ""


def read_anchor(anchor_id: str, network: str = "testnet") -> AnchorState:
    url = FULLNODE.get(network, FULLNODE["testnet"])
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "sui_getObject",
            "params": [anchor_id, {"showContent": True}],
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST", headers={"content-type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        j = json.loads(resp.read().decode("utf-8"))
    fields = (
        j.get("result", {}).get("data", {}).get("content", {}).get("fields")
    )
    if not fields:
        raise RuntimeError(f"anchor {anchor_id} not found or has no content")
    return AnchorState(
        anchor_id=anchor_id,
        agent_id=str(fields.get("agent_id", "")),
        entry_count=int(fields.get("entry_count", 0)),
        root_hash=_bytes_to_hex(fields.get("root_hash")),
        latest_blob_id=str(fields.get("latest_blob_id", "")),
        session_count=int(fields.get("session_count", 0)),
        created_ms=int(fields.get("created_ms", 0)),
    )


@dataclass
class AnchorConfig:
    """Where + how to commit a checkpoint on Sui. Mirrors the TS SDK's anchor config.
    Requires the `sui` CLI with a configured signer (same prerequisite the TS path has:
    a keystore). package_id is the deployed memtrace package; anchor_id/cap_id are a
    TraceAnchor (shared) + the matching TraceCap owned by the signer."""

    package_id: str
    anchor_id: str
    cap_id: str
    sui_bin: str = "sui"
    clock_id: str = "0x6"
    gas_budget: int = 100_000_000


def anchor_checkpoint(
    cfg: AnchorConfig,
    blob_id: str,
    from_seq: int,
    to_seq: int,
    root_hash_hex: str,
) -> dict:
    """Commit a checkpoint on Sui via the real deployed trace::checkpoint entry function.

    root_hash_hex is the 64-char blake2b-256 hex of the segment's tail entry (the same
    value the TS SDK anchors). Move asserts it is exactly 32 bytes. Returns the tx digest.
    No mock: this submits a real signed transaction through the sui CLI.
    """
    if len(root_hash_hex) != 64:
        raise ValueError(f"root_hash must be 32-byte (64 hex chars), got {len(root_hash_hex)}")
    cmd = [
        cfg.sui_bin, "client", "call",
        "--package", cfg.package_id,
        "--module", "trace",
        "--function", "checkpoint",
        "--args",
        cfg.anchor_id, cfg.cap_id, blob_id,
        str(from_seq), str(to_seq),
        "0x" + root_hash_hex,  # vector<u8> accepts a 0x-prefixed byte string
        cfg.clock_id,
        "--gas-budget", str(cfg.gas_budget),
        "--json",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise RuntimeError(f"[anchor] checkpoint tx failed: {proc.stderr.strip()[-400:]}")
    out = json.loads(proc.stdout)
    status = out.get("effects", {}).get("status", {}).get("status")
    if status != "success":
        raise RuntimeError(f"[anchor] checkpoint tx status={status}: {out.get('effects',{}).get('status')}")
    return {"digest": out.get("digest"), "anchorId": cfg.anchor_id, "toSeq": to_seq}
