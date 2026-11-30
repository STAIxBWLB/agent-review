import { closeSync, mkdirSync, openSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { EXIT, errorLine } from "@staix/cli-output";
import { writePacketCopy } from "./copies.ts";
import { deniedReportPath } from "./deny.ts";
import { Refusal, appendEvent, comparablePath, type DocumentSourceLabel, type LedgerEvent } from "./ledger.ts";
import { buildPacket, packetBrief, packetResult, repositoryPath, type PacketBuildOptions, type PacketBundle, type PacketRequest } from "./packet.ts";
import { parseReviewMd, type ReviewMdSettings } from "./review-md.ts";
import { commitOid, mergeBaseOid, repositoryRoot, reviewGit } from "./review-git.ts";
import { readRules, renderRules } from "./rules.ts";

/** Read the settings for the authoritative tree the packet uses. */
export function packetSettings(cwd: string, bundle: PacketBundle): ReviewMdSettings {
  const { subject } = bundle.packet;
  if (subject.kind === "file-set" && subject.commit === undefined) return parseReviewMd([]);
  return parseReviewMd(readRules(repositoryRoot(cwd), subject.mergeBase, []).rules);
}

export function appendPacketEvent(
  cwd: string, bundle: PacketBundle, settings: ReviewMdSettings, copy?: Extract<LedgerEvent, { type: "packet" }>["copy"],
): void {
  appendEvent(cwd, { v: 1, type: "packet", at: new Date().toISOString(), packet: bundle.packet,
    review: { advisory_cap: settings.advisoryCap }, ...(copy === undefined ? {} : { copy }) });
}

export class PacketUsageError extends Error {}

/** A refusal whose own next step is the fix, printed as it stands rather than behind this command's help. */
function refuse(error: Refusal): number {
  for (const line of errorLine("arev", error.message, "", { tty: Boolean(process.stderr.isTTY), next: error.next })) console.error(line);
  return EXIT.fail;
}

/** Whether a destination is the worktree or inside it, comparing resolved paths so a symlinked root still matches. */
export function insideWorktree(root: string, destination: string): boolean {
  const base = comparablePath(root), candidate = comparablePath(destination);
  return candidate === base || candidate.startsWith(base + sep);
}

function packetArgs(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      tokens: true,
      options: {
        pr: { type: "string" }, from: { type: "string" }, to: { type: "string" },
        commit: { type: "string" }, workspace: { type: "boolean" }, files: { type: "boolean" }, sources: { type: "boolean" },
        "keep-copy": { type: "boolean" }, profile: { type: "string" }, evidence: { type: "string" }, contract: { type: "string" }, json: { type: "boolean" }, out: { type: "string" },
      },
    });
  } catch {
    throw new PacketUsageError("Invalid packet options. Use arev packet --help for accepted options and values.");
  }
}

