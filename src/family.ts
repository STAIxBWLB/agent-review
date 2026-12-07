/**
 * Issue #190: one canonical reviewer family. Reviewers wrote the same family several ways (`codex`, `openai`, `gpt`),
 * and the gate compared reviewer ids as strings, so `claude-arev-runner` passed against `claude`. Every reader and
 * writer maps a family or peer id through `modelFamily`.
 */

const ALIASES: Readonly<Record<string, string>> = {
  claude: "anthropic", anthropic: "anthropic",
  codex: "openai", openai: "openai", gpt: "openai",
  kimi: "moonshot", moonshot: "moonshot",
  qwen: "alibaba", alibaba: "alibaba",
};

/** The canonical family of a family name or peer id, or undefined when unknown. A suffixed id maps by its prefix. */
export function modelFamily(value: string): string | undefined {
  const lower = value.trim().toLowerCase();
  if (Object.hasOwn(ALIASES, lower)) return ALIASES[lower];
  const dash = lower.indexOf("-");
  if (dash <= 0) return undefined;
  const prefix = lower.slice(0, dash);
  return Object.hasOwn(ALIASES, prefix) ? ALIASES[prefix] : undefined;
}

/** What a write stores: the canonical family when known, else the value as given. */
export function storedFamily(value: string): string {
  return modelFamily(value) ?? value;
}

/**
 * Which independence rule makes a review same-family, or undefined when the reviewer is independent. The record's
 * own modelFamily is consulted along with the reviewer id, so an unknown id with a known family still matches.
 */
export function sameFamilyRule(reviewer: { id: string; modelFamily: string }, implementer: string): "same-id" | "same-family" | undefined {
  if (reviewer.id === implementer) return "same-id";
  const mine = modelFamily(reviewer.id) ?? modelFamily(reviewer.modelFamily);
  const theirs = modelFamily(implementer);
  return mine !== undefined && mine === theirs ? "same-family" : undefined;
}
