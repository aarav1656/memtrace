"""
langgraph.py: drop-in tracing for LangGraph / LangChain Python agents.

This is the distribution wedge: the TS SDK already serves the JS ecosystem; this
lets the much larger Python/LangGraph ecosystem record verifiable, Walrus-backed,
Sui-anchored agent memory with the SAME chain format — no rewrite, no JS runtime.

If `langchain_core` is installed, MemTraceCallbackHandler subclasses the real
BaseCallbackHandler and plugs into any LangGraph/LangChain run via
`config={"callbacks": [handler]}`. If not, the same class still works as a
standalone tracer you call from graph nodes directly — identical methods, real
entries, no mock.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from .trace import TraceSession
from .walrus import WalrusConfig

try:  # real LangChain integration when available
    from langchain_core.callbacks.base import BaseCallbackHandler as _Base

    _HAS_LANGCHAIN = True
except Exception:  # noqa: BLE001 - optional dependency
    class _Base:  # minimal shim so the handler is usable without langchain
        pass

    _HAS_LANGCHAIN = False


def _short(x: Any, n: int = 240) -> str:
    s = x if isinstance(x, str) else repr(x)
    return s if len(s) <= n else s[:n] + "…"


class MemTraceCallbackHandler(_Base):
    """Maps LangGraph/LangChain lifecycle events onto MemTrace chain entries.

    Each callback appends one hash-chained entry to the session buffer. Call
    `checkpoint()` to publish the buffer to Walrus and get {blobId, rootHash}.
    """

    def __init__(
        self,
        session_label: str,
        walrus: Optional[WalrusConfig] = None,
        checkpoint_every: int = 0,
        package_id: Optional[str] = None,
        anchor_id: Optional[str] = None,
        cap_id: Optional[str] = None,
        network: str = "testnet",
    ) -> None:
        # Hold the anchor config so each rotated TraceSession keeps committing on-chain.
        self._anchor_kwargs = dict(
            package_id=package_id, anchor_id=anchor_id, cap_id=cap_id, network=network
        )
        self.session = TraceSession(session_label, walrus=walrus, **self._anchor_kwargs)
        self._checkpoint_every = checkpoint_every
        self.last_checkpoint: Optional[Dict[str, str]] = None

    # ── lifecycle → entries ────────────────────────────────────────────────
    def _emit(self, kind: str, body: Dict[str, Any]):
        entry = self.session.append(kind, body)
        if self._checkpoint_every and len(self.session.buffer()) >= self._checkpoint_every:
            self.last_checkpoint = self.session.checkpoint()
            self.session = TraceSession(
                self.session.session,
                walrus=self.session.walrus,
                initial_seq=entry["seq"] + 1,
                last_anchored_hash=entry["hash"],
                **self._anchor_kwargs,
            )
        return entry

    # LLM / reasoning step
    def on_llm_start(self, serialized: Dict[str, Any], prompts: List[str], **kw: Any):
        self._emit("decision", {"node": "llm", "prompt": _short(prompts[0] if prompts else "")})

    def on_llm_end(self, response: Any, **kw: Any):
        text = ""
        try:
            text = response.generations[0][0].text  # langchain LLMResult
        except Exception:  # noqa: BLE001
            text = _short(response)
        self._emit("observation", {"node": "llm", "output": _short(text)})

    # Tool call
    def on_tool_start(self, serialized: Dict[str, Any], input_str: str, **kw: Any):
        name = (serialized or {}).get("name", "tool")
        self._emit("action", {"node": "tool", "tool": name, "input": _short(input_str)})

    def on_tool_end(self, output: Any, **kw: Any):
        self._emit("observation", {"node": "tool", "output": _short(output)})

    # Graph node / chain
    def on_chain_start(self, serialized: Dict[str, Any], inputs: Dict[str, Any], **kw: Any):
        name = (serialized or {}).get("name") or (serialized or {}).get("id", ["node"])[-1]
        self._emit("state", {"node": _short(name, 64), "inputs": _short(inputs)})

    def on_chain_end(self, outputs: Dict[str, Any], **kw: Any):
        self._emit("state", {"node": "chain_end", "outputs": _short(outputs)})

    # Agent decision / errors
    def on_agent_action(self, action: Any, **kw: Any):
        tool = getattr(action, "tool", "agent")
        inp = getattr(action, "tool_input", "")
        self._emit("action", {"node": "agent", "tool": _short(tool, 64), "input": _short(inp)})

    def on_agent_finish(self, finish: Any, **kw: Any):
        self._emit("decision", {"node": "agent", "finish": _short(getattr(finish, "return_values", finish))})

    def on_llm_error(self, error: BaseException, **kw: Any):
        self._emit("error", {"node": "llm", "error": _short(str(error))})

    def on_tool_error(self, error: BaseException, **kw: Any):
        self._emit("error", {"node": "tool", "error": _short(str(error))})

    def on_chain_error(self, error: BaseException, **kw: Any):
        self._emit("error", {"node": "chain", "error": _short(str(error))})

    # ── checkpointing ──────────────────────────────────────────────────────
    def checkpoint(self) -> Optional[Dict[str, str]]:
        """Publish the current buffer to Walrus; returns {blobId, rootHash}."""
        cp = self.session.checkpoint()
        if cp:
            self.last_checkpoint = cp
        return cp

    @property
    def langchain_available(self) -> bool:
        return _HAS_LANGCHAIN
