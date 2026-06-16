"use client";

/**
 * DualProofPanel.tsx
 * F5: Dual-proof agreement display.
 *
 * Shows two INDEPENDENT proof systems counting the same event stream:
 *   1. MemTrace TraceAnchor.entry_count (hash-chained log on Walrus, anchored on Sui)
 *   2. Leash ActivityLog.count (independent Sui shared object from the provenant relay)
 *
 * Both numbers are read live from Sui RPC. When they agree, it demonstrates that
 * two independently-authored on-chain objects corroborate the same event count
 * without any coordination. No single-system competitor can produce this.
 *
 * Only visible when viewing the leash-adapter anchor. Degrades gracefully for
 * other anchors.
 */

import { useState, useEffect } from "react";
import type { AnchorState } from "../lib/sui";
import { SUI_RPC } from "../lib/constants";

// Leash ActivityLog shared object (testnet, from the provenant v3 deployment)
const LEASH_ACTIVITY_LOG =
  "0x4240addef7412d1f4e93067379a869b409d3912db3da326418b6dc86c2f679e3";

// The leash-adapter anchor IDs (from deployment.json registry.leashAdapterAnchor
// and leashAdapter.anchorId — both represent the leash adapter feed)
const LEASH_ADAPTER_ANCHORS = new Set([
  "0x3a097e70573acef8dc4ca34446b96b347a4f0632a131f55ab3d1006551216b0c",
  "0x378e5c489a1bd87a18b59472d1a400c589dae06b5f863a018579f65d4ab6cb5a",
]);

function isLeashAnchor(anchorId: string): boolean {
  const norm = anchorId.toLowerCase();
  return Array.from(LEASH_ADAPTER_ANCHORS).some(
    (id) => id.toLowerCase() === norm
  );
}

// ─── Sui RPC helper ───────────────────────────────────────────────────────────

