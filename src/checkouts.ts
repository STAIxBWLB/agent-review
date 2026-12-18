import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { EXIT, terminalText } from "@staix/cli-output";
import { commands } from "./commands-table.ts";
import { ledgerPath, Refusal, reviewHome, shown } from "./ledger.ts";
import { workspaceFilterOptions } from "./packet.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { reviewGit } from "./review-git.ts";

const RETAINED_MARKER = "arev-retained.json";
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

interface RetainedMarker { v: 1; repository: string; gitDir: string; head: string; at: string }

function ownedDirectory(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid());
}

function storageRefusal(create: boolean): Refusal {
  return new Refusal(create ? "Cannot create the reviewer checkout under AGENTHUB_HOME" :
    "Cannot list retained reviewer checkouts under AGENTHUB_HOME",
    "check AGENTHUB_HOME and ensure the project's retained directory is owned by you, accessible and not a symlink");
}

// Use the ledger's project key and worktree exclusion. Allow aliases above the configured home
// (for example /var on macOS), but never follow a link below it to another project's storage.
export function retainedDirectory(cwd: string, mode: "check" | "create" | "list"): string | undefined {
  const create = mode === "create";
  const home = reviewHome();
  const target = join(dirname(ledgerPath(cwd, { home })), "retained");
  try {
    if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
    let directory = realpathSync(home);
    for (const part of relative(home, target).split(sep)) {
      directory = join(directory, part);
      if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(directory).isDirectory()) throw storageRefusal(mode !== "list");
    }
    if (!ownedDirectory(directory)) throw storageRefusal(mode !== "list");
    accessSync(directory, constants.R_OK | constants.X_OK | (create ? constants.W_OK : 0));
    return directory;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw storageRefusal(mode !== "list");
  }
}

export function createReviewerParent(cwd: string): string {
  const directory = retainedDirectory(cwd, "create");
  if (!directory) throw storageRefusal(true);
  try { return mkdtempSync(join(directory, "arev-review-worktree-")); }
  catch { throw storageRefusal(true); }
}

/** A marker failure must not hide the void review or change the retained checkout. */
export function markRetained(temp: string, repository: string, head: string): void {
  try {
    if (!ownedDirectory(temp)) return;
    const common = reviewGit(repository, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.status !== 0 || !common.stdout.trim()) return;
    const marker: RetainedMarker = { v: 1, repository, gitDir: common.stdout.replace(/\r?\n$/, ""), head, at: new Date().toISOString() };
    writeFileSync(join(temp, RETAINED_MARKER), JSON.stringify(marker) + "\n", { flag: "wx", mode: 0o600 });
  } catch { /* An unmarked checkout will be listed as unknown. */ }
}

export interface RetainedCheckout {
  location: "retained" | "legacy";
  path: string;
  checkout: string;
  repository: string | null;
  head: string | null;
  ageMs: number | null;
  state: "unchanged" | "changed" | "gone" | "unknown";
}

// The reviewer had access to this directory. Never follow a marker or Git link through a symlink.
function readControlFile(file: string): string | undefined {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16_384 || (process.getuid !== undefined && stat.uid !== process.getuid())) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, null) !== bytes.length) return;
    return bytes.toString("utf8").replace(/\r?\n$/, "");
  } finally { closeSync(fd); }
}

function readMarker(temp: string): RetainedMarker | undefined {
  try {
    const raw = readControlFile(join(temp, RETAINED_MARKER));
    if (!raw) return;
    const value = JSON.parse(raw) as Partial<RetainedMarker> | null;
    if (!value || value.v !== 1 || typeof value.repository !== "string" || !isAbsolute(value.repository)
      || typeof value.gitDir !== "string" || !isAbsolute(value.gitDir)
      || typeof value.head !== "string" || !OID.test(value.head) || typeof value.at !== "string"
      || new Date(value.at).toISOString() !== value.at) return;
    return value as RetainedMarker;
  } catch { return undefined; }
}

