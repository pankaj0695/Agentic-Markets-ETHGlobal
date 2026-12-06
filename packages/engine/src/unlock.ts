/**
 * Pay to unlock: before the card is charged the customer sees a preview of the delivered work and the hash of the
 * full text; the full text unlocks once the hold is captured. A customer who rejects never had the work, and the hash
 * shows the operator did not swap it afterwards. Pure.
 */
import type { JobState } from "./job.js";

/** The longest preview an operator may supply with a delivery. */
export const MAX_PREVIEW_CHARS = 2_000;

const SHARE = 0.25;
const MIN_CHARS = 80;
const MAX_CHARS = 600;
/** A cut at a word may give back at most this share of the limit; past that the text is cut mid-word. */
const WORD_SLACK = 0.4;

/**
 * The default preview: the opening quarter of the text (at least 80, at most 600 characters, never more than half),
 * cut at a word and ended with "…".
 */
export function previewOf(text: string): string {
  const t = text.trim();
  const limit = Math.min(Math.max(Math.round(t.length * SHARE), MIN_CHARS), MAX_CHARS, Math.floor(t.length / 2));
  if (limit <= 0) return "…";
  const space = t.lastIndexOf(" ", limit);
  const cut = space >= limit * (1 - WORD_SLACK) ? space : limit;
  return `${t.slice(0, cut).trimEnd()}…`;
}

const UNLOCKED: ReadonlySet<JobState> = new Set(["captured", "settled"]);

/** Whether the customer may read the full delivered work: only once the card was charged. */
export function isDeliverableUnlocked(state: JobState): boolean {
  return UNLOCKED.has(state);
}
