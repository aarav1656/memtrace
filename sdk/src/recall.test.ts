/**
 * recall.test.ts: unit tests for the semantic recall layer.
 *
 * These are pure (no network): they exercise the deterministic local embedding,
 * cosine similarity, trust-blended ranking, the verified-only refusal, and the
 * memory-text extraction. The reputation-weighting test is the load-bearing
 * proof for the track requirement: a high-reputation agent's memory must
 * outrank an equally-similar low-reputation agent's memory.
 */

import { describe, it, expect } from "vitest";
import {
  localEmbed,
  cosineSimilarity,
  blendScore,
  entryToText,
  recallFromCandidates,
  type MemoryCandidate,
} from "./recall.js";
import { buildEntry, type TraceEntry } from "./chain.js";

function entry(seq: number, kind: TraceEntry["kind"], body: Record<string, unknown>): TraceEntry {
  return buildEntry(seq, 1_700_000_000_000 + seq, "s-1", kind, body, "0".repeat(64));
}

function candidate(
  e: TraceEntry,
  trustScore: number,
  opts: { verified?: boolean; agentId?: string; anchorId?: string } = {}
): MemoryCandidate {
  return {
    entry: e,
    sourceAnchorId: opts.anchorId ?? "0xanchor",
    sourceAgentId: opts.agentId ?? "agent",
    blobId: "blob",
    checkpointTs: e.ts,
    verified: opts.verified ?? true,
    trustScore,
  };
}

describe("localEmbed", () => {
  it("is deterministic", () => {
    expect(localEmbed("widen the band")).toEqual(localEmbed("widen the band"));
  });
  it("produces L2-normalized vectors", () => {
    const v = localEmbed("volatility exceeds band");
    const mag = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(mag).toBeCloseTo(1, 5);
  });
  it("similar texts have higher cosine than dissimilar ones", () => {
    const q = localEmbed("widen the price band because volatility is high");
    const near = localEmbed("widening band to avoid noise from high volatility");
    const far = localEmbed("the cat sat quietly on a warm windowsill");
    expect(cosineSimilarity(q, near)).toBeGreaterThan(cosineSimilarity(q, far));
  });
});

describe("cosineSimilarity", () => {
  it("is 1 for identical vectors", () => {
    const v = localEmbed("hello world");
    expect(cosineSimilarity(v, v)).toBeCloseTo(1, 6);
  });
  it("is 0 for empty input", () => {
    expect(cosineSimilarity([], [])).toBe(0);
  });
});

describe("blendScore", () => {
  it("equals clamped similarity when trustWeight=0", () => {
    expect(blendScore(0.5, 0.9, 0)).toBeCloseTo(0.5, 6);
  });
  it("clamps negative similarity to zero", () => {
    expect(blendScore(-0.3, 0.0, 0)).toBe(0);
  });
  it("rewards higher trust at equal similarity", () => {
    const lo = blendScore(0.5, 0.2, 0.4);
    const hi = blendScore(0.5, 0.9, 0.4);
    expect(hi).toBeGreaterThan(lo);
  });
});

describe("entryToText", () => {
  it("pulls human-meaningful fields out of the body", () => {
    const e = entry(0, "decision", { action: "widen_band", reason: "vol exceeds band", conf: 0.6 });
    const t = entryToText(e);
    expect(t).toContain("decision");
    expect(t).toContain("vol exceeds band");
    expect(t).toContain("widen_band");
  });
});

describe("recallFromCandidates: reputation-weighted trust", () => {
  it("ranks a high-reputation agent's memory above an equally-similar low-rep one", async () => {
    // Two near-identical memories about widening the band, from two agents with
    // very different on-chain reputation. With trust weighting on, the high-rep
    // source must win.
    const text = { action: "widen_band", reason: "24h volatility exceeds the band, widening" };
    const highRep = candidate(entry(1, "decision", text), 90, {
      agentId: "trusted-agent",
      anchorId: "0xhigh",
    });
    const lowRep = candidate(entry(2, "decision", text), 10, {
      agentId: "fresh-agent",
      anchorId: "0xlow",
    });

    const results = await recallFromCandidates(
      "why widen the price band when volatility is high",
      [lowRep, highRep],
      { topK: 2, trustWeight: 0.4 }
    );

    expect(results.length).toBe(2);
    expect(results[0].sourceAgentId).toBe("trusted-agent");
    expect(results[0].trustScore).toBe(90);
    // Both have essentially the same similarity; trust is the tiebreaker.
    expect(Math.abs(results[0].similarity - results[1].similarity)).toBeLessThan(1e-9);
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("with trustWeight=0 the two equally-similar memories tie on similarity", async () => {
    const text = { action: "widen_band", reason: "volatility exceeds band" };
    const a = candidate(entry(1, "decision", text), 90, { agentId: "a" });
    const b = candidate(entry(2, "decision", text), 10, { agentId: "b" });
    const results = await recallFromCandidates("widen band volatility", [a, b], {
      topK: 2,
      trustWeight: 0,
    });
    expect(results[0].similarity).toBeCloseTo(results[1].similarity, 9);
  });

  it("a far-more-relevant low-rep memory still beats a barely-relevant high-rep one", async () => {
    const relevant = candidate(
      entry(1, "decision", { reason: "widen the price band because volatility is high" }),
      10,
      { agentId: "low-but-relevant" }
    );
    const irrelevant = candidate(
      entry(2, "observation", { text: "the weather is sunny and the coffee is warm today" }),
      95,
      { agentId: "high-but-irrelevant" }
    );
    // At a semantic-leaning trust weight, a clearly-relevant memory outranks a
    // clearly-irrelevant one even when the irrelevant source has top reputation.
    // (At a high trust weight a near-maximal reputation gap can dominate a small
    // similarity gap by design; that is the operator's tunable tradeoff.)
    const results = await recallFromCandidates(
      "why did volatility cause the band to widen",
      [irrelevant, relevant],
      { topK: 2, trustWeight: 0.2 }
    );
    expect(results[0].sourceAgentId).toBe("low-but-relevant");
  });
});

describe("recallFromCandidates: verified-only refusal", () => {
  it("refuses unverified memory by default", async () => {
    const verified = candidate(entry(1, "decision", { reason: "widen band volatility" }), 80, {
      verified: true,
      agentId: "good",
    });
    const tampered = candidate(entry(2, "decision", { reason: "widen band volatility" }), 80, {
      verified: false,
      agentId: "tampered",
    });
    const results = await recallFromCandidates("widen band volatility", [verified, tampered], {
      topK: 5,
    });
    expect(results.every((r) => r.verified)).toBe(true);
    expect(results.some((r) => r.sourceAgentId === "tampered")).toBe(false);
  });

  it("includes unverified when requireVerified=false", async () => {
    const tampered = candidate(entry(2, "decision", { reason: "widen band volatility" }), 80, {
      verified: false,
      agentId: "tampered",
    });
    const results = await recallFromCandidates("widen band volatility", [tampered], {
      topK: 5,
      requireVerified: false,
    });
    expect(results.length).toBe(1);
    expect(results[0].verified).toBe(false);
  });
});

describe("recallFromCandidates: kind filter", () => {
  it("restricts to requested kinds", async () => {
    const dec = candidate(entry(1, "decision", { reason: "widen band" }), 50);
    const obs = candidate(entry(2, "observation", { text: "widen band" }), 50);
    const results = await recallFromCandidates("widen band", [dec, obs], {
      topK: 5,
      kinds: ["decision"],
    });
    expect(results.every((r) => r.entry.kind === "decision")).toBe(true);
  });
});
