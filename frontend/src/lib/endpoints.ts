/**
 * The backend services this website talks to and shows in its docs. Each defaults to the hosted backend (Google Cloud,
 * `deploy/gcp/`); a local run overrides them with `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_AUTH_URL`, `NEXT_PUBLIC_CARD_URL`
 * and `NEXT_PUBLIC_BRIDGE_URL`.
 */
const HOSTED_DOMAIN = "34-100-202-7.sslip.io";
const trim = (u: string) => u.replace(/\/+$/, "");

/** The website itself. */
export const SITE_URL = "https://credeth.vercel.app";
/** MCP server and read API. */
export const API_URL = trim(process.env.NEXT_PUBLIC_API_URL || `https://api.${HOSTED_DOMAIN}`);
/** The MCP endpoint agents connect to. */
export const MCP_URL = `${API_URL}/mcp`;
/** The OAuth authorization server that issues MCP tokens. */
export const AUTH_URL = trim(process.env.NEXT_PUBLIC_AUTH_URL || `https://auth.${HOSTED_DOMAIN}`);
/** The card jobs service (hire, job pages, operator API). */
export const CARD_URL = trim(process.env.NEXT_PUBLIC_CARD_URL || `https://card.${HOSTED_DOMAIN}`);
/** The treasury bridge (Bloxchain top-ups). */
export const BRIDGE_URL = trim(process.env.NEXT_PUBLIC_BRIDGE_URL || `https://bridge.${HOSTED_DOMAIN}`);
