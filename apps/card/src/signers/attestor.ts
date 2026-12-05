/**
 * The hold attestor (`pnpm card:attestor`): one of an independent set of signers the card contracts trust about card
 * holds. It reads every fact itself (the payment intent through its own Stripe key, the receivable through its own
 * RPC) and never trusts the caller's numbers; the caller only names the payment intent (and, for a hold, the operator
 * and amount it claims, which are checked). It signs:
 * - `Hold` (HoldAttestor): a live manual-capture USD hold that covers the amount and lasts at least an hour more;
 * - `VoidHold` (HoldAttestor): a cancelled intent that received nothing;
 * - `Capture` (SettlementVault): a captured intent whose charge kept all its money (no refund, no open or lost
 *   dispute), priced at the receivable's amount, the rest of it being the tip, stamped with the attestor's clock or a
 *   caller's `capturedAt` no later than now and at most 300 s behind;
 * - `ChargebackNotice` (StakeVaultV2): the charge's dispute and its status.
 * Every refusal is `422 { error, message }` (`409 NO_DISPUTE` for a charge without a dispute), with nothing signed.
 * One log line per decision names the receivable id, the hold hash and the code, never the payment intent id.
 */
import {
  cardTypedData,
  computeReceivableId,
  holdAttestorDomain,
  settlementDomain,
  stakeVaultDomain,
  type CardTypedData,
} from "@casheth/shared";
import type express from "express";
import { getAddress, isAddress, keccak256, toHex, type Address, type Hex, type LocalAccount } from "viem";
import { z } from "zod";
import { holdRef } from "../commitment.js";
import type { HoldReader, ReceivableReader } from "./chain.js";
import type { DecisionStore } from "./decisions.js";
import { decisionKey } from "./judging.js";
import { RECEIVABLE_NONE } from "./chain.js";
import { MAX_CLOCK_SKEW_SEC, Refusal, Unavailable, createSignerApp, issuedAtOf, parseBody, signCard, unixNow, unixSeconds, wrap, type SignerLog } from "./http.js";
import type { CardStack } from "./stack.js";
import type { PaymentIntentFacts, StripeReader } from "./stripeReader.js";

/** One cent in USDC base units (6 decimals). */
const CENT_USDC = 10_000n;
/** A hold must stay capturable at least this long after it is attested. */
export const MIN_HOLD_LEFT_SEC = 3_600;
/** Receivable states a capture can settle: Financed, Overdue, Defaulted (as `SettlementVault.settle` requires). */
const SETTLEABLE_STATES: ReadonlySet<number> = new Set([2, 4, 5]);
/** The latest a hold may expire, counted from the attestation (HoldAttestor refuses more: `HOLD_TOO_LONG`). */
export const MAX_HOLD_SEC = 31 * 86_400;
/** How long a `Hold` attestation may wait to be submitted. */
export const HOLD_DEADLINE_SEC = 600;

export type AttestorDeps = {
  account: LocalAccount;
  authToken: string;
  stripe: StripeReader;
  receivables: ReceivableReader;
  /** HoldAttestor: a capture is signed only for a hold attested there (not void) with the same hold hash. */
  holds: HoldReader;
  /** The attestor's durable record of its decisions (`ATTESTOR_DATA_FILE`). */
  decisions: DecisionStore;
  /** The buyer of every card receivable: a hold's receivable id is `computeReceivableId(guarantor, keccak256(pi id))`. */
  guarantor: Address;
  stack: Pick<CardStack, "chainId" | "holdAttestor" | "settlementVault" | "stakeVaultV2">;
  /** Milliseconds. */
  now?: () => number;
  log?: SignerLog;
};

/**
 * Stripe's dispute status as a `ChargebackNotice.status`: 2 when the merchant keeps the money, 3 lost, 1 still open.
 * `prevented` covers both a dispute blocked in the merchant's favour and one a dispute-resolution rule settled by
 * refunding the customer, and an inquiry (`warning_closed`) may have been closed by a refund: either is lost (3) when
 * the charge shows any refund, else won (2).
 */
export function chargebackStatus(stripeStatus: string, charge: Pick<PaymentIntentFacts, "amountRefundedCents" | "chargeRefunded">): 1 | 2 | 3 {
  const refunded = (charge.amountRefundedCents ?? 0) > 0 || charge.chargeRefunded === true;
  if (stripeStatus === "lost") return 3;
  if (stripeStatus === "won") return 2;
  if (stripeStatus === "prevented" || stripeStatus === "warning_closed") return refunded ? 3 : 2;
  return 1;
}