export function runPacket(cwd: string, args: readonly string[], buildOptions: PacketBuildOptions = {}): number | void {
  const { values, tokens } = packetArgs(args);
  const seen = new Set<string>();
  const paths: string[] = [];
  const sources: { label: DocumentSourceLabel; path: string }[] = [];
  let taking: "files" | "sources" | undefined;
  for (const token of tokens) {
    if (token.kind === "option") {
      if (seen.has(token.name)) throw new PacketUsageError("A packet option was repeated. Use each option once.");
      seen.add(token.name);
      taking = token.name === "files" || token.name === "sources" ? token.name : undefined;
    } else if (token.kind === "positional") {
      if (taking === "files") paths.push(token.value);
      else if (taking === "sources") {
        const separator = token.value.indexOf("=");
        const label = token.value.slice(0, separator);
        const path = token.value.slice(separator + 1);
        if (separator < 1 || !path || (label !== "material" && label !== "vault" && label !== "instructions")) {
          throw new PacketUsageError("Use material=PATH, vault=PATH or instructions=PATH after --sources.");
        }
        sources.push({ label, path });
      } else throw new PacketUsageError("Unexpected packet path. Place drafts after --files and labelled sources after --sources.");
    }
  }
  const profile = values.profile ?? "code";
  if (profile !== "code" && profile !== "paper" && profile !== "rubric" && profile !== "document" && profile !== "material") {
    throw new PacketUsageError("Unsupported profile. Use code, paper, rubric, document or material.");
  }
  if (values["keep-copy"] && profile !== "document" && profile !== "paper") {
    throw new PacketUsageError("Use --keep-copy only with --profile document or --profile paper.");
  }
  if (values.sources && (profile !== "document" || sources.length === 0)) {
    throw new PacketUsageError("Pass --sources LABEL=PATH... only with --profile document.");
  }
  if (values.evidence !== undefined && (profile !== "paper" || values.evidence === "")) {
    throw new PacketUsageError("Pass --evidence FILE only with --profile paper.");
  }
  if (values.out === "") throw new PacketUsageError("Output directory is empty. Pass --out DIR.");
  if (values.contract === "" || (values.contract !== undefined && values.pr !== undefined)) {
    throw new PacketUsageError("Pass --contract FILE only without --pr.");
  }
  if (values.files && !paths.length) throw new PacketUsageError("No file scope given. Pass paths after --files.");
  if (values.pr !== undefined && !/^[1-9][0-9]*$/.test(values.pr)) {
    throw new PacketUsageError("Invalid PR number. Pass a positive integer to --pr.");
  }
  if (values.json && values.out !== undefined) throw new PacketUsageError("Choose either --json or --out DIR.");
  const subjects = [values.pr !== undefined, values.from !== undefined || values.to !== undefined,
    values.commit !== undefined, values.workspace, values.files].filter(Boolean).length;
  if (subjects > 1) throw new PacketUsageError("Multiple packet subjects supplied. Choose one subject.");
  let request: PacketRequest;
  if (profile !== "code") {
    if (!values.files || values.out === undefined || (profile === "paper" && paths.length !== 1) ||
        (profile === "rubric" && values.contract === undefined)) {
      throw new PacketUsageError("Use --files PATH... and --out DIR for a file profile. Paper takes one manuscript and rubric requires --contract RUBRIC.");
    }
    request = { kind: "file-set", profile, paths,
      ...(sources.length === 0 ? {} : { sources }),
      ...(values.evidence === undefined ? {} : { evidenceFile: values.evidence }) };
  } else if (values.pr !== undefined) request = { kind: "pr", number: values.pr };
  else if (values.from !== undefined || values.to !== undefined) {
    if (!values.from || !values.to) throw new PacketUsageError("A range needs both endpoints. Pass --from A --to B.");
    request = { kind: "range", base: values.from, head: values.to };
  } else if (values.commit !== undefined) request = { kind: "commit", commit: values.commit };
  else if (values.files) request = { kind: "files", paths };
  else request = { kind: "workspace" };

  const root = request.kind === "file-set" ? cwd : repositoryRoot(cwd);
  // A workspace or files subject counts every uncommitted path in the worktree, so a bundle `--out` writes there is
  // itself a change: `arev record` rebuilds the packet and would refuse the report for the bundle just delivered.
  if (values.out !== undefined && (request.kind === "workspace" || request.kind === "files") &&
      insideWorktree(root, resolve(cwd, values.out))) {
    return refuse(new Refusal("The --out directory is inside the reviewed worktree, so this packet would count its own bundle as a change",
      "choose a directory outside the worktree"));
  }

  const bundle = buildPacket(cwd, request, {
    ...buildOptions, contractFile: values.contract, ...(values["keep-copy"] ? { keepCopy: true } : {}),
  });
  for (const { contract, count } of bundle.copySelection ? [] : bundle.withheld ?? []) {
    console.error(`arev: ${count} secret-shaped value${count === 1 ? "" : "s"} in contract ${contract} ${count === 1 ? "was" : "were"} withheld`);
  }
  // `arev record` validates a report against the packet arev builds for that head, and the ledger's packet event is
  // where that packet is kept, so the event is written before this command returns, whatever it delivered. REVIEW.md's
  // settings are read from the whole merge-base rule text the packet was built from, and the cap is kept with the event
  // so the report is checked against the REVIEW.md this packet was built under.
  let settings: ReviewMdSettings;
  try {
    settings = packetSettings(root, bundle);
  } catch (error) {
    // The next step is the REVIEW.md line to change, not this command's help, so the refusal is printed as it stands.
    if (!(error instanceof Refusal)) throw error;
    return refuse(error);
  }
  const json = JSON.stringify(bundle.packet, null, 2);
  if (values.out !== undefined) {
    writePacketBundle(cwd, bundle, settings, resolve(cwd, values.out));
    if (bundle.copySelection) {
      const { files, secret, changed } = bundle.copySelection;
      const excluded = bundle.packet.excluded.length;
      console.error(`arev: kept ${files.length} input file(s), skipped ${excluded + secret + changed} (${excluded} excluded, ${secret} secret pattern, ${changed} text would change).`);
    }
    return;
  }
  appendPacketEvent(cwd, bundle, settings);
  if (values.json && bundle.rulesMissing.some(rule => rule.source === "REVIEW.md")) {
    console.error("arev: REVIEW.md is unavailable at the merge base. Rerun without --json or use --out DIR for the brief.");
  }
  if (values.json) {
    console.log(bundle.contractText === undefined ? json : JSON.stringify(packetResult(bundle), null, 2));
  } else {
    console.log(packetBrief(bundle, "inline"));
    if (bundle.contractText !== undefined) process.stdout.write(`\n${bundle.contractText}`);
  }
}

