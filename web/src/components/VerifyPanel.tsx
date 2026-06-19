"use client";

import { useState, useCallback } from "react";
import { verifyChain, verifyChainWithRoot } from "@memtrace/core";
import type { TraceEntry } from "@memtrace/core";
import type { AnchorState } from "../lib/sui";

interface Props {
  entries: TraceEntry[];
  anchor: AnchorState | null;
}

type VerifyState =
  | { status: "idle" }
  | { status: "running"; progress: number; total: number }
  | { status: "ok"; checkedCount: number; elapsed: number }
  | { status: "tampered"; badSeq: number; reason: string; elapsed: number };

export default function VerifyPanel({ entries, anchor }: Props) {
  const [state, setState] = useState<VerifyState>({ status: "idle" });

  const runVerify = useCallback(async () => {
    if (!anchor || entries.length === 0) return;

    setState({ status: "running", progress: 0, total: entries.length });

    const start = Date.now();

    try {
      // Yield to the event loop so the UI can update
      await tick();

      // Verify the chain integrity (uses @memtrace/core chain.ts, single source of truth)
      const chainResult = verifyChain(entries);

      if (!chainResult.ok) {
        const elapsed = Date.now() - start;
        setState({
          status: "tampered",
          badSeq: chainResult.badSeq ?? -1,
          reason: chainResult.reason ?? "unknown error",
          elapsed,
        });
        return;
      }

      // If we have the anchor root hash, verify the chain root matches
      if (anchor.rootHash) {
        const rootResult = verifyChainWithRoot(entries, anchor.rootHash);
        if (!rootResult.ok) {
          const elapsed = Date.now() - start;
          setState({
            status: "tampered",
            badSeq: rootResult.badSeq ?? entries[entries.length - 1].seq,
            reason: rootResult.reason ?? "root hash mismatch",
            elapsed,
          });
          return;
        }
      }

      const elapsed = Date.now() - start;
      setState({ status: "ok", checkedCount: entries.length, elapsed });
    } catch (err) {
      console.error("[VerifyPanel] verify threw:", err);
      setState({
        status: "tampered",
        badSeq: -1,
        reason: String(err),
        elapsed: Date.now() - start,
      });
    }
  }, [entries, anchor]);

  const reset = useCallback(() => setState({ status: "idle" }), []);

  const canVerify = entries.length > 0 && anchor !== null;

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl p-6 hover:bg-white/[0.02] hover:border-white/[0.1] hover:-translate-y-[2px] transition-all duration-150">
      <div className="flex items-center justify-between mb-5">
        <div>
          <h3 className="text-fg font-semibold text-sm">Chain Integrity</h3>
          <p className="text-muted text-xs mt-0.5">
            Recomputes every hash and compares root against the on-chain anchor.
          </p>
        </div>
        {state.status !== "idle" && (
          <button
            onClick={reset}
            className="text-xs text-muted hover:text-fg transition-colors font-mono"
          >
            reset
          </button>
        )}
      </div>

      {state.status === "idle" && (
        <button
          onClick={runVerify}
          disabled={!canVerify}
          className={`w-full py-2.5 rounded-lg font-medium text-sm transition-all duration-150 border ${
            canVerify
              ? "bg-white/[0.03] text-accent-hi border-accent/20 hover:bg-accent/10 hover:border-accent/30 cursor-pointer"
              : "bg-white/[0.02] text-muted border-white/[0.06] cursor-not-allowed"
          }`}
        >
          {canVerify
            ? `Verify ${entries.length.toLocaleString()} entries`
            : "Load entries first"}
        </button>
      )}

      {state.status === "running" && (
        <div className="flex flex-col items-center gap-3 py-4">
          <div className="flex items-center gap-2">
            <span className="text-accent-hi font-mono text-sm animate-pulse">
              Verifying hash chain…
            </span>
          </div>
          <div className="w-full bg-white/[0.06] rounded-full h-1.5 overflow-hidden">
            <div
              className="h-full bg-accent rounded-full transition-all duration-300 animate-pulse"
              style={{ width: "100%" }}
            />
          </div>
          <span className="text-muted text-xs font-mono tabular-nums">
            {state.total.toLocaleString()} entries
          </span>
        </div>
      )}

      {state.status === "ok" && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-3 p-4 bg-accent/5 border border-accent/20 rounded-lg">
            <CheckAnimation />
            <div>
              <p className="text-accent-hi font-semibold text-sm">
                Chain verified
              </p>
              <p className="text-accent-hi/60 text-xs font-mono mt-0.5 tabular-nums">
                {state.checkedCount.toLocaleString()} entries in {state.elapsed}ms
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="bg-bg/50 border border-white/[0.06] rounded-lg p-3">
              <p className="text-xs text-muted mb-1">Hash algorithm</p>
              <p className="font-mono text-xs text-fg">blake2b-256</p>
            </div>
            <div className="bg-bg/50 border border-white/[0.06] rounded-lg p-3">
              <p className="text-xs text-muted mb-1">Root matches anchor</p>
              <p className="font-mono text-xs text-accent-hi">
                {anchor?.rootHash ? "yes" : "no anchor hash"}
              </p>
            </div>
          </div>

          <div className="bg-bg/50 border border-white/[0.06] rounded-lg p-3">
            <p className="text-xs text-muted mb-1">On-chain root hash</p>
            <p className="font-mono text-xs text-fg/70 break-all">
              {anchor?.rootHash || "none"}
            </p>
          </div>
        </div>
      )}

      {state.status === "tampered" && (
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-3 p-4 bg-danger/5 border border-danger/20 rounded-lg">
            <span className="text-danger text-xl leading-none mt-0.5">&#10005;</span>
            <div className="flex-1">
              <p className="text-danger font-semibold text-sm">
                Tamper detected
              </p>
              {state.badSeq >= 0 && (
                <p className="text-danger/70 text-xs font-mono mt-0.5 tabular-nums">
                  Chain broken at seq {state.badSeq}
                </p>
              )}
            </div>
          </div>

          <div className="bg-danger/5 border border-danger/20 rounded-lg p-4">
            <p className="text-xs text-muted mb-2 uppercase tracking-wider">
              Reason
            </p>
            <pre className="text-xs text-danger/90 font-mono whitespace-pre-wrap break-all leading-relaxed">
              {state.reason}
            </pre>
          </div>

          <p className="text-xs text-muted tabular-nums font-mono">
            Elapsed: {state.elapsed}ms
          </p>
        </div>
      )}
    </div>
  );
}

function CheckAnimation() {
  return (
    <div className="relative shrink-0">
      <svg
        width="28"
        height="28"
        viewBox="0 0 28 28"
        fill="none"
        className="text-accent-hi"
      >
        <circle
          cx="14"
          cy="14"
          r="12"
          stroke="currentColor"
          strokeWidth="1.5"
          opacity="0.3"
        />
        <circle
          cx="14"
          cy="14"
          r="12"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="75.4"
          strokeDashoffset="0"
          strokeLinecap="round"
          style={{
            strokeDashoffset: 0,
            transformOrigin: "center",
          }}
        />
        <path
          d="M8.5 14l4 4 7-8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  );
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}
