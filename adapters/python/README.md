# memtrace (Python)

Verifiable, Walrus-backed, Sui-anchored agent memory for Python and **LangGraph / LangChain**.

This is the cross-language companion to the `@memtrace/core` TypeScript SDK. The hash
chain is **byte-for-byte identical** to the TS implementation, so a Python / LangGraph
agent and a TypeScript agent produce the same verifiable trace and the same on-chain
anchor root. The TS SDK serves the JS ecosystem; this brings the much larger Python
agent ecosystem along without a rewrite or a JS runtime.

## Install

```bash
pip install -e .                         # stdlib-only core, zero dependencies
pip install -e ".[langchain]"            # adds the LangChain callback integration
```

Install from source for now (PyPI publish pending). The distribution name will be `memtrace-sui`
(the bare `memtrace` name on PyPI belongs to an unrelated Valgrind tool). The import name is `memtrace`:

```python
from memtrace import TraceSession            # import name is `memtrace`
```

The core has **no third-party dependencies** (hashing, Walrus HTTP, and Sui RPC all use
the standard library), so there is no supply-chain surface to audit.

## LangGraph / LangChain usage

```python
from memtrace.langgraph import MemTraceCallbackHandler

handler = MemTraceCallbackHandler("trading-agent-session-1")

# Any LangGraph or LangChain run — just attach the handler.
graph.invoke(state, config={"callbacks": [handler]})

# Publish the recorded trace to Walrus and get the on-chain-anchorable root.
cp = handler.checkpoint()      # {'blobId': ..., 'rootHash': ...}
```

`MemTraceCallbackHandler` subclasses the real `langchain_core` `BaseCallbackHandler` when
it is installed, so it plugs into any graph. Without LangChain it still works as a
standalone tracer with the same methods.

## Low-level usage

```python
from memtrace import TraceSession, WalrusConfig, verify_chain

s = TraceSession("s-1", WalrusConfig())
s.append("decision", {"signal": "buy", "confidence": 0.85, "asset": "BTC"})
s.append("action", {"order_id": "ord-1", "side": "bid", "qty": 0.1})
assert verify_chain(s.buffer())["ok"]
cp = s.checkpoint()            # publishes JSONL to real Walrus
```

Read an on-chain anchor (no signer needed) and confirm a local chain matches it:

```python
from memtrace import read_anchor, verify_chain_with_root
a = read_anchor("0x<anchorId>", "testnet")
verify_chain_with_root(entries, a.root_hash)
```

## Sui-anchored (not just Walrus), from pure Python

The adapter commits the trace root on Sui via the real deployed `trace::checkpoint`, so a
Python/LangGraph agent's memory is anchored on-chain with the same contract the TypeScript
SDK uses (not Walrus-only like LangGraph checkpointer competitors). It does this with **zero
third-party dependencies and no `sui` CLI**: the PTB is signed by a pure-stdlib RFC 8032
Ed25519 signer (`memtrace/suikey.py`, verified against the RFC test vectors) and submitted
over `sui_executeTransactionBlock`.

The simplest path: pass the anchor IDs to the session/handler and set `SUI_PRIVATE_KEY` in
the environment. `checkpoint()` then publishes to Walrus AND commits the root on Sui:

```python
from memtrace.langgraph import MemTraceCallbackHandler

h = MemTraceCallbackHandler(
    "trading-agent-1",
    package_id=PKG, anchor_id=ANCHOR, cap_id=CAP, network="testnet",
)
# ... run your graph with config={"callbacks": [h]} ...
cp = h.checkpoint()       # {'blobId', 'rootHash', 'anchorTx'} when SUI_PRIVATE_KEY is set
```

Or call the lower-level submitter directly:

```python
from memtrace import submit_checkpoint, read_anchor
import os

cp = handler.checkpoint()                       # {'blobId', 'rootHash'} on Walrus
res = submit_checkpoint(
    package_id=PKG, anchor_id=ANCHOR, cap_id=CAP,
    blob_id=cp["blobId"], from_seq=0, to_seq=6, root_hash_hex=cp["rootHash"],
    private_key=os.environ["SUI_PRIVATE_KEY"], network="testnet",
)
assert read_anchor(ANCHOR).root_hash == cp["rootHash"]   # on-chain root == local root
```

`SUI_PRIVATE_KEY` is the `suiprivkey1...` string that `sui keytool export` emits (base64 or
hex of the 32-byte Ed25519 secret also work). It is never printed by the library. When it is
absent, `checkpoint()` honest-skips the on-chain anchor and still publishes the verifiable
Walrus blob. Verified live on testnet: pure-Python published Walrus blob
`6iEpXaZNkaFysTSqjsYQtgefqjMM7jfhizPioOwMD70`, signed and submitted the `trace::checkpoint`
PTB (tx `4wWPaUxMNdD38vS1KpfKfxc7WNjbHxf8GNVdifmac9Vw`, anchor
`0x2990e8a37ffa8e77f33b30889b8f40e86f269fb09fc9fce2678ceea71ab17002`), and the on-chain
`root_hash` matched the locally computed root. See `examples/anchored_demo.py`.

A CLI-backed fallback (`anchor_checkpoint`, which shells out to a configured `sui` CLI) is
also exported for environments that prefer it.

## Cross-language proof

`tests/test_parity.py` recomputes every hash in the TS-generated golden fixture
(`../../sdk/fixtures/chain-golden.jsonl`) in Python and asserts they match — covering
floats, nested objects, and arrays.

`examples/langgraph_demo.py` runs a LangGraph-style agent, publishes the trace to **real
Walrus testnet**, and prints the blob id + root hash. `examples/verify-from-ts.mjs` then
fetches that **same blob** with the TypeScript SDK and runs the SDK's own `verifyChain`:

```bash
python3 examples/langgraph_demo.py
# → BLOB_ID=...  ROOT_HASH=...
node examples/verify-from-ts.mjs <BLOB_ID> <ROOT_HASH>
# → CROSS-LANGUAGE VERIFY PASSED — Python wrote it, TypeScript verified it.
```

Verified live: Python wrote blob `2LkJ6GbWz3p3XiXtTpuAO-j37B487ya8t9-M38ihmk4`, the TS
SDK fetched and verified it, and the root hash matched on both sides.

## Run the tests

```bash
python3 tests/test_parity.py        # or: python3 -m pytest tests/
```
