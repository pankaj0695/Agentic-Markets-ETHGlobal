/** Delivery evaluation: deterministic checks, then an optional LLM judge behind a port. */
import type { AgentOffer } from "./config.js";

export type Check = { name: string; ok: boolean; detail: string };
export type JudgeVerdict = { pass: boolean; score: number; reason: string };
export type Evaluation = { verdict: "pass" | "fail"; checks: Check[]; judge?: JudgeVerdict };
export type Criteria = AgentOffer["criteria"];

export interface JudgePort {
  judge(i: { brief: string; mustInclude: string[]; deliverable: string }): Promise<JudgeVerdict>;
}

export const MAX_DELIVERABLE_CHARS = 60_000;

const URL_RE = /https?:\/\/[^\s<>]+/gi;
const TRAILING = new Set([".", ",", ";", ":", ")", "]", "}", "'", '"']);

/** Drops trailing punctuation with a backwards scan: linear, unlike an unanchored `+$` regex. */
function stripTrailing(s: string): string {
  let end = s.length;
  while (end > 0 && TRAILING.has(s[end - 1]!)) end--;
  return s.slice(0, end);
}

function distinctUrls(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.match(URL_RE) ?? []) {
    try {
      const u = new URL(stripTrailing(m));
      if ((u.protocol === "http:" || u.protocol === "https:") && u.hostname) out.add(u.href);
    } catch {
      // not a URL
    }
  }
  return out;
}

export function deterministicChecks(criteria: Criteria, text: string): Check[] {
  const trimmed = text.trim();
  const tooLarge = text.length > MAX_DELIVERABLE_CHARS;
  const found = tooLarge ? 0 : distinctUrls(text).size; // never scan oversize, untrusted text
  const lower = text.toLowerCase();
  const missing = criteria.mustInclude.filter((t) => !lower.includes(t.toLowerCase()));
  return [
    { name: "not_empty", ok: trimmed.length > 0, detail: trimmed.length > 0 ? "has content" : "deliverable is empty" },
    { name: "max_size", ok: text.length <= MAX_DELIVERABLE_CHARS, detail: `${text.length} of at most ${MAX_DELIVERABLE_CHARS} chars` },
    { name: "min_length", ok: trimmed.length >= criteria.minChars, detail: `${trimmed.length} chars, ${criteria.minChars} required` },
    { name: "sources", ok: found >= criteria.minSources, detail: tooLarge ? "text too large to scan for URLs" : `${found} distinct URLs found, ${criteria.minSources} required` },
    { name: "must_include", ok: missing.length === 0, detail: missing.length ? `missing: ${missing.join(", ")}` : "all required terms present" },
  ];
}

export async function evaluate(i: { brief: string; criteria: Criteria; deliverable: string; judge?: JudgePort }): Promise<Evaluation> {
  const checks = deterministicChecks(i.criteria, i.deliverable);
  if (checks.some((c) => !c.ok)) return { verdict: "fail", checks };
  if (!i.judge) return { verdict: "pass", checks };
  const judge = await i.judge.judge({ brief: i.brief, mustInclude: i.criteria.mustInclude, deliverable: i.deliverable });
  return { verdict: judge.pass ? "pass" : "fail", checks, judge };
}