const paymentIntentId = z.string().regex(/^pi_[A-Za-z0-9]{1,250}$/, "must be a Stripe payment intent id");
const address = z
  .string()
  .refine((v) => isAddress(v, { strict: false }), "must be an EVM address")
  .transform((v) => getAddress(v));
const usdcAmount = z
  .union([z.string().regex(/^\d{1,30}$/, "must be a non-negative integer in USDC base units"), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)])
  .transform((v) => BigInt(v));

const HoldBody = z.object({ paymentIntentId, operator: address, amountUsdc: usdcAmount, issuedAt: unixSeconds.optional() });
const IntentBody = z.object({ paymentIntentId, issuedAt: unixSeconds.optional() });
/**
 * A capture is stamped with the attestor's clock, or with the caller's `capturedAt` when that is not in the future
 * and at most `MAX_CLOCK_SKEW_SEC` behind (an older stamp only shortens the Capture's 6-hour life on chain).
 */
const CaptureBody = z.strictObject({ paymentIntentId, capturedAt: unixSeconds.optional() });
/** `capturedAt` granularity: the attestor's clock rounded down to the minute, so attestors asked together agree. */
export const CAPTURED_AT_STEP_SEC = 60;

/** A stored notice (VoidHold, ChargebackNotice) is answered again while it is younger than this (the contracts take a day). */
const NOTICE_FRESH_SEC = 23 * 3_600;
/** A stored Capture is answered again while it is younger than this (the SettlementVault takes 6 hours). */
const CAPTURE_FRESH_SEC = 5 * 3_600;

/** A stored Hold is served only while its deadline is at least this far ahead (time left to submit it). */
const HOLD_MIN_LEFT_SEC = 60;

/**
 * Whether a stored answer may be served at `now`, measured from its signed timestamp: a positive `freshFor` is how
 * long after that timestamp (an `issuedAt`, a `capturedAt`); a negative one is how long before it (a `deadline`).
 */
function isFresh(signed: unknown, o: { timeField: string; freshFor: number }, now: number): boolean {
  const t = Number((signed as Record<string, unknown> | undefined)?.[o.timeField]);
  if (!Number.isFinite(t)) return false;
  return now < t + o.freshFor;
}

/** What a decision says, without its timestamp: the same terms may be signed again later, other terms never. */
function termsOf(td: CardTypedData, timeField: string, extra?: Record<string, unknown>): string {
  const { [timeField]: _time, ...rest } = td.message as Record<string, unknown>;
  return JSON.stringify({ primaryType: td.primaryType, domain: td.domain, message: json(rest), ...(extra ? { extra } : {}) });
}

/** What a route decided: the struct to sign, and how its decision is keyed, recorded and logged beyond `route:id`. */
type Decided = {
  td: CardTypedData;
  keyPart?: string;
  termsExtra?: Record<string, unknown>;
  logFields?: Record<string, unknown>;
  /**
   * The caller asked for this timestamp (a Hold's `issuedAt`, a VoidHold's, a Capture's `capturedAt`): a stored answer
   * with the same terms is re-signed for it when it differs. The facts never change (other terms stay
   * `ALREADY_DECIDED`); only the time does, so signers that split on a timestamp can be collected again on one value.
   */
  requestedTime?: boolean;
};

/** A struct as JSON: bigints as decimal strings. */
const json = (message: object): Record<string, unknown> => Object.fromEntries(Object.entries(message).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));

