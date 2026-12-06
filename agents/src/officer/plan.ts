/**
 * Propose step: the model returns `{"actions":[...]}` from the fixed menu. Each item is validated with zod; an
 * unknown kind or a malformed field drops that item (with the reason, so it lands in the decision record). The
 * model never sees keys or builds calldata: execution maps each kind to one MCP tool or helper in code.
 */
import type { OfficerAction } from "@credeth/engine";
import { z } from "zod";
import type { ChatModel } from "../llm/types.js";
import { parseUsdc } from "./mandate.js";
import { SYSTEM_PROMPT } from "./prompt.js";

export const MAX_ACTIONS_PER_CYCLE = 3;

const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex string");
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be an EVM address");
const rationale = z.string().min(1).max(1_000);
/** Decimal USDC as a string or a number, to 6-decimal units. */
const usdc = z
  .union([z.string(), z.number()])
  .transform((v, ctx) => {
    try {
      return parseUsdc(String(v), "amount");
    } catch (error) {
      ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  });
const slab = z.enum(["low", "medium", "high"]);

const ACTION = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ship_credit"), slabs: z.array(slab).min(1).max(3), sellers: z.array(address).optional(), creditUsdc: usdc, rationale }),
  z.object({ kind: z.literal("dock_strategy"), strategyHash: hex32, rationale }),
  z.object({
    kind: z.literal("place_hold"),
    facilityId: hex32,
    reason: z.string().min(1).max(200),
    evidence: z.array(z.string().min(1).max(200)).max(10),
    rationale,
  }),
  z.object({ kind: z.literal("release_hold"), facilityId: hex32, rationale }),
  z.object({ kind: z.literal("mark_overdue"), receivableId: hex32, rationale }),
  z.object({ kind: z.literal("request_topup"), amountUsdc: usdc, rationale }),
  z.object({ kind: z.literal("buy_data"), service: z.literal("price-feed"), rationale }),
  z.object({ kind: z.literal("no_op"), rationale }),
]);

export type Dropped = { reason: string; item: unknown };
export type Plan = { actions: OfficerAction[]; dropped: Dropped[]; raw: string; model?: string };

/** The first JSON object in `text` (bare, in a code fence, or after some prose). */
function firstJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  for (const candidate of [fenced, text].filter((c): c is string => c !== undefined)) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

/** Keeps only the fields of the menu entry (zod strips extras), with `sellers` dropped when empty. */
function normalise(a: z.infer<typeof ACTION>): OfficerAction {
  if (a.kind === "ship_credit" && (!a.sellers || a.sellers.length === 0)) {
    const { sellers: _sellers, ...rest } = a;
    return rest as OfficerAction;
  }
  return a as OfficerAction;
}

export function parsePlan(text: string): Omit<Plan, "raw" | "model"> {
  const parsed = firstJsonObject(text);
  const items = (parsed as { actions?: unknown } | undefined)?.actions;
  if (!Array.isArray(items)) return { actions: [], dropped: [{ reason: "the reply has no JSON object with an actions array", item: text.slice(0, 500) }] };
  const actions: OfficerAction[] = [];
  const dropped: Dropped[] = [];
  for (const item of items) {
    const r = ACTION.safeParse(item);
    if (!r.success) {
      const kind = (item as { kind?: unknown } | null)?.kind;
      const reason = r.error.issues.map((i) => `${i.path.join(".") || "kind"}: ${i.message}`).join("; ");
      dropped.push({ reason: `invalid ${typeof kind === "string" ? kind : "action"} (${reason})`, item });
    } else if (actions.length >= MAX_ACTIONS_PER_CYCLE) {
      dropped.push({ reason: `a cycle runs at most ${MAX_ACTIONS_PER_CYCLE} actions`, item });
    } else {
      actions.push(normalise(r.data));
    }
  }
  return { actions, dropped };
}

export async function propose(model: ChatModel, situation: string): Promise<Plan> {
  const reply = await model.chat(
    [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: situation },
    ],
    [],
  );
  return { ...parsePlan(reply.text), raw: reply.text, model: `${model.provider}/${model.model}` };
}
