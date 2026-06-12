/**
 * lineage.ts: Artifact lineage graph construction for ArtifactChain.
 *
 * Walks a trace's artifact entries and resolves producedByAnchor/producedBySeq
 * references into a DAG of verified edges (same blobId + contentHash = verified;
 * mismatch = broken).
 *
 * Honest claim: lineage proves blob identity across pipeline stages.
 * It does NOT prove semantic quality of the data in those blobs.
 */

import type { TraceEntry } from "./chain.js";
import type { ArtifactBody } from "./artifact.js";

export interface LineageNode {
  anchorId: string;
  /** All artifact entries in this stage's trace. */
  artifacts: TraceEntry[];
}

export interface LineageEdge {
  /** Anchor that produced the blob (source). */
  fromAnchor: string;
  fromSeq: number;
  /** Anchor that consumed the blob (destination). */
  toAnchor: string;
  toSeq: number;
  blobId: string;
  /** true = contentHash matched between producer and consumer */
  verified: boolean;
  /** Human label if available. */
  label?: string;
  producerHash: string;
  consumerHash: string;
}

export interface LineageGraph {
  nodes: Map<string, LineageNode>;
  edges: LineageEdge[];
  /** true only if all edges are verified (no broken edges). */
  allVerified: boolean;
  brokenEdges: LineageEdge[];
}

/**
 * Build a lineage graph from a map of anchorId -> TraceEntry[].
 *
 * For each input artifact entry that has producedByAnchor/producedBySeq,
 * we look up the referenced anchor's entries, find the output artifact at
 * that seq, and compare blobId + contentHash. Matching = verified edge.
 */
export function buildLineageGraph(
  tracesByAnchor: Map<string, TraceEntry[]>
): LineageGraph {
  const nodes = new Map<string, LineageNode>();
  const edges: LineageEdge[] = [];

  // Build nodes from all traces
  for (const [anchorId, entries] of tracesByAnchor) {
    const artifacts = entries.filter((e) => e.kind === "artifact");
    nodes.set(anchorId, { anchorId, artifacts });
  }

  // Build edges: for every input artifact that references a producedBy anchor
  for (const [consumerAnchorId, entries] of tracesByAnchor) {
    const inputArtifacts = entries.filter(
      (e) => e.kind === "artifact" && (e.body as unknown as ArtifactBody).role === "input"
    );

    for (const inputEntry of inputArtifacts) {
      const body = inputEntry.body as unknown as ArtifactBody;
      if (!body.producedByAnchor || body.producedBySeq === undefined) continue;

      const producerAnchorId = body.producedByAnchor;
      const producerSeq = body.producedBySeq;
      const producerEntries = tracesByAnchor.get(producerAnchorId);

      if (!producerEntries) {
        // Producer anchor not in the graph - broken edge (unknown producer)
        edges.push({
          fromAnchor: producerAnchorId,
          fromSeq: producerSeq,
          toAnchor: consumerAnchorId,
          toSeq: inputEntry.seq,
          blobId: body.blobId,
          verified: false,
          label: body.label,
          producerHash: "(unknown)",
          consumerHash: body.contentHash,
        });
        continue;
      }

      // Find the referenced output artifact entry at producerSeq
      const producerEntry = producerEntries.find(
        (e) => e.seq === producerSeq && e.kind === "artifact"
      );

      if (!producerEntry) {
        edges.push({
          fromAnchor: producerAnchorId,
          fromSeq: producerSeq,
          toAnchor: consumerAnchorId,
          toSeq: inputEntry.seq,
          blobId: body.blobId,
          verified: false,
          label: body.label,
          producerHash: "(entry not found)",
          consumerHash: body.contentHash,
        });
        continue;
      }

      const producerBody = producerEntry.body as unknown as ArtifactBody;

      // Verify: blobId AND contentHash must match
      const blobMatch = producerBody.blobId === body.blobId;
      const hashMatch = producerBody.contentHash === body.contentHash;
      const verified = blobMatch && hashMatch;

      edges.push({
        fromAnchor: producerAnchorId,
        fromSeq: producerSeq,
        toAnchor: consumerAnchorId,
        toSeq: inputEntry.seq,
        blobId: body.blobId,
        verified,
        label: body.label ?? producerBody.label,
        producerHash: producerBody.contentHash,
        consumerHash: body.contentHash,
      });
    }
  }

  const brokenEdges = edges.filter((e) => !e.verified);
  return {
    nodes,
    edges,
    allVerified: brokenEdges.length === 0,
    brokenEdges,
  };
}

/**
 * Render a lineage graph as an ASCII DAG for the terminal.
 * Each node is an anchor; arrows show blob edges with hash-match status.
 */
export function renderLineageAscii(graph: LineageGraph): string {
  const lines: string[] = [];
  const GREEN = "\x1b[32m";
  const RED = "\x1b[31m";
  const RESET = "\x1b[0m";
  const CYAN = "\x1b[36m";

  lines.push("ArtifactChain Lineage DAG");
  lines.push("=".repeat(60));

  // Print nodes
  for (const [anchorId, node] of graph.nodes) {
    const short = anchorId.slice(0, 20) + "...";
    const outputs = node.artifacts.filter(
      (e) => (e.body as unknown as ArtifactBody).role === "output"
    );
    const inputs = node.artifacts.filter(
      (e) => (e.body as unknown as ArtifactBody).role === "input"
    );
    lines.push(`${CYAN}[${short}]${RESET}`);
    lines.push(`  outputs: ${outputs.length}  inputs: ${inputs.length}`);
  }

  lines.push("");
  lines.push("Edges:");

  if (graph.edges.length === 0) {
    lines.push("  (no cross-anchor artifact edges found)");
    return lines.join("\n");
  }

  for (const edge of graph.edges) {
    const fromShort = edge.fromAnchor.slice(0, 16) + "..";
    const toShort = edge.toAnchor.slice(0, 16) + "..";
    const blobShort = edge.blobId.slice(0, 16) + "..";
    const statusColor = edge.verified ? GREEN : RED;
    const statusSymbol = edge.verified ? "VERIFIED" : "BROKEN";
    const labelStr = edge.label ? ` [${edge.label}]` : "";
    lines.push(
      `  ${fromShort} (seq=${edge.fromSeq}) --[${blobShort}]${labelStr}--> ${toShort} (seq=${edge.toSeq})  ${statusColor}${statusSymbol}${RESET}`
    );
    if (!edge.verified) {
      lines.push(`    producer hash: ${edge.producerHash.slice(0, 32)}...`);
      lines.push(`    consumer hash: ${edge.consumerHash.slice(0, 32)}...`);
    }
  }

  lines.push("");
  if (graph.allVerified) {
    lines.push(`${GREEN}All ${graph.edges.length} edge(s) verified.${RESET}`);
  } else {
    lines.push(
      `${RED}${graph.brokenEdges.length} broken edge(s) out of ${graph.edges.length} total.${RESET}`
    );
  }

  return lines.join("\n");
}
