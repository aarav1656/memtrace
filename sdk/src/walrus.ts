/**
 * walrus.ts: Walrus publisher/aggregator HTTP client for MemTrace.
 *
 * Based on the S1 spike findings (KNOWN-RPC-ISSUES.md #3, #4):
 * - Blob IDs are base64url (RFC 4648, no padding), returned in newlyCreated.blobObject.blobId
 * - alreadyCertified.blobId is the fallback if the same content was already published
 * - Aggregator accepts the base64url string directly in the URL path (no URL encoding needed)
 * - Publisher can handle up to 1MB+ blobs without rate limits on testnet
 * - Publish latency ~10s for 1MB; retry with backoff on transient errors
 */

const DEFAULT_RETRY_ATTEMPTS = 4;
const RETRY_BASE_MS = 500;

interface WalrusConfig {
  publisherUrl: string;
  aggregatorUrl: string;
  epochs: number;
}

interface PublisherResponse {
  newlyCreated?: {
    blobObject?: {
      blobId?: string;
      id?: string;
    };
  };
  alreadyCertified?: {
    blobId?: string;
  };
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Publish bytes to Walrus publisher with retry + exponential backoff.
 * Returns the blob ID (base64url string).
 */
export async function walrusPublish(
  cfg: WalrusConfig,
  data: Uint8Array | string,
  retries = DEFAULT_RETRY_ATTEMPTS
): Promise<string> {
  const url = `${cfg.publisherUrl}/v1/blobs?epochs=${cfg.epochs}`;
  const body: BodyInit = typeof data === "string" ? data : (data as unknown as BodyInit);

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "PUT",
        body,
        headers: { "content-type": "application/octet-stream" },
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`walrus publisher HTTP ${res.status}: ${text}`);
      }

      const json = (await res.json()) as PublisherResponse;
      const blobId =
        json.newlyCreated?.blobObject?.blobId ?? json.alreadyCertified?.blobId;

      if (!blobId) {
        throw new Error(
          `[walrus] publish: missing blobId in response: ${JSON.stringify(json)}`
        );
      }

      return blobId;
    } catch (err) {
      if (attempt === retries) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[walrus] publish failed after ${retries + 1} attempts:`, err);
        throw new Error(
          `[walrus] publish failed after ${retries + 1} attempts: ${message}`,
          { cause: err }
        );
      }
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.error(
        `[walrus] publish attempt ${attempt + 1} failed, retrying in ${backoff}ms:`,
        err
      );
      await sleep(backoff);
    }
  }
  // Unreachable but satisfies TypeScript
  throw new Error("[walrus] publish: exhausted retries");
}

/**
 * Fetch a blob from the Walrus aggregator by its base64url blob ID.
 * Returns raw bytes.
 */
export async function walrusFetch(
  cfg: WalrusConfig,
  blobId: string,
  retries = DEFAULT_RETRY_ATTEMPTS
): Promise<Uint8Array> {
  const url = `${cfg.aggregatorUrl}/v1/blobs/${blobId}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url);

      if (!res.ok) {
        const text = await res.text();
        throw new Error(`walrus aggregator HTTP ${res.status}: ${text}`);
      }

      const buf = await res.arrayBuffer();
      return new Uint8Array(buf);
    } catch (err) {
      if (attempt === retries) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[walrus] fetch failed after ${retries + 1} attempts:`, err);
        throw new Error(
          `[walrus] fetch failed after ${retries + 1} attempts: ${message}`,
          { cause: err }
        );
      }
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.error(
        `[walrus] fetch attempt ${attempt + 1} failed, retrying in ${backoff}ms:`,
        err
      );
      await sleep(backoff);
    }
  }
  throw new Error("[walrus] fetch: exhausted retries");
}

/**
 * Fetch a blob and return it as a UTF-8 string.
 */
export async function walrusFetchText(
  cfg: WalrusConfig,
  blobId: string,
  retries = DEFAULT_RETRY_ATTEMPTS
): Promise<string> {
  const bytes = await walrusFetch(cfg, blobId, retries);
  return new TextDecoder("utf-8").decode(bytes);
}

export type { WalrusConfig };
