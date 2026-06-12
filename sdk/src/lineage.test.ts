/**
 * lineage.test.ts: Unit tests for the lineage graph builder.
 *
 * Tests cover:
 *   - Verified edge: blobId + contentHash match between producer and consumer
 *   - Broken edge: contentHash mismatch (tamper detection)
 *   - Unknown producer: producedByAnchor not in graph
 *   - Multi-node DAG
 */

import { describe, it, expect } from "vitest";
import { buildLineageGraph } from "./lineage.js";
import { buildEntry, GENESIS_PREV } from "./chain.js";
import type { TraceEntry } from "./chain.js";

const ANCHOR_A = "0xaaaa000000000000000000000000000000000000000000000000000000000001";
const ANCHOR_B = "0xbbbb000000000000000000000000000000000000000000000000000000000002";
const ANCHOR_C = "0xcccc000000000000000000000000000000000000000000000000000000000003";

const BLOB_ID = "tZXVxMmz7HxVO0eY43sJ-YI8CW3IZZkFcpNKHOGHk8Q";
const HASH_1 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const HASH_2 = "9595c9df90075148eb06860365df33584b75bff782a510c6cd4883a419833d50"; // different hash (tampered)

function makeEntry(
  seq: number,
  role: "input" | "output",
  blobId: string,
  contentHash: string,
  producedByAnchor?: string,
  producedBySeq?: number,
  label?: string,
  prevHash?: string
): TraceEntry {
  const body: Record<string, unknown> = { role, blobId, contentHash };
  if (producedByAnchor !== undefined) body["producedByAnchor"] = producedByAnchor;
  if (producedBySeq !== undefined) body["producedBySeq"] = producedBySeq;
  if (label !== undefined) body["label"] = label;
  return buildEntry(seq, 1000 + seq, "s-1", "artifact", body, prevHash ?? GENESIS_PREV);
}

describe("buildLineageGraph: verified edge", () => {
  it("single verified edge between two anchors", () => {
    // A produces blob at seq 0
    const outputEntry = makeEntry(0, "output", BLOB_ID, HASH_1, undefined, undefined, "dataset");
    // B consumes it, references A's seq 0
    const inputEntry = makeEntry(0, "input", BLOB_ID, HASH_1, ANCHOR_A, 0, "dataset");

    const graph = buildLineageGraph(
      new Map([
        [ANCHOR_A, [outputEntry]],
        [ANCHOR_B, [inputEntry]],
      ])
    );

    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0].verified).toBe(true);
    expect(graph.edges[0].fromAnchor).toBe(ANCHOR_A);
    expect(graph.edges[0].toAnchor).toBe(ANCHOR_B);
    expect(graph.edges[0].blobId).toBe(BLOB_ID);
    expect(graph.allVerified).toBe(true);
    expect(graph.brokenEdges).toHaveLength(0);
  });
});

describe("buildLineageGraph: broken edge (hash mismatch)", () => {
  it("detects tampered contentHash", () => {
    const outputEntry = makeEntry(0, "output", BLOB_ID, HASH_1);
    // Consumer references A seq 0 but with a different hash (tampered)
    const inputEntry = makeEntry(0, "input", BLOB_ID, HASH_2, ANCHOR_A, 0);

    const graph = buildLineageGraph(
      new Map([
        [ANCHOR_A, [outputEntry]],
        [ANCHOR_B, [inputEntry]],
      ])
    );

    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0].verified).toBe(false);
    expect(graph.allVerified).toBe(false);
    expect(graph.brokenEdges).toHaveLength(1);
    expect(graph.brokenEdges[0].producerHash).toBe(HASH_1);
    expect(graph.brokenEdges[0].consumerHash).toBe(HASH_2);
  });

  it("detects blobId mismatch", () => {
    const outputEntry = makeEntry(0, "output", BLOB_ID, HASH_1);
    // Consumer references A seq 0 but different blobId
    const inputEntry = makeEntry(0, "input", "different-blob-id", HASH_1, ANCHOR_A, 0);

    const graph = buildLineageGraph(
      new Map([
        [ANCHOR_A, [outputEntry]],
        [ANCHOR_B, [inputEntry]],
      ])
    );

    expect(graph.edges[0].verified).toBe(false);
  });
});

describe("buildLineageGraph: unknown producer", () => {
  it("marks edge broken when producer anchor is not in graph", () => {
    const inputEntry = makeEntry(0, "input", BLOB_ID, HASH_1, ANCHOR_A, 0);

    // Only B is in the graph; A is missing
    const graph = buildLineageGraph(new Map([[ANCHOR_B, [inputEntry]]]));

    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0].verified).toBe(false);
    expect(graph.edges[0].fromAnchor).toBe(ANCHOR_A);
    expect(graph.brokenEdges).toHaveLength(1);
  });
});

