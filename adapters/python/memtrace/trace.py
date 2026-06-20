"""
trace.py: append-only trace session that builds a hash-chain and checkpoints it
to Walrus as JSONL — the exact wire format the TS SDK's resume/parseJsonl reads
(sdk/src/trace.ts:221 `segment.map(JSON.stringify).join("\\n") + "\\n"`).

Because the per-entry hashes are byte-identical to the TS SDK (proven by
tests/test_parity.py), a blob published here can be fetched and verified by the
TypeScript SDK, and its root hash equals what the on-chain anchor would commit.
"""

from __future__ import annotations

import os
import time
from typing import Any, Dict, List, Optional

from .chain import GENESIS_PREV, build_entry, verify_chain, TraceEntry
from .walrus import WalrusConfig, walrus_publish


def _now_ms() -> int:
    return int(time.time() * 1000)


class TraceSession:
    """Local hash-chained buffer with a Walrus checkpoint.

    Mirrors the TS TraceSession surface used by agents: append(kind, body),
    checkpoint() -> {blobId, rootHash}, buffer(), verify().
    """

    def __init__(
        self,
        session: str,
        walrus: Optional[WalrusConfig] = None,
        initial_seq: int = 0,
        last_anchored_hash: str = GENESIS_PREV,
        package_id: Optional[str] = None,
        anchor_id: Optional[str] = None,
        cap_id: Optional[str] = None,
        network: str = "testnet",
    ) -> None:
        self.session = session
        self.walrus = walrus or WalrusConfig()
        self._seq = initial_seq
        self._last_hash = last_anchored_hash
        # On-chain anchor config. When all three IDs are set AND SUI_PRIVATE_KEY is
        # in the environment, checkpoint() also commits the root on Sui so a
        # Python/LangGraph agent gets the "operator can't rewrite history" guarantee,
        # not just tamper-evident hashes. Absent either, it honest-skips the anchor.
        self.package_id = package_id
        self.anchor_id = anchor_id
        self.cap_id = cap_id
        self.network = network
        self._buffer: List[TraceEntry] = []

    def append(self, kind: str, body: Dict[str, Any], ts: Optional[int] = None) -> TraceEntry:
        """Append a hash-chained entry. Sync, never blocks the agent."""
        entry = build_entry(
            self._seq, ts if ts is not None else _now_ms(), self.session, kind, body, self._last_hash
        )
        self._buffer.append(entry)
        self._last_hash = entry["hash"]
        self._seq += 1
        return entry

    def buffer(self) -> List[TraceEntry]:
        return list(self._buffer)

    def verify(self):
        return verify_chain(self._buffer)

    def to_jsonl(self) -> str:
        """Serialize the buffer to the TS-compatible JSONL wire format."""
        import json

        return "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in self._buffer)

    def checkpoint(self) -> Optional[Dict[str, str]]:
        """Publish the current buffer to Walrus, then (when configured) commit the
        root on Sui via the deployed trace::checkpoint. Returns {blobId, rootHash}
        plus anchorTx when the on-chain commit ran, or None if the buffer is empty.

        The Sui anchor is submitted only when package_id/anchor_id/cap_id are set on
        this session AND SUI_PRIVATE_KEY is present in the environment. Otherwise the
        anchor is honest-skipped (logged), and the trace is still Walrus-published and
        tamper-evident. rootHash is the tail entry's hash, the value the anchor commits."""
        if not self._buffer:
            return None
        from_seq = self._buffer[0]["seq"]
        to_seq = self._buffer[-1]["seq"] + 1
        blob_id = walrus_publish(self.walrus, self.to_jsonl())
        root_hash = self._buffer[-1]["hash"]
        print(
            f"[trace] published segment blob={blob_id} "
            f"seqs={self._buffer[0]['seq']}..{self._buffer[-1]['seq']}"
        )
        result: Dict[str, str] = {"blobId": blob_id, "rootHash": root_hash}

        anchor_configured = self.package_id and self.anchor_id and self.cap_id
        priv = os.environ.get("SUI_PRIVATE_KEY")
        if anchor_configured and priv:
            from .anchor import submit_checkpoint

            res = submit_checkpoint(
                package_id=self.package_id,
                anchor_id=self.anchor_id,
                cap_id=self.cap_id,
                blob_id=blob_id,
                from_seq=from_seq,
                to_seq=to_seq,
                root_hash_hex=root_hash,
                private_key=priv,
                network=self.network,
            )
            result["anchorTx"] = res["digest"]
        elif anchor_configured and not priv:
            print("[trace] SUI_PRIVATE_KEY not set; honest-skip on-chain anchor (Walrus blob still published)")
        return result
