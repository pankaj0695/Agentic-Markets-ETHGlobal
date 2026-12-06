import { describe, expect, it } from "vitest";
import { isDeliverableUnlocked, MAX_PREVIEW_CHARS, previewOf } from "./unlock.js";

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

describe("previewOf", () => {
  it("shows about a quarter of a long text, cut at a word, and marks the cut", () => {
    const text = words(200); // ~1,500 characters
    const p = previewOf(text);
    expect(p.endsWith("…")).toBe(true);
    const shown = p.slice(0, -1);
    expect(text.startsWith(shown)).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(Math.round(text.length / 4));
    expect(shown.length).toBeGreaterThan(Math.round(text.length / 4) * 0.6);
    expect(text[shown.length]).toBe(" "); // cut at a word boundary
  });

  it("never shows more than 600 characters, however long the text", () => {
    expect(previewOf(words(5_000)).length).toBeLessThanOrEqual(601);
  });

  it("never shows more than half of a short text", () => {
    const text = "A short answer that the customer should not get in full.";
    const shown = previewOf(text).replace(/…$/, "");
    expect(shown.length).toBeLessThanOrEqual(Math.floor(text.length / 2));
    expect(text.startsWith(shown)).toBe(true);
  });

  it("cuts mid-word when a text has no space near the limit", () => {
    const text = "x".repeat(1_000);
    expect(previewOf(text)).toBe(`${"x".repeat(250)}…`);
  });

  it("ignores surrounding whitespace", () => {
    expect(previewOf(`   ${words(200)}  `)).toBe(previewOf(words(200)));
  });

  it("an operator's own preview is capped", () => {
    expect(MAX_PREVIEW_CHARS).toBe(2_000);
  });
});

describe("isDeliverableUnlocked", () => {
  it("unlocks the full work only once the card is charged", () => {
    expect(isDeliverableUnlocked("captured")).toBe(true);
    expect(isDeliverableUnlocked("settled")).toBe(true);
    for (const s of ["requested", "held", "financed", "delivered", "passed", "accepted", "failed", "released", "covered", "cancelled"] as const) {
      expect(isDeliverableUnlocked(s)).toBe(false);
    }
  });
});
