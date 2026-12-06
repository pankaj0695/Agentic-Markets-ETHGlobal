/**
 * Card service HTTP API: the agent catalogue, hiring (`POST /jobs`), the customer's view and acceptance, the agent
 * operator's delivery, the Stripe webhook, the public audit view and, with `CARD_ADMIN_TOKEN`, the admin API.
 * Customers hold a per-job bearer token; operators hold their operator token (or an agent's legacy `operatorToken`).
 * Every token is compared in constant time over SHA-256 digests. Request bodies, tokens and signatures are never logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { MAX_PREVIEW_CHARS, type CustomerRules, type JobState } from "@credeth/engine";
import { customerRulesSchema, type CardConfig } from "./config.js";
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
/** The operator routes' own per-client rate (`GET /operator/jobs` and `/operator/stake`); it also bounds operator-token guessing. */
export const OPERATOR_JOBS_RATE_PER_MIN = 60;
/** `POST /jobs/:id/dispute`'s own per-client rate. */
export const DISPUTE_RATE_PER_MIN = 10;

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
/** `deliverySignature`: governed mode's seller signature over `Delivery(id, deliverableHash)` (65-byte hex); ignored otherwise. */
/** `preview`: what the customer sees before the card is charged (default: the opening of `text`, `previewOf`). */
const DeliverBody = z.object({
  text: z.string().min(1),
  preview: z.string().min(1).max(MAX_PREVIEW_CHARS).optional(),
  deliverySignature: z.string().regex(/^0x[0-9a-fA-F]{130}$/, "must be a 65-byte hex signature").optional(),
});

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
      res.set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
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
  const operatorJobsLimit = rateLimit(new TokenBucket(OPERATOR_JOBS_RATE_PER_MIN, now));
  // Its own bucket: each call reads the chain, and wrong tokens spend it too.
  const disputeLimit = rateLimit(new TokenBucket(DISPUTE_RATE_PER_MIN, now));
  // Financing-only mode's reject: its own bucket, as the dispute route has (each one reads and may write the chain).
  const rejectLimit = rateLimit(new TokenBucket(DISPUTE_RATE_PER_MIN, now));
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
      d.service.catalogue().map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description,
        priceCents: a.priceCents,
        maxDurationSec: a.maxDurationSec,
        maxTipCentsLimit: Math.floor((a.priceCents * 30) / 100),
        // Reputation on both sides: the agent's own record, and the operator's rules for which cards it works for.
        record: d.service.agentRecord(a.id),
        customerRules: d.service.agentRules(a.id),
        ...(a.briefHint ? { briefHint: a.briefHint } : {}),
        ...(a.needsLink ? { needsLink: true } : {}),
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

  // The latest reconciliation and proof-of-reserves report.
  app.get(
    "/audit/reserves",
    auditLimit,
    wrap((_req, res) => {
      res.json(d.service.latestReport());
    }),
  );

  // Each catalogue agent's revenue and cost ledger (entries with their proofs, and totals).
  app.get(
    "/audit/agents/:id/ledger",
    auditLimit,
    wrap((req, res) => {
      res.json(d.service.agentLedger(String(req.params.id)));
    }),
  );

  // Governed mode: the card stack's contract addresses, once (404 NOT_GOVERNED otherwise).
  app.get(
    "/audit/stack",
    auditLimit,
    wrap((_req, res) => {
      res.json(d.service.auditStack());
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
    app.get("/admin/operators", (_req, res) => {
      res.json(d.service.adminOperators());
    });
    for (const [action, status] of [
      ["suspend", "suspended"],
      ["activate", "active"],
    ] as const) {
      app.post("/admin/operators/:id/" + action, (req, res) => {
        const id = String(req.params.id);
        res.json(d.service.setOperatorStatus(id, status));
      });
    }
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

  // Financing-only mode: the customer rejects a passed job (the hold is cancelled and the operator's stake covers).
  app.post(
    "/jobs/:id/reject",
    rejectLimit,
    customer,
    wrap(async (req, res) => {
      res.json(await d.service.reject(String(req.params.id)));
    }),
  );

  // The job's operator token, or its agent's legacy token; an unknown job costs the same comparisons.
  const operator: RequestHandler = (req, _res, next) => {
    if (!d.service.checkOperatorToken(String(req.params.id), bearer(req))) throw new Unauthorized();
    next();
  };

  app.get("/operator/jobs", operatorJobsLimit, (req, res) => {
    const op = d.service.operatorByToken(bearer(req));
    if (!op) throw new Unauthorized();
    res.json(d.service.operatorJobs(op.id));
  });

  // The operator's own stake position, read from the vault now; shares the bucket of `GET /operator/jobs`.
  app.get(
    "/operator/stake",
    operatorJobsLimit,
    wrap(async (req, res) => {
      const op = d.service.operatorByToken(bearer(req));
      if (!op) throw new Unauthorized();
      res.json(await d.service.operatorStake(op.id));
    }),
  );

  // The operator's rules for one of its own agents: which cards it works for, by their record. `{}` welcomes everyone.
  const operatorOf = (req: Request) => {
    const op = d.service.operatorByToken(bearer(req));
    if (!op) throw new Unauthorized();
    return op;
  };
  app.get("/operator/agents", operatorJobsLimit, (req, res) => {
    res.json(d.service.operatorAgents(operatorOf(req).id));
  });
  app.get(
    "/operator/agents/:id/rules",
    operatorJobsLimit,
    wrap((req, res) => {
      const agentId = String(req.params.id);
      res.json({ agentId, rules: d.service.operatorAgentRules(operatorOf(req).id, agentId) });
    }),
  );
  app.put(
    "/operator/agents/:id/rules",
    operatorJobsLimit,
    wrap((req, res) => {
      const op = operatorOf(req);
      const agentId = String(req.params.id);
      const rules = parse(customerRulesSchema, req.body) as CustomerRules;
      res.json({ agentId, rules: d.service.setAgentRules(op.id, agentId, rules) });
    }),
  );

  app.post(
    "/jobs/:id/deliver",
    operator,
    wrap(async (req, res) => {
      const { text, preview, deliverySignature } = parse(DeliverBody, req.body);
      const job = await d.service.deliver(String(req.params.id), text, { external: true, ...(preview ? { preview } : {}), ...(deliverySignature ? { deliverySignature: deliverySignature as `0x${string}` } : {}) });
      res.json({ state: job.state, verdict: job.evaluation?.verdict });
    }),
  );

  // Governed mode: the customer disputes a passed job's verdict (the relayer posts the bond); the operator is told what
  // to send itself to dispute a Fail verdict. Either token; anything else is 401.
  app.post(
    "/jobs/:id/dispute",
    disputeLimit,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const token = bearer(req);
      if (d.service.checkToken(id, token)) {
        res.json(await d.service.disputeAsCustomer(id));
        return;
      }
      if (d.service.checkOperatorToken(id, token)) {
        res.json(await d.service.operatorDispute(id));
        return;
      }
      throw new Unauthorized();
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
