"""
walrus.py: Walrus publisher/aggregator client (stdlib-only, no third-party deps).

Mirrors sdk/src/walrus.ts: PUT bytes to the publisher, read the blob id from
newlyCreated.blobObject.blobId (or alreadyCertified.blobId), GET from the
aggregator by blob id. Retries with exponential backoff on transient errors.
Stdlib urllib keeps `pip install memtrace-sui` dependency-free (no supply-chain surface).
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass

DEFAULT_RETRY_ATTEMPTS = 4
RETRY_BASE_MS = 500


@dataclass
class WalrusConfig:
    publisher_url: str = "https://publisher.walrus-testnet.walrus.space"
    aggregator_url: str = "https://aggregator.walrus-testnet.walrus.space"
    epochs: int = 1


def walrus_publish(
    cfg: WalrusConfig, data: bytes | str, retries: int = DEFAULT_RETRY_ATTEMPTS
) -> str:
    """Publish bytes/str to Walrus, return the base64url blob id."""
    if isinstance(data, str):
        data = data.encode("utf-8")
    url = f"{cfg.publisher_url}/v1/blobs?epochs={cfg.epochs}"
    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(
                url,
                data=data,
                method="PUT",
                headers={
                    "content-type": "application/octet-stream",
                    "User-Agent": "memtrace-py/0.1",
                },
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            blob_id = (
                payload.get("newlyCreated", {}).get("blobObject", {}).get("blobId")
                or payload.get("alreadyCertified", {}).get("blobId")
            )
            if not blob_id:
                raise RuntimeError(f"[walrus] publish: missing blobId in {payload}")
            return blob_id
        except Exception as err:  # noqa: BLE001 - retry transient, surface final
            last_err = err
            if attempt == retries:
                print(f"[walrus] publish failed after {retries + 1} attempts: {err}")
                raise
            time.sleep((RETRY_BASE_MS * (2 ** attempt)) / 1000)
    raise RuntimeError(f"[walrus] publish exhausted retries: {last_err}")


def walrus_fetch_text(
    cfg: WalrusConfig, blob_id: str, retries: int = DEFAULT_RETRY_ATTEMPTS
) -> str:
    """Fetch a blob by id from the aggregator, return UTF-8 text."""
    url = f"{cfg.aggregator_url}/v1/blobs/{blob_id}"
    last_err: Exception | None = None
    for attempt in range(retries + 1):
        try:
            # Some aggregator edges (Cloudflare) 403 the default python-urllib UA.
            req = urllib.request.Request(url, headers={"User-Agent": "memtrace-py/0.1"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return resp.read().decode("utf-8")
        except Exception as err:  # noqa: BLE001
            last_err = err
            if attempt == retries:
                print(f"[walrus] fetch failed after {retries + 1} attempts: {err}")
                raise
            time.sleep((RETRY_BASE_MS * (2 ** attempt)) / 1000)
    raise RuntimeError(f"[walrus] fetch exhausted retries: {last_err}")
