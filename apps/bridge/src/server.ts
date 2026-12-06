/**
 * CredETH bridge HTTP API (port 4040):
 *
 * - `POST /meta/submit` `{ metaTx }`: submits a signed meta-transaction as the treasury's broadcaster. Accepted only for
 *   this account and only for: an instant top-up (TopUp.topUpInstant) or the USDC allowance to TopUp
 *   (request-and-approve), or the approval / cancellation of a pending reviewed top-up. Anything else is refused.
 * - `POST /meta/build` `{ kind: "approve" | "cancel", txId }` or `{ kind: "allowance", amountUsdc }`: the unsigned
 *   meta-transaction and EIP-712 typed data for the owner's passkey vault to sign.
 * - `GET /status`: the treasury snapshot plus the last 20 bridged top-ups with both explorer links.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { getAddress, isAddressEqual, type Address, type Hex } from "viem";
import { z } from "zod";
import type { Relay } from "./store.js";
import { basescanTx, hashscanTx } from "./links.js";

/** Signed meta-transaction as the treasury package parses it (kept structural so tests need no chain). */
export type SignedMetaTx = {
  txRecord: { txId: bigint; params: { target: Address; executionSelector: Hex } };
  params: { handlerContract: Address; handlerSelector: Hex; signer: Address };
};

export type SubmitKind = "requestAndApprove" | "approveMeta" | "cancelMeta";

export type BridgeAppDeps = {
  account: Address;
  topUp: Address;
  usdc: Address;
  selectors: { topUpInstant: Hex; usdcApprove: Hex; topUpReviewed: Hex };
  /** Handler selector -> entrypoint (the treasury package's `handlerKind`); throws for unknown handlers. */
  handlerKind(handlerSelector: Hex): string;
  /** JSON -> MetaTransaction (`fromWire`); throws on malformed input. */
  parse(json: unknown): SignedMetaTx;
  /** The execution selector and target of an existing Bloxchain tx, for approve/cancel checks. */
  existing(txId: bigint): Promise<{ target: Address; executionSelector: Hex; status: string } | undefined>;
  /** Submits as the broadcaster and confirms the inner record. */
  submit(signed: SignedMetaTx): Promise<{ hash: Hex; txId?: bigint }>;
  /** Records the approve / cancel in the audit store (best effort). */
  record?(e: { type: "TreasuryTopUpApproved" | "TreasuryTopUpCancelled"; key: string; bloxTxId: string; baseTx: Hex; baseExplorer: string }): Promise<void>;
  build?(req: BuildRequest): Promise<unknown>;
  status(): Promise<object>;
  bridged(): Relay[];
  corsOrigins: string[];
  log?: (line: string, fields?: Record<string, unknown>) => void;
};

export class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Decides whether a signed meta-transaction is one the bridge will submit; throws `Refused` otherwise. */
export async function checkSubmittable(d: BridgeAppDeps, m: SignedMetaTx): Promise<SubmitKind> {
  if (!isAddressEqual(m.params.handlerContract, d.account)) throw new Refused(`meta-transaction is for ${m.params.handlerContract}, not the treasury ${d.account}`, 403);
  let kind: string;
  try {
    kind = d.handlerKind(m.params.handlerSelector);
  } catch {
    throw new Refused(`handler ${m.params.handlerSelector} is not accepted`, 403);
  }
  const sel = (s: Hex) => s.toLowerCase();
  if (kind === "requestAndApprove") {
    const { target, executionSelector } = m.txRecord.params;
    const instant = isAddressEqual(target, d.topUp) && sel(executionSelector) === sel(d.selectors.topUpInstant);
    const allowance = isAddressEqual(target, d.usdc) && sel(executionSelector) === sel(d.selectors.usdcApprove);
    if (!instant && !allowance) throw new Refused(`refusing ${executionSelector} on ${target}: only TopUp.topUpInstant and the USDC allowance`, 403);
    return "requestAndApprove";
  }
  if (kind === "approveMeta" || kind === "cancelMeta") {
    const tx = await d.existing(m.txRecord.txId);
    if (!tx) throw new Refused(`no Bloxchain tx ${m.txRecord.txId}`, 404);
    if (!isAddressEqual(tx.target, d.topUp) || sel(tx.executionSelector) !== sel(d.selectors.topUpReviewed)) {
      throw new Refused(`tx ${m.txRecord.txId} is not a reviewed top-up`, 403);
    }
    if (tx.status !== "PENDING") throw new Refused(`tx ${m.txRecord.txId} is ${tx.status}, not PENDING`, 409);
    return kind;
  }
  throw new Refused(`handler ${kind} is not accepted by the bridge`, 403);
}

