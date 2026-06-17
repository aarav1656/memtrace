import { describe, it, expect } from "vitest";
import { computeReputation } from "./reputation.js";

describe("computeReputation", () => {
  it("returns 0 for a brand-new anchor with no activity", () => {
    const result = computeReputation({
      entryCount: 0,
      checkpointCount: 0,
      sessionCount: 0,
      latestCheckpointMs: 0,
      chainIntegrityClean: false,
    });
    expect(result.score).toBe(0);
    expect(result.isLive).toBe(false);
  });

  it("returns 100 for a fully-saturated live agent with clean chain", () => {
    const result = computeReputation({
      entryCount: 1000,
      checkpointCount: 20,
      sessionCount: 10,
      latestCheckpointMs: Date.now() - 60_000, // 1 minute ago
      chainIntegrityClean: true,
    });
    expect(result.score).toBe(100);
    expect(result.isLive).toBe(true);
  });

  it("marks agent live when checkpoint is < 1h old", () => {
    const result = computeReputation({
      entryCount: 0,
      checkpointCount: 1,
      sessionCount: 1,
      latestCheckpointMs: Date.now() - 30 * 60_000, // 30 minutes ago
      chainIntegrityClean: true,
    });
    expect(result.isLive).toBe(true);
  });

  it("marks agent stale when checkpoint is > 1h old", () => {
    const result = computeReputation({
      entryCount: 0,
      checkpointCount: 1,
      sessionCount: 1,
      latestCheckpointMs: Date.now() - 2 * 60 * 60_000, // 2 hours ago
      chainIntegrityClean: true,
    });
    expect(result.isLive).toBe(false);
  });

  it("caps entry_score at 40 for entryCount >= 1000", () => {
    const a = computeReputation({
      entryCount: 1000,
      checkpointCount: 0,
      sessionCount: 0,
      latestCheckpointMs: 0,
      chainIntegrityClean: false,
    });
    const b = computeReputation({
      entryCount: 5000,
      checkpointCount: 0,
      sessionCount: 0,
      latestCheckpointMs: 0,
      chainIntegrityClean: false,
    });
    expect(a.breakdown.entryScore).toBe(40);
    expect(b.breakdown.entryScore).toBe(40);
  });

  it("recency_score decays to 0 after 30 hours", () => {
    const result = computeReputation({
      entryCount: 0,
      checkpointCount: 0,
      sessionCount: 0,
      latestCheckpointMs: Date.now() - 30 * 60 * 60_000,
      chainIntegrityClean: false,
    });
    expect(result.breakdown.recencyScore).toBe(0);
  });

  it("integrity_score is 5 when chain is clean, 0 when not", () => {
    const clean = computeReputation({
      entryCount: 0,
      checkpointCount: 0,
      sessionCount: 0,
      latestCheckpointMs: 0,
      chainIntegrityClean: true,
    });
    const tampered = computeReputation({
      entryCount: 0,
      checkpointCount: 0,
      sessionCount: 0,
      latestCheckpointMs: 0,
      chainIntegrityClean: false,
    });
    expect(clean.breakdown.integrityScore).toBe(5);
    expect(tampered.breakdown.integrityScore).toBe(0);
  });

  it("total score never exceeds 100", () => {
    const result = computeReputation({
      entryCount: 99999,
      checkpointCount: 99999,
      sessionCount: 99999,
      latestCheckpointMs: Date.now(),
      chainIntegrityClean: true,
    });
    expect(result.score).toBeLessThanOrEqual(100);
  });

  it("breakdown components sum to total", () => {
    const result = computeReputation({
      entryCount: 500,
      checkpointCount: 10,
      sessionCount: 5,
      latestCheckpointMs: Date.now() - 60 * 60_000 * 3, // 3h ago
      chainIntegrityClean: true,
    });
    const { entryScore, checkpointScore, sessionScore, recencyScore, integrityScore } =
      result.breakdown;
    const sum = entryScore + checkpointScore + sessionScore + recencyScore + integrityScore;
    expect(result.score).toBe(Math.round(sum));
  });
});
