/**
 * walrus.test.ts: Unit tests for the Walrus HTTP client error paths.
 *
 * Tests that errors propagated to callers always carry the [walrus] prefix,
 * exercising real failed network calls (invalid hostname) with a low retry count
 * so the test runs fast.
 */

import { describe, it, expect } from "vitest";
import { walrusPublish, walrusFetch } from "./walrus.js";

const UNREACHABLE_CFG = {
  publisherUrl: "http://walrus-invalid-host-that-does-not-exist.internal",
  aggregatorUrl: "http://walrus-invalid-host-that-does-not-exist.internal",
  epochs: 1,
};

describe("walrusPublish error prefix", () => {
  it("thrown error message starts with [walrus] after retry exhaustion", async () => {
    await expect(
      walrusPublish(UNREACHABLE_CFG, new TextEncoder().encode("test"), 0)
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      return err.message.startsWith("[walrus]");
    });
  }, 10_000);

  it("thrown error carries the cause (original network error)", async () => {
    await expect(
      walrusPublish(UNREACHABLE_CFG, new TextEncoder().encode("test"), 0)
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      return err.cause !== undefined && err.cause !== null;
    });
  }, 10_000);

  it("thrown error message includes attempt count", async () => {
    await expect(
      walrusPublish(UNREACHABLE_CFG, new TextEncoder().encode("test"), 1)
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      // retries=1 means 2 attempts total
      return err.message.includes("2 attempts");
    });
  }, 15_000);
});

describe("walrusFetch error prefix", () => {
  it("thrown error message starts with [walrus] after retry exhaustion", async () => {
    await expect(
      walrusFetch(UNREACHABLE_CFG, "some-blob-id", 0)
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      return err.message.startsWith("[walrus]");
    });
  }, 10_000);

  it("thrown error carries the cause (original network error)", async () => {
    await expect(
      walrusFetch(UNREACHABLE_CFG, "some-blob-id", 0)
    ).rejects.toSatisfy((err: unknown) => {
      if (!(err instanceof Error)) return false;
      return err.cause !== undefined && err.cause !== null;
    });
  }, 10_000);
});
