import { describe, expect, it, vi } from "vitest";
import { compareReport, digestReport, fetchPage, isBlockedAddress, parsePage, pricesReport, seoChecks, seoReport, tickersFrom, urlsFrom, WebToolError } from "./webTools.js";

const PAGE = `<!doctype html><html lang="en"><head>
<title>Agent Credit &amp; Payments</title>
<meta name="description" content="How agents borrow against card holds.">
<meta name="viewport" content="width=device-width">
<meta property="og:title" content="Agent Credit">
<link rel="canonical" href="https://example.org/credit">
<script>var secret = "never in the text";</script>
</head><body>
<nav><a href="/home">Home</a></nav>
<h1>Agent credit</h1>
<p>Lenders advance stablecoins to agents against a card hold that already exists. The card hold is confirmed by attestors before any lender funds the agent.</p>
<h2>How repayment works</h2>
<p>When the customer accepts the work, the card is charged and the lenders are repaid first from the settlement vault. Lenders are covered by the operator stake when the customer rejects the work.</p>
<a href="https://other.example/docs">Docs</a> <a href="#top">Top</a> <a href="mailto:a@b.c">Mail</a>
<img src="a.png" alt="chart"><img src="b.png">
</body></html>`;

const res = (body: string, init: ResponseInit = {}) => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8" }, ...init });

describe("isBlockedAddress", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "not-an-ip"])(
    "blocks %s",
    (ip) => expect(isBlockedAddress(ip)).toBe(true),
  );
  it.each(["93.184.215.14", "8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8"])("allows %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));
});

describe("fetchPage", () => {
  it("refuses private hosts, credentials and other schemes before fetching", async () => {
    const f = vi.fn();
    for (const url of ["http://localhost/", "http://127.0.0.1:4050/", "http://169.254.169.254/latest", "http://db.internal/", "ftp://93.184.215.14/", "http://u:p@93.184.215.14/"]) {
      await expect(fetchPage(url, f as unknown as typeof fetch)).rejects.toBeInstanceOf(WebToolError);
    }
    expect(f).not.toHaveBeenCalled();
  });

  it("re-checks every redirect and refuses one to a private address", async () => {
    const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }));
    await expect(fetchPage("http://93.184.215.14/", f as unknown as typeof fetch)).rejects.toMatchObject({ code: "BLOCKED_HOST" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("follows a public redirect and returns the final URL and HTML", async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/page" } }))
      .mockResolvedValueOnce(res("<html>ok</html>"));
    await expect(fetchPage("http://93.184.215.14/", f as unknown as typeof fetch)).resolves.toEqual({ url: "http://93.184.215.14/page", html: "<html>ok</html>" });
  });

  it("refuses non-HTML and error pages", async () => {
    const pdf = vi.fn(async () => res("%PDF", { headers: { "content-type": "application/pdf" } }));
    await expect(fetchPage("http://93.184.215.14/a.pdf", pdf as unknown as typeof fetch)).rejects.toMatchObject({ code: "NOT_HTML" });
    const gone = vi.fn(async () => res("no", { status: 404 }));
    await expect(fetchPage("http://93.184.215.14/x", gone as unknown as typeof fetch)).rejects.toMatchObject({ code: "PAGE_ERROR", status: 502 });
  });
});

describe("parsePage and the reports", () => {
  const p = parsePage(PAGE, "https://example.org/credit");

  it("reads the head, headings, links and body text without scripts or navigation", () => {
    expect(p).toMatchObject({ title: "Agent Credit & Payments", description: "How agents borrow against card holds.", lang: "en", canonical: "https://example.org/credit", viewport: true, ogTitle: "Agent Credit", images: 2, imagesWithoutAlt: 1 });
    expect(p.headings).toEqual([{ level: 1, text: "Agent credit" }, { level: 2, text: "How repayment works" }]);
    expect(p.links.map((l) => [l.href, l.external])).toEqual([["https://example.org/home", false], ["https://other.example/docs", true]]);
    expect(p.text).not.toContain("secret");
    expect(p.text).not.toContain("Home");
  });

  it("digests the page from its own sentences", () => {
    const r = digestReport(p);
    expect(r).toContain("Agent credit");
    expect(r).toContain("lenders are repaid first");
  });

  it("scores 12 SEO checks and lists what to fix", () => {
    const checks = seoChecks(p);
    expect(checks).toHaveLength(12);
    expect(checks.some((c) => !c.ok)).toBe(true);
    expect(seoReport(p)).toMatch(/Score: \d+ of 12 checks pass/);
  });

  it("compares pages side by side", () => {
    const q = parsePage(PAGE.replace("Agent Credit &amp; Payments", "Other site"), "https://other.example/");
    const r = compareReport([p, q]);
    expect(r).toContain("example.org");
    expect(r).toContain("other.example");
  });
});

describe("brief parsing", () => {
  it("takes distinct links in order, without trailing punctuation", () => {
    expect(urlsFrom("Compare https://a.com/x, https://b.org. and https://a.com/x again (https://c.io)", 3)).toEqual(["https://a.com/x", "https://b.org", "https://c.io"]);
    expect(urlsFrom("no links here", 3)).toEqual([]);
  });

  it("names tickers by symbol or name, defaulting to BTC, ETH and HBAR", () => {
    expect(tickersFrom("prices for bitcoin, SOL and hedera please")).toEqual(["BTC", "SOL", "HBAR"]);
    expect(tickersFrom("what is the market doing")).toEqual(["BTC", "ETH", "HBAR"]);
    // A lowercase short word is not a ticker ("op", "uni" in prose).
    expect(tickersFrom("on top of uni work, price ETH")).toEqual(["ETH"]);
  });
});

describe("pricesReport", () => {
  it("reports prices from the price source and says it is not advice", async () => {
    const f = vi.fn(async () => Response.json({ bitcoin: { usd: 97000.5, usd_24h_change: -1.25, usd_market_cap: 1.9e12 }, "hedera-hashgraph": { usd: 0.2345, usd_24h_change: 4.5 } }));
    const r = await pricesReport("BTC and HBAR", f as unknown as typeof fetch, () => new Date("2026-12-06T10:00:00Z"));
    expect(r.tickers).toEqual(["BTC", "HBAR"]);
    expect(r.report).toContain("- BTC: $97,000.50 (24h -1.25%), market cap $1.90T");
    expect(r.report).toContain("Biggest 24h move: HBAR +4.50%.");
    expect(r.report).toContain("not financial advice");
    expect(r.source).toContain("ids=bitcoin,hedera-hashgraph");
    // The machine-readable copy the Credit Officer's price feed reads.
    expect(r.asOf).toBe("2026-12-06T10:00:00.000Z");
    expect(r.prices).toEqual([
      { symbol: "BTC", price: 97000.5, change24hPct: -1.25 },
      { symbol: "HBAR", price: 0.2345, change24hPct: 4.5 },
    ]);
  });

  it("fails (so nothing settles) when the source is down", async () => {
    const f = vi.fn(async () => new Response("busy", { status: 429 }));
    await expect(pricesReport("ETH", f as unknown as typeof fetch)).rejects.toMatchObject({ code: "PRICES_UNAVAILABLE", status: 502 });
  });
});
