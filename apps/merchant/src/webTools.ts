/**
 * The paid content of the web-data services: read live web pages (page digest, SEO audit, site comparison) and live
 * token prices. No LLM: every figure comes from the fetched page or the price API, and every report names its sources.
 *
 * Page fetches only reach public addresses: the host is resolved and refused when any address is private, loopback,
 * link-local or reserved, and each redirect is checked the same way (at most 3). A fetch stops after 10 s or 2 MB.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class WebToolError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const FETCH_TIMEOUT_MS = 10_000;
const MAX_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;
const USER_AGENT = "Mozilla/5.0 (compatible; WebAgent/1.0)";

// ---------------------------------------------------------------- address checks

function ipv4Blocked(ip: string): boolean {
  const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Whether an IP literal is not a public unicast address. */
export function isBlockedAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return ipv4Blocked(ip);
  if (v !== 6) return true;
  const s = ip.toLowerCase();
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Blocked(mapped[1]!);
  return s === "::" || s === "::1" || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || s.startsWith("ff");
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebToolError(400, "BAD_URL", `not a URL: ${raw.slice(0, 120)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebToolError(400, "BAD_URL", "only http and https links");
  if (url.username || url.password) throw new WebToolError(400, "BAD_URL", "links with credentials are refused");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) throw new WebToolError(400, "BLOCKED_HOST", "private hosts are refused");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [] as { address: string }[])).map((a) => a.address);
  if (addresses.length === 0) throw new WebToolError(422, "UNRESOLVED", `cannot resolve ${host}`);
  if (addresses.some(isBlockedAddress)) throw new WebToolError(400, "BLOCKED_HOST", "private or reserved addresses are refused");
  return url;
}

/** Fetches a public page: the final URL and its HTML (at most 2 MB). */
export async function fetchPage(raw: string, fetchImpl: typeof fetch = fetch): Promise<{ url: string; html: string }> {
  let url = await assertPublicUrl(raw);
  for (let hop = 0; ; hop++) {
    let res: Response;
    try {
      res = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml" } });
    } catch (err) {
      throw new WebToolError(502, "FETCH_FAILED", `could not load ${url.host}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      if (hop >= MAX_REDIRECTS) throw new WebToolError(502, "TOO_MANY_REDIRECTS", `${url.host} redirected more than ${MAX_REDIRECTS} times`);
      url = await assertPublicUrl(new URL(res.headers.get("location")!, url).href);
      continue;
    }
    if (!res.ok) throw new WebToolError(502, "PAGE_ERROR", `${url.host} answered ${res.status}`);
    const type = res.headers.get("content-type") ?? "";
    if (type && !/html|xml|text\/plain/i.test(type)) throw new WebToolError(422, "NOT_HTML", `${url.href} is ${type.split(";")[0]}, not a web page`);
    const reader = res.body?.getReader();
    if (!reader) return { url: url.href, html: "" };
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      chunks.push(value);
      if (size >= MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    return { url: url.href, html: Buffer.concat(chunks).toString("utf8") };
  }
}

// ---------------------------------------------------------------- HTML to facts

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1]?.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const clean = (s: string) => decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) out[m[1]!.toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? "");
  return out;
}

export type Page = {
  url: string;
  title: string;
  description: string;
  lang: string;
  canonical: string;
  viewport: boolean;
  ogTitle: string;
  ogImage: string;
  headings: { level: number; text: string }[];
  links: { text: string; href: string; external: boolean }[];
  images: number;
  imagesWithoutAlt: number;
  text: string;
  words: number;
};