function stateOf(checkout: string, marker: RetainedMarker): RetainedCheckout["state"] {
  try {
    if (!ownedDirectory(checkout)) return "changed";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "changed";
  }
  try {
    // Do not let a missing .git lead Git up to another repository, or a redirected link select a different worktree.
    const file = join(checkout, ".git");
    const link = readControlFile(file);
    if (!link?.startsWith("gitdir: ")) return "changed";
    const admin = resolve(checkout, link.slice("gitdir: ".length));
    const worktrees = join(marker.gitDir, "worktrees");
    if (dirname(admin) !== worktrees || !ownedDirectory(marker.gitDir) || !ownedDirectory(worktrees)
      || !ownedDirectory(admin)) return "changed";
    const back = readControlFile(join(admin, "gitdir"));
    const common = readControlFile(join(admin, "commondir"));
    if (!back || resolve(admin, back) !== file || !common || resolve(admin, common) !== marker.gitDir) return "changed";

    const filters = workspaceFilterOptions(checkout);
    const actual = reviewGit(checkout, ["rev-parse", "--verify", "HEAD"]);
    if (actual.status !== 0 || actual.stdout.trim() !== marker.head) return "changed";
    const status = reviewGit(checkout, [...filters, "-c", "core.fileMode=true", "status", "--porcelain", "-z",
      "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
    return status.status === 0 && status.stdout === "" ? "unchanged" : "changed";
  } catch { return "changed"; }
}

function scanCheckouts(directory: string, location: RetainedCheckout["location"], now: number): RetainedCheckout[] {
  const names = readdirSync(directory);
  const entries: RetainedCheckout[] = [];
  for (const name of names) {
    // mkdtemp adds six characters. Exclude saved copies such as <parent>-backup.
    if (!/^arev-review-worktree-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(directory, name);
    try { if (!ownedDirectory(path)) continue; } catch { continue; }
    const checkout = join(path, "checkout");
    const marker = readMarker(path);
    entries.push({ location, path, checkout, repository: marker?.repository ?? null, head: marker?.head ?? null,
      ageMs: marker ? Math.max(0, now - Date.parse(marker.at)) : null,
      state: marker ? stateOf(checkout, marker) : "unknown" });
  }
  return entries;
}

export function listCheckouts(cwd: string, now = Date.now()): { checkouts: RetainedCheckout[]; legacyError?: Refusal } {
  const directory = retainedDirectory(cwd, "list");
  let checkouts: RetainedCheckout[];
  try { checkouts = directory ? scanCheckouts(directory, "retained", now) : []; }
  catch { throw storageRefusal(false); }

  // Older versions kept parents in TMPDIR. A failure here must not suppress the project listing.
  let legacyError: Refusal | undefined;
  try {
    const input = resolve(tmpdir());
    if (!lstatSync(input).isDirectory()) throw new Error();
    const legacy = realpathSync(input);
    accessSync(legacy, constants.R_OK | constants.X_OK);
    if (legacy !== directory) checkouts.push(...scanCheckouts(legacy, "legacy", now));
  } catch {
    legacyError = new Refusal("Cannot list reviewer checkouts in the old temporary location",
      "check TMPDIR and its read and search permissions, then retry arev checkouts list");
  }
  checkouts.sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
  return { checkouts, legacyError };
}

function age(ms: number | null): string {
  if (ms === null) return "unknown";
  const hours = ms / 3_600_000;
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : hours >= 1 ? `${Math.floor(hours)}h` : `${Math.floor(ms / 60_000)}m`;
}

export function checkoutsCommand(cwd: string, args: readonly string[]): number {
  if (args[0] !== "list" || args.length > 2 || (args.length === 2 && args[1] !== "--json")) {
    throw new PacketUsageError(`Run arev ${commands.find(command => command.name === "checkouts")!.syntax}.`);
  }
  const { checkouts, legacyError } = listCheckouts(cwd);
  if (legacyError && !checkouts.length) throw legacyError;
  const entries = checkouts.map(entry => ({ ...entry, path: shown(entry.path), checkout: shown(entry.checkout),
    repository: entry.repository === null ? null : shown(entry.repository) }));
  if (args[1] === "--json") console.log(JSON.stringify({ checkouts: entries }));
  else if (!entries.length) console.log("No retained reviewer checkouts for this project or in the old temporary location.");
  else for (const entry of entries) {
    console.log([entry.checkout, entry.state, age(entry.ageMs), entry.head?.slice(0, 12) ?? "unknown",
      entry.repository ?? "unknown", entry.location === "legacy" ? "old location (read-only)" : "retained"].map(value => terminalText(value)).join("  "));
  }
  if (legacyError) throw legacyError;
  return EXIT.ok;
}
