"""
memtrace: verifiable, Walrus-backed, Sui-anchored agent memory for Python.

Cross-language companion to the @memtrace/sdk TypeScript package. The hash chain
is byte-for-byte identical (proven against the TS golden fixture), so a Python /
LangGraph agent and a TypeScript agent produce the same verifiable trace and the
same on-chain anchor root.

    from memtrace import TraceSession, WalrusConfig
    from memtrace.langgraph import MemTraceCallbackHandler

    h = MemTraceCallbackHandler("s-1")
    # ... run your LangGraph agent with config={"callbacks": [h]} ...
    cp = h.checkpoint()   # {'blobId': ..., 'rootHash': ...} on real Walrus
"""

from .chain import (
    GENESIS_PREV,
    build_entry,
    canonical_json,
    blake2b256_hex,
    compute_entry_hash,
    verify_chain,
    verify_chain_with_root,
)
from .walrus import WalrusConfig, walrus_publish, walrus_fetch_text
from .trace import TraceSession
from .anchor import read_anchor, AnchorState, AnchorConfig, anchor_checkpoint, submit_checkpoint

__version__ = "0.1.0"

__all__ = [
    "GENESIS_PREV",
    "build_entry",
    "canonical_json",
    "blake2b256_hex",
    "compute_entry_hash",
    "verify_chain",
    "verify_chain_with_root",
    "WalrusConfig",
    "walrus_publish",
    "walrus_fetch_text",
    "TraceSession",
    "read_anchor",
    "AnchorState",
    "AnchorConfig",
    "anchor_checkpoint",
    "submit_checkpoint",
    "__version__",
]
