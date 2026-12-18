import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { EXIT } from "@staix/cli-output";
import { Refusal, shown } from "./ledger.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { reviewGit } from "./review-git.ts";

/** The directory prefix `arev run` gives each reviewer checkout's temporary parent (issue #296). */
export const CHECKOUT_PREFIX = "arev-review-worktree-";
/** Written into the temporary parent when `arev run` keeps a changed checkout. */
export const RETAINED_MARKER = "arev-retained.json";

interface RetainedMarker { v: 1; repository: string; gitDir: string; head: string; at: string }

/**
 * Called by `arev run` when it keeps a checkout: records which repository and head it belongs to, so `arev checkouts`
 * can still prune the registration after the checkout itself is gone. Best effort; a failure never hides the void run.
 */
export function markRetained(temp: string, repository: string, head: string): void {
  try {
    const common = reviewGit(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const marker: RetainedMarker = { v: 1, repository, gitDir: common.status === 0 ? common.stdout.trim() : "", head,
      at: new Date().toISOString() };
    writeFileSync(join(temp, RETAINED_MARKER), JSON.stringify(marker) + "\n", { flag: "wx", mode: 0o600 });
  } catch { /* the checkout is still kept and listed */ }
}

export interface RetainedCheckout {
  path: string;
  checkout: string;
  repository: string | null;
  head: string | null;
  ageMs: number;
  state: "unchanged" | "changed" | "gone";
}

function readMarker(temp: string): Partial<RetainedMarker> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(temp, RETAINED_MARKER), "utf8"));
    return value && typeof value === "object" ? value as Partial<RetainedMarker> : {};
  } catch { return {}; }
}

function gitDirOf(checkout: string, marker: Partial<RetainedMarker>): string | null {
  if (existsSync(join(checkout, ".git"))) {
    const common = reviewGit(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.status === 0 && common.stdout.trim()) return common.stdout.trim();
  }
  return typeof marker.gitDir === "string" && marker.gitDir ? marker.gitDir : null;
}

