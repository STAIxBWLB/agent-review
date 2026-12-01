import { createHash } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import * as platform from "@staix/agent-mem/platform";
import { fixture, isolatedPacket } from "./packet-fixture.ts";

test("refuses absolute and traversal rule attributes from the base tree", () => {
  for (const value of ["/private/rules.md", "rules/../REVIEW.md", "C:/private/rules.md"]) {
    const { dir, git, write } = fixture();
    write(".gitattributes", `file.txt arev-review-rules=${value}\n`);
    git("add", ".");
    git("commit", "-qm", "base");
    write("file.txt", "content\n");
    expect(() => isolatedPacket(dir, { kind: "workspace" })).toThrow("repository-relative path");
  }
});

test("reports missing REVIEW.md and does not take an added rule from the head", () => {
  const { dir, git, write } = fixture();
  git("commit", "--allow-empty", "-qm", "base");
  write("REVIEW.md", "HEAD_ONLY\n");
  git("add", "REVIEW.md");
  git("commit", "-qm", "head");
  const packet = isolatedPacket(dir, { kind: "commit", commit: "HEAD" });
  expect(packet.packet.rules).toEqual([]);
  expect(packet.rulesMissing).toEqual([{ source: "REVIEW.md", reason: expect.stringContaining("merge base") }]);
  expect(packet.rules).not.toContain("HEAD_ONLY");
  expect(packet.brief).toContain("Rule unavailable");
});