export const BuildRequestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["approve", "cancel"]), txId: z.string().regex(/^\d+$/) }),
  z.object({ kind: z.literal("allowance"), amountUsdc: z.string().regex(/^\d+(\.\d{1,6})?$/) }),
]);
export type BuildRequest = z.infer<typeof BuildRequestSchema>;

function cors(origins: string[]) {
  const any = origins.includes("*");
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && (any || origins.includes(origin))) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  };
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createBridgeApp(d: BridgeAppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors(d.corsOrigins));
  const log = d.log ?? (() => {});

  app.get("/health", (_req, res) => {
    res.json({ ok: true, account: d.account, topUp: d.topUp });
  });

  app.get("/status", async (_req, res) => {
    const bridged = d.bridged().map((r) => ({
      key: r.key,
      ref: r.ref,
      amount: r.amount,
      reviewed: r.reviewed,
      baseTx: r.baseTx,
      baseExplorer: basescanTx(r.baseTx),
      hederaTxId: r.hederaTxId,
      hashscan: r.hederaTxId ? hashscanTx(r.hederaTxId) : undefined,
      paidAt: r.paidAt,
    }));
    try {
      res.json({ ...(await d.status()), bridged });
    } catch (error) {
      log("status read failed", { error: errorMessage(error) });
      res.status(502).json({ error: `treasury read failed: ${errorMessage(error)}`, account: d.account, bridged });
    }
  });

  app.post("/meta/build", express.json({ limit: "16kb" }), async (req, res) => {
    const parsed = BuildRequestSchema.safeParse(req.body);
    if (!parsed.success || !d.build) {
      res.status(400).json({ error: parsed.success ? "building is not configured" : parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      res.json(await d.build(parsed.data));
    } catch (error) {
      res.status(400).json({ error: errorMessage(error) });
    }
  });

  app.post("/meta/submit", express.json({ limit: "64kb" }), async (req, res) => {
    let signed: SignedMetaTx;
    try {
      signed = d.parse((req.body as { metaTx?: unknown } | undefined)?.metaTx);
    } catch (error) {
      res.status(400).json({ error: `bad meta-transaction: ${errorMessage(error)}` });
      return;
    }
    let kind: SubmitKind;
    try {
      kind = await checkSubmittable(d, signed);
    } catch (error) {
      res.status(error instanceof Refused ? error.status : 500).json({ error: errorMessage(error) });
      return;
    }
    try {
      const sent = await d.submit(signed);
      log("submitted", { kind, hash: sent.hash, signer: getAddress(signed.params.signer) });
      if ((kind === "approveMeta" || kind === "cancelMeta") && d.record) {
        const bloxTxId = signed.txRecord.txId.toString();
        const type = kind === "approveMeta" ? "TreasuryTopUpApproved" : "TreasuryTopUpCancelled";
        await d.record({ type, key: `${type}:${bloxTxId}`, bloxTxId, baseTx: sent.hash, baseExplorer: basescanTx(sent.hash) }).catch((error: unknown) =>
          log("audit record failed", { error: errorMessage(error) }),
        );
      }
      res.json({ kind, txHash: sent.hash, explorer: basescanTx(sent.hash), ...(sent.txId !== undefined ? { txId: sent.txId.toString() } : {}) });
    } catch (error) {
      log("submit failed", { kind, error: errorMessage(error) });
      res.status(502).json({ error: errorMessage(error) });
    }
  });

  return app;
}
