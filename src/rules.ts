import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { isDenied } from "@staix/agent-mem/platform";
import { frame, sanitize } from "./frame.ts";
import { withholdSecrets } from "./ledger.ts";
import { reviewBlob, reviewGit } from "./review-git.ts";

const RULE_BYTES = 32_000;
const MAX_RULE_FILES = 8;
const attributes = ["linguist-generated", "arev-review-rules", "ahub-review-rules"] as const;
type RuleAttribute = typeof attributes[number];
export interface RuleMissing { source: string; reason: string }
/** `text` is the whole blob at the merge base: REVIEW.md's settings are read from it, and `renderRules` cuts it for display. */
export interface RuleText { name: string; sha256: string; appliesTo: string[]; text: string }
export interface RuleSet {
  rules: RuleText[];
  missing: RuleMissing[];
  via: Map<string, Set<RuleAttribute>>;
}
export interface RuleTarget { path: string; sides: readonly string[] }

export function readAttributes(cwd: string, mergeBase: string, paths: readonly string[]) {
  const result = new Map<string, Partial<Record<RuleAttribute, string>>>();
  const readable = [...new Set(paths)].filter(path => !isDenied(path));
  if (!readable.length) return result;

  const read = reviewGit(cwd, ["check-attr", "-z", "--stdin", `--source=${mergeBase}`, ...attributes], {
    input: readable.join("\0") + "\0",
  });
  if (read.status !== 0) {
    throw new Error("Cannot read base-tree Git attributes. Use Git with check-attr --source support and verify the base tree.");
  }
  const fields = read.stdout.split("\0");
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [path, attribute, value] = [fields[i]!, fields[i + 1]! as RuleAttribute, fields[i + 2]!];
    const entry = result.get(path) ?? {};
    entry[attribute] = value;
    result.set(path, entry);
  }
  return result;
}

export function readRules(
  cwd: string,
  mergeBase: string,
  targets: readonly RuleTarget[],
  attrs = readAttributes(cwd, mergeBase, targets.flatMap(target => [...target.sides])),
  { includeRootAgents = true }: { includeRootAgents?: boolean } = {},
): RuleSet {
  const loaded = new Map<string, RuleText>();
  const missed = new Map<string, RuleMissing>();
  const via = new Map<string, Set<RuleAttribute>>();

  function read(name: string, optional = false): RuleText | undefined {
    if (loaded.has(name) || missed.has(name)) return loaded.get(name);
    if (loaded.size >= MAX_RULE_FILES) {
      missed.set(name, { source: name, reason: `over the limit of ${MAX_RULE_FILES} rule files` });
      return;
    }
    const object = `${mergeBase}:${name}`;
    const type = reviewGit(cwd, ["cat-file", "-t", object]);
    if (type.status !== 0 || type.stdout.trim() !== "blob") {
      if (!optional) missed.set(name, { source: name, reason: "not found as a file at the merge base" });
      return;
    }
    const content = reviewBlob(cwd, object);
    if (content.status !== 0) {
      missed.set(name, { source: name, reason: "cannot read the rule at the merge base" });
      return;
    }
    const bytes = content.stdout;
    const rule = { name, sha256: createHash("sha256").update(bytes).digest("hex"), appliesTo: [], text: bytes.toString("utf8") };
    loaded.set(name, rule);
    return rule;
  }

  const root = read("REVIEW.md");
  const agents = includeRootAgents && !isDenied("AGENTS.md") ? read("AGENTS.md", true) : undefined;
  for (const { path, sides } of targets) {
    if (sides.some(side => isDenied(side))) continue;
    const names = new Set<string>();
    for (const side of sides) {
      const entry = attrs.get(side);
      const attribute = entry?.["arev-review-rules"] === undefined || entry["arev-review-rules"] === "unspecified"
        ? "ahub-review-rules" : "arev-review-rules";
      const name = entry?.[attribute];
      if (!name || ["unspecified", "unset", "set"].includes(name)) continue;
      if (posix.isAbsolute(name) || win32.isAbsolute(name) || /^[a-z]:/i.test(name) ||
          name.split(/[\\/]/).includes("..")) {
        throw new Error(`Invalid ${attribute} for ${sanitize(JSON.stringify(side))}. Set it in .gitattributes at the merge base to a repository-relative path without '..'.`);
      }
      const normalized = posix.normalize(name);
      if (isDenied(normalized) || normalized === "REVIEW.md" || (includeRootAgents && normalized === "AGENTS.md")) continue;
      names.add(normalized);
      const sources = via.get(normalized) ?? new Set<RuleAttribute>();
      sources.add(attribute);
      via.set(normalized, sources);
    }
    root?.appliesTo.push(path);
    agents?.appliesTo.push(path);
    for (const name of names) read(name)?.appliesTo.push(path);
  }
  return { rules: [...loaded.values()], missing: [...missed.values()], via };
}

/** A rule's text for display: bounded at RULE_BYTES with the cut named, so a reader knows it is partial. */
const displayed = (text: string): string => {
  const bytes = Buffer.from(text, "utf8");
  return bytes.length > RULE_BYTES ? `${bytes.subarray(0, RULE_BYTES).toString("utf8")}\n[cut at ${RULE_BYTES} bytes]` : text;
};

/** Redact before truncation, leaving the original merge-base blob and its digest intact. */
function ruleText(rule: RuleText, rootAgents: boolean, redact?: (text: string) => string): string {
  const text = redact ? redact(rule.text) : rule.text;
  return displayed(rootAgents ? withholdSecrets(text).text : text).trimEnd();
}

/** The merge-base root AGENTS.md as `arev run` passes it to the reviewer as instructions: the text rules.md shows. */
export function rootInstructions({ rules, via }: RuleSet, redact?: (text: string) => string): { sha256: string; text: string } | undefined {
  const rule = rules.find(rule => rule.name === "AGENTS.md" && !via.has(rule.name));
  return rule && { sha256: rule.sha256, text: ruleText(rule, true, redact) };
}

export function renderRules({ rules, missing, via }: RuleSet, includeText = true, redact?: (text: string) => string): string {
  return [
    ...rules.map(rule => {
      const rootAgents = rule.name === "AGENTS.md" && !via.has(rule.name);
      return [
        "Rule from merge base:",
        frame(rule.name),
        "Applies to:",
        frame(rule.appliesTo.join("\n") || "(no reviewable paths)"),
        ...(includeText ? ["Rule text:", frame(ruleText(rule, rootAgents, redact))] : [
          rule.name === "REVIEW.md" || rootAgents
            ? `Source: repository-wide ${rule.name}.`
            : `Source: base-tree ${[...(via.get(rule.name) ?? [])].join(" or ")} attribute.`,
        ]),
      ].join("\n");
    }),
    ...missing.map(rule => `Rule unavailable (${rule.reason}):\n${frame(rule.source)}`),
  ].join("\n\n");
}