test("root AGENTS.md is hashed at the merge base and applies once to each reviewable unit", () => {
  const { dir, git, write, cli } = fixture();
  const baseAgents = "BASE_AGENT_RULES\n";
  write("REVIEW.md", "ROOT_BASE\n");
  write("AGENTS.md", baseAgents);
  write(".gitattributes", "file.txt arev-review-rules=AGENTS.md\nother.txt arev-review-rules=extra.md\n");
  write("extra.md", "EXTRA_BASE\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("AGENTS.md", "HEAD_AGENT_RULES\n");
  write("file.txt", "reviewable content\n");
  write("other.txt", "other reviewable content\n");
  git("add", ".");
  git("commit", "-qm", "head");
  const bundle = isolatedPacket(dir, { kind: "commit", commit: "HEAD" });
  expect(bundle.packet.rules.map(rule => rule.name)).toEqual(["REVIEW.md", "AGENTS.md", "extra.md"]);
  expect(bundle.packet.rules[1]).toEqual({
    name: "AGENTS.md",
    sha256: createHash("sha256").update(baseAgents).digest("hex"),
    appliesTo: bundle.packet.units.map(unit => unit.path),
  });
  expect(bundle.rulesMissing).toEqual([]);
  expect(bundle.rules).toContain("BASE_AGENT_RULES");
  expect(bundle.rules).not.toContain("HEAD_AGENT_RULES");
  expect(bundle.instructions).toEqual({ sha256: bundle.packet.rules[1]!.sha256, text: "BASE_AGENT_RULES" });
  const check = cli("rules", "check", "file.txt");
  expect(check.status).toBe(0);
  expect(check.stdout).toContain("Source: repository-wide AGENTS.md.");
});

test("a missing, non-blob or denied root AGENTS.md leaves the other rules as before", () => {
  const { dir, git, write } = fixture();
  write("REVIEW.md", "ROOT_BASE\n");
  git("add", ".");
  git("commit", "-qm", "base");
  write("file.txt", "content\n");
  const absent = isolatedPacket(dir, { kind: "files", paths: ["file.txt"] });
  expect(absent.packet.rules).toEqual([{
    name: "REVIEW.md",
    sha256: createHash("sha256").update("ROOT_BASE\n").digest("hex"),
    appliesTo: ["file.txt"],
  }]);
  expect(absent.rulesMissing).toEqual([]);
  expect(absent.instructions).toBeUndefined();
  write("AGENTS.md/child.md", "DIRECTORY_RULE\n");
  git("add", "AGENTS.md/child.md");
  git("commit", "-qm", "directory rule");
  const directory = isolatedPacket(dir, { kind: "files", paths: ["file.txt"] });
  expect(directory.packet.rules).toEqual(absent.packet.rules);
  expect(directory.rulesMissing).toEqual(absent.rulesMissing);
  expect(directory.instructions).toBeUndefined();

  git("rm", "-r", "AGENTS.md");
  write("AGENTS.md", "DENIED_AGENT_RULE\n");
  write(".gitattributes", "file.txt arev-review-rules=AGENTS.md\n");
  git("add", "AGENTS.md", ".gitattributes");
  git("commit", "-qm", "denied rule");
  const isDenied = platform.isDenied;
  const deny = spyOn(platform, "isDenied").mockImplementation(path => path === "AGENTS.md" || isDenied(path));
  try {
    const denied = isolatedPacket(dir, { kind: "files", paths: ["file.txt"] });
    expect(denied.packet.rules).toEqual(absent.packet.rules);
    expect(denied.rulesMissing).toEqual(absent.rulesMissing);
    expect(denied.rules).not.toContain("DENIED_AGENT_RULE");
    expect(denied.instructions).toBeUndefined();
  } finally {
    deny.mockRestore();
  }
});

test("root AGENTS.md uses a rule slot and keeps secret-shaped text out of the brief", () => {
  const { dir, git, write } = fixture();
  const canary = "ghp_" + "a".repeat(36);
  write("REVIEW.md", "ROOT_BASE\n");
  write("AGENTS.md", `AGENT_RULE ${canary}\n`);
  const paths = Array.from({ length: 7 }, (_, index) => `file-${index}.txt`);
  write(".gitattributes", paths.map((path, index) => `${path} arev-review-rules=rule-${index}.md`).join("\n") + "\n");
  for (const [index, path] of paths.entries()) {
    write(`rule-${index}.md`, "TAGGED_RULE\n");
    write(path, "before\n");
  }
  git("add", ".");
  git("commit", "-qm", "base");
  for (const path of paths) write(path, "after\n");
  const bundle = isolatedPacket(dir, { kind: "files", paths });
  expect(bundle.packet.rules.map(rule => rule.name)).toEqual([
    "REVIEW.md", "AGENTS.md", ...Array.from({ length: 6 }, (_, index) => `rule-${index}.md`),
  ]);
  expect(bundle.rulesMissing).toEqual([{ source: "rule-6.md", reason: "over the limit of 8 rule files" }]);
  expect(bundle.brief).toContain("AGENT_RULE <withheld>");
  expect(bundle.brief).not.toContain(canary);
  expect(bundle.instructions?.text).toBe("AGENT_RULE <withheld>");
});

test("root AGENTS.md instructions are cut at the rule display limit and the cut is named", () => {
  const { dir, git, write } = fixture();
  write("AGENTS.md", "x".repeat(32_010) + "\n");
  git("add", ".");
  git("commit", "-qm", "base");
  write("file.txt", "content\n");
  const text = isolatedPacket(dir, { kind: "files", paths: ["file.txt"] }).instructions?.text;
  expect(text).toBe("x".repeat(32_000) + "\n[cut at 32000 bytes]");
});

test("rules and rules check report the applicable primary rule from the base", () => {
  const { git, write, cli } = fixture();
  write(".gitattributes", "file.txt arev-review-rules=primary.md ahub-review-rules=legacy.md\n");
  write("REVIEW.md", "ROOT_BASE\n");
  write("primary.md", "PRIMARY_BASE\n");
  write("legacy.md", "LEGACY_BASE\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("REVIEW.md", "ROOT_HEAD\n");
  git("commit", "-qam", "head");
  const rules = cli("rules", "file.txt");
  expect(rules.status).toBe(0);
  expect(rules.stdout).toContain("ROOT_BASE");
  expect(rules.stdout).toContain("PRIMARY_BASE");
  expect(rules.stdout).not.toContain("LEGACY_BASE");
  expect(rules.stdout).not.toContain("ROOT_HEAD");
  const check = cli("rules", "check", "file.txt");
  expect(check.status).toBe(0);
  expect(check.stdout).toContain("primary.md");
  expect(check.stdout).toContain("file.txt");
  expect(check.stdout).toContain("base-tree arev-review-rules attribute");
  expect(check.stdout).not.toContain("PRIMARY_BASE");
});

test("oversized rule display is bounded while its digest represents the entire blob", () => {
  const { dir, git, write } = fixture();
  write("REVIEW.md", "x".repeat(32_000) + "first tail");
  git("add", ".");
  git("commit", "-qm", "base");
  write("file.txt", "reviewable content");
  const first = isolatedPacket(dir, { kind: "workspace" });
  expect(first.rules).toContain("[cut at 32000 bytes]");
  expect(first.rules).not.toContain("first tail");
  write("REVIEW.md", "x".repeat(32_000) + "second tail");
  git("commit", "-qam", "new base");
  const second = isolatedPacket(dir, { kind: "workspace" });
  expect(second.rules).toBe(first.rules);
  expect(second.packet.rules[0]?.sha256).not.toBe(first.packet.rules[0]?.sha256);
});

// Issue #9: a denied path never reaches the rules, so without this line the block reads "(no reviewable paths)" - the
// same words an unknown path gives - and the reader cannot tell a withheld path from one that no rule applies to. The
// line counts the paths instead of echoing them, because a supplied path is the caller's text and this is output.
test("rules names withheld paths by count and never echoes their spelling", () => {
  const { git, write, cli } = fixture();
  write("REVIEW.md", "ROOT_BASE\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  write("src/host.ts", "export const x = 1;\n");
  git("add", ".");
  git("commit", "-qm", "head");

  // One withheld path, in the singular, and its spelling appears nowhere: the block it would have applied to is the
  // empty one, which is the answer rather than a failure, so the exit stays 0.
  const one = cli("rules", ".env");
  expect(one.status).toBe(0);
  expect(one.stdout).toContain("1 supplied path is withheld as denied, so no rule applies to it.");
  expect(one.stdout).toContain("(no reviewable paths)");
  expect(one.stdout).not.toContain(".env");

  const two = cli("rules", ".env", "id_rsa");
  expect(two.status).toBe(0);
  expect(two.stdout).toContain("2 supplied paths are withheld as denied, so no rule applies to them.");

  // A reviewable path beside a withheld one keeps its rules and still reports the denial.
  const mixed = cli("rules", ".env", "src/host.ts");
  expect(mixed.status).toBe(0);
  expect(mixed.stdout).toContain("1 supplied path is withheld as denied");
  expect(mixed.stdout).toContain("src/host.ts");
  expect(mixed.stdout).not.toContain(".env");

  // A denied path spelled differently is denied too - the deny match folds case and width and reads a backslash as a
  // separator - so it gets the same line and reaches neither `Applies to:` nor the output at all. This is the arm worth
  // pinning: the rule reader screens with the case-sensitive isDenied, so without the filter in rulesForPaths these three
  // were echoed under `Applies to:` and took the root rule while the line said they were withheld.
  for (const spelling of [".ENV", ".ＥＮＶ", "docs\\.env"]) {
    const folded = cli("rules", spelling);
    expect(folded.status).toBe(0);
    expect(folded.stdout).toContain("1 supplied path is withheld as denied, so no rule applies to it.");
    expect(folded.stdout).toContain("(no reviewable paths)");
    expect(folded.stdout).not.toContain(spelling);
  }
  const foldedMixed = cli("rules", ".ENV", "src/host.ts");
  expect(foldedMixed.status).toBe(0);
  expect(foldedMixed.stdout).toContain("1 supplied path is withheld as denied");
  expect(foldedMixed.stdout).toContain("src/host.ts");
  expect(foldedMixed.stdout).not.toContain(".ENV");

  // And a query that withheld nothing says nothing about denials.
  const clean = cli("rules", "src/host.ts");
  expect(clean.status).toBe(0);
  expect(clean.stdout).not.toContain("withheld");
  expect(clean.stdout).toContain("src/host.ts");
});

test("rules refuses to use HEAD when the origin default branch is unavailable", () => {
  const { git, write, cli } = fixture();
  write("REVIEW.md", "HEAD_ONLY");
  git("add", ".");
  git("commit", "-qm", "head");
  const result = cli("rules", "file.txt");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("No origin default branch");
  expect(result.stderr).toContain("Fetch origin");
  expect(result.stdout).not.toContain("HEAD_ONLY");
});
