/**
 * Card service HTTP API: the agent catalogue, hiring (`POST /jobs`), the customer's view and acceptance, the agent
 * operator's delivery, the Stripe webhook, the public audit view and, with `CARD_ADMIN_TOKEN`, the admin API.
 * Customers hold a per-job bearer token; operators hold their agent's `operatorToken`. Every token is compared in
 * constant time over SHA-256 digests. Request bodies, tokens and signatures are never logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { JobState } from "@casheth/engine";
import type { CardConfig } from "./config.js";
import { TokenBucket } from "./ratelimit.js";
import { JobError, type JobService } from "./service.js";
import type { StripePort } from "./stripe.js";

export type CardAppDeps = {
  service: JobService;
  stripe: StripePort;
  config: CardConfig;
  log?: (line: string, fields?: Record<string, unknown>) => void;
  /** The rate limiters' clock, in milliseconds (tests move it). */
  now?: () => number;
};

/** The public audit view's own per-client rate. */
export const AUDIT_RATE_PER_MIN = 60;

const JOB_STATES: ReadonlySet<string> = new Set<JobState>([
  "requested",
  "held",
  "financed",
  "delivered",
  "passed",
  "accepted",
  "captured",
  "settled",
  "failed",
  "released",
  "covered",
  "cancelled",
]);

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();
/** Constant-time equality over equal-length digests. */
const safeEqual = (a: string, b: string): boolean => timingSafeEqual(sha256(a), sha256(b));
/** Whether `token` is one of the secrets whose digests are `digests`: every digest is compared, no early exit. */
function matchesAny(token: string, digests: Buffer[]): boolean {
  const presented = sha256(token);
  let ok = false;
  for (const d of digests) ok = timingSafeEqual(presented, d) || ok;
  return ok && token.length > 0;
}

/** The client address: the socket's, or with `CARD_TRUST_PROXY` the one the nearest proxy saw (`trust proxy` 1). */
const clientOf = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? "unknown";

function rateLimit(bucket: TokenBucket): RequestHandler {
  return (req, res, next) => {
    const wait = bucket.take(clientOf(req));
    if (wait === 0) {
      next();
      return;
    }
    res.set("Retry-After", String(wait));
    res.status(429).json({ error: "RATE_LIMITED", message: `too many requests; retry in ${wait} s` });
  };
}

const CreateJobBody = z.object({
  agentId: z.string().min(1),
  brief: z.string(),
  maxTipCents: z.number().int(),
});
const AcceptBody = z.object({ rating: z.number().int().min(1).max(5).nullable() });
const DeliverBody = z.object({ text: z.string().min(1) });

class Unauthorized extends Error {}
class BadRequest extends Error {}
class NotFound extends Error {}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new BadRequest(r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

function bearer(req: Request): string {
  const m = /^bearer (.+)$/i.exec(req.headers.authorization ?? "");
  return m ? m[1]! : "";
}

function cors(origins: string[]): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && origins.includes(origin)) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  };
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  (req, res, next) => {
    Promise.resolve(fn(req, res)).catch(next);
  };