/** Deliver the packet artifacts and its ledger event together. */
export function writePacketBundle(
  cwd: string, bundle: PacketBundle, settings: ReviewMdSettings, destination: string,
): void {
  const json = JSON.stringify(bundle.packet, null, 2);
  const inputs = bundle.copySelection?.files;
  const copy = inputs?.length ? writePacketCopy(cwd, bundle.packet.id, inputs) : undefined;
  // Removes exactly what this call created, so a bundle is never left behind without the event that describes it.
  const created: string[] = [];
  let createdRoot: string | undefined;
  function discard(): void {
    for (const path of created.splice(0)) {
      try { unlinkSync(path); } catch { /* Preserve the original failure. */ }
    }
    copy?.discard();
    if (createdRoot === undefined) return;
    for (let dir = destination; ; dir = dirname(dir)) {
      try { rmdirSync(dir); } catch { break; }
      if (dir === createdRoot) break;
    }
    createdRoot = undefined;
  }
  try {
    createdRoot = mkdirSync(destination, { recursive: true });
    for (const [name, text] of Object.entries({
      "packet.json": `${json}\n`,
      "diff.patch": bundle.diff,
      "rules.md": `${bundle.rules}\n`,
      "brief.md": `${packetBrief(bundle, "file")}\n`,
      ...(bundle.contractText === undefined ? {} : { "contract.md": bundle.contractText }),
    })) {
      const path = resolve(destination, name);
      const file = openSync(path, "wx", 0o600);
      created.push(path);
      try { writeFileSync(file, text); }
      finally { closeSync(file); }
    }
  } catch {
    discard();
    throw new Error("Cannot write packet files. Choose a writable output directory without existing packet files.");
  }
  // The event is written once the packet is delivered, and before this command returns: a failed `--out` export leaves
  // no event behind, so it cannot make the report for the packet the reviewer actually holds look stale. The reverse
  // holds too - an event that cannot be written takes the bundle with it, because nobody could record a report for it
  // and a retry would find the exclusive files already there.
  try {
    appendPacketEvent(cwd, bundle, settings, copy === undefined ? undefined : { manifestSha256: copy.manifestSha256 });
  } catch (error) {
    discard();
    throw error;
  }
}

export function runRules(cwd: string, args: readonly string[]): void {
  const check = args[0] === "check";
  const paths = check ? args.slice(1) : args;
  if (!paths.length || paths.some(path => path.startsWith("-")) || (check && paths.length !== 1)) {
    throw new PacketUsageError("Specify paths with arev rules <path...> or arev rules check <path>.");
  }
  const { base, rules } = rulesForPaths(cwd, paths);
  // A denied path contributes no rule, so the block is the empty one and the reader cannot tell an unknown path from a
  // withheld one. The line names the denial; it counts the paths instead of echoing them, because a supplied path is the
  // caller's untrusted text and this is output. The same predicate keeps them out of `Applies to:` in rulesForPaths, so
  // the count and the block cannot disagree about which spellings are withheld.
  const withheld = paths.filter(path => deniedReportPath(path)).length;
  const denied = withheld === 0
    ? []
    : [`${withheld} supplied ${withheld === 1 ? "path is" : "paths are"} withheld as denied, so no rule applies to ${withheld === 1 ? "it" : "them"}.`];
  console.log([`Rules at merge base ${base}:`, ...denied, renderRules(rules, !check)].join("\n\n"));
}

/** Resolve paths and read the trusted base rules for the CLI and MCP. */
export function rulesForPaths(cwd: string, paths: readonly string[]) {
  const root = repositoryRoot(cwd);
  const head = commitOid(root, "HEAD");
  const defaultRef = ["origin/HEAD", "origin/main", "origin/master"].find(ref =>
    reviewGit(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).status === 0);
  if (!defaultRef) {
    throw new Refusal("No origin default branch is available.",
      "Fetch origin and set its default branch with git remote set-head origin --auto.");
  }
  const base = mergeBaseOid(root, commitOid(root, defaultRef), head);
  // The rule reader screens with the case-sensitive isDenied, so a denied path spelled differently - folded case or
  // width, or a backslash separator - would reach `Applies to:` and take the root rule while the caller is told the path
  // is withheld. Every supplied spelling is matched here the way the packet matches it, before it becomes a rule target.
  const reviewable = paths.filter(path => !deniedReportPath(path));
  const targets = [...new Set(reviewable.map(path => repositoryPath(cwd, root, path)))].map(path => ({ path, sides: [path] }));
  const rules = readRules(root, base, targets);
  return { base, rules };
}
