/**
 * CredETH MCP server: an OAuth 2.1 resource server (RFC 9728 metadata, audience-bound bearer tokens) exposing the
 * CredETH tools over stateless Streamable HTTP, plus the unauthenticated read API for the dashboard (Ruling R14):
 * `GET /events`, `GET /agents`, `GET /lenders`, `GET /receivables/:id`, `GET /invoices/:keccak`, `GET /health`, and the
 * CredETH reads `GET /officer/decisions`, `GET /holds`, `GET /treasury`, and the bridge's `POST /operator/events`.
 */
import { ALL_SCOPES } from "@credeth/shared";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { getOAuthProtectedResourceMetadataUrl, mcpAuthMetadataRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { OAuthMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { timingSafeEqual } from "node:crypto";
import express, { type NextFunction, type Request, type Response } from "express";
import { jsonSafe } from "./orchestrator/audit.js";
import { bytes32 } from "./orchestrator/common.js";
import { ToolError } from "./orchestrator/errors.js";
import { receivableDetails, type ReceivableDetails } from "./orchestrator/receivables.js";
import { recordTreasuryEvent } from "./orchestrator/operator.js";
import { officerDecisions } from "./orchestrator/risk.js";
import { staleWhileRevalidate } from "./orchestrator/swr.js";
import type { Orchestrator } from "./orchestrator/types.js";
import { registerTools } from "./tools.js";

export { createVerifier, callerFrom, requireRoleAndScope, InsufficientScopeError } from "./auth.js";
export { registerTools } from "./tools.js";
export type * from "./orchestrator/types.js";

export const SERVER_INFO = { name: "credeth-mcp", version: "0.1.0" } as const;

export interface McpAppDeps {
  orchestrator: Orchestrator;
  /** `MCP_RESOURCE_URL`: the token audience and the path `POST` is served on. */
  resource: URL;
  /** The authorization server's RFC 8414 metadata (fetched from `AUTH_ISSUER` at boot). */
  oauthMetadata: OAuthMetadata;
  verifier: OAuthTokenVerifier;
  /** Origins allowed to read the read API from a browser (`*` allows any). */
  corsOrigins: string[];
  /** CredETH: the bridge app's `GET /status` (WP8), proxied as `GET /treasury`; absent or failing means unavailable. */
  treasuryStatus?: () => Promise<unknown>;
  /** CredETH: `MCP_OPERATOR_TOKEN`, the bearer the bridge posts treasury events with; unset disables the endpoint. */
  operatorToken?: string;
}

/** Constant-time bearer check for the operator endpoint. */
function operatorAuth(token: string | undefined) {
  const expected = token ? Buffer.from(`Bearer ${token}`) : undefined;
  return (req: Request, res: Response, next: NextFunction) => {
    if (!expected) {
      res.status(503).json({ code: "NOT_CONFIGURED", message: "MCP_OPERATOR_TOKEN is not set" });
      return;
    }
    const got = Buffer.from(req.headers.authorization ?? "");
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      res.status(401).json({ code: "UNAUTHORIZED", message: "operator token required" });
      return;
    }
    next();
  };
}

/** A fresh MCP server with every tool registered (one per request: the transport is stateless). */
export function createMcpServer(o: Orchestrator): McpServer {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} } });
  registerTools(server, o);
  return server;
}

function cors(origins: string[]) {
  const any = origins.includes("*");
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && (any || origins.includes(origin))) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
      res.set("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.set("Access-Control-Allow-Headers", "Content-Type");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  };
}

function sendError(res: Response, err: unknown, o: Orchestrator): void {
  if (err instanceof ToolError) {
    const status = err.code === "NOT_FOUND" ? 404 : err.code === "BAD_INPUT" ? 400 : err.code === "NOT_DEPLOYED" ? 503 : 500;
    res.status(status).json(err.toJSON());
    return;
  }
  o.log("read api error", { error: err instanceof Error ? err.message : String(err) });
  res.status(500).json({ code: "INTERNAL", message: "Internal Server Error" });
}

/** Dashboards poll each receivable every few seconds; one relay read set per id per window is plenty. */
const RECEIVABLE_CACHE_MS = 5_000;