export function parsePage(html: string, url: string): Page {
  const base = new URL(url);
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const metas = [...stripped.matchAll(/<meta\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const meta = (key: string) => metas.find((m) => (m.name ?? m.property ?? "").toLowerCase() === key)?.content?.trim() ?? "";
  const headings = [...stripped.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)].map((m) => ({ level: Number(m[1]), text: clean(m[2]!) })).filter((h) => h.text);
  const links: Page["links"] = [];
  const seen = new Set<string>();
  for (const m of stripped.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const href = attrs(`<a ${m[1]}>`).href;
    if (!href || /^(#|javascript:|mailto:|tel:)/i.test(href)) continue;
    let abs: URL;
    try {
      abs = new URL(href, base);
    } catch {
      continue;
    }
    if (abs.protocol !== "http:" && abs.protocol !== "https:") continue;
    abs.hash = "";
    if (seen.has(abs.href)) continue;
    seen.add(abs.href);
    links.push({ text: clean(m[2]!).slice(0, 80), href: abs.href, external: abs.host !== base.host });
  }
  const imgs = [...stripped.matchAll(/<img\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const bodyHtml = stripped.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? stripped;
  const text = decodeEntities(
    bodyHtml
      .replace(/<(nav|footer|header|aside|form)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<\/(p|div|section|article|li|h[1-6]|tr|br|blockquote)\s*>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  )
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
  const canonicalTag = [...stripped.matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0])).find((a) => (a.rel ?? "").toLowerCase() === "canonical");
  return {
    url,
    title: clean(stripped.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ""),
    description: meta("description") || meta("og:description"),
    lang: attrs(stripped.match(/<html\b[^>]*>/i)?.[0] ?? "").lang ?? "",
    canonical: canonicalTag?.href ?? "",
    viewport: Boolean(meta("viewport")),
    ogTitle: meta("og:title"),
    ogImage: meta("og:image"),
    headings,
    links,
    images: imgs.length,
    imagesWithoutAlt: imgs.filter((a) => !("alt" in a)).length,
    text,
    words: text.split(/\s+/).filter((w) => /\p{L}/u.test(w)).length,
  };
}

// ---------------------------------------------------------------- extractive summary

const STOP = new Set(
  "a about above after again against all also am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers him his how i if in into is it its itself just me more most my no nor not now of off on once only or other our ours out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours get got one two new use used using like may might must many much us via per make made way well".split(" "),
);

const tokens = (s: string) => (s.toLowerCase().match(/\p{L}[\p{L}\p{N}'-]*/gu) ?? []).filter((w) => w.length > 2 && !STOP.has(w));

export function keywords(text: string, n = 8): string[] {
  const tf = new Map<string, number>();
  for (const w of tokens(text)) if (w.length >= 4) tf.set(w, (tf.get(w) ?? 0) + 1);
  return [...tf.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([w]) => w);
}

/** The `n` most representative sentences, in page order (term-frequency scoring). */
export function keySentences(text: string, n = 5): string[] {
  const sentences = text
    .split(/\n+/)
    .flatMap((p) => p.split(/(?<=[.!?])\s+(?=[A-Z0-9“"'])/))
    .map((s) => s.trim())
    .filter((s) => s.length >= 40 && s.length <= 400 && s.split(/\s+/).length >= 7 && /[.!?]["”']?$/.test(s));
  const tf = new Map<string, number>();
  for (const w of tokens(text)) tf.set(w, (tf.get(w) ?? 0) + 1);
  const seen = new Set<string>();
  const scored = sentences
    .map((s, i) => {
      const ws = tokens(s);
      return { s, i, score: ws.reduce((t, w) => t + (tf.get(w) ?? 0), 0) / Math.sqrt(ws.length + 1) };
    })
    .filter(({ s }) => {
      const k = s.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  return scored.sort((a, b) => b.score - a.score).slice(0, n).sort((a, b) => a.i - b.i).map((x) => x.s);
}

/** The http(s) links in a brief, in order, at most `max`. */
export function urlsFrom(q: string, max: number): string[] {
  const out: string[] = [];
  for (const m of q.match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []) {
    const u = m.replace(/[.,;:!?]+$/, "");
    if (!out.includes(u)) out.push(u);
    if (out.length >= max) break;
  }
  return out;
}

const readMinutes = (words: number) => Math.max(1, Math.round(words / 230));

// ---------------------------------------------------------------- reports

export function digestReport(p: Page): string {
  const outline = p.headings.filter((h) => h.level <= 3).slice(0, 14).map((h) => `${"  ".repeat(h.level - 1)}- ${h.text}`);
  const points = keySentences(p.text, 5);
  const kw = keywords(p.text, 8);
  const links = p.links.filter((l) => l.text).slice(0, 8);
  return [
    `Title: ${p.title || "(none)"}`,
    `Address: ${p.url}`,
    p.description ? `Description: ${p.description}` : "Description: (the page has none)",
    `Length: ${p.words.toLocaleString("en-US")} words, about ${readMinutes(p.words)} min to read`,
    "",
    "Outline:",
    ...(outline.length ? outline : ["- (no headings)"]),
    "",
    "Key points:",
    ...(points.length ? points.map((s, i) => `${i + 1}. ${s}`) : ["(the page has too little running text to summarise)"]),
    "",
    `Keywords: ${kw.length ? kw.join(", ") : "(none stand out)"}`,
    "",
    "Main links:",
    ...(links.length ? links.map((l) => `- ${l.text}: ${l.href}`) : ["- (none)"]),
  ].join("\n");
}

type Check = { ok: boolean; name: string; detail: string; fix: string };

export function seoChecks(p: Page): Check[] {
  const h1 = p.headings.filter((h) => h.level === 1).length;
  const h2 = p.headings.filter((h) => h.level === 2).length;
  const tl = p.title.length;
  const dl = p.description.length;
  const internal = p.links.filter((l) => !l.external).length;
  return [
    { ok: tl >= 30 && tl <= 60, name: "Title length", detail: tl ? `${tl} characters: "${p.title}"` : "no <title>", fix: "Write a 30–60 character title that leads with the main topic." },
    { ok: dl >= 70 && dl <= 160, name: "Meta description", detail: dl ? `${dl} characters` : "missing", fix: "Add a 70–160 character meta description that says what the page offers." },
    { ok: h1 === 1, name: "One H1 heading", detail: `${h1} H1 heading${h1 === 1 ? "" : "s"}`, fix: h1 === 0 ? "Add one H1 with the page's main topic." : "Keep a single H1 and turn the others into H2s." },
    { ok: h2 >= 2, name: "Section headings", detail: `${h2} H2 heading${h2 === 1 ? "" : "s"}`, fix: "Break the content into sections with descriptive H2 headings." },
    { ok: p.words >= 300, name: "Content length", detail: `${p.words.toLocaleString("en-US")} words`, fix: "Add useful body text: thin pages rarely rank (aim for 300+ words)." },
    { ok: p.images === 0 || p.imagesWithoutAlt === 0, name: "Image alt text", detail: p.images ? `${p.images - p.imagesWithoutAlt} of ${p.images} images have alt text` : "no images", fix: "Give every image an alt attribute describing it." },
    { ok: internal >= 3, name: "Internal links", detail: `${internal} links to the same site`, fix: "Link to related pages on your site so visitors and crawlers find them." },
    { ok: Boolean(p.canonical), name: "Canonical link", detail: p.canonical || "missing", fix: 'Add <link rel="canonical"> pointing at the preferred address.' },
    { ok: Boolean(p.lang), name: "Language", detail: p.lang ? `lang="${p.lang}"` : "no lang attribute", fix: 'Set <html lang="…"> for screen readers and search engines.' },
    { ok: p.viewport, name: "Mobile viewport", detail: p.viewport ? "set" : "missing", fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' },
    { ok: Boolean(p.ogTitle && p.ogImage), name: "Social preview", detail: `og:title ${p.ogTitle ? "set" : "missing"}, og:image ${p.ogImage ? "set" : "missing"}`, fix: "Add og:title and og:image so shared links show a proper card." },
    { ok: p.url.startsWith("https://"), name: "HTTPS", detail: new URL(p.url).protocol.replace(":", ""), fix: "Serve the page over HTTPS." },
  ];
}

export function seoReport(p: Page): string {
  const checks = seoChecks(p);
  const passed = checks.filter((c) => c.ok).length;
  const fixes = checks.filter((c) => !c.ok);
  return [
    `Page: ${p.url}`,
    `Score: ${passed} of ${checks.length} checks pass`,
    "",
    "Checks:",
    ...checks.map((c) => `${c.ok ? "PASS" : "FIX "}  ${c.name}: ${c.detail}`),
    "",
    "What to fix, most important first:",
    ...(fixes.length ? fixes.map((c, i) => `${i + 1}. ${c.fix}`) : ["Nothing: every check passes."]),
    "",
    `Top keywords on the page: ${keywords(p.text, 8).join(", ") || "(none stand out)"}`,
  ].join("\n");
}

export function compareReport(pages: Page[]): string {
  const kws = pages.map((p) => new Set(keywords(`${p.title} ${p.description} ${p.headings.map((h) => h.text).join(" ")} ${p.text}`, 15)));
  const shared = [...kws[0]!].filter((k) => kws.every((s) => s.has(k)));
  const host = (p: Page) => new URL(p.url).host;
  const block = (p: Page, i: number) => {
    const unique = [...kws[i]!].filter((k) => !kws.some((s, j) => j !== i && s.has(k))).slice(0, 8);
    const lead = p.description || keySentences(p.text, 1)[0] || "(no description)";
    return [
      `${i + 1}. ${host(p)} (${p.url})`,
      `   Title: ${p.title || "(none)"}`,
      `   Pitch: ${lead}`,
      `   Size: ${p.words.toLocaleString("en-US")} words, ${p.headings.filter((h) => h.level === 2).length} sections, ${p.links.length} links`,
      `   Sections: ${[...new Set(p.headings.filter((h) => h.level <= 2).map((h) => (h.text.length > 60 ? `${h.text.slice(0, 57).trimEnd()}…` : h.text)))].slice(0, 6).join(" · ") || "(no headings)"}`,
      `   Only here: ${unique.join(", ") || "(nothing distinctive)"}`,
    ].join("\n");
  };
  const longest = [...pages].sort((a, b) => b.words - a.words)[0]!;
  return [
    `Compared ${pages.length} pages:`,
    "",
    ...pages.flatMap((p, i) => [block(p, i), ""]),
    `Shared themes: ${shared.join(", ") || "(none in common)"}`,
    `Most content: ${host(longest)} (${longest.words.toLocaleString("en-US")} words)`,
    `SEO basics passed: ${pages.map((p) => `${host(p)} ${seoChecks(p).filter((c) => c.ok).length}/12`).join(", ")}`,
  ].join("\n");
}

// ---------------------------------------------------------------- token prices

export const TOKEN_IDS: Record<string, string> = {
  BTC: "bitcoin", ETH: "ethereum", HBAR: "hedera-hashgraph", SOL: "solana", USDC: "usd-coin", USDT: "tether", BNB: "binancecoin",
  XRP: "ripple", ADA: "cardano", DOGE: "dogecoin", AVAX: "avalanche-2", DOT: "polkadot", LINK: "chainlink", ARB: "arbitrum",
  OP: "optimism", LTC: "litecoin", TRX: "tron", TON: "the-open-network", NEAR: "near", ATOM: "cosmos", UNI: "uniswap",
  AAVE: "aave", "1INCH": "1inch", POL: "polygon-ecosystem-token", SUI: "sui", APT: "aptos",
};
const NAMES: Record<string, string> = { bitcoin: "BTC", ether: "ETH", ethereum: "ETH", hedera: "HBAR", solana: "SOL", ripple: "XRP", cardano: "ADA", dogecoin: "DOGE", avalanche: "AVAX", polkadot: "DOT", chainlink: "LINK", arbitrum: "ARB", optimism: "OP", litecoin: "LTC", tron: "TRX", toncoin: "TON", cosmos: "ATOM", uniswap: "UNI", polygon: "POL", aptos: "APT" };

/** The tickers named in a brief (symbols or names), at most 10; BTC, ETH and HBAR when none is named. */
export function tickersFrom(q: string): string[] {
  const out: string[] = [];
  for (const w of q.match(/[A-Za-z0-9]+/g) ?? []) {
    const sym = TOKEN_IDS[w.toUpperCase()] && (w === w.toUpperCase() || w.length >= 4) ? w.toUpperCase() : NAMES[w.toLowerCase()];
    if (sym && !out.includes(sym)) out.push(sym);
    if (out.length >= 10) break;
  }
  return out.length ? out : ["BTC", "ETH", "HBAR"];
}

const usd = (n: number) => (n >= 1 ? `$${n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}` : `$${n.toPrecision(4)}`);
const big = (n: number) => (n >= 1e12 ? `$${(n / 1e12).toFixed(2)}T` : n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : usd(n));

export const COINGECKO = "https://api.coingecko.com/api/v3/simple/price";

/** One token's price as machine-readable data (the shape the Credit Officer's price feed reads). */
export type TokenPrice = { symbol: string; price: number; change24hPct: number };

export async function pricesReport(
  q: string,
  fetchImpl: typeof fetch = fetch,
  now = () => new Date(),
): Promise<{ report: string; tickers: string[]; source: string; asOf: string; prices: TokenPrice[] }> {
  const tickers = tickersFrom(q);
  const ids = tickers.map((t) => TOKEN_IDS[t]!);
  const source = `${COINGECKO}?ids=${ids.join(",")}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true&include_last_updated_at=true`;
  let data: Record<string, { usd?: number; usd_24h_change?: number; usd_market_cap?: number; last_updated_at?: number }>;
  try {
    const res = await fetchImpl(source, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "application/json", "user-agent": USER_AGENT } });
    if (!res.ok) throw new Error(`CoinGecko answered ${res.status}`);
    data = (await res.json()) as typeof data;
  } catch (err) {
    throw new WebToolError(502, "PRICES_UNAVAILABLE", `live prices are unavailable right now: ${err instanceof Error ? err.message : String(err)}`);
  }
  const rows = tickers.map((t) => ({ t, d: data[TOKEN_IDS[t]!] })).filter((r) => typeof r.d?.usd === "number");
  if (rows.length === 0) throw new WebToolError(502, "PRICES_UNAVAILABLE", "the price source returned no prices");
  const movers = rows.filter((r) => typeof r.d!.usd_24h_change === "number").sort((a, b) => Math.abs(b.d!.usd_24h_change!) - Math.abs(a.d!.usd_24h_change!));
  const pct = (n?: number) => (typeof n === "number" ? `${n >= 0 ? "+" : ""}${n.toFixed(2)}%` : "n/a");
  const asOf = now().toISOString();
  const report = [
    `Prices in USD at ${asOf.replace("T", " ").slice(0, 16)} UTC:`,
    "",
    ...rows.map((r) => `- ${r.t}: ${usd(r.d!.usd!)} (24h ${pct(r.d!.usd_24h_change)})${r.d!.usd_market_cap ? `, market cap ${big(r.d!.usd_market_cap)}` : ""}`),
    "",
    movers[0] ? `Biggest 24h move: ${movers[0].t} ${pct(movers[0].d!.usd_24h_change)}.` : "",
    rows.length < tickers.length ? `No price for: ${tickers.filter((t) => !rows.some((r) => r.t === t)).join(", ")}.` : "",
    "Source: CoinGecko public API. Information only, not financial advice.",
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n");
  const prices = rows.map((r) => ({ symbol: r.t, price: r.d!.usd!, change24hPct: r.d!.usd_24h_change ?? 0 }));
  return { report, tickers: rows.map((r) => r.t), source, asOf, prices };
}
