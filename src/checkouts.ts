import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign, verify } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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

const PREFIX = "arev-review-worktree-";
const RECEIPTS = "retention-receipts";
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function parentIdentity(parent: string) {
  const stat = lstatSync(parent, { bigint: true });
  if (!stat.isDirectory() || (process.getuid && stat.uid !== BigInt(process.getuid()))) throw storageRefusal(true);
  return { project: sha256(dirname(dirname(parent))), parent: basename(parent),
    device: String(stat.dev), inode: String(stat.ino) };
}

function receiptBody(identity: ReturnType<typeof parentIdentity>, marker: Buffer, key: string) {
  return { v: 1, status: "verified", ...identity, markerSha256: sha256(marker), key };
}

function receiptDirectory(retained: string, create: boolean): string | undefined {
  const directory = join(dirname(retained), RECEIPTS);
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  if (!ownedDirectory(directory) || (lstatSync(directory).mode & 0o077) !== 0) return;
  return directory;
}

// A failed marker write can only produce a negative receipt. Never replace a pre-existing file.
function writeRetentionReceipt(parent: string, original: ReturnType<typeof parentIdentity>, marker: RetainedMarker,
  key: string, privateKey: KeyObject): void {
  const directory = receiptDirectory(dirname(parent), true);
  if (!directory) return;
  const prior = readdirSync(directory).some(file => file.split(".", 1)[0] === original.parent);
  let receipt: object = { v: 1, status: "unverified" };
  try {
    const current = parentIdentity(parent);
    if (!prior && isAbsolute(marker.gitDir) && current.device === original.device && current.inode === original.inode) {
      const bytes = Buffer.from(JSON.stringify(marker) + "\n");
      writeFileSync(join(parent, RETAINED_MARKER), bytes, { flag: "wx", mode: 0o600 });
      const body = receiptBody(original, bytes, key);
      receipt = { ...body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString("hex") };
    }
  } catch { /* Directory changed, exclusive creation failed or we cannot sign. */ }
  const file = join(directory, original.parent + "." + randomBytes(16).toString("hex") + ".json");
  writeFileSync(file, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600 });
}

// The runner commits to the public key before the reviewer learns the parent path.
// Keep signing authority in this invocation only, never in the reviewer environment or on disk.
export function createReviewerParent(cwd: string) {
  const directory = retainedDirectory(cwd, "create");
  if (!directory) throw storageRefusal(true);
  try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ type: "spki", format: "der" });
    const parent = join(directory, PREFIX + sha256(der));
    const common = reviewGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const gitDir = common.status === 0 ? common.stdout.replace(/\r?\n$/, "") : "";
    mkdirSync(parent, { mode: 0o700 });
    const original = parentIdentity(parent);

    function markRetained(head: string): void {
      // A failed marker or receipt write must preserve the void review and any existing files.
      try {
        if (retainedDirectory(cwd, "check") !== directory) return;
        const marker: RetainedMarker = { v: 1, repository: cwd, gitDir, head, at: new Date().toISOString() };
        writeRetentionReceipt(parent, original, marker, der.toString("hex"), privateKey);
      } catch { /* Missing or ambiguous proof is always unknown. */ }
    }
    return { path: parent, markRetained };
  } catch { throw storageRefusal(true); }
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
function readBytes(file: string): Buffer | undefined {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16_384 || (process.getuid !== undefined && stat.uid !== process.getuid())) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, null) !== bytes.length) return;
    return bytes;
  } finally { closeSync(fd); }
}

function readControlFile(file: string): string | undefined {
  return readBytes(file)?.toString("utf8").replace(/\r?\n$/, "");
}

// Count even malformed or symlinked candidates as conflicts. Never choose the newest proof.
function receiptIndex(retained: string): Map<string, string | null> {
  const index = new Map<string, string | null>();
  try {
    const directory = receiptDirectory(retained, false);
    if (!directory) return index;
    for (const file of readdirSync(directory)) {
      const parent = file.split(".", 1)[0]!;
      if (!parent.startsWith(PREFIX)) continue;
      const valid = /^\.[0-9a-f]{32}\.json$/.test(file.slice(parent.length));
      index.set(parent, valid && !index.has(parent) ? join(directory, file) : null);
    }
  } catch { index.clear(); }
  return index;
}

function verifiedMarker(parent: string, receipt: string | null | undefined): RetainedMarker | undefined {
  if (!receipt) return;
  try {
    const current = parentIdentity(parent);
    const bytes = readBytes(join(parent, RETAINED_MARKER));
    const proof = readBytes(receipt);
    if (!bytes || !proof) return;
    // Rebuild the only allowed v1 encoding from the live identity and exact marker bytes.
    const { key, signature } = JSON.parse(proof.toString("utf8"));
    if (typeof key !== "string" || !/^[0-9a-f]{88}$/.test(key) ||
        typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) return;
    const der = Buffer.from(key, "hex");
    if (current.parent !== PREFIX + sha256(der)) return;
    const body = receiptBody(current, bytes, key);
    if (!proof.equals(Buffer.from(JSON.stringify({ ...body, signature }) + "\n"))) return;
    const publicKey = createPublicKey({ key: der, format: "der", type: "spki" });
    if (publicKey.asymmetricKeyType !== "ed25519" ||
        !verify(null, Buffer.from(JSON.stringify(body)), publicKey, Buffer.from(signature, "hex"))) return;
    const value = JSON.parse(bytes.toString("utf8")) as Partial<RetainedMarker> | null;
    if (!value || value.v !== 1 || typeof value.repository !== "string" || !isAbsolute(value.repository)
      || typeof value.gitDir !== "string" || !isAbsolute(value.gitDir)
      || typeof value.head !== "string" || !OID.test(value.head) || typeof value.at !== "string"
      || new Date(value.at).toISOString() !== value.at) return;
    return value as RetainedMarker;
  } catch { return undefined; }
}

// The path in a verified marker may have acquired a symlink since retention.
function plainGitDirectory(directory: string): boolean {
  if (resolve(directory) !== directory) return false;
  let current = parse(directory).root;
  for (const part of relative(current, directory).split(sep)) {
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) return false;
  }
  return ownedDirectory(directory);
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
    if (dirname(admin) !== worktrees || !plainGitDirectory(marker.gitDir) || !ownedDirectory(worktrees)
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
  const receipts = location === "retained" ? receiptIndex(directory) : undefined;
  const entries: RetainedCheckout[] = [];
  for (const name of names) {
    // Keep older six-character names visible. Exclude saved copies such as <parent>-backup.
    if (!/^arev-review-worktree-(?:[A-Za-z0-9]{6}|[a-f0-9]{64})$/.test(name)) continue;
    const path = join(directory, name);
    try { if (!ownedDirectory(path)) continue; } catch { continue; }
    const checkout = join(path, "checkout");
    const marker = verifiedMarker(path, receipts?.get(name));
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
