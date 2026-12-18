import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { EXIT, terminalText } from "@staix/cli-output";
import { commands } from "./commands-table.ts";
import { Refusal, shown } from "./ledger.ts";
import { workspaceFilterOptions } from "./packet.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { reviewGit } from "./review-git.ts";

/** The directory prefix `arev run` gives each reviewer checkout's temporary parent (issue #296). */
export const CHECKOUT_PREFIX = "arev-review-worktree-";
/** Written into the temporary parent when `arev run` keeps a changed checkout: the proof that arev retained it. */
export const RETAINED_MARKER = "arev-retained.json";

interface RetainedMarker { v: 1; repository: string; gitDir: string; head: string; at: string }

/**
 * Called by `arev run` when it keeps a checkout: records which repository and head it belongs to, so `arev checkouts`
 * knows arev retained it and can still remove the registration after the checkout is gone. Best effort: a failure
 * never hides the void run, and the unmarked parent is then listed as unknown.
 */
export function markRetained(temp: string, repository: string, head: string): void {
  try {
    const common = reviewGit(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.status !== 0 || !common.stdout.trim()) return;
    const marker: RetainedMarker = { v: 1, repository, gitDir: common.stdout.trim(), head, at: new Date().toISOString() };
    writeFileSync(join(temp, RETAINED_MARKER), JSON.stringify(marker) + "\n", { flag: "wx", mode: 0o600 });
  } catch { /* the checkout is still kept */ }
}

/**
 * `changed`: differs from its head or cannot be verified. `unchanged`: clean at its head. `gone`: the checkout directory
 * no longer exists. `unknown`: no valid marker from arev run (a parent from before #296, or a run still in progress), so
 * its head and provenance are unproven. Only `unchanged` and `gone` are removed without naming the path in --changed.
 */
export type CheckoutState = "unchanged" | "changed" | "gone" | "unknown";

export interface RetainedCheckout {
  path: string;
  checkout: string;
  repository: string | null;
  head: string | null;
  ageMs: number | null;
  state: CheckoutState;
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function readMarker(temp: string): RetainedMarker | undefined {
  const file = join(temp, RETAINED_MARKER);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 16_384 || (process.getuid !== undefined && stat.uid !== process.getuid())) return undefined;
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<RetainedMarker> | null;
    if (!value || value.v !== 1 || typeof value.repository !== "string" || typeof value.gitDir !== "string"
      || !value.gitDir || typeof value.head !== "string" || !OID.test(value.head) || typeof value.at !== "string"
      || Number.isNaN(Date.parse(value.at))) return undefined;
    return value as RetainedMarker;
  } catch { return undefined; }
}

function present(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/** The repository's common Git directory, read from the checkout's own link only when the marker has none. */
function checkoutGitDir(checkout: string): string | null {
  if (!existsSync(join(checkout, ".git"))) return null;
  const common = reviewGit(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common.status === 0 && common.stdout.trim() ? common.stdout.trim() : null;
}

/** Clean at head, checked as `arev run`'s cleanCheckout does: repository filters off, a failure counts as changed. */
function clean(checkout: string, head: string): boolean {
  try {
    if (!existsSync(join(checkout, ".git"))) return false;
    const filters = workspaceFilterOptions(checkout);
    const actual = reviewGit(checkout, ["rev-parse", "--verify", "HEAD"]);
    if (actual.status !== 0 || actual.stdout.trim() !== head) return false;
    const status = reviewGit(checkout, [...filters, "-c", "core.fileMode=true", "status", "--porcelain", "-z",
      "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
    return status.status === 0 && status.stdout === "";
  } catch { return false; }
}

function describe(temp: string, now: number): RetainedCheckout {
  const marker = readMarker(temp);
  const checkout = join(temp, "checkout");
  const ageMs = marker ? Math.max(0, now - Date.parse(marker.at)) : null;
  if (marker === undefined) {
    const gitDir = present(checkout) ? checkoutGitDir(checkout) : null;
    return { path: temp, checkout, repository: gitDir?.replace(/\/\.git$/, "") ?? null, head: null, ageMs, state: "unknown" };
  }
  const state = !present(checkout) ? "gone" : clean(checkout, marker.head) ? "unchanged" : "changed";
  return { path: temp, checkout, repository: marker.repository, head: marker.head, ageMs, state };
}

function ownedDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid());
  } catch { return false; }
}

/** Every reviewer checkout parent in the temporary directory, oldest first; unknown ones last. */
export function listCheckouts(root = tmpdir(), now = Date.now()): RetainedCheckout[] {
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter(name => name.startsWith(CHECKOUT_PREFIX) && /^[A-Za-z0-9]+$/.test(name.slice(CHECKOUT_PREFIX.length)))
    .map(name => join(root, name))
    .filter(ownedDirectory)
    .map(path => describe(path, now))
    .sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
}

export interface Removal { path: string; removed: boolean; reason?: string; note?: string }

const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };

/** What `arev run` itself leaves in a parent. Anything else (a moved worktree, a saved patch) keeps it. */
const RUNNER_ENTRIES = new Set(["checkout", "launch", "kimi-home", "hub-state", RETAINED_MARKER]);

/**
 * This checkout's registration under <gitDir>/worktrees: its directory, "absent" only when every entry was read and
 * none points at the checkout, or "unknown" when anything could not be read. A relative pointer
 * (worktree.useRelativePaths) is resolved from its own registration directory, as Git does.
 */
function registration(gitDir: string, checkout: string): string | "absent" | "unknown" {
  const admin = join(gitDir, "worktrees");
  if (!present(gitDir)) return "unknown";
  let names: string[];
  try { names = readdirSync(admin); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown"; }
  const targets = new Set([resolve(checkout, ".git"), join(real(resolve(checkout, "..")), basename(checkout), ".git")]);
  for (const name of names) {
    const entry = join(admin, name);
    let pointer: string;
    try { pointer = readFileSync(join(entry, "gitdir"), "utf8").trim(); }
    catch { return "unknown"; }
    const target = resolve(entry, pointer);
    if (targets.has(target) || targets.has(real(target))) return entry;
  }
  return "absent";
}

function removeOne(entry: RetainedCheckout, allowChanged: boolean): Removal {
  const keep = (reason: string): Removal => ({ path: entry.path, removed: false, reason });
  if ((entry.state === "changed" || entry.state === "unknown") && !allowChanged) {
    return keep(`${entry.state}: name it with --changed to remove it`);
  }
  let contents: string[];
  try { contents = readdirSync(entry.path); } catch { return keep("cannot read the directory"); }
  const extra = contents.filter(name => !RUNNER_ENTRIES.has(name));
  if (extra.length && !allowChanged) return keep("it holds files arev run did not leave: name it with --changed to remove it");
  const marker = readMarker(entry.path);
  const gitDir = marker?.gitDir ?? (present(entry.checkout) ? checkoutGitDir(entry.checkout) : null);
  let note: string | undefined;
  if (gitDir !== null) {
    const admin = registration(gitDir, entry.checkout);
    if (admin === "unknown") return keep("cannot read its repository's worktree registrations");
    if (admin !== "absent" && present(join(admin, "locked"))) return keep("its worktree registration is locked");
    if (present(entry.checkout)) {
      const filters = (() => { try { return workspaceFilterOptions(entry.checkout); } catch { return undefined; } })();
      if (filters === undefined) return keep("cannot inspect its Git filters");
      const force = entry.state === "unchanged" ? [] : ["--force"];
      const removed = reviewGit(entry.path, ["--git-dir", gitDir, ...filters, "worktree", "remove", ...force, entry.checkout]);
      if (removed.status !== 0) return keep("git worktree remove failed");
    } else if (admin !== "absent") {
      // Only this checkout's own registration: git worktree prune would also drop other missing worktrees.
      try { rmSync(admin, { recursive: true }); } catch { return keep("cannot remove its worktree registration"); }
    }
    if (registration(gitDir, entry.checkout) !== "absent") return keep("its worktree registration could not be confirmed removed");
  } else {
    // Only an explicitly named unknown parent gets here: no marker and no readable checkout link name its repository.
    note = "its repository is unknown, so no worktree registration was checked; run git worktree prune there";
  }
  try { rmSync(entry.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch { return keep("could not delete the directory"); }
  return note === undefined ? { path: entry.path, removed: true } : { path: entry.path, removed: true, note };
}

/**
 * Remove retained checkouts: the named ones, or with `all` every unchanged or gone one. A changed or unknown checkout is
 * removed only when its path is named in `changed`; it is never removed in bulk. Every named path is checked first.
 */
export function removeCheckouts(paths: readonly string[], options: { all: boolean; changed: readonly string[] },
  root = tmpdir()): Removal[] {
  const entries = listCheckouts(root);
  const byPath = new Map<string, RetainedCheckout>();
  for (const entry of entries) for (const path of [entry.path, entry.checkout]) {
    byPath.set(resolve(path), entry);
    byPath.set(real(path), entry);
  }
  const find = (path: string): RetainedCheckout => {
    if (path.trim() === "") throw new PacketUsageError("A checkout path is empty.");
    const entry = byPath.get(resolve(path)) ?? byPath.get(real(path));
    if (entry === undefined) throw new Refusal(`${shown(path)} is not a retained reviewer checkout`, "list them with arev checkouts");
    return entry;
  };
  const named = paths.map(find);
  const allowed = new Set(options.changed.map(path => find(path).path));
  const wanted = options.all ? entries.filter(entry => entry.state === "unchanged" || entry.state === "gone" || allowed.has(entry.path))
    : [...named, ...options.changed.map(find)];
  const unique = [...new Map(wanted.map(entry => [entry.path, entry])).values()];
  return unique.map(entry => removeOne(entry, allowed.has(entry.path)));
}

function age(ms: number | null): string {
  if (ms === null) return "unknown";
  const hours = ms / 3_600_000;
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : hours >= 1 ? `${Math.floor(hours)}h` : `${Math.floor(ms / 60_000)}m`;
}

const text = (value: string): string => terminalText(shown(value));
const safe = (value: string | null): string | null => value === null ? null : shown(value);

function options<T extends NonNullable<ParseArgsConfig["options"]>>(args: string[], spec: T) {
  try { return parseArgs({ args, options: spec, allowPositionals: true, strict: true }); }
  catch { throw new PacketUsageError(`Run arev ${commands.find(command => command.name === "checkouts")!.syntax}.`); }
}

export function checkoutsCommand(_cwd: string, args: readonly string[]): number {
  const [sub = "list", ...rest] = args[0]?.startsWith("-") ? ["list", ...args] : args;
  if (sub === "list") {
    const { values, positionals } = options(rest, { json: { type: "boolean" } });
    if (positionals.length) throw new PacketUsageError("arev checkouts list takes no paths.");
    const entries = listCheckouts();
    if (values.json) {
      console.log(JSON.stringify({ checkouts: entries.map(entry => ({ ...entry,
        path: shown(entry.path), checkout: shown(entry.checkout), repository: safe(entry.repository) })) }));
    } else if (!entries.length) console.log("No retained reviewer checkouts.");
    else for (const entry of entries) {
      console.log(`${text(entry.path)}  ${entry.state}  ${age(entry.ageMs)}  ${entry.head?.slice(0, 12) ?? "unknown"}  ${entry.repository === null ? "unknown" : text(entry.repository)}`);
    }
    return EXIT.ok;
  }
  if (sub !== "remove") throw new PacketUsageError(`Unknown arev checkouts subcommand ${terminalText(shown(sub))}.`);
  const { values, positionals } = options(rest, {
    all: { type: "boolean" }, changed: { type: "string", multiple: true }, json: { type: "boolean" },
  });
  const changed = (values.changed ?? []) as string[];
  if (values.all ? positionals.length > 0 : positionals.length + changed.length === 0) {
    throw new PacketUsageError("Pass --all or the checkout paths to remove.");
  }
  const results = removeCheckouts(positionals, { all: Boolean(values.all), changed });
  if (values.json) console.log(JSON.stringify({ removals: results.map(result => ({ ...result, path: shown(result.path) })) }));
  else for (const result of results) {
    console.log(result.removed ? `removed ${text(result.path)}${result.note ? `: ${result.note}` : ""}`
      : `kept ${text(result.path)}: ${result.reason}`);
  }
  return results.some(result => !result.removed) ? EXIT.fail : EXIT.ok;
}
