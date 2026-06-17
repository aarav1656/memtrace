/**
 * reputation.ts: On-chain agent reputation scoring for MemTrace.
 *
 * Every input is independently recomputable from public Sui + Walrus data.
 * No opaque weights, no off-chain data, no operator-controlled inputs.
 *
 * Formula (total 0-100):
 *   entry_score      = min(entryCount / 1000, 1) * 40   [max 40]
 *   checkpoint_score = min(checkpointCount / 20, 1) * 25 [max 25]
 *   session_score    = min(sessionCount / 10, 1) * 15    [max 15]
 *   recency_score    = max(0, 15 - ageHours * 0.5)       [max 15, decays to 0 after 30h]
 *   integrity_score  = chainIntegrityClean ? 5 : 0        [binary, 5]
 *   total = sum, rounded to nearest integer
 *
 * To verify a score yourself:
 *   1. Read entryCount, sessionCount from sui_getObject on the anchor ID
 *   2. Count Checkpoint events for the anchor (queryCheckpointEvents)
 *   3. Compute ageHours from the most recent Checkpoint event ts
 *   4. Fetch the latest blob from WALRUS_AGGREGATOR/v1/blobs/<latestBlobId>
 *      and run verifyChain() over the JSONL entries
 *   5. Plug into the formula above
 */

export interface ReputationBreakdown {
  entryScore: number;
  checkpointScore: number;
  sessionScore: number;
  recencyScore: number;
  integrityScore: number;
  total: number;
}

export interface ReputationInput {
  entryCount: number;
  checkpointCount: number;
  sessionCount: number;
  /** Unix ms timestamp of most recent checkpoint (0 if no checkpoints). */
  latestCheckpointMs: number;
  /** Result of verifyChain() over the latest blob segment. true = clean. */
  chainIntegrityClean: boolean;
}

export interface ReputationResult {
  score: number;
  breakdown: ReputationBreakdown;
  isLive: boolean;
  ageHours: number;
}

/** An agent is "live" if its most recent checkpoint is < 1 hour old. */
const LIVE_THRESHOLD_MS = 60 * 60 * 1000;

export function computeReputation(input: ReputationInput): ReputationResult {
  const {
    entryCount,
    checkpointCount,
    sessionCount,
    latestCheckpointMs,
    chainIntegrityClean,
  } = input;

  const now = Date.now();
  const ageMs = latestCheckpointMs > 0 ? now - latestCheckpointMs : Infinity;
  const ageHours = ageMs === Infinity ? Infinity : ageMs / (1000 * 60 * 60);
  const isLive = ageMs < LIVE_THRESHOLD_MS;

  const entryScore = Math.min(entryCount / 1000, 1) * 40;
  const checkpointScore = Math.min(checkpointCount / 20, 1) * 25;
  const sessionScore = Math.min(sessionCount / 10, 1) * 15;
  const recencyScore = Math.max(0, 15 - (isFinite(ageHours) ? ageHours * 0.5 : 30));
  const integrityScore = chainIntegrityClean ? 5 : 0;

  const rawTotal = entryScore + checkpointScore + sessionScore + recencyScore + integrityScore;
  const total = Math.round(Math.min(100, Math.max(0, rawTotal)));

  return {
    score: total,
    isLive,
    ageHours: isFinite(ageHours) ? ageHours : -1,
    breakdown: {
      entryScore: Math.round(entryScore * 10) / 10,
      checkpointScore: Math.round(checkpointScore * 10) / 10,
      sessionScore: Math.round(sessionScore * 10) / 10,
      recencyScore: Math.round(recencyScore * 10) / 10,
      integrityScore,
      total,
    },
  };
}
