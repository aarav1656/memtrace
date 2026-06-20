"""
anchor.py: read a MemTrace on-chain anchor object from Sui RPC (stdlib-only).

Mirrors sdk/src/anchor.ts readAnchor: sui_getObject with showContent, decode the
vector<u8> root_hash to hex, return entry_count / root_hash / latest_blob_id /
session_count. Read-only — no signer needed — so a Python agent can confirm its
locally rebuilt chain root matches what Sui committed (verify_chain_with_root).
"""

from __future__ import annotations

import base64
import hashlib
import json
import subprocess
import urllib.request
from dataclasses import dataclass
from typing import List, Optional

from . import bcs
from .suikey import (
    ed25519_public_key,
    ed25519_sign,
    parse_sui_private_key,
    sui_address_from_pubkey,
    sui_serialized_signature,
)

FULLNODE = {
    "mainnet": "https://fullnode.mainnet.sui.io:443",
    "testnet": "https://fullnode.testnet.sui.io:443",
    "devnet": "https://fullnode.devnet.sui.io:443",
}


def _rpc(network: str, method: str, params: list) -> dict:
    url = FULLNODE.get(network, FULLNODE["testnet"])
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST", headers={"content-type": "application/json"}
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        j = json.loads(resp.read().decode("utf-8"))
    if "error" in j:
        raise RuntimeError(f"[anchor] RPC {method} error: {j['error']}")
    return j.get("result", {})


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


# ---------------------------------------------------------------------------
# Pure-stdlib checkpoint submission: build + sign + submit the PTB ourselves.
# No `sui` CLI dependency, so `pip install memtrace-sui && python demo.py` produces
# a real on-chain commitment with nothing installed but Python. Mirrors the TS SDK's
# submitCheckpoint (sdk/src/anchor.ts) MoveCall: trace::checkpoint(anchor, cap, blob,
# from_seq, to_seq, root_hash, clock).
# ---------------------------------------------------------------------------


def _shared_initial_version(network: str, object_id: str) -> int:
    """Read a shared object's initial_shared_version (required for the SharedObject CallArg)."""
    res = _rpc(network, "sui_getObject", [object_id, {"showOwner": True}])
    owner = res.get("data", {}).get("owner", {})
    shared = owner.get("Shared") if isinstance(owner, dict) else None
    if not shared or "initial_shared_version" not in shared:
        raise RuntimeError(f"[anchor] object {object_id} is not shared (owner={owner})")
    return int(shared["initial_shared_version"])


def _owned_ref(network: str, object_id: str) -> bcs.ObjectRef:
    res = _rpc(network, "sui_getObject", [object_id, {"showOwner": True}])
    data = res.get("data", {})
    if not data:
        raise RuntimeError(f"[anchor] owned object {object_id} not found")
    return bcs.ObjectRef(object_id=object_id, version=int(data["version"]), digest=data["digest"])


def _pick_gas_coin(network: str, owner: str, exclude: List[str]) -> bcs.ObjectRef:
    res = _rpc(network, "suix_getCoins", [owner, "0x2::sui::SUI", None, 50])
    excl = {e.lower() for e in exclude}
    best = None
    for c in res.get("data", []):
        cid = str(c["coinObjectId"]).lower()
        if cid in excl:
            continue
        bal = int(c["balance"])
        if best is None or bal > best[0]:
            best = (bal, c)
    if best is None:
        raise RuntimeError(f"[anchor] no SUI gas coin found for {owner}")
    c = best[1]
    return bcs.ObjectRef(
        object_id=c["coinObjectId"], version=int(c["version"]), digest=c["digest"]
    )


def submit_checkpoint(
    package_id: str,
    anchor_id: str,
    cap_id: str,
    blob_id: str,
    from_seq: int,
    to_seq: int,
    root_hash_hex: str,
    private_key: str,
    network: str = "testnet",
    gas_budget: int = 100_000_000,
    clock_id: str = "0x6",
) -> dict:
    """Build, sign (pure-stdlib Ed25519), and submit a trace::checkpoint PTB.

    Reads object versions / gas / reference price live from the fullnode, BCS-encodes
    TransactionData::V1, signs blake2b-256 of the intent message, and POSTs
    sui_executeTransactionBlock. Returns {digest, anchorId, toSeq}. Raises on a
    non-success effect status. `private_key` is the SUI_PRIVATE_KEY value; it is
    never logged here.
    """
    if len(root_hash_hex) != 64:
        raise ValueError(f"root_hash must be 32-byte (64 hex chars), got {len(root_hash_hex)}")

    seed, flag = parse_sui_private_key(private_key)
    if flag != 0x00:
        raise ValueError("[anchor] only Ed25519 keys (flag 0x00) are supported for signing")
    pub = ed25519_public_key(seed)
    sender = sui_address_from_pubkey(pub, flag)

    # Object args + gas, read live.
    anchor_init_ver = _shared_initial_version(network, anchor_id)
    clock_init_ver = _shared_initial_version(network, clock_id)  # 0x6 is shared (init ver 1)
    cap_ref = _owned_ref(network, cap_id)
    gas_coin = _pick_gas_coin(network, sender, exclude=[cap_id])
    gas_price = int(_rpc(network, "suix_getReferenceGasPrice", []))

    root_bytes = bytes.fromhex(root_hash_hex)

    # CallArg inputs, in the order trace::checkpoint expects.
    inputs = [
        bcs.call_arg_shared(anchor_id, anchor_init_ver, mutable=True),
        bcs.call_arg_owned(cap_ref),
        bcs.call_arg_pure(bcs.bcs_string(blob_id)),
        bcs.call_arg_pure(bcs.u64(from_seq)),
        bcs.call_arg_pure(bcs.u64(to_seq)),
        bcs.call_arg_pure(bcs.bcs_vector_u8(root_bytes)),
        bcs.call_arg_shared(clock_id, clock_init_ver, mutable=False),
    ]
    move_call = bcs.MoveCall(
        package=package_id,
        module="trace",
        function="checkpoint",
        type_args=[],
        arg_indices=list(range(len(inputs))),
    )

    tx_data = bcs.build_programmable_tx_data(
        sender=sender,
        inputs=inputs,
        move_call=move_call,
        gas_payment=[gas_coin],
        gas_owner=sender,
        gas_price=gas_price,
        gas_budget=gas_budget,
    )

    intent = bcs.intent_message(tx_data)
    digest_to_sign = hashlib.blake2b(intent, digest_size=32).digest()
    sig = ed25519_sign(seed, digest_to_sign)
    serialized_sig = sui_serialized_signature(seed, pub, sig)

    tx_b64 = base64.b64encode(tx_data).decode("ascii")
    sig_b64 = base64.b64encode(serialized_sig).decode("ascii")

    res = _rpc(
        network,
        "sui_executeTransactionBlock",
        [tx_b64, [sig_b64], {"showEffects": True, "showEvents": True}, "WaitForLocalExecution"],
    )
    status = res.get("effects", {}).get("status", {}).get("status")
    digest = res.get("digest")
    if status != "success":
        raise RuntimeError(f"[anchor] checkpoint tx status={status}: {res.get('effects', {}).get('status')}")
    print(f"[anchor] checkpoint tx digest={digest} blob={blob_id} to_seq={to_seq}")
    return {"digest": digest, "anchorId": anchor_id, "toSeq": to_seq}