function describe(temp: string, now: number): RetainedCheckout {
  const marker = readMarker(temp);
  const checkout = join(temp, "checkout");
  const ageMs = Math.max(0, now - statSync(temp).mtimeMs);
  const gitDir = gitDirOf(checkout, marker);
  const repository = typeof marker.repository === "string" ? marker.repository
    : gitDir === null ? null : gitDir.replace(/\/\.git$/, "");
  if (!existsSync(join(checkout, ".git"))) {
    return { path: temp, checkout, repository, head: typeof marker.head === "string" ? marker.head : null, ageMs, state: "gone" };
  }
  const actual = reviewGit(checkout, ["rev-parse", "--verify", "HEAD"]);
  const current = actual.status === 0 ? actual.stdout.trim() : null;
  const head = typeof marker.head === "string" ? marker.head : current;
  const status = reviewGit(checkout, ["-c", "core.fileMode=true", "status", "--porcelain", "-z",
    "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
  const changed = current === null || current !== head || status.status !== 0 || status.stdout !== "";
  return { path: temp, checkout, repository, head, ageMs, state: changed ? "changed" : "unchanged" };
}

/** Every reviewer checkout parent `arev run` left in the temporary directory, oldest first. */
export function listCheckouts(root = tmpdir(), now = Date.now()): RetainedCheckout[] {
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter(name => name.startsWith(CHECKOUT_PREFIX))
    .map(name => join(root, name))
    .filter(path => { try { return lstatSync(path).isDirectory(); } catch { return false; } })
    .map(path => describe(path, now))
    .sort((a, b) => b.ageMs - a.ageMs);
}

export interface Removal { path: string; removed: boolean; reason?: string }

function removeOne(entry: RetainedCheckout, allowChanged: boolean): Removal {
  if (entry.state === "changed" && !allowChanged) {
    return { path: entry.path, removed: false, reason: "changed: name it with --changed to remove it" };
  }
  const gitDir = gitDirOf(entry.checkout, readMarker(entry.path));
  if (entry.state !== "gone" && gitDir !== null) {
    const args = ["--git-dir", gitDir, "worktree", "remove", ...(entry.state === "changed" ? ["--force", "--force"] : []), entry.checkout];
    const removed = reviewGit(entry.path, args);
    if (removed.status !== 0 && existsSync(entry.checkout)) {
      return { path: entry.path, removed: false, reason: "git worktree remove failed" };
    }
  }
  try { rmSync(entry.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch { return { path: entry.path, removed: false, reason: "could not delete the directory" }; }
  // A registration whose directory is now gone is only a prunable entry.
  if (gitDir !== null) reviewGit(tmpdir(), ["--git-dir", gitDir, "worktree", "prune"]);
  return { path: entry.path, removed: true };
}

/**
 * Remove retained checkouts: the named ones, or with `all` every one that is unchanged or already gone. A changed
 * checkout is removed only when its path is also named in `changed`; it is never removed in bulk.
 */
export function removeCheckouts(paths: readonly string[], options: { all: boolean; changed: readonly string[] },
  root = tmpdir()): Removal[] {
  const entries = listCheckouts(root);
  const byPath = new Map(entries.flatMap(entry => [[entry.path, entry], [entry.checkout, entry]] as const));
  const allowed = new Set(options.changed.map(path => byPath.get(resolve(path))?.path ?? resolve(path)));
  const wanted = options.all ? entries : [...paths, ...options.changed].map(path => {
    const entry = byPath.get(resolve(path));
    if (entry === undefined) {
      throw new Refusal(`${shown(path)} is not a retained reviewer checkout`, "list them with arev checkouts");
    }
    return entry;
  });
  const unique = [...new Map(wanted.map(entry => [entry.path, entry])).values()];
  return unique.map(entry => removeOne(entry, allowed.has(entry.path)));
}

function age(ms: number): string {
  const hours = ms / 3_600_000;
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : hours >= 1 ? `${Math.floor(hours)}h` : `${Math.floor(ms / 60_000)}m`;
}

export function checkoutsCommand(_cwd: string, args: readonly string[]): number {
  const [sub = "list", ...rest] = args[0]?.startsWith("-") ? ["list", ...args] : args;
  if (sub === "list") {
    const { values, positionals } = parseArgs({ args: [...rest], options: { json: { type: "boolean" } },
      allowPositionals: true, strict: true });
    if (positionals.length) throw new PacketUsageError("arev checkouts list takes no paths.");
    const entries = listCheckouts();
    if (values.json) console.log(JSON.stringify({ checkouts: entries }));
    else if (!entries.length) console.log("No retained reviewer checkouts.");
    else for (const entry of entries) {
      console.log(`${entry.path}  ${entry.state}  ${age(entry.ageMs)}  ${entry.head?.slice(0, 12) ?? "unknown"}  ${entry.repository ?? "unknown"}`);
    }
    return EXIT.ok;
  }
  if (sub !== "remove") throw new PacketUsageError(`Unknown arev checkouts subcommand ${sub}.`);
  const { values, positionals } = parseArgs({ args: [...rest], options: {
    all: { type: "boolean" }, changed: { type: "string", multiple: true }, json: { type: "boolean" },
  }, allowPositionals: true, strict: true });
  const changed = values.changed ?? [];
  if (values.all ? positionals.length > 0 : positionals.length + changed.length === 0) {
    throw new PacketUsageError("Pass --all or the checkout paths to remove.");
  }
  const results = removeCheckouts(positionals, { all: Boolean(values.all), changed });
  if (values.json) console.log(JSON.stringify({ removals: results }));
  else for (const result of results) {
    console.log(result.removed ? `removed ${result.path}` : `kept ${result.path}: ${result.reason}`);
  }
  // Bulk removal that skips changed checkouts is the rule working; naming one that cannot be removed is a refusal.
  return results.some(result => !result.removed && (!values.all || !result.reason?.startsWith("changed"))) ? EXIT.fail : EXIT.ok;
}
