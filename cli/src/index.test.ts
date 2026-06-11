/**
 * Unit tests for CLI config resolution (F2/F8 audit findings).
 *
 * Covers the read-only config path that lets an outsider run
 * `memtrace verify --anchor <id> --package <pkg>` with zero env vars,
 * and the precedence order: flag > env > config file.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readConfigReadOnly, loadEnvFile, diffSessions } from "./index.js";

const ANCHOR_FLAG = "0xaaaa000000000000000000000000000000000000000000000000000000000001";
const ANCHOR_ENV = "0xbbbb000000000000000000000000000000000000000000000000000000000002";
const ANCHOR_FILE = "0xcccc000000000000000000000000000000000000000000000000000000000003";
const PKG_FLAG = "0xdddd000000000000000000000000000000000000000000000000000000000004";
const PKG_ENV = "0xeeee000000000000000000000000000000000000000000000000000000000005";

const ENV_KEYS = [
  "MEMTRACE_PACKAGE_ID",
  "TRACE_ANCHOR_ID",
  "TRACE_CAP_ID",
  "SUI_NETWORK",
  "WALRUS_PUBLISHER",
  "WALRUS_AGGREGATOR",
  "WALRUS_EPOCHS",
];

let saved: Record<string, string | undefined>;
let tmp: string;

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  tmp = mkdtempSync(join(tmpdir(), "memtrace-cli-test-"));
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("readConfigReadOnly", () => {
  it("works with flags only, no env, no config file (outsider flow)", () => {
    const cfg = readConfigReadOnly({
      anchorFlag: ANCHOR_FLAG,
      packageFlag: PKG_FLAG,
      configPath: join(tmp, "absent.json"),
    });
    expect(cfg.anchorId).toBe(ANCHOR_FLAG);
    expect(cfg.packageId).toBe(PKG_FLAG);
    expect(cfg.network).toBe("testnet");
    expect(cfg.aggregatorUrl).toContain("walrus");
  });

  it("never requires TRACE_CAP_ID", () => {
    expect(() =>
      readConfigReadOnly({
        anchorFlag: ANCHOR_FLAG,
        packageFlag: PKG_FLAG,
        configPath: join(tmp, "absent.json"),
      })
    ).not.toThrow();
  });

  it("flag wins over env", () => {
    process.env["TRACE_ANCHOR_ID"] = ANCHOR_ENV;
    process.env["MEMTRACE_PACKAGE_ID"] = PKG_ENV;
    const cfg = readConfigReadOnly({
      anchorFlag: ANCHOR_FLAG,
      packageFlag: PKG_FLAG,
      configPath: join(tmp, "absent.json"),
    });
    expect(cfg.anchorId).toBe(ANCHOR_FLAG);
    expect(cfg.packageId).toBe(PKG_FLAG);
  });

  it("env wins over config file", () => {
    process.env["TRACE_ANCHOR_ID"] = ANCHOR_ENV;
    process.env["MEMTRACE_PACKAGE_ID"] = PKG_ENV;
    const configPath = join(tmp, ".memtrace.json");
    writeFileSync(
      configPath,
      JSON.stringify({ anchorId: ANCHOR_FILE, packageId: PKG_FLAG, network: "testnet" })
    );
    const cfg = readConfigReadOnly({ configPath });
    expect(cfg.anchorId).toBe(ANCHOR_ENV);
    expect(cfg.packageId).toBe(PKG_ENV);
  });

  it("falls back to config file when no flag or env", () => {
    const configPath = join(tmp, ".memtrace.json");
    writeFileSync(
      configPath,
      JSON.stringify({ anchorId: ANCHOR_FILE, packageId: PKG_FLAG, network: "mainnet" })
    );
    const cfg = readConfigReadOnly({ configPath });
    expect(cfg.anchorId).toBe(ANCHOR_FILE);
    expect(cfg.network).toBe("mainnet");
  });

  it("throws an actionable error when package id is missing", () => {
    expect(() =>
      readConfigReadOnly({ anchorFlag: ANCHOR_FLAG, configPath: join(tmp, "absent.json") })
    ).toThrow(/--package/);
  });

  it("throws an actionable error when anchor id is missing", () => {
    expect(() =>
      readConfigReadOnly({ packageFlag: PKG_FLAG, configPath: join(tmp, "absent.json") })
    ).toThrow(/--anchor/);
  });

  it("tolerates a malformed config file when flags are provided", () => {
    const configPath = join(tmp, ".memtrace.json");
    writeFileSync(configPath, "{not json");
    const cfg = readConfigReadOnly({
      anchorFlag: ANCHOR_FLAG,
      packageFlag: PKG_FLAG,
      configPath,
    });
    expect(cfg.anchorId).toBe(ANCHOR_FLAG);
  });
});

describe("loadEnvFile", () => {
  it("loads key=value pairs without overwriting existing env", () => {
    process.env["MEMTRACE_PACKAGE_ID"] = PKG_ENV;
    writeFileSync(
      join(tmp, ".env"),
      `# comment\nMEMTRACE_PACKAGE_ID=${PKG_FLAG}\nTRACE_ANCHOR_ID=${ANCHOR_FILE}\n`
    );
    loadEnvFile(tmp);
    expect(process.env["MEMTRACE_PACKAGE_ID"]).toBe(PKG_ENV); // not overwritten
    expect(process.env["TRACE_ANCHOR_ID"]).toBe(ANCHOR_FILE); // newly loaded
  });

  it("is a no-op when .env is absent", () => {
    expect(() => loadEnvFile(tmp)).not.toThrow();
  });
});

describe("diffSessions", () => {
  const e = (kind: string, body: unknown, seq: number) => ({ kind, body, seq });

  it("returns null for entry-for-entry identical sessions", () => {
    const a = [e("decision", { x: 1 }, 0), e("action", { y: 2 }, 1)];
    const b = [e("decision", { x: 1 }, 100), e("action", { y: 2 }, 101)];
    expect(diffSessions(a, b)).toBeNull();
  });

  it("finds the first kind divergence", () => {
    const a = [e("decision", { x: 1 }, 0), e("action", {}, 1)];
    const b = [e("decision", { x: 1 }, 50), e("error", {}, 51)];
    expect(diffSessions(a, b)).toEqual({ index: 1, reason: "kind: action vs error" });
  });

  it("finds a body divergence regardless of key order", () => {
    const a = [e("decision", { x: 1, y: 2 }, 0)];
    const b = [e("decision", { y: 2, x: 1 }, 9)];
    expect(diffSessions(a, b)).toBeNull(); // canonical JSON, key order irrelevant
    const c = [e("decision", { x: 1, y: 3 }, 9)];
    expect(diffSessions(a, c)).toEqual({ index: 0, reason: "body differs" });
  });

  it("reports a length divergence past the common prefix", () => {
    const a = [e("decision", { x: 1 }, 0)];
    const b = [e("decision", { x: 1 }, 7), e("action", {}, 8)];
    expect(diffSessions(a, b)).toEqual({
      index: 1,
      reason: "length: session A has 1 entries, session B has 2",
    });
  });
});