export function createMcpApp(deps: McpAppDeps): express.Express {
  const { orchestrator: o, resource, oauthMetadata, verifier } = deps;
  const app = express();
  app.disable("x-powered-by");

  // Read API (no auth; public demo data, hashes and amounts only).
  const read = express.Router();
  read.use(cors(deps.corsOrigins));
  read.get("/health", (_req, res) => {
    res.json({ ok: true, resource: resource.href, authorizationServer: oauthMetadata.issuer, events: o.events.last()?.seq ?? 0 });
  });
  read.get("/events", (_req, res) => {
    res.json(o.events.list());
  });
  read.get("/agents", async (_req, res) => {
    try {
      res.json(jsonSafe(await o.stats.listAgents()));
    } catch (err) {
      sendError(res, err, o);
    }
  });
  read.get("/lenders", async (_req, res) => {
    try {
      res.json(jsonSafe(await o.stats.listLenders()));
    } catch (err) {
      sendError(res, err, o);
    }
  });
  const receivables = staleWhileRevalidate<ReceivableDetails>(RECEIVABLE_CACHE_MS);
  read.get("/receivables/:id", async (req, res) => {
    try {
      const id = String(req.params.id).toLowerCase();
      res.json(await receivables.get(id, () => receivableDetails(o, id)));
    } catch (err) {
      sendError(res, err, o);
    }
  });
  // CredETH: the credit officer's decisions, active facility holds and the governed treasury (via the bridge).
  read.get("/officer/decisions", (req, res) => {
    const raw = Number(req.query.limit ?? 50);
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 500) : 50;
    res.json(jsonSafe(officerDecisions(o, limit)));
  });
  read.get("/holds", (_req, res) => {
    res.json(o.holds.list(Number(o.now())));
  });
  read.get("/treasury", async (_req, res) => {
    if (!deps.treasuryStatus) {
      res.json({ available: false });
      return;
    }
    try {
      const status = await deps.treasuryStatus();
      res.json({ available: true, ...(status && typeof status === "object" ? (status as object) : {}) });
    } catch (err) {
      o.log("treasury status unavailable", { error: err instanceof Error ? err.message : String(err) });
      res.json({ available: false });
    }
  });
  // The invoice file itself, so anyone can hash it and compare with the registry's detailsCommitment.
  read.get("/invoices/:keccak", (req, res) => {
    try {
      const keccak = bytes32(String(req.params.keccak), "keccak");
      const meta = o.invoices.meta(keccak);
      if (!meta) throw new ToolError("NOT_FOUND", `no invoice document ${keccak}`);
      res
        .set({
          "Content-Type": meta.mime,
          "Content-Disposition": `inline; filename="${encodeURIComponent(meta.filename)}"`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "public, max-age=31536000, immutable",
        })
        .send(Buffer.from(o.invoices.bytes(meta)));
    } catch (err) {
      sendError(res, err, o);
    }
  });
  app.use(read);

  // CredETH bridge events (operator token, not an agent token); same record path as the tools.
  app.post("/operator/events", operatorAuth(deps.operatorToken), express.json({ limit: "64kb" }), async (req, res) => {
    try {
      const { event, duplicate } = await recordTreasuryEvent(o, req.body);
      res.status(duplicate ? 200 : 201).json(jsonSafe({ duplicate, event }));
    } catch (err) {
      sendError(res, err, o);
    }
  });

  // RFC 9728 protected resource metadata (path-specific, plus the root alias some clients probe first).
  const scopesSupported = [...ALL_SCOPES];
  app.use(mcpAuthMetadataRouter({ oauthMetadata, resourceServerUrl: resource, scopesSupported, resourceName: "CredETH MCP" }));
  if (resource.pathname !== "/") {
    app.get("/.well-known/oauth-protected-resource", (_req, res) => {
      res.json({ resource: resource.href, authorization_servers: [oauthMetadata.issuer], scopes_supported: scopesSupported, resource_name: "CredETH MCP" });
    });
  }

  const bearer = requireBearerAuth({
    verifier,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    expectedResource: resource,
  });

  app.post(resource.pathname, bearer, express.json({ limit: "4mb" }), async (req, res) => {
    const server = createMcpServer(o);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      o.log("mcp request failed", { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  });
  // Stateless server: no SSE stream to resume and no session to delete.
  app.all(resource.pathname, bearer, (_req, res) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  });

  return app;
}
