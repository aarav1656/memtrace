"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { verifyChain } from "@memtrace/core";
import type { TraceEntry } from "@memtrace/core";

interface Props {
  entries: TraceEntry[];
  /** seq numbers that should render a tamper marker (from parent) */
  onTamperedSeq?: (seq: number | null) => void;
}

type PanelMode = "idle" | "editing" | "fail" | "pass";

interface TamperState {
  mode: PanelMode;
  selectedSeq: number | null;
  editedJson: string;
  jsonError: string | null;
  badSeq: number | null;
  failReason: string | null;
  elapsed: number | null;
}

const INITIAL_STATE: TamperState = {
  mode: "idle",
  selectedSeq: null,
  editedJson: "",
  jsonError: null,
  badSeq: null,
  failReason: null,
  elapsed: null,
};

export default function TamperPanel({ entries, onTamperedSeq }: Props) {
  const [state, setState] = useState<TamperState>(INITIAL_STATE);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const canUse = entries.length > 0;

  // When entries change (reload), reset if in editing/fail/pass modes
  useEffect(() => {
    setState(INITIAL_STATE);
    onTamperedSeq?.(null);
  }, [entries, onTamperedSeq]);

  const openEditor = useCallback(
    (seq: number) => {
      const entry = entries.find((e) => e.seq === seq);
      if (!entry) return;
      setState({
        ...INITIAL_STATE,
        mode: "editing",
        selectedSeq: seq,
        editedJson: JSON.stringify(entry.body, null, 2),
      });
    },
    [entries]
  );

  const handleSeqChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      const seq = Number(e.target.value);
      openEditor(seq);
    },
    [openEditor]
  );

  const handleJsonChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const val = e.target.value;
      let jsonError: string | null = null;
      try {
        JSON.parse(val);
      } catch (err) {
        jsonError = String(err);
      }
      setState((s) => ({ ...s, editedJson: val, jsonError }));
    },
    []
  );

  const runTamper = useCallback(() => {
    if (state.selectedSeq === null || state.jsonError) return;

    let parsedBody: Record<string, unknown>;
    try {
      parsedBody = JSON.parse(state.editedJson);
    } catch {
      return;
    }

    // Deep clone entries and mutate the selected one's body
    const tampered: TraceEntry[] = entries.map((e) =>
      e.seq === state.selectedSeq
        ? { ...e, body: parsedBody }
        : { ...e }
    );

    const start = Date.now();
    const result = verifyChain(tampered);
    const elapsed = Date.now() - start;

    if (result.ok) {
      // Body edit didn't break the chain (e.g. user typed the same value back)
      setState((s) => ({
        ...s,
        mode: "pass",
        badSeq: null,
        failReason: null,
        elapsed,
      }));
      onTamperedSeq?.(null);
    } else {
      setState((s) => ({
        ...s,
        mode: "fail",
        badSeq: result.badSeq ?? state.selectedSeq,
        failReason: result.reason ?? "hash mismatch",
        elapsed,
      }));
      onTamperedSeq?.(result.badSeq ?? state.selectedSeq ?? null);
    }
  }, [state, entries, onTamperedSeq]);

  const reset = useCallback(() => {
    setState(INITIAL_STATE);
    onTamperedSeq?.(null);
  }, [onTamperedSeq]);

  if (!canUse) {
    return (
      <div className="bg-surface border border-white/[0.06] rounded-xl p-6">
        <PanelHeader />
        <p className="text-muted text-xs mt-3">
          Load entries first to try the tamper test.
        </p>
      </div>
    );
  }

  return (
    <div
      className={`bg-surface border rounded-xl p-6 transition-colors duration-300 ${
        state.mode === "fail"
          ? "border-danger/30"
          : state.mode === "pass"
          ? "border-success/30"
          : "border-white/[0.06]"
      }`}
    >
      <div className="flex items-start justify-between mb-4">
        <PanelHeader />
        {state.mode !== "idle" && (
          <button
            onClick={reset}
            className="text-xs text-muted hover:text-fg transition-colors font-mono shrink-0 mt-0.5 ml-4"
          >
            reset
          </button>
        )}
      </div>

      {/* Entry selector — always visible when idle or editing */}
      {(state.mode === "idle" || state.mode === "editing") && (
        <div className="mb-4">
          <label className="text-xs text-muted mb-1.5 block uppercase tracking-wider">
            Pick an entry to tamper
          </label>
          <select
            value={state.selectedSeq ?? ""}
            onChange={handleSeqChange}
            className="w-full bg-bg border border-white/[0.08] text-fg text-xs font-mono rounded-lg px-3 py-2 appearance-none cursor-pointer focus:outline-none focus:border-warn/40 transition-colors"
          >
            <option value="" disabled>
              — select seq —
            </option>
            {entries.map((e) => (
              <option key={e.seq} value={e.seq}>
                seq {e.seq} · {e.kind} · {summarizeBody(e.body)}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* JSON editor */}
      {state.mode === "editing" && state.selectedSeq !== null && (
        <div className="flex flex-col gap-3">
          <div>
            <label className="text-xs text-muted mb-1.5 block uppercase tracking-wider">
              Edit the body (local copy only)
            </label>
            <textarea
              ref={textareaRef}
              value={state.editedJson}
              onChange={handleJsonChange}
              spellCheck={false}
              rows={7}
              className={`w-full bg-bg border rounded-lg px-3 py-2.5 text-xs font-mono text-fg/90 resize-y focus:outline-none transition-colors leading-relaxed ${
                state.jsonError
                  ? "border-danger/40 focus:border-danger/60"
                  : "border-white/[0.08] focus:border-warn/40"
              }`}
            />
            {state.jsonError && (
              <p className="text-danger text-xs font-mono mt-1 leading-snug">
                {state.jsonError}
              </p>
            )}
          </div>

          <button
            onClick={runTamper}
            disabled={!!state.jsonError}
            className={`w-full py-2.5 rounded-lg font-semibold text-sm border transition-all duration-150 ${
              state.jsonError
                ? "bg-white/[0.02] text-muted border-white/[0.06] cursor-not-allowed"
                : "bg-warn/10 text-warn border-warn/20 hover:bg-warn/20 hover:border-warn/40 cursor-pointer"
            }`}
          >
            Verify tampered copy
          </button>
        </div>
      )}

      {/* Failure result */}
      {state.mode === "fail" && (
        <div className="flex flex-col gap-4">
          <div className="flex items-start gap-3 p-4 bg-danger/5 border border-danger/20 rounded-lg">
            <span
              className="shrink-0 w-5 h-5 rounded-full bg-danger/20 border border-danger/40 flex items-center justify-center text-danger text-xs font-bold"
              aria-hidden
            >
              ✕
            </span>
            <div className="flex-1">
              <p className="text-danger font-semibold text-sm">
                Chain broken at seq {state.badSeq}
              </p>
              <p className="text-danger/60 text-xs font-mono mt-0.5">
                {state.elapsed}ms to detect
              </p>
            </div>
          </div>

          <div className="bg-danger/5 border border-danger/20 rounded-lg p-4">
            <p className="text-xs text-muted mb-2 uppercase tracking-wider">
              Hash mismatch detail
            </p>
            <pre className="text-xs text-danger/80 font-mono whitespace-pre-wrap break-all leading-relaxed">
              {state.failReason}
            </pre>
          </div>

          <p className="text-xs text-muted/70 leading-relaxed border-l-2 border-warn/30 pl-3">
            You just tried to rewrite this agent&apos;s history. The chain caught
            it at seq {state.badSeq}. Nobody can do this silently, including the
            operator.
          </p>

          <button
            onClick={reset}
            className="w-full py-2.5 rounded-lg font-semibold text-sm bg-success/10 text-success border border-success/20 hover:bg-success/20 hover:border-success/40 transition-all duration-150 cursor-pointer"
          >
            Reset to real data
          </button>
        </div>
      )}

      {/* Pass result (user edited body back to equivalent value) */}
      {state.mode === "pass" && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-3 p-4 bg-success/5 border border-success/20 rounded-lg">
            <span className="shrink-0 text-success text-lg">✓</span>
            <div>
              <p className="text-success font-semibold text-sm">
                Chain still valid
              </p>
              <p className="text-success/60 text-xs font-mono mt-0.5">
                Your edit produced an equivalent body. Try changing a value.
              </p>
            </div>
          </div>
          <button
            onClick={reset}
            className="w-full py-2.5 rounded-lg font-semibold text-sm bg-white/[0.04] text-muted border border-white/[0.08] hover:bg-white/[0.06] transition-all duration-150 cursor-pointer"
          >
            Reset
          </button>
        </div>
      )}
    </div>
  );
}

function PanelHeader() {
  return (
    <div>
      <h3 className="text-fg font-semibold text-sm">Try to break it</h3>
      <p className="text-muted text-xs mt-0.5">
        Pick any entry, edit its body, watch the chain catch the tampering.
      </p>
    </div>
  );
}

function summarizeBody(body: Record<string, unknown>): string {
  if (!body || typeof body !== "object") return "";
  for (const key of ["message", "text", "action", "reason", "summary", "note"]) {
    if (typeof body[key] === "string") {
      const v = body[key] as string;
      return v.length > 30 ? v.slice(0, 30) + "…" : v;
    }
  }
  const keys = Object.keys(body);
  if (keys.length === 0) return "{}";
  const v = String(body[keys[0]]);
  return `${keys[0]}: ${v.length > 24 ? v.slice(0, 24) + "…" : v}`;
}