async function suiRpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(SUI_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`[DualProof] RPC HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    result?: unknown;
    error?: { message: string };
  };
  if (json.error) {
    throw new Error(`[DualProof] RPC error: ${json.error.message}`);
  }
  return json.result;
}

async function readLeashActivityLogCount(): Promise<number> {
  const result = (await suiRpc("sui_getObject", [
    LEASH_ACTIVITY_LOG,
    { showContent: true },
  ])) as {
    data?: {
      content?: {
        dataType: string;
        fields?: Record<string, unknown>;
      };
    };
  };

  const fields = result?.data?.content?.fields;
  if (!fields) {
    throw new Error("[DualProof] ActivityLog object has no fields");
  }

  // The ActivityLog has a 'count' field (u64 serialized as string in JSON)
  const countRaw = fields["count"];
  if (countRaw === undefined || countRaw === null) {
    throw new Error("[DualProof] ActivityLog has no count field");
  }
  return Number(countRaw);
}

// ─── Agreement badge ──────────────────────────────────────────────────────────

function AgreementBadge({
  memtraceCount,
  leashCount,
}: {
  memtraceCount: number;
  leashCount: number;
}) {
  const delta = Math.abs(memtraceCount - leashCount);

  // Allow small lag: a checkpoint may trail by a few entries
  if (delta === 0) {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-success/10 text-success border border-success/25">
        <span className="w-2 h-2 rounded-full bg-success shrink-0" />
        agree
      </span>
    );
  }

  if (delta <= 50) {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/25">
        <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0 animate-pulse" />
        lag {delta}
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-red-500/10 text-red-400 border border-red-500/25">
      <span className="w-2 h-2 rounded-full bg-red-400 shrink-0 animate-pulse" />
      diverge {delta}
    </span>
  );
}

// ─── Count display ────────────────────────────────────────────────────────────

function CountBlock({
  label,
  sublabel,
  count,
  loading,
  error,
  accentClass,
}: {
  label: string;
  sublabel: string;
  count: number | null;
  loading: boolean;
  error: string | null;
  accentClass: string;
}) {
  return (
    <div className="flex-1 bg-bg/60 border border-white/[0.05] rounded-xl p-4">
      <div className={`text-xs font-medium uppercase tracking-wider mb-1 ${accentClass}`}>
        {label}
      </div>
      <div className="text-xs text-muted/60 mb-3 leading-relaxed">{sublabel}</div>

      {error ? (
        <p className="text-xs text-danger/70 font-mono">{error}</p>
      ) : loading || count === null ? (
        <div className="h-8 w-24 bg-white/[0.05] rounded animate-pulse" />
      ) : (
        <div className="text-2xl font-mono font-bold text-fg tabular-nums">
          {count.toLocaleString()}
        </div>
      )}
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

interface Props {
  anchor: AnchorState | null;
  anchorId: string;
}

export default function DualProofPanel({ anchor, anchorId }: Props) {
  const [leashCount, setLeashCount] = useState<number | null>(null);
  const [leashLoading, setLeashLoading] = useState(true);
  const [leashError, setLeashError] = useState<string | null>(null);

  // Only visible for the leash adapter anchor
  if (!isLeashAnchor(anchorId)) return null;

  useEffect(() => {
    let cancelled = false;
    setLeashLoading(true);
    setLeashError(null);

    readLeashActivityLogCount()
      .then((count) => {
        if (!cancelled) {
          setLeashCount(count);
          setLeashLoading(false);
        }
      })
      .catch((err) => {
        console.error("[DualProofPanel] readLeashActivityLogCount failed:", err);
        if (!cancelled) {
          setLeashError(String(err));
          setLeashLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [anchorId]);

  const memtraceCount = anchor?.entryCount ?? null;
  const bothReady = memtraceCount !== null && leashCount !== null;

  return (
    <div className="bg-surface border border-white/[0.06] rounded-xl p-6">
      {/* Header */}
      <div className="flex items-start justify-between mb-5">
        <div>
          <h3 className="text-fg font-semibold text-sm">Dual-Proof Agreement</h3>
          <p className="text-muted text-xs mt-0.5 leading-relaxed max-w-xs">
            Two independent on-chain systems counting the same events. No coordination.
          </p>
        </div>
        {bothReady && (
          <AgreementBadge
            memtraceCount={memtraceCount!}
            leashCount={leashCount!}
          />
        )}
      </div>

      {/* Counts side by side */}
      <div className="flex gap-3 mb-5">
        <CountBlock
          label="MemTrace"
          sublabel="hash-chain anchored on Sui (entry_count)"
          count={memtraceCount}
          loading={anchor === null}
          error={null}
          accentClass="text-accent-hi"
        />
        <div className="flex items-center justify-center text-muted/30 text-lg font-mono shrink-0">
          vs
        </div>
        <CountBlock
          label="Leash"
          sublabel="ActivityLog.count on-chain (provenant relay)"
          count={leashCount}
          loading={leashLoading}
          error={leashError}
          accentClass="text-purple-400"
        />
      </div>

      {/* Explanation */}
      {bothReady && (
        <div className="p-3 rounded-lg bg-white/[0.02] border border-white/[0.04] text-xs text-muted/70 leading-relaxed">
          {Math.abs(memtraceCount! - leashCount!) === 0 ? (
            <>
              Both systems report the same count. The MemTrace hash chain and the Leash
              ActivityLog are independently authored on-chain objects that have converged
              on identical event counts without any coordination between them.
            </>
          ) : Math.abs(memtraceCount! - leashCount!) <= 50 ? (
            <>
              A small checkpoint lag exists: MemTrace anchors entries in batch while Leash
              counts every event in real-time. The delta will close on the next checkpoint.
              This is the expected behaviour; both systems are reading the same underlying feed.
            </>
          ) : (
            <>
              Counts diverge by more than 50. This may indicate a missed checkpoint or
              a Leash event that was not relayed to MemTrace. Check the adapter logs.
            </>
          )}
        </div>
      )}

      {/* Source attribution */}
      <div className="mt-4 flex items-center justify-between text-xs text-muted/40 font-mono">
        <span>
          MemTrace:{" "}
          <a
            href={`https://suiscan.xyz/testnet/object/${anchorId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-muted transition-colors underline"
          >
            TraceAnchor
          </a>
        </span>
        <span>
          Leash:{" "}
          <a
            href={`https://suiscan.xyz/testnet/object/${LEASH_ACTIVITY_LOG}`}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-muted transition-colors underline"
          >
            ActivityLog
          </a>
        </span>
      </div>
    </div>
  );
}
