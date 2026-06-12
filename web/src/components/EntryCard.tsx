"use client";

/**
 * EntryCard.tsx
 * Semantic entry card renderer per PRD section 4.1 body conventions.
 * Convention-matching bodies get rich cards; anything else degrades to raw JSON.
 */

import { useState, useCallback } from "react";
import type { TraceEntry } from "@memtrace/core";
import { KIND_COLORS, KIND_BG, walrusBlobUrl } from "../lib/constants";

// ─── body type guards ──────────────────────────────────────────────────────────

interface DecisionBody {
  action: string;
  reason: string;
  confidence?: number;
  inputs?: Record<string, unknown>;
  alternatives?: string[];
}

interface ObservationBody {
  source: string;
  data: object;
  summary?: string;
}

interface ActionBody {
  action: string;
  target?: string;
  params?: object;
  result?: "ok" | "failed";
  detail?: string;
}

interface ErrorBody {
  message: string;
  scope?: string;
  recoverable?: boolean;
}

interface ArtifactBody {
  role: "input" | "output";
  blobId: string;
  contentHash: string;
  producedByAnchor?: string;
  producedBySeq?: number;
  label?: string;
}

function isDecisionBody(b: unknown): b is DecisionBody {
  return (
    !!b &&
    typeof b === "object" &&
    typeof (b as Record<string, unknown>)["action"] === "string" &&
    typeof (b as Record<string, unknown>)["reason"] === "string"
  );
}

function isObservationBody(b: unknown): b is ObservationBody {
  return (
    !!b &&
    typeof b === "object" &&
    typeof (b as Record<string, unknown>)["source"] === "string"
  );
}

function isActionBody(b: unknown): b is ActionBody {
  return (
    !!b &&
    typeof b === "object" &&
    typeof (b as Record<string, unknown>)["action"] === "string" &&
    !("reason" in (b as object))
  );
}

function isErrorBody(b: unknown): b is ErrorBody {
  return (
    !!b &&
    typeof b === "object" &&
    typeof (b as Record<string, unknown>)["message"] === "string"
  );
}

function isArtifactBody(b: unknown): b is ArtifactBody {
  return (
    !!b &&
    typeof b === "object" &&
    typeof (b as Record<string, unknown>)["blobId"] === "string" &&
    typeof (b as Record<string, unknown>)["contentHash"] === "string"
  );
}

// ─── shared helpers ─────────────────────────────────────────────────────────────