export function createCardApp(d: CardAppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");
  if (d.config.trustProxy) app.set("trust proxy", 1);
  app.use(cors(d.config.corsOrigins));
  const log = d.log ?? (() => {});
  const now = d.now ?? Date.now;
  const createLimit = rateLimit(new TokenBucket(d.config.createRatePerMin, now));
  const auditLimit = rateLimit(new TokenBucket(AUDIT_RATE_PER_MIN, now));
  const createKeyDigests = d.config.createKeys?.map(sha256);
  const adminDigest = d.config.adminToken ? sha256(d.config.adminToken) : undefined;

  // The webhook needs the exact bytes Stripe signed, so it is registered before the JSON parser.
  app.post(
    "/webhooks/stripe",
    express.raw({ type: "application/json" }),
    wrap(async (req, res) => {
      const signature = req.headers["stripe-signature"];
      if (typeof signature !== "string" || !signature || !Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: "BAD_REQUEST", message: "missing signature or body" });
        return;
      }
      let event;
      try {
        event = d.stripe.parseWebhook(req.body, signature);
      } catch {
        res.status(400).json({ error: "BAD_SIGNATURE", message: "invalid webhook signature" });
        return;
      }
      try {
        await d.service.onCardEvent(event);
      } catch (err) {
        // Any handler failure, a 4xx JobError included, must make Stripe retry.
        log("card api: webhook handler failed", { error: err instanceof Error ? err.name : "unknown" });
        res.status(500).json({ error: "INTERNAL" });
        return;
      }
      res.json({ received: true });
    }),
  );

  app.use(express.json({ limit: "200kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/agents", (_req, res) => {
    res.json(
      d.config.agents.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        priceCents: a.priceCents,
        maxDurationSec: a.maxDurationSec,
        maxTipCentsLimit: Math.floor((a.priceCents * 30) / 100),
      })),
    );
  });

  // With CARD_CREATE_KEYS only key holders may hire; the rate limit runs first, so guessing keys is limited too.
  const createAuth: RequestHandler = (req, _res, next) => {
    if (createKeyDigests && !matchesAny(bearer(req), createKeyDigests)) throw new Unauthorized();
    next();
  };

  app.post(
    "/jobs",
    createLimit,
    createAuth,
    wrap(async (req, res) => {
      const body = parse(CreateJobBody, req.body);
      res.status(201).json(await d.service.createJob({ ...body, client: clientOf(req) }));
    }),
  );

  app.get(
    "/audit/jobs/:id",
    auditLimit,
    wrap((req, res) => {
      res.json(d.service.auditView(String(req.params.id)));
    }),
  );

  if (adminDigest) {
    app.use("/admin", (req, _res, next) => {
      if (!matchesAny(bearer(req), [adminDigest])) throw new Unauthorized();
      next();
    });
    app.get(
      "/admin/jobs",
      wrap((req, res) => {
        const state = req.query.state;
        if (state !== undefined && (typeof state !== "string" || !JOB_STATES.has(state))) throw new BadRequest(`state must be one of ${[...JOB_STATES].join(", ")}`);
        res.json(d.service.adminJobs(state as JobState | undefined));
      }),
    );
    app.get(
      "/admin/summary",
      wrap(async (_req, res) => {
        res.json(await d.service.summary());
      }),
    );
    app.post(
      "/admin/jobs/:id/clear-cover-halt",
      wrap(async (req, res) => {
        const id = String(req.params.id);
        const job = await d.service.clearCoverHalt(id);
        log("card admin: cover halt cleared", { jobId: id });
        res.json(job);
      }),
    );
  }
  // Without CARD_ADMIN_TOKEN the admin API does not exist; with it, an unknown admin route is not found either.
  app.use("/admin", () => {
    throw new NotFound();
  });

  const customer: RequestHandler = (req, _res, next) => {
    const id = String(req.params.id);
    if (!d.service.checkToken(id, bearer(req))) throw new Unauthorized();
    next();
  };

  app.get(
    "/jobs/:id",
    customer,
    wrap((req, res) => {
      res.json(d.service.view(String(req.params.id)));
    }),
  );

  app.post(
    "/jobs/:id/accept",
    customer,
    wrap(async (req, res) => {
      const { rating } = parse(AcceptBody, req.body);
      const id = String(req.params.id);
      await d.service.accept(id, rating);
      res.json(d.service.view(id));
    }),
  );

  const operator: RequestHandler = (req, _res, next) => {
    const token = bearer(req);
    let agentId: string | undefined;
    try {
      agentId = d.service.view(String(req.params.id)).agentId;
    } catch {
      agentId = undefined;
    }
    const expected = d.config.agents.find((a) => a.id === agentId)?.operatorToken;
    // Compare even when the job is unknown, so both failures cost the same.
    const ok = safeEqual(token, expected ?? "");
    if (!expected || !token || !ok) throw new Unauthorized();
    next();
  };

  app.post(
    "/jobs/:id/deliver",
    operator,
    wrap(async (req, res) => {
      const { text } = parse(DeliverBody, req.body);
      const job = await d.service.deliver(String(req.params.id), text);
      res.json({ state: job.state, verdict: job.evaluation?.verdict });
    }),
  );

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof Unauthorized) {
      res.status(401).json({ error: "UNAUTHORIZED", message: "missing or invalid token" });
    } else if (err instanceof NotFound) {
      res.status(404).json({ error: "NOT_FOUND", message: "not found" });
    } else if (err instanceof BadRequest) {
      res.status(400).json({ error: "BAD_REQUEST", message: err.message });
    } else if (err instanceof JobError) {
      res.status(err.status).json({ error: err.code, message: err.message });
    } else if (typeof (err as { status?: unknown })?.status === "number" && (err as { status: number }).status < 500) {
      // body-parser failures: malformed JSON, oversized or wrongly encoded body.
      const status = (err as { status: number }).status;
      res.status(status).json({ error: "BAD_REQUEST", message: status === 413 ? "request body too large" : "malformed request body" });
    } else {
      log("card api: unhandled error", { error: err instanceof Error ? err.name : "unknown" });
      res.status(500).json({ error: "INTERNAL" });
    }
  });

  return app;
}
