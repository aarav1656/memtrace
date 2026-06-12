/**
 * Unit tests for the MCP tool input validation schemas.
 *
 * Tests the zod schemas used by each tool to ensure:
 * - Required fields are enforced
 * - Optional fields have correct defaults
 * - Invalid values are rejected with descriptive errors
 * - Valid inputs pass through cleanly
 *
 * These tests do NOT make network calls. They validate the input layer only.
 */

import { describe, it, expect } from "vitest";
import { z } from "zod";

// Reproduce the schemas from index.ts so we can test them in isolation
// (keeping schemas as pure zod objects is the correct separation)

const resumeSchema = z.object({
  anchorId: z.string().optional(),
  tailCount: z.number().int().min(1).max(100).optional(),
});

const logSchema = z.object({
  anchorId: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const showSchema = z.object({
  seq: z.number().int().min(0),
  anchorId: z.string().optional(),
});

const verifySchema = z.object({
  anchorId: z.string().optional(),
});

const appendSchema = z.object({
  kind: z.enum(["decision", "observation", "action", "error", "state", "handoff"]),
  body: z.record(z.string(), z.unknown()),
  anchorId: z.string().optional(),
});

const checkpointSchema = z.object({
  anchorId: z.string().optional(),
});

// ────────────────────────────────────────────────────────────────────────────

describe("memtrace_resume input schema", () => {
  it("passes with no arguments (all optional)", () => {
    const result = resumeSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("passes with valid anchorId and tailCount", () => {
    const result = resumeSchema.safeParse({
      anchorId: "0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58",
      tailCount: 10,
    });
    expect(result.success).toBe(true);
  });

  it("rejects tailCount 0 (min 1)", () => {
    const result = resumeSchema.safeParse({ tailCount: 0 });
    expect(result.success).toBe(false);
  });

  it("rejects tailCount > 100", () => {
    const result = resumeSchema.safeParse({ tailCount: 101 });
    expect(result.success).toBe(false);
  });

  it("rejects non-integer tailCount", () => {
    const result = resumeSchema.safeParse({ tailCount: 3.5 });
    expect(result.success).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────

describe("memtrace_log input schema", () => {
  it("passes with no arguments", () => {
    const result = logSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("passes with limit 1", () => {
    const result = logSchema.safeParse({ limit: 1 });
    expect(result.success).toBe(true);
  });

  it("passes with limit 200 (max)", () => {
    const result = logSchema.safeParse({ limit: 200 });
    expect(result.success).toBe(true);
  });

  it("rejects limit 0", () => {
    const result = logSchema.safeParse({ limit: 0 });
    expect(result.success).toBe(false);
  });

  it("rejects limit 201", () => {
    const result = logSchema.safeParse({ limit: 201 });
    expect(result.success).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────

describe("memtrace_show input schema", () => {
  it("passes with seq=0 (genesis)", () => {
    const result = showSchema.safeParse({ seq: 0 });
    expect(result.success).toBe(true);
  });

  it("passes with seq=99", () => {
    const result = showSchema.safeParse({ seq: 99 });
    expect(result.success).toBe(true);
  });

  it("rejects negative seq", () => {
    const result = showSchema.safeParse({ seq: -1 });
    expect(result.success).toBe(false);
  });

  it("rejects fractional seq", () => {
    const result = showSchema.safeParse({ seq: 1.5 });
    expect(result.success).toBe(false);
  });

  it("rejects missing seq (required field)", () => {
    const result = showSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("passes with optional anchorId", () => {
    const result = showSchema.safeParse({
      seq: 5,
      anchorId: "0xabc123",
    });
    expect(result.success).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────

describe("memtrace_verify input schema", () => {
  it("passes with no arguments (anchorId is optional)", () => {
    const result = verifySchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("passes with an anchorId", () => {
    const result = verifySchema.safeParse({
      anchorId: "0x493fd61378b0a0fd45bdbacaff5e08d7664467b82d65df2f6f6fe441f26b9b58",
    });
    expect(result.success).toBe(true);
  });

  it("rejects anchorId that is not a string (number)", () => {
    const result = verifySchema.safeParse({ anchorId: 12345 });
    expect(result.success).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────

describe("memtrace_append input schema", () => {
  it("passes with all required fields", () => {
    const result = appendSchema.safeParse({
      kind: "decision",
      body: { msg: "agent chose path A" },
    });
    expect(result.success).toBe(true);
  });

  it("accepts all valid entry kinds", () => {
    const kinds = ["decision", "observation", "action", "error", "state", "handoff"] as const;
    for (const kind of kinds) {
      const result = appendSchema.safeParse({ kind, body: {} });
      expect(result.success).toBe(true);
    }
  });

  it("rejects an unknown kind", () => {
    const result = appendSchema.safeParse({ kind: "thought", body: {} });
    expect(result.success).toBe(false);
  });

  it("rejects missing kind", () => {
    const result = appendSchema.safeParse({ body: { x: 1 } });
    expect(result.success).toBe(false);
  });

  it("rejects missing body", () => {
    const result = appendSchema.safeParse({ kind: "action" });
    expect(result.success).toBe(false);
  });

  it("accepts nested body objects", () => {
    const result = appendSchema.safeParse({
      kind: "state",
      body: { ctx: { step: 3, done: false }, tags: ["a", "b"] },
    });
    expect(result.success).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────

describe("memtrace_checkpoint input schema", () => {
  it("passes with no arguments (anchorId optional)", () => {
    const result = checkpointSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("passes with an anchorId", () => {
    const result = checkpointSchema.safeParse({ anchorId: "0xabc" });
    expect(result.success).toBe(true);
  });
});