function KindBadge({ kind }: { kind: string }) {
  const cls = KIND_BG[kind] ?? "bg-white/[0.06] text-muted border-white/[0.06]";
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border ${cls}`}>
      {kind}
    </span>
  );
}

function ChipGreen({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-success/10 text-success border border-success/20">
      {children}
    </span>
  );
}

function ChipRed({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-danger/10 text-danger border border-danger/20">
      {children}
    </span>
  );
}

function ChipMuted({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-white/[0.06] text-muted border border-white/[0.08]">
      {children}
    </span>
  );
}

function CollapseToggle({ open }: { open: boolean }) {
  return (
    <span className="text-muted text-xs font-mono shrink-0 select-none">
      {open ? "▲" : "▼"}
    </span>
  );
}

function HashFooter({ entry, onCopy }: { entry: TraceEntry; onCopy: (v: string) => void }) {
  return (
    <div className="mt-3 pt-3 border-t border-white/[0.04] grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs font-mono">
      <span className="text-muted/60">hash</span>
      <button
        onClick={() => onCopy(entry.hash)}
        className="text-fg/40 hover:text-fg/70 text-left break-all transition-colors"
        title="Click to copy hash"
      >
        {entry.hash}
      </button>
      <span className="text-muted/60">prev</span>
      <button
        onClick={() => onCopy(entry.prev)}
        className="text-fg/40 hover:text-fg/70 text-left break-all transition-colors"
        title="Click to copy prev hash"
      >
        {entry.prev}
      </button>
    </div>
  );
}

function ts(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 23);
}

function truncHash(h: string, n = 8): string {
  if (!h || h.length <= n * 2 + 3) return h;
  return `${h.slice(0, n)}…${h.slice(-n)}`;
}

// ─── Decision card ─────────────────────────────────────────────────────────────

function DecisionCard({ entry }: { entry: TraceEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const body = entry.body as unknown as DecisionBody;

  const confPct = typeof body.confidence === "number"
    ? Math.round(body.confidence * 100)
    : null;

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      {/* Header row */}
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <KindBadge kind="decision" />
          <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
          <span className="font-mono text-xs text-muted">{entry.session}</span>
          <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
        </div>
        {confPct !== null && (
          <div className="flex items-center gap-1.5 shrink-0">
            <div className="w-16 h-1.5 bg-white/[0.08] rounded-full overflow-hidden">
              <div
                className="h-full rounded-full bg-blue-400"
                style={{ width: `${confPct}%` }}
              />
            </div>
            <span className="text-xs font-mono text-blue-400/80 tabular-nums">{confPct}%</span>
          </div>
        )}
      </div>

      {/* Action (the decision headline) */}
      <p className="text-fg font-semibold text-sm leading-snug mb-1">
        {body.action}
      </p>

      {/* Reason (the narrative) */}
      <p className="text-fg/70 text-sm leading-relaxed mb-3">
        {body.reason}
      </p>

      {/* Alternatives */}
      {body.alternatives && body.alternatives.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap mb-3">
          <span className="text-xs text-muted/60">considered:</span>
          {body.alternatives.map((alt, i) => (
            <ChipMuted key={i}>{alt}</ChipMuted>
          ))}
        </div>
      )}

      {/* Inputs (collapsed) */}
      {body.inputs && Object.keys(body.inputs).length > 0 && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-1.5 text-xs text-muted hover:text-fg/70 transition-colors mb-2"
        >
          <CollapseToggle open={expanded} />
          <span>inputs ({Object.keys(body.inputs).length} fields)</span>
        </button>
      )}
      {expanded && body.inputs && (
        <div className="bg-bg/60 border border-white/[0.06] rounded-lg p-3 mb-2 overflow-x-auto">
          <pre className="text-xs text-fg/70 font-mono whitespace-pre-wrap break-all leading-relaxed">
            {JSON.stringify(body.inputs, null, 2)}
          </pre>
        </div>
      )}

      {/* Hash footer (subtle, clickable) */}
      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Observation card ─────────────────────────────────────────────────────────

function ObservationCard({ entry }: { entry: TraceEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const body = entry.body as unknown as ObservationBody;

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  const dataPreview = JSON.stringify(body.data).slice(0, 120);

  return (
    <div className="px-5 py-4">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2 flex-wrap">
          <KindBadge kind="observation" />
          <ChipMuted>{body.source}</ChipMuted>
          <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
          <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
        </div>
      </div>

      {body.summary ? (
        <p className="text-fg/80 text-sm leading-relaxed mb-2">{body.summary}</p>
      ) : (
        <p className="text-fg/50 text-xs font-mono leading-snug mb-2 truncate">
          {dataPreview}{dataPreview.length >= 120 ? "…" : ""}
        </p>
      )}

      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 text-xs text-muted hover:text-fg/70 transition-colors mb-2"
      >
        <CollapseToggle open={expanded} />
        <span>data</span>
      </button>
      {expanded && (
        <div className="bg-bg/60 border border-white/[0.06] rounded-lg p-3 mb-2 overflow-x-auto">
          <pre className="text-xs text-fg/70 font-mono whitespace-pre-wrap break-all leading-relaxed">
            {JSON.stringify(body.data, null, 2)}
          </pre>
        </div>
      )}

      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Action card ──────────────────────────────────────────────────────────────

function ActionCard({ entry }: { entry: TraceEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const body = entry.body as unknown as ActionBody;

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2 flex-wrap">
          <KindBadge kind="action" />
          <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
          <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
        </div>
        {body.result === "ok" && <ChipGreen>ok</ChipGreen>}
        {body.result === "failed" && <ChipRed>failed</ChipRed>}
      </div>

      <p className="text-fg font-semibold text-sm leading-snug mb-1">{body.action}</p>

      {body.target && (
        <p className="text-muted text-xs font-mono mb-1">
          target: <span className="text-fg/60">{body.target}</span>
        </p>
      )}

      {body.detail && (
        <p className="text-fg/60 text-sm leading-relaxed mb-2">{body.detail}</p>
      )}

      {body.params && Object.keys(body.params).length > 0 && (
        <>
          <button
            onClick={() => setExpanded((v) => !v)}
            className="flex items-center gap-1.5 text-xs text-muted hover:text-fg/70 transition-colors mb-2"
          >
            <CollapseToggle open={expanded} />
            <span>params</span>
          </button>
          {expanded && (
            <div className="bg-bg/60 border border-white/[0.06] rounded-lg p-3 mb-2 overflow-x-auto">
              <pre className="text-xs text-fg/70 font-mono whitespace-pre-wrap break-all leading-relaxed">
                {JSON.stringify(body.params, null, 2)}
              </pre>
            </div>
          )}
        </>
      )}

      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Error card ───────────────────────────────────────────────────────────────

function ErrorCard({ entry }: { entry: TraceEntry }) {
  const [copied, setCopied] = useState(false);
  const body = entry.body as unknown as ErrorBody;

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="flex items-center gap-2 flex-wrap">
          <KindBadge kind="error" />
          {body.scope && <ChipMuted>{body.scope}</ChipMuted>}
          {typeof body.recoverable === "boolean" && (
            body.recoverable ? <ChipGreen>recoverable</ChipGreen> : <ChipRed>fatal</ChipRed>
          )}
          <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
          <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
        </div>
      </div>

      <p className="text-danger font-semibold text-sm leading-snug mb-3">
        {body.message}
      </p>

      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── State card ───────────────────────────────────────────────────────────────

function StateCard({ entry }: { entry: TraceEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <KindBadge kind="state" />
        <ChipMuted>resume snapshot</ChipMuted>
        <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
        <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
      </div>

      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 text-xs text-muted hover:text-fg/70 transition-colors mb-2"
      >
        <CollapseToggle open={expanded} />
        <span>checkpoint state ({Object.keys(entry.body ?? {}).length} fields)</span>
      </button>

      {expanded && (
        <div className="bg-bg/60 border border-white/[0.06] rounded-lg p-3 mb-2 overflow-x-auto">
          <pre className="text-xs text-fg/70 font-mono whitespace-pre-wrap break-all leading-relaxed">
            {JSON.stringify(entry.body, null, 2)}
          </pre>
        </div>
      )}

      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Artifact card ────────────────────────────────────────────────────────────

function ArtifactCard({ entry }: { entry: TraceEntry }) {
  const [copied, setCopied] = useState(false);
  const body = entry.body as unknown as ArtifactBody;

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <KindBadge kind="artifact" />
        <ChipMuted>{body.role}</ChipMuted>
        {body.label && <span className="text-xs text-muted">{body.label}</span>}
        <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
        <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
      </div>

      <div className="flex flex-col gap-1.5 text-xs font-mono">
        <div className="flex items-center gap-2">
          <span className="text-muted/60 w-20 shrink-0">blob</span>
          <a
            href={walrusBlobUrl(body.blobId)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-accent-hi hover:text-fg underline underline-offset-2 transition-colors break-all"
          >
            {truncHash(body.blobId, 10)}
          </a>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-muted/60 w-20 shrink-0">sha256</span>
          <span className="text-fg/50 break-all">{truncHash(body.contentHash, 10)}</span>
        </div>
        {body.producedByAnchor && (
          <div className="flex items-center gap-2">
            <span className="text-muted/60 w-20 shrink-0">produced by</span>
            <span className="text-fg/50 break-all">{truncHash(body.producedByAnchor, 8)}</span>
            {typeof body.producedBySeq === "number" && (
              <span className="text-muted/60">seq {body.producedBySeq}</span>
            )}
          </div>
        )}
      </div>

      {copied && <span className="text-xs text-success font-mono mt-2 block">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Handoff card ─────────────────────────────────────────────────────────────

function HandoffCard({ entry }: { entry: TraceEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <KindBadge kind="handoff" />
        <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-purple-500/10 text-purple-300 border border-purple-500/20">
          session transition
        </span>
        <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
        <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
      </div>

      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 text-xs text-muted hover:text-fg/70 transition-colors mb-2"
      >
        <CollapseToggle open={expanded} />
        <span>handoff context</span>
      </button>

      {expanded && (
        <div className="bg-bg/60 border border-white/[0.06] rounded-lg p-3 mb-2 overflow-x-auto">
          <pre className="text-xs text-fg/70 font-mono whitespace-pre-wrap break-all leading-relaxed">
            {JSON.stringify(entry.body, null, 2)}
          </pre>
        </div>
      )}

      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Fallback raw card ────────────────────────────────────────────────────────

function RawCard({ entry }: { entry: TraceEntry }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyHash = useCallback((v: string) => {
    navigator.clipboard.writeText(v).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  }, []);

  return (
    <div className="px-5 py-4">
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <KindBadge kind={entry.kind} />
        <span className="font-mono text-xs text-muted tabular-nums">#{entry.seq}</span>
        <span className="font-mono text-xs text-muted">{entry.session}</span>
        <span className="font-mono text-xs text-muted/50">{ts(entry.ts)}</span>
      </div>

      <button
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 text-xs text-muted hover:text-fg/70 transition-colors mb-2"
      >
        <CollapseToggle open={expanded} />
        <span>body</span>
      </button>

      {expanded && (
        <div className="bg-bg/60 border border-white/[0.06] rounded-lg p-3 mb-2 overflow-x-auto">
          <pre className="text-xs text-fg/70 font-mono whitespace-pre-wrap break-all leading-relaxed">
            {JSON.stringify(entry.body, null, 2)}
          </pre>
        </div>
      )}

      {copied && <span className="text-xs text-success font-mono">copied</span>}
      <HashFooter entry={entry} onCopy={copyHash} />
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

export interface EntryCardProps {
  entry: TraceEntry;
  tampered?: boolean;
  highlighted?: boolean;
}

export default function EntryCard({ entry, tampered, highlighted }: EntryCardProps) {
  const kindColor = KIND_COLORS[entry.kind] ?? "#6b7280";

  const borderCls = tampered
    ? "bg-danger/[0.04] border-danger/30 border-l-2 border-l-danger/60"
    : highlighted
    ? "bg-white/[0.03] border-white/[0.08]"
    : "border-white/[0.04] hover:bg-white/[0.02] hover:border-white/[0.08]";

  return (
    <div
      className={`border-b transition-colors duration-150 ${borderCls}`}
      style={{ borderLeftColor: tampered ? undefined : kindColor + "33" }}
    >
      <div className="flex">
        {/* Left accent bar */}
        <div
          className="w-0.5 shrink-0 self-stretch rounded-r-full"
          style={{ backgroundColor: kindColor + "66" }}
        />
        <div className="flex-1 min-w-0">
          {renderBody(entry)}
        </div>
      </div>
    </div>
  );
}

function renderBody(entry: TraceEntry): React.ReactNode {
  const b = entry.body;

  switch (entry.kind) {
    case "decision":
      if (isDecisionBody(b)) return <DecisionCard entry={entry} />;
      break;
    case "observation":
      if (isObservationBody(b)) return <ObservationCard entry={entry} />;
      break;
    case "action":
      if (isActionBody(b)) return <ActionCard entry={entry} />;
      break;
    case "error":
      if (isErrorBody(b)) return <ErrorCard entry={entry} />;
      break;
    case "state":
      return <StateCard entry={entry} />;
    case "artifact":
      if (isArtifactBody(b)) return <ArtifactCard entry={entry} />;
      break;
    case "handoff":
      return <HandoffCard entry={entry} />;
  }

  // Fallback for unknown shapes or unrecognized kinds
  return <RawCard entry={entry} />;
}
