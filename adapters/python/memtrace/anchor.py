"""
anchor.py: read a MemTrace on-chain anchor object from Sui RPC (stdlib-only).

Mirrors sdk/src/anchor.ts readAnchor: sui_getObject with showContent, decode the
vector<u8> root_hash to hex, return entry_count / root_hash / latest_blob_id /
session_count. Read-only — no signer needed — so a Python agent can confirm its
locally rebuilt chain root matches what Sui committed (verify_chain_with_root).
"""

from __future__ import annotations

import json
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
