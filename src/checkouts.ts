import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { EXIT, terminalText } from "@staix/cli-output";
import { commands } from "./commands-table.ts";
import { Refusal, shown } from "./ledger.ts";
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
  path: string;
  checkout: string;
  repository: string | null;
  head: string | null;
  ageMs: number | null;
  state: "unchanged" | "changed" | "gone" | "unknown";
}

// The reviewer had access to this temporary directory. Never follow a marker or Git link through a symlink.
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

export function listCheckouts(root = tmpdir(), now = Date.now()): RetainedCheckout[] {
  let directory: string;
  let names: string[];
  try {
    const input = resolve(root);
    if (!lstatSync(input).isDirectory()) throw new Error();
    // Git records the physical path in the backlink (for example /private/var on macOS).
    directory = realpathSync(input);
    accessSync(directory, constants.R_OK | constants.X_OK);
    names = readdirSync(directory);
  } catch {
    throw new Refusal("Cannot list reviewer checkouts in the temporary directory",
      "check TMPDIR and its read and search permissions, then retry arev checkouts list");
  }
  const entries: RetainedCheckout[] = [];
  for (const name of names) {
    // mkdtemp adds six characters. Exclude saved copies such as <parent>-backup.
    if (!/^arev-review-worktree-[A-Za-z0-9]{6}$/.test(name)) continue;
    const path = join(directory, name);
    try { if (!ownedDirectory(path)) continue; } catch { continue; }
    const checkout = join(path, "checkout");
    const marker = readMarker(path);
    entries.push({ path, checkout, repository: marker?.repository ?? null, head: marker?.head ?? null,
      ageMs: marker ? Math.max(0, now - Date.parse(marker.at)) : null,
      state: marker ? stateOf(checkout, marker) : "unknown" });
  }
  return entries.sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1));
}

function age(ms: number | null): string {
  if (ms === null) return "unknown";
  const hours = ms / 3_600_000;
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : hours >= 1 ? `${Math.floor(hours)}h` : `${Math.floor(ms / 60_000)}m`;
}

export function checkoutsCommand(_cwd: string, args: readonly string[]): number {
  if (args[0] !== "list" || args.length > 2 || (args.length === 2 && args[1] !== "--json")) {
    throw new PacketUsageError(`Run arev ${commands.find(command => command.name === "checkouts")!.syntax}.`);
  }
  const entries = listCheckouts().map(entry => ({ ...entry, path: shown(entry.path), checkout: shown(entry.checkout),
    repository: entry.repository === null ? null : shown(entry.repository) }));
  if (args[1] === "--json") console.log(JSON.stringify({ checkouts: entries }));
  else if (!entries.length) console.log(`No retained reviewer checkouts in ${terminalText(shown(resolve(tmpdir())))}. Check that TMPDIR matches the review run.`);
  else for (const entry of entries) {
    console.log([entry.checkout, entry.state, age(entry.ageMs), entry.head?.slice(0, 12) ?? "unknown",
      entry.repository ?? "unknown"].map(value => terminalText(value)).join("  "));
  }
  return EXIT.ok;
}
