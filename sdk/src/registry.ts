/**
 * registry.ts: SDK client for the on-chain AgentRegistry.
 *
 * The AgentRegistry is an opt-in identity layer. Agents register their
 * TraceAnchor to be discoverable. Track-record data (entry_count, etc.)
 * lives in each TraceAnchor, not here, so nothing stored in the registry
 * can be self-inflated.
 *
 * Usage:
 *   const entries = await readRegistryEntries(client, registryId);
 *   const registered = await isRegistered(client, registryId, anchorId);
 *   const digest = await registerAnchor(cfg, client, anchorId, registryId);
 */

import { SuiClient } from "@mysten/sui/client";
import { Transaction } from "@mysten/sui/transactions";
import type { AnchorConfig } from "./anchor.js";

export interface AgentRegistryEntry {
  anchorId: string;
  agentId: string;
  owner: string;
  registeredMs: number;
}

export interface AgentRegistrySummary {
  registryId: string;
  count: number;
  entries: AgentRegistryEntry[];
}

const SUI_CLOCK = "0x6";
const RETRY_ATTEMPTS = 4;
const RETRY_BASE_MS = 1000;

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Read the AgentRegistry shared object and return all registered entries.
 * Reads the `agents` Table via dynamic fields.
 */
export async function readRegistryEntries(
  client: SuiClient,
  registryId: string
): Promise<AgentRegistrySummary> {
  for (let attempt = 0; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      // Read the registry object itself to get the count
      const obj = await client.getObject({
        id: registryId,
        options: { showContent: true },
      });

      const content = obj.data?.content;
      if (!content || content.dataType !== "moveObject") {
        throw new Error(
          `[registry] object ${registryId} is not an AgentRegistry (no move content)`
        );
      }

      const f = content.fields as Record<string, unknown>;
      const count = Number(f["count"] ?? 0);

      // agents is a Table; read its dynamic fields to get all entries
      const tableField = f["agents"] as { fields?: { id?: { id?: string } } } | undefined;
      const tableId =
        (tableField as Record<string, unknown>)?.["id"] as string | undefined ||
        ((tableField as { fields?: { id?: { id?: string } } })?.fields?.id?.id as string | undefined);

      if (!tableId) {
        // Registry exists but table ID not readable via this path; try dynamic fields on registry
        return { registryId, count, entries: [] };
      }

      // Query dynamic fields of the Table object
      const dynFields = await client.getDynamicFields({ parentId: tableId });
      const entries: AgentRegistryEntry[] = [];

      for (const field of dynFields.data) {
        try {
          const fieldObj = await client.getDynamicFieldObject({
            parentId: tableId,
            name: { type: field.name.type, value: field.name.value },
          });
          const fieldContent = fieldObj.data?.content;
          if (!fieldContent || fieldContent.dataType !== "moveObject") continue;
          const ff = fieldContent.fields as Record<string, unknown>;
          // The entry is nested in the "value" field of the dynamic field object
          const valueField = ff["value"] as Record<string, unknown> | undefined;
          if (!valueField) continue;

          // anchor_id is stored as an ID, which comes back as a string or { bytes: string }
          let anchorId = "";
          const rawAid = valueField["anchor_id"];
          if (typeof rawAid === "string") {
            anchorId = rawAid;
          } else if (rawAid && typeof rawAid === "object") {
            anchorId = (rawAid as { bytes?: string }).bytes ?? String(rawAid);
          }

          entries.push({
            anchorId: anchorId.startsWith("0x") ? anchorId : `0x${anchorId}`,
            agentId: String(valueField["agent_id"] ?? ""),
            owner: String(valueField["owner"] ?? ""),
            registeredMs: Number(valueField["registered_ms"] ?? 0),
          });
        } catch (e) {
          console.error("[registry] failed to read dynamic field:", e);
        }
      }

      return { registryId, count, entries };
    } catch (err) {
      if (attempt === RETRY_ATTEMPTS) {
        console.error("[registry] readRegistryEntries failed after retries:", err);
        throw err;
      }
      const backoff = RETRY_BASE_MS * Math.pow(2, attempt);
      console.error(
        `[registry] readRegistryEntries attempt ${attempt + 1} failed, retrying in ${backoff}ms`
      );
      await sleep(backoff);
    }
  }
  throw new Error("[registry] readRegistryEntries: exhausted retries");
}

/**
 * Query AgentRegistered events on the new package to discover registered anchor IDs.
 * This is a lighter alternative to reading Table dynamic fields and works even
 * when the Table structure is tricky to traverse directly.
 */
export async function queryRegisteredEvents(
  client: SuiClient,
  packageId: string,
  limit = 100
): Promise<AgentRegistryEntry[]> {
  const events = await client.queryEvents({
    query: {
      MoveEventType: `${packageId}::registry::AgentRegistered`,
    },
    limit,
    order: "descending",
  });

  // Deduplicate by anchorId: keep the most recent registration event
  const byAnchor = new Map<string, AgentRegistryEntry>();
  for (const ev of events.data) {
    const fields = ev.parsedJson as Record<string, unknown>;
    let anchorId = String(fields["anchor_id"] ?? "");
    if (!anchorId.startsWith("0x")) anchorId = `0x${anchorId}`;
    if (!byAnchor.has(anchorId)) {
      byAnchor.set(anchorId, {
        anchorId,
        agentId: String(fields["agent_id"] ?? ""),
        owner: String(fields["owner"] ?? ""),
        registeredMs: Number(ev.timestampMs ?? 0),
      });
    }
  }

  return Array.from(byAnchor.values());
}

/**
 * Register an anchor in the AgentRegistry.
 * Builds and executes the `register` transaction.
 * Returns the transaction digest.
 */
export async function registerAnchor(
  cfg: AnchorConfig,
  client: SuiClient,
  registryId: string
): Promise<string> {
  const tx = new Transaction();
  tx.moveCall({
    target: `${cfg.packageId}::registry::register`,
    arguments: [
      tx.object(registryId),
      tx.object(cfg.anchorId),
      tx.object(cfg.capId),
      tx.object(SUI_CLOCK),
    ],
  });

  const result = await client.signAndExecuteTransaction({
    signer: cfg.signer,
    transaction: tx,
    options: { showEffects: true, showEvents: true },
  });

  if (result.effects?.status?.status !== "success") {
    throw new Error(
      `[registry] register tx failed: ${JSON.stringify(result.effects?.status)}`
    );
  }

  console.log(
    `[registry] registered anchor ${cfg.anchorId} in registry ${registryId}: digest=${result.digest}`
  );
  return result.digest;
}

/**
 * Check if an anchor is registered by querying AgentRegistered events.
 * Fast check that avoids Table dynamic field traversal.
 */
export async function isRegistered(
  client: SuiClient,
  packageId: string,
  anchorId: string
): Promise<boolean> {
  const entries = await queryRegisteredEvents(client, packageId, 100);
  const norm = (s: string) => s.toLowerCase().replace(/^0x/, "");
  return entries.some((e) => norm(e.anchorId) === norm(anchorId));
}
