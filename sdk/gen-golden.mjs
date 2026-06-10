#!/usr/bin/env node
// Generates sdk/fixtures/chain-golden.jsonl
// Run: node sdk/gen-golden.mjs > sdk/fixtures/chain-golden.jsonl
import { blake2b } from "./node_modules/@noble/hashes/blake2b.js";

const GENESIS_PREV = "0000000000000000000000000000000000000000000000000000000000000000";

function canonicalJson(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const keys = Object.keys(value).sort();
  const pairs = keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  return `{${pairs.join(",")}}`;
}

function blake2b256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const hash = blake2b(bytes, { dkLen: 32 });
  return Buffer.from(hash).toString("hex");
}

function computeEntryHash(entry) {
  const forHash = {
    seq: entry.seq,
    ts: entry.ts,
    session: entry.session,
    kind: entry.kind,
    body: entry.body,
    prev: entry.prev,
  };
  return blake2b256Hex(canonicalJson(forHash));
}

function buildEntry(seq, ts, session, kind, body, previousHash) {
  const prev = seq === 0 ? GENESIS_PREV : previousHash;
  const withoutHash = { seq, ts, session, kind, body, prev };
  const hash = computeEntryHash(withoutHash);
  return { ...withoutHash, hash };
}

const kinds = ["decision", "observation", "action", "error", "state", "handoff"];
const bodies = [
  { signal: "buy", confidence: 0.85, asset: "BTC" },
  { price: 67342.50, spread: 12.5, source: "pyth" },
  { order_id: "ord-001", side: "bid", qty: 0.1 },
  { message: "RPC timeout", code: 504 },
  { position: { asset: "BTC", entry: 67342.50, qty: 0.1 } },
  { from: "agent-a", reason: "session transfer", to: "agent-b" },
  { asset: "ETH", confidence: 0.62, signal: "hold" },
  { price: 3821.75, source: "pyth", spread: 8.2 },
  { order_id: "ord-002", qty: 0.5, side: "ask" },
  { code: 400, message: "Insufficient balance" },
  { position: { asset: "ETH", entry: 3821.75, qty: 0.5 } },
  { asset: "SOL", confidence: 0.91, signal: "sell" },
  { price: 142.30, source: "pyth", spread: 0.45 },
  { order_id: "ord-003", qty: 10, side: "ask" },
  { fill_price: 142.28, message: "Order filled", qty: 10 },
  { open_positions: ["BTC", "ETH"], total_value_usd: 19000.25 },
  { asset: "SUI", confidence: 0.78, signal: "buy" },
  { price: 3.42, source: "pyth", spread: 0.012 },
  { order_id: "ord-004", qty: 100, side: "bid" },
  { fills: 3, summary: "session end", total_decisions: 10 },
];

const BASE_TS = 1718064000000;
let lastHash = GENESIS_PREV;
for (let i = 0; i < 20; i++) {
  const session = i < 10 ? "s-1" : "s-2";
  const kind = kinds[i % kinds.length];
  const body = bodies[i];
  const entry = buildEntry(i, BASE_TS + i * 1000, session, kind, body, lastHash);
  process.stdout.write(JSON.stringify(entry) + "\n");
  lastHash = entry.hash;
}
