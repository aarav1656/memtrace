/**
 * ForkTreePanel.tsx: Renders MemTrace's ON-CHAIN forkable-memory tree.
 *
 * Reads ForkCreated (parent->child branch edges) and Rollback (append-only undo markers)
 * events directly from Sui testnet under the v6 package id. No server, no operator-trusted
 * manifest: the entire branch/undo lineage is reconstructed from on-chain events, which is
 * exactly the gap MemTrace attacks vs off-chain fork trees (operator could rewrite those).
 *
 * Degrades gracefully: empty event sets render an explanatory empty state, RPC errors are
 * logged with the [ForkTreePanel] prefix and shown inline (no silent catch).
 */
"use client";

import { useEffect, useState } from "react";
import {
  queryForkEdges,
  queryRollbackMarks,
  buildForkForest,
  type ForkTreeNode,
} from "../lib/sui";
import { suiscanObjectUrl } from "../lib/constants";

function short(id: string): string {
  if (!id.startsWith("0x") || id.length < 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

function TreeNode({ node, depth }: { node: ForkTreeNode; depth: number }) {
  const isRoot = node.atSeq === undefined;
  return (
    <div className="relative">
      <div
        className="flex items-center gap-2 py-1.5"
        style={{ paddingLeft: `${depth * 24}px` }}
      >
        {!isRoot && (
          <span className="font-mono text-muted/40 text-xs select-none" aria-hidden>
            └─
          </span>
        )}
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            isRoot ? "bg-accent" : "bg-violet-400"
          }`}
        />
        <a
          href={suiscanObjectUrl(node.anchorId)}
          target="_blank"
          rel="noopener noreferrer"
          className="font-mono text-xs text-fg/80 hover:text-accent transition-colors"
        >
          {short(node.anchorId)}
        </a>
        {node.agentId && (
          <span className="text-xs text-fg/60 truncate max-w-[14rem]">
            {node.agentId}
          </span>
        )}
        {!isRoot && (
          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-violet-500/10 text-violet-300 border border-violet-500/20">
            forked @ seq {node.atSeq}
          </span>
        )}
        {node.rollbackCount > 0 && (
          <span
            className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-300 border border-amber-500/20"
            title="Append-only rollbacks recorded on-chain (chain never truncated)"
          >
            ↩ {node.rollbackCount} rollback{node.rollbackCount > 1 ? "s" : ""}
            {node.lastRolledBackTo !== undefined ? ` → seq ${node.lastRolledBackTo}` : ""}
          </span>
        )}
      </div>
      {node.children
        .slice()
        .sort((a, b) => (a.atSeq ?? 0) - (b.atSeq ?? 0))
        .map((c) => (
          <TreeNode key={c.anchorId} node={c} depth={depth + 1} />
        ))}
    </div>
  );
}

export default function ForkTreePanel() {
  const [forest, setForest] = useState<ForkTreeNode[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [edges, marks] = await Promise.all([
          queryForkEdges(200),
          queryRollbackMarks(200),
        ]);
        if (cancelled) return;
        setForest(buildForkForest(edges, marks));
      } catch (err) {
        console.error("[ForkTreePanel] load failed:", err);
        if (!cancelled) setError(String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section className="mt-10">
      <div className="flex items-center justify-between mb-3">
        <div>
          <h2 className="text-sm font-medium text-fg/90">Forkable memory</h2>
          <p className="text-xs text-muted/60 mt-0.5 max-w-xl leading-relaxed">
            Branch/undo lineage reconstructed live from on-chain{" "}
            <span className="font-mono">ForkCreated</span> and{" "}
            <span className="font-mono">Rollback</span> events. Rollbacks are append-only:
            the chain head only advances, so tamper-evidence is preserved while still
            recording the semantic undo.
          </p>
        </div>
      </div>

      <div className="rounded-xl border border-white/[0.07] bg-white/[0.015] p-4">
        {error && (
          <p className="text-xs text-danger/80 font-mono">
            Failed to load fork events: {error}
          </p>
        )}
        {!error && forest === null && (
          <p className="text-xs text-muted/50 font-mono animate-pulse">
            Reading fork events from chain…
          </p>
        )}
        {!error && forest !== null && forest.length === 0 && (
          <p className="text-xs text-muted/50 leading-relaxed">
            No forks recorded yet. An agent forks memory with{" "}
            <span className="font-mono">trace::fork(parent, cap, at_seq, agent_id)</span>,
            creating a child anchor whose parent reference and branch seq are written
            on-chain.
          </p>
        )}
        {!error &&
          forest !== null &&
          forest.length > 0 &&
          forest
            .slice()
            .sort((a, b) => a.anchorId.localeCompare(b.anchorId))
            .map((root) => (
              <TreeNode key={root.anchorId} node={root} depth={0} />
            ))}
      </div>
    </section>
  );
}
