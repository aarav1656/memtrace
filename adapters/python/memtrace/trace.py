"""
trace.py: append-only trace session that builds a hash-chain and checkpoints it
to Walrus as JSONL — the exact wire format the TS SDK's resume/parseJsonl reads
(sdk/src/trace.ts:221 `segment.map(JSON.stringify).join("\\n") + "\\n"`).

Because the per-entry hashes are byte-identical to the TS SDK (proven by
tests/test_parity.py), a blob published here can be fetched and verified by the
TypeScript SDK, and its root hash equals what the on-chain anchor would commit.
"""

from __future__ import annotations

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
    ) -> None:
        self.session = session
        self.walrus = walrus or WalrusConfig()
        self._seq = initial_seq
        self._last_hash = last_anchored_hash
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
        """Publish the current buffer to Walrus. Returns {blobId, rootHash} or
        None if the buffer is empty. rootHash is the tail entry's hash — the
        value the on-chain anchor commits to."""
        if not self._buffer:
            return None
        blob_id = walrus_publish(self.walrus, self.to_jsonl())
        root_hash = self._buffer[-1]["hash"]
        print(
            f"[trace] published segment blob={blob_id} "
            f"seqs={self._buffer[0]['seq']}..{self._buffer[-1]['seq']}"
        )
        return {"blobId": blob_id, "rootHash": root_hash}