export function createAttestorApp(d: AttestorDeps): express.Express {
  const now = d.now ?? Date.now;
  const log = d.log ?? (() => {});

  async function intent(id: string): Promise<PaymentIntentFacts> {
    let pi: PaymentIntentFacts | undefined;
    try {
      pi = await d.stripe.paymentIntent(id);
    } catch {
      throw new Unavailable("STRIPE_UNAVAILABLE", "the payment intent cannot be read from Stripe now");
    }
    if (!pi) throw new Refusal("UNKNOWN_PAYMENT_INTENT", "Stripe has no such payment intent");
    // One hold, one hold hash: the id that was hashed must be the intent's own id.
    if (pi.id !== id) throw new Refusal("PAYMENT_INTENT_MISMATCH", "Stripe answered for another payment intent id");
    return pi;
  }

  async function receivable(id: Hex) {
    try {
      return await d.receivables.receivable(id);
    } catch {
      throw new Unavailable("CHAIN_UNAVAILABLE", "the receivable cannot be read from the chain now");
    }
  }

  /**
   * Runs one decision: re-reads the facts (`decide`), then keeps to the first decision for the question (`route:id`,
   * a chargeback also by dispute id and opened / final). The same terms get the stored answer back while it is fresh
   * (measured from its signed timestamp, see `isFresh`), else the same terms are signed again with a new timestamp;
   * other terms are `ALREADY_DECIDED`. Logs the decision (ids and code only).
   */
  function route<B>(
    path: string,
    name: string,
    schema: z.ZodType<B>,
    o: {
      timeField: string;
      freshFor: number;
      /** Whether a stored decision with other terms may give way (a Hold that expired without being attested). */
      replaceable?: (signed: Record<string, unknown>, ids: { id: Hex }, now: number) => Promise<boolean>;
    },
    decide: (body: B, ids: { id: Hex; holdHash: Hex }) => Promise<Decided>,
  ) {
    return (app: express.Express) =>
      app.post(
        `/attest/${path}`,
        wrap(async (req, res) => {
          const body = parseBody(schema, req.body);
          const holdHash = holdRef((body as { paymentIntentId: string }).paymentIntentId);
          const ids = { id: computeReceivableId(d.guarantor, holdHash), holdHash };
          // One request at a time per route and receivable in this process: the first decides, the others find it.
          await d.decisions.exclusive(`${path}:${ids.id}`, () => handle(body, ids, res));
        }),
      );

    async function handle(body: B, ids: { id: Hex; holdHash: Hex }, res: express.Response): Promise<void> {
      let logged: Record<string, unknown> = { route: path, ...ids };
      try {
        const { td, keyPart, termsExtra, logFields, requestedTime } = await decide(body, ids);
        logged = { ...logged, ...logFields };
        const key = decisionKey(td.domain, `${path}:${ids.id}${keyPart ? `:${keyPart}` : ""}`);
        const terms = termsOf(td, o.timeField, termsExtra);
        const at = unixNow(now);
        const stored = d.decisions.get(key);
        if (stored && stored.terms !== terms) {
          if (!(o.replaceable && (await o.replaceable(stored.response[name] as Record<string, unknown>, ids, at)))) {
            throw new Refusal("ALREADY_DECIDED", "this attestor already signed other terms for this receivable");
          }
          const answer = { [name]: json(td.message), ...(await signCard(d.account, td)) };
          if (!d.decisions.replace(key, stored.terms, terms, answer, at)) throw new Refusal("ALREADY_DECIDED", "this attestor already signed other terms for this receivable");
          log("attestor decision", { ...logged, code: "REPLACED" });
          res.json(answer);
          return;
        }
        const storedTime = String((stored?.response[name] as Record<string, unknown> | undefined)?.[o.timeField]);
        const otherTime = requestedTime === true && storedTime !== String((td.message as Record<string, unknown>)[o.timeField]);
        if (stored && !otherTime && isFresh(stored.response[name], o, at)) {
          log("attestor decision", { ...logged, code: "REPEATED" });
          res.json(stored.response);
          return;
        }
        const answer = { [name]: json(td.message), ...(await signCard(d.account, td)) };
        if (stored) d.decisions.refresh(key, terms, answer, at);
        else {
          const kept = d.decisions.putIfAbsent(key, terms, answer, at);
          if (kept.terms !== terms) throw new Refusal("ALREADY_DECIDED", "this attestor already signed other terms for this receivable");
          if (kept.at !== at || JSON.stringify(kept.response) !== JSON.stringify(answer)) {
            log("attestor decision", { ...logged, code: "REPEATED" });
            res.json(kept.response);
            return;
          }
        }
        log("attestor decision", { ...logged, code: "SIGNED" });
        res.json(answer);
      } catch (err) {
        log("attestor decision", { ...logged, code: err instanceof Refusal || err instanceof Unavailable ? err.code : "ERROR" });
        throw err;
      }
    }
  }

  /**
   * A stored Hold binds only once it is attested on chain: while HoldAttestor shows no attestation for the id and the
   * stored Hold's deadline has passed (so it can never be), a request with other, currently valid terms replaces it.
   */
  async function holdGivesWay(signed: Record<string, unknown>, ids: { id: Hex }, nowSec: number): Promise<boolean> {
    if (!(Number(signed?.deadline) < nowSec)) return false;
    let onChain;
    try {
      onChain = await d.holds.hold(ids.id);
    } catch {
      throw new Unavailable("CHAIN_UNAVAILABLE", "the attested hold cannot be read from the chain now");
    }
    return /^0x0+$/.test(onChain.holdHash);
  }

  const hold = route("hold", "hold", HoldBody, { timeField: "deadline", freshFor: -HOLD_MIN_LEFT_SEC, replaceable: holdGivesWay }, async (b, { id, holdHash }) => {
    const nowSec = unixNow(now);
    const issuedAt = issuedAtOf(b.issuedAt, nowSec);
    if (b.amountUsdc === 0n) throw new Refusal("ZERO_AMOUNT", "amountUsdc must be positive");
    const pi = await intent(b.paymentIntentId);
    if (pi.status !== "requires_capture") throw new Refusal("NOT_HELD", `the payment intent is ${pi.status}, not requires_capture`);
    if (pi.captureMethod !== "manual") throw new Refusal("NOT_MANUAL_CAPTURE", "the payment intent does not use manual capture");
    if (pi.currency.toLowerCase() !== "usd") throw new Refusal("NOT_USD", "the payment intent is not in USD");
    if (BigInt(pi.amountCapturableCents) * CENT_USDC < b.amountUsdc) throw new Refusal("AMOUNT_TOO_LOW", "the capturable amount does not cover amountUsdc");
    // Measured on the attestor's own clock, never the caller's issuedAt.
    if (pi.captureBefore === undefined || pi.captureBefore < nowSec + MIN_HOLD_LEFT_SEC) {
      throw new Refusal("HOLD_EXPIRES_SOON", `the hold must stay capturable at least ${MIN_HOLD_LEFT_SEC} s more`);
    }
    if (pi.captureBefore > nowSec + MAX_HOLD_SEC) throw new Refusal("HOLD_TOO_LONG", `the hold expires more than ${MAX_HOLD_SEC} s ahead`);
    if (!pi.cardFingerprint) throw new Refusal("NO_FINGERPRINT", "the card has no fingerprint");
    const existing = await receivable(id);
    if (existing.state !== RECEIVABLE_NONE) {
      if (existing.seller.toLowerCase() !== b.operator.toLowerCase()) throw new Refusal("OPERATOR_MISMATCH", "the receivable's seller is not the operator");
      if (existing.amount !== b.amountUsdc) throw new Refusal("AMOUNT_MISMATCH", "the receivable's amount is not amountUsdc");
    }
    return { td: cardTypedData("Hold", holdAttestorDomain(d.stack.holdAttestor, d.stack.chainId), {
      id,
      holdHash,
      cardHash: keccak256(toHex(pi.cardFingerprint)),
      operator: b.operator,
      amount: b.amountUsdc,
      holdExpiry: BigInt(pi.captureBefore),
      deadline: BigInt(issuedAt + HOLD_DEADLINE_SEC),
    }), requestedTime: b.issuedAt !== undefined };
  });

  const voidHold = route("void", "voidHold", IntentBody, { timeField: "issuedAt", freshFor: NOTICE_FRESH_SEC }, async (b, { id, holdHash }) => {
    const issuedAt = issuedAtOf(b.issuedAt, unixNow(now));
    const pi = await intent(b.paymentIntentId);
    if (pi.status !== "canceled") throw new Refusal("NOT_CANCELED", `the payment intent is ${pi.status}, not canceled`);
    if (pi.amountReceivedCents !== 0) throw new Refusal("AMOUNT_RECEIVED", "the payment intent received money");
    return { td: cardTypedData("VoidHold", holdAttestorDomain(d.stack.holdAttestor, d.stack.chainId), { id, holdHash, issuedAt: BigInt(issuedAt) }), requestedTime: b.issuedAt !== undefined };
  });

  const capture = route("capture", "capture", CaptureBody, { timeField: "capturedAt", freshFor: CAPTURE_FRESH_SEC }, async (b, { id, holdHash }) => {
    const nowSec = unixNow(now);
    if (b.capturedAt !== undefined && (b.capturedAt > nowSec || b.capturedAt < nowSec - MAX_CLOCK_SKEW_SEC)) {
      throw new Refusal("CLOCK_SKEW", `capturedAt must not be in the future nor more than ${MAX_CLOCK_SKEW_SEC} s behind the attestor's clock`);
    }
    const capturedAt = b.capturedAt ?? nowSec - (nowSec % CAPTURED_AT_STEP_SEC);
    const pi = await intent(b.paymentIntentId);
    if (pi.status !== "succeeded") throw new Refusal("NOT_CAPTURED", `the payment intent is ${pi.status}, not succeeded`);
    if (pi.currency.toLowerCase() !== "usd") throw new Refusal("NOT_USD", "the payment intent is not in USD");
    if (!pi.latestChargeId) throw new Refusal("NO_CHARGE", "the payment intent has no charge to read");
    // amount_received never goes down: the money that went back to the card is on the charge.
    if ((pi.amountRefundedCents ?? 0) > 0 || pi.chargeRefunded) throw new Refusal("CHARGE_REFUNDED", "the charge was refunded, in full or in part");
    if (pi.dispute && chargebackStatus(pi.dispute.status, pi) !== 2) throw new Refusal("CHARGE_DISPUTED", "the charge has an open or lost dispute");
    const r = await receivable(id);
    if (r.state === RECEIVABLE_NONE) throw new Refusal("NO_RECEIVABLE", "no receivable exists for this hold");
    if (!SETTLEABLE_STATES.has(r.state)) throw new Refusal("NOT_FINANCED", "the receivable is not financed, overdue or defaulted");
    // The capture rides on the attested hold, so it is covered by the hold's checks and caps.
    let h;
    try {
      h = await d.holds.hold(id);
    } catch {
      throw new Unavailable("CHAIN_UNAVAILABLE", "the attested hold cannot be read from the chain now");
    }
    if (/^0x0+$/.test(h.holdHash)) throw new Refusal("HOLD_NOT_ATTESTED", "no hold was attested for this receivable");
    if (h.void_) throw new Refusal("HOLD_VOID", "the attested hold was voided");
    if (h.holdHash.toLowerCase() !== holdHash.toLowerCase()) throw new Refusal("HOLD_MISMATCH", "the attested hold is for another payment intent");
    const received = BigInt(pi.amountReceivedCents) * CENT_USDC;
    if (received < r.amount) throw new Refusal("CAPTURE_TOO_LOW", "the amount received does not cover the receivable's amount");
    return { td: cardTypedData("Capture", settlementDomain(d.stack.settlementVault, d.stack.chainId), {
      id,
      chargeHash: holdHash,
      priceUsdc: r.amount,
      tipUsdc: received - r.amount,
      capturedAt: BigInt(capturedAt),
      vault: d.stack.settlementVault,
    }), requestedTime: b.capturedAt !== undefined };
  });

  const chargeback = route("chargeback", "notice", IntentBody, { timeField: "issuedAt", freshFor: NOTICE_FRESH_SEC }, async (b, { id }) => {
    const issuedAt = issuedAtOf(b.issuedAt, unixNow(now));
    const pi = await intent(b.paymentIntentId);
    const dispute = pi.dispute;
    if (!dispute) throw new Refusal("NO_DISPUTE", "the charge has no dispute", 409);
    // An inquiry withdraws no money: it must not freeze stake or use up the receivable's one chargeback.
    if (dispute.status.startsWith("warning_")) throw new Refusal("NOT_A_CHARGEBACK", "the dispute is an inquiry, not a chargeback");
    const status = chargebackStatus(dispute.status, pi);
    return {
      td: cardTypedData("ChargebackNotice", stakeVaultDomain(d.stack.stakeVaultV2, d.stack.chainId), {
        id,
        status,
        amount: BigInt(dispute.amountCents) * CENT_USDC,
        issuedAt: BigInt(issuedAt),
        vault: d.stack.stakeVaultV2,
      }),
      // The opening and the final notice of one Stripe dispute are separate decisions; the final one is taken once.
      keyPart: `${dispute.id}:${status === 1 ? "opened" : "final"}`,
      termsExtra: { disputeId: dispute.id },
      logFields: { disputeId: dispute.id },
    };
  });

  return createSignerApp({
    authToken: d.authToken,
    signer: d.account.address,
    now,
    log,
    routes: (app) => {
      for (const add of [hold, voidHold, capture, chargeback]) add(app);
    },
  });
}
