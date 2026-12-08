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

/**
 * The canonical family of a family name or peer id, or undefined when unknown. A suffixed id maps by its prefix, and a
 * version number on the name or prefix is ignored, so `qwen3-coder` and `gpt5` map like `qwen` and `gpt` (issue #209).
 */
export function modelFamily(value: string): string | undefined {
  const lower = value.trim().toLowerCase();
  const dash = lower.indexOf("-");
  for (const name of dash > 0 ? [lower, lower.slice(0, dash)] : [lower]) {
    for (const candidate of [name, name.replace(/(?<=[a-z])[0-9][0-9.]*$/, "")]) {
      if (Object.hasOwn(ALIASES, candidate)) return ALIASES[candidate];
    }
  }
  return undefined;
}

/** What a write stores: the canonical family when known, else the value as given. */
export function storedFamily(value: string): string {
  return modelFamily(value) ?? value;
}

/** Whether arev can name the reviewer's family from its id or its recorded model family (issue #209). */
export function reviewerFamilyKnown(reviewer: { id: string; modelFamily: string }): boolean {
  return modelFamily(reviewer.id) !== undefined || modelFamily(reviewer.modelFamily) !== undefined;
}

/**
 * Which independence rule makes a review same-family, or undefined when the reviewer is independent. The record's
 * own modelFamily is consulted along with the reviewer id, so an unknown id with a known family still matches.
 */
export function sameFamilyRule(reviewer: { id: string; modelFamily: string }, implementer: string): "same-id" | "same-family" | undefined {
  if (reviewer.id === implementer) return "same-id";
  // Either name matching is enough: a versioned id such as qwen3-coder must not hide a recorded family that matches.
  const theirs = modelFamily(implementer);
  if (theirs === undefined) return undefined;
  return modelFamily(reviewer.id) === theirs || modelFamily(reviewer.modelFamily) === theirs ? "same-family" : undefined;
}
