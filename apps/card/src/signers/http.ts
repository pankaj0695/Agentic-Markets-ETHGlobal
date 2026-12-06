/**
 * The HTTP shell every signer service shares: JSON bodies up to 200 kb, a per-client rate limit of 120 requests a
 * minute (it runs first, so guessing the token is limited too), the bearer token on every route, typed refusals.
 * A refusal is `422 { error, message }` and nothing is signed. Bodies, tokens and keys are never logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { cardTypedDataToJson, type CardTypedData, type CardTypedDataJson } from "@credeth/shared";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { Address, Hex, LocalAccount } from "viem";
import { z } from "zod";
import { TokenBucket } from "../ratelimit.js";

export const SIGNER_RATE_PER_MIN = 120;
export const SIGNER_BODY_LIMIT = "200kb";
/** How far a caller's timestamp may be from the signer's own clock, in seconds. */
export const MAX_CLOCK_SKEW_SEC = 300;

export type SignerLog = (line: string, fields?: Record<string, unknown>) => void;

/** The signer will not sign: `422 { error: code, message }`. */
export class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 422,
  ) {
    super(message);
    this.name = "Refusal";
  }
}

/** A source of facts (Stripe, the chain, the judge) could not be read: `503`, nothing signed. */
export class Unavailable extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "Unavailable";
  }
}

class BadRequest extends Error {}
class Unauthorized extends Error {}

/** What every signing route answers besides its named struct. */
export type Signed = { signature: Hex; signer: Address; typedData: CardTypedDataJson };

export async function signCard(account: LocalAccount, td: CardTypedData): Promise<Signed> {
  const signature = await account.signTypedData(td as Parameters<LocalAccount["signTypedData"]>[0]);
  return { signature, signer: account.address, typedData: cardTypedDataToJson(td) };
}

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new BadRequest(r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** Seconds since the epoch on the signer's clock. */
export const unixNow = (nowMs: () => number) => Math.floor(nowMs() / 1000);

/** The caller's `issuedAt` when given (it must be within `MAX_CLOCK_SKEW_SEC` of our clock), else our clock. */
export function issuedAtOf(given: number | undefined, nowSec: number): number {
  if (given === undefined) return nowSec;
  if (Math.abs(given - nowSec) > MAX_CLOCK_SKEW_SEC) throw new Refusal("CLOCK_SKEW", `issuedAt is more than ${MAX_CLOCK_SKEW_SEC} s from the signer's clock`);
  return given;
}

export const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex string");
export const unixSeconds = z.number().int().positive().max(2 ** 40);

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

/** The client address (the socket's; signers are not meant to sit behind a proxy). */
const clientOf = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? "unknown";

export const wrap =
  (fn: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res)).catch(next);
  };

/**
 * An express app with the shared shell and `GET /health` (`{ ok, signer }`); `routes` adds the signer's own routes,
 * which run after the rate limit, the token check and the JSON parser.
 */
export function createSignerApp(o: { authToken: string; signer: Address; now?: () => number; log?: SignerLog; routes: (app: express.Express) => void }): express.Express {
  const app = express();
  app.disable("x-powered-by");
  const log = o.log ?? (() => {});
  const bucket = new TokenBucket(SIGNER_RATE_PER_MIN, o.now ?? Date.now);
  const tokenDigest = sha256(o.authToken);

  app.use((req, res, next) => {
    const wait = bucket.take(clientOf(req));
    if (wait === 0) {
      next();
      return;
    }
    res.set("Retry-After", String(wait));
    res.status(429).json({ error: "RATE_LIMITED", message: `too many requests; retry in ${wait} s` });
  });
  app.use((req, _res, next) => {
    const m = /^bearer (.+)$/i.exec(req.headers.authorization ?? "");
    const presented = m ? m[1]! : "";
    if (!(timingSafeEqual(sha256(presented), tokenDigest) && presented.length > 0)) throw new Unauthorized();
    next();
  });
  app.use(express.json({ limit: SIGNER_BODY_LIMIT }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, signer: o.signer });
  });
  o.routes(app);
  app.use((_req, res) => {
    res.status(404).json({ error: "NOT_FOUND", message: "not found" });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof Unauthorized) res.status(401).json({ error: "UNAUTHORIZED", message: "missing or invalid token" });
    else if (err instanceof BadRequest) res.status(400).json({ error: "BAD_REQUEST", message: err.message });
    else if (err instanceof Refusal) res.status(err.status).json({ error: err.code, message: err.message });
    else if (err instanceof Unavailable) res.status(503).json({ error: err.code, message: err.message });
    else if (typeof (err as { status?: unknown })?.status === "number" && (err as { status: number }).status < 500) {
      const status = (err as { status: number }).status;
      res.status(status).json({ error: "BAD_REQUEST", message: status === 413 ? "request body too large" : "malformed request body" });
    } else {
      log("signer: unhandled error", { error: err instanceof Error ? err.name : "unknown" });
      res.status(500).json({ error: "INTERNAL" });
    }
  });
  return app;
}
