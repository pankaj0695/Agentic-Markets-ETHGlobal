/**
 * CredETH treasury events from the bridge (WP8): the bridge is not a KYA agent, so it cannot hold an MCP access
 * token; it posts to `POST /operator/events` with the operator token instead, and the event goes through the same
 * `record` path (local store + HCS) as every tool. Each event carries a `key` (e.g. `baseTx:logIndex`); a repeated key
 * returns the stored event instead of recording it twice.
 */
import { z } from "zod";
import type { AuditEvent } from "@credeth/engine";
import { record } from "./audit.js";
import { ToolError } from "./errors.js";
import type { Orchestrator } from "./types.js";

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const units = z.string().regex(/^\d+$/);

export const TreasuryEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("TreasuryTopUpBridged"),
    key: z.string().min(1).max(200),
    ref: hex32,
    amount: units,
    reviewed: z.boolean(),
    baseTx: hex32,
    baseExplorer: z.url(),
    hederaRecipient: z.string().min(1),
    txId: z.string().min(1),
    hashscan: z.url(),
  }),
  z.object({
    type: z.enum(["TreasuryTopUpRequested", "TreasuryTopUpApproved", "TreasuryTopUpCancelled"]),
    key: z.string().min(1).max(200),
    ref: hex32.optional(),
    amount: units.optional(),
    bloxTxId: units.optional(),
    baseTx: hex32,
    baseExplorer: z.url(),
    account: address.optional(),
  }),
]);

export type TreasuryEvent = z.infer<typeof TreasuryEventSchema>;

export async function recordTreasuryEvent(o: Orchestrator, body: unknown): Promise<{ event: AuditEvent; duplicate: boolean }> {
  const parsed = TreasuryEventSchema.safeParse(body);
  if (!parsed.success) throw new ToolError("BAD_INPUT", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const e = parsed.data;
  const existing = o.events.list().find((x) => x.type === e.type && (x as { key?: unknown }).key === e.key);
  if (existing) return { event: existing, duplicate: true };
  // Two concurrent posts of one key: the second waits for the first instead of recording again.
  const pending = inFlight.get(o) ?? new Map<string, Promise<AuditEvent>>();
  inFlight.set(o, pending);
  const id = `${e.type}:${e.key}`;
  const running = pending.get(id);
  if (running) return { event: await running, duplicate: true };
  const p = record(o, e).finally(() => pending.delete(id));
  pending.set(id, p);
  return { event: await p, duplicate: false };
}

const inFlight = new WeakMap<Orchestrator, Map<string, Promise<AuditEvent>>>();
