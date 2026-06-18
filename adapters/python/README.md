# memtrace (Python)

Verifiable, Walrus-backed, Sui-anchored agent memory for Python and **LangGraph / LangChain**.

This is the cross-language companion to the `@memtrace/core` TypeScript SDK. The hash
chain is **byte-for-byte identical** to the TS implementation, so a Python / LangGraph
agent and a TypeScript agent produce the same verifiable trace and the same on-chain
anchor root. The TS SDK serves the JS ecosystem; this brings the much larger Python
agent ecosystem along without a rewrite or a JS runtime.

## Install

```bash
pip install memtrace                 # stdlib-only core, zero dependencies
pip install "memtrace[langchain]"    # adds the LangChain callback integration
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