describe("buildLineageGraph: multi-node pipeline (A->B->C)", () => {
  it("builds 2 verified edges for 3-stage pipeline", () => {
    const BLOB_AB = "blob-ab-base64url-example";
    const BLOB_BC = "blob-bc-base64url-example";
    const HASH_AB = "aaaa" + "0".repeat(60);
    const HASH_BC = "bbbb" + "0".repeat(60);

    // A outputs blob-ab
    const aOutput = makeEntry(1, "output", BLOB_AB, HASH_AB, undefined, undefined, "raw-data");

    // B inputs blob-ab from A, outputs blob-bc
    let prevHash = makeEntry(0, "input", BLOB_AB, HASH_AB, ANCHOR_A, 1, "raw-data").hash;
    const bInput = makeEntry(0, "input", BLOB_AB, HASH_AB, ANCHOR_A, 1, "raw-data");
    const bOutput = makeEntry(1, "output", BLOB_BC, HASH_BC, undefined, undefined, "summary", bInput.hash);

    // C inputs blob-bc from B
    const cInput = makeEntry(0, "input", BLOB_BC, HASH_BC, ANCHOR_B, 1, "summary");

    const graph = buildLineageGraph(
      new Map([
        [ANCHOR_A, [aOutput]],
        [ANCHOR_B, [bInput, bOutput]],
        [ANCHOR_C, [cInput]],
      ])
    );

    expect(graph.edges).toHaveLength(2);
    expect(graph.allVerified).toBe(true);
    expect(graph.nodes.size).toBe(3);

    // Edge A->B
    const edgeAB = graph.edges.find((e) => e.fromAnchor === ANCHOR_A && e.toAnchor === ANCHOR_B);
    expect(edgeAB).toBeDefined();
    expect(edgeAB?.verified).toBe(true);

    // Edge B->C
    const edgeBC = graph.edges.find((e) => e.fromAnchor === ANCHOR_B && e.toAnchor === ANCHOR_C);
    expect(edgeBC).toBeDefined();
    expect(edgeBC?.verified).toBe(true);
  });

  it("one broken edge in a 3-stage pipeline causes allVerified=false", () => {
    const BLOB_AB = "blob-ab";
    const BLOB_BC = "blob-bc";
    const HASH_REAL = "cccc" + "0".repeat(60);
    const HASH_TAMPERED = "dddd" + "0".repeat(60);

    const aOutput = makeEntry(1, "output", BLOB_AB, HASH_REAL, undefined, undefined, "raw-data");
    // B receives tampered hash for blob-ab
    const bInput = makeEntry(0, "input", BLOB_AB, HASH_TAMPERED, ANCHOR_A, 1, "raw-data");
    const bOutput = makeEntry(1, "output", BLOB_BC, HASH_REAL, undefined, undefined, "summary", bInput.hash);
    const cInput = makeEntry(0, "input", BLOB_BC, HASH_REAL, ANCHOR_B, 1, "summary");

    const graph = buildLineageGraph(
      new Map([
        [ANCHOR_A, [aOutput]],
        [ANCHOR_B, [bInput, bOutput]],
        [ANCHOR_C, [cInput]],
      ])
    );

    expect(graph.allVerified).toBe(false);
    expect(graph.brokenEdges).toHaveLength(1);
    expect(graph.brokenEdges[0].fromAnchor).toBe(ANCHOR_A);
    expect(graph.brokenEdges[0].toAnchor).toBe(ANCHOR_B);

    // The B->C edge is still good
    const edgeBC = graph.edges.find((e) => e.fromAnchor === ANCHOR_B && e.toAnchor === ANCHOR_C);
    expect(edgeBC?.verified).toBe(true);
  });
});

describe("buildLineageGraph: nodes with no cross-anchor references", () => {
  it("builds empty edge list when no producedBy references", () => {
    const aOutput = makeEntry(0, "output", BLOB_ID, HASH_1);
    const bOutput = makeEntry(0, "output", "other-blob", HASH_2);

    const graph = buildLineageGraph(
      new Map([
        [ANCHOR_A, [aOutput]],
        [ANCHOR_B, [bOutput]],
      ])
    );

    expect(graph.edges).toHaveLength(0);
    expect(graph.allVerified).toBe(true); // vacuously true
    expect(graph.nodes.size).toBe(2);
  });
});
