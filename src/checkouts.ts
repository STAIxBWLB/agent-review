import { createHash, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign, verify } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { EXIT, terminalText } from "@staix/cli-output";
import { commands } from "./commands-table.ts";
import { KIMI_CONFIG_DIRECTORY } from "./host.ts";
import { ledgerPath, loadLedgerFlock, Refusal, reviewHome, shown } from "./ledger.ts";
import { workspaceFilterOptions } from "./packet.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { reviewEnv, reviewGit } from "./review-git.ts";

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
  const project = dirname(ledgerPath(cwd, { home }));
  const parts = relative(join(home, "review"), project).split(sep);
  if (parts.some(part => ["retained", RECEIPTS].includes(part.toLowerCase()))) {
    throw new Refusal("The origin path contains a reserved project segment (retained or retention-receipts)",
      "use arev packet and arev record to record a review for this project");
  }
  const target = join(project, "retained");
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

let tryLock: ReturnType<typeof loadLedgerFlock> | undefined;

// Lock the parent inode, not a file a reviewer can remove. Process exit releases the lock.
function lockParent(parent: string, original: ReturnType<typeof parentIdentity>): Disposable {
  try { tryLock ??= loadLedgerFlock(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6"); }
  catch {
    throw new Refusal("Cannot load the native flock library for the reviewer parent",
      "use Bun with the platform C library available, then retry");
  }
  let fd: number | undefined;
  try {
    fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const actual = fstatSync(fd, { bigint: true });
    const named = lstatSync(parent, { bigint: true });
    if (!actual.isDirectory() || named.ino !== actual.ino || named.dev !== actual.dev ||
        String(actual.dev) !== original.device || String(actual.ino) !== original.inode) {
      throw new Refusal("Reviewer parent was replaced before locking", "inspect the retained directory and retry");
    }
    const errno = tryLock(fd);
    if (errno === osConstants.errno.EAGAIN || errno === osConstants.errno.EWOULDBLOCK) {
      throw new Refusal("Review or removal in progress", "wait for the operation to finish and retry");
    }
    if (errno !== 0) throw new Refusal("Cannot lock the reviewer parent (flock returned errno " + errno + ")",
      "check permissions and use a filesystem that supports directory locking");
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error instanceof Refusal) throw error;
    throw new Refusal("Cannot open or verify the reviewer parent for locking",
      "check directory permissions and whether the parent was removed or replaced, then retry");
  }
  return { [Symbol.dispose]: () => closeSync(fd) };
}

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
    function sameParent(): boolean {
      const current = parentIdentity(parent);
      return current.device === original.device && current.inode === original.inode;
    }
    let lock: Disposable;
    try { lock = lockParent(parent, original); }
    catch (error) {
      // No reviewer has started. Never clean up a replacement or a populated directory.
      try {
        if (sameParent()) rmdirSync(parent);
      } catch { /* Leave unexpected contents for inspection. */ }
      throw error;
    }

    function markRetained(head: string): void {
      // A failed marker or receipt write must preserve the void review and any existing files.
      try {
        if (retainedDirectory(cwd, "check") !== directory) return;
        if (sameParent()) {
          // A host may have left files in its launch directory. Keep those for inspection.
          try { rmdirSync(join(parent, "launch")); } catch { /* Absent, occupied or inaccessible. */ }
        }
        const marker: RetainedMarker = { v: 1, repository: cwd, gitDir, head, at: new Date().toISOString() };
        writeRetentionReceipt(parent, original, marker, der.toString("hex"), privateKey);
      } catch { /* Missing or ambiguous proof is always unknown. */ }
    }
    // A missing parent is not a replacement. One that cannot be verified counts as replaced.
    function replaced(): boolean {
      try {
        return present(parent) && !sameParent();
      } catch { return true; }
    }
    // Only before reviewer launch, while this run still holds the original private parent.
    function cleanupTimedOutCheckout(): boolean {
      try {
        if (retainedDirectory(cwd, "check") !== directory) return false;
        if (!sameParent()) return false;
        const checkout = join(parent, "checkout");
        if (present(checkout) && !ownedDirectory(checkout)) return false;
        const admin = registration(gitDir, checkout, true);
        if (admin) {
          // Git can be interrupted while it still holds its initialization lock.
          const force = present(join(admin, "locked")) ? ["--force", "--force"] : ["--force"];
          if (!sameParent()) return false;
          if (reviewGit(cwd, ["worktree", "remove", ...force, "--", checkout]).status !== 0) return false;
          if (present(admin) || registration(gitDir, checkout)) return false;
        } else {
          // Git may already have removed the registration but left a partial tree.
          if (!sameParent()) return false;
          rmSync(checkout, { recursive: true, force: true });
        }
        if (!sameParent()) return false;
        rmdirSync(parent);
        return true;
      } catch { return false; }
    }
    return { path: parent, markRetained, replaced, cleanupTimedOutCheckout, [Symbol.dispose]: lock[Symbol.dispose] };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw storageRefusal(true);
  }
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

/**
 * The `.git` path that one worktree registration names, as written and resolved, with the bytes of its file, or
 * undefined when the pointer is not valid. It is checked as written, because resolving can remove a NUL, a last part
 * other than `.git` or a separator after it (#362). Throws when the pointer cannot be opened.
 */
export function registeredGitFile(admin: string): { bytes: Buffer; pointer: string; target: string } | undefined {
  const bytes = readBytes(join(admin, "gitdir"));
  const pointer = bytes?.toString("utf8").replace(/\r?\n$/, "");
  if (!bytes || !pointer || !/(^|\/)\.git$/.test(pointer) || pointer.includes("\0")) return;
  return { bytes, pointer, target: resolve(admin, pointer) };
}

/** Whether a control file in `from` names `path` in one of the two spellings Git writes. */
function names(text: string | undefined, from: string, path: string): boolean {
  return text === path || text === relative(from, path);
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
    const admin = linkedAdmin(checkout);
    const worktrees = join(marker.gitDir, "worktrees");
    if (!admin || dirname(admin) !== worktrees || !plainGitDirectory(marker.gitDir) || !ownedDirectory(worktrees)
      || !ownedDirectory(admin)) return "changed";
    const pointer = registeredGitFile(admin)?.pointer;
    if (!pointer || !names(pointer, admin, file)
      || !names(readControlFile(join(admin, "commondir")), admin, marker.gitDir)) return "changed";
    if (!isAbsolute(pointer)) confirmListing(marker.gitDir, checkout, admin);

    const filters = workspaceFilterOptions(checkout);
    const actual = reviewGit(checkout, ["rev-parse", "--verify", "HEAD"]);
    if (actual.status !== 0 || actual.stdout.trim() !== marker.head) return "changed";
    const status = reviewGit(checkout, [...filters, "-c", "core.fileMode=true", "status", "--porcelain", "-z",
      "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
    return status.status === 0 && status.stdout === "" ? "unchanged" : "changed";
  } catch { return "changed"; }
}

interface ScannedCheckout extends RetainedCheckout {
  original: ReturnType<typeof parentIdentity>;
}

function scanCheckouts(directory: string, location: RetainedCheckout["location"], now: number): ScannedCheckout[] {
  const names = readdirSync(directory);
  const receipts = location === "retained" ? receiptIndex(directory) : undefined;
  const entries: ScannedCheckout[] = [];
  for (const name of names) {
    // Keep older six-character names visible. Exclude saved copies such as <parent>-backup.
    if (!/^arev-review-worktree-(?:[A-Za-z0-9]{6}|[a-f0-9]{64})$/.test(name)) continue;
    const path = join(directory, name);
    let original;
    try { original = parentIdentity(path); } catch { continue; }
    const checkout = join(path, "checkout");
    const marker = verifiedMarker(path, receipts?.get(name));
    entries.push({ original, location, path, checkout, repository: marker?.repository ?? null, head: marker?.head ?? null,
      ageMs: marker ? Math.max(0, now - Date.parse(marker.at)) : null,
      state: marker ? stateOf(checkout, marker) : "unknown" });
  }
  return entries;
}

export function listCheckouts(cwd: string, now = Date.now()): { checkouts: RetainedCheckout[]; legacyError?: Refusal } {
  const directory = retainedDirectory(cwd, "list");
  let checkouts: ScannedCheckout[];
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
  return { checkouts: checkouts.map(({ original, ...row }) => row), legacyError };
}

interface Removal { path: string; removed: boolean; reason?: string }

/** Only a missing path counts as absent. Any other failure to look at it is thrown. */
export function present(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function keep(reason: string, next = "inspect the checkout and registration from the reviewed repository"): never {
  throw new Refusal(reason, next);
}

function repositoryDirectory(cwd: string): string {
  const git = reviewGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const directory = git.stdout.replace(/\r?\n$/, "");
  if (git.status !== 0 || !isAbsolute(directory) || !plainGitDirectory(directory)) {
    keep("cannot verify the current repository's Git directory");
  }
  return directory;
}

function listedWorktrees(cwd: string): string[] {
  const list = reviewGit(cwd, ["worktree", "list", "--porcelain", "-z"]);
  if (list.status === 129) keep("Git rejected worktree list --porcelain -z", "retry with Git 2.36 or later");
  if (list.status !== 0 || !list.stdout.startsWith("worktree ") || !list.stdout.endsWith("\0")) {
    keep("Git could not confirm the worktree registration");
  }
  return list.stdout.split("\0").filter(field => field.startsWith("worktree ")).map(field => field.slice("worktree ".length));
}

// Only a completed scan and Git's matching view can establish absence. Relative gitdir
// pointers start in their own worktree registration, never in the caller's directory.
function registration(gitDir: string, checkout: string, initializing = false): string | undefined {
  const worktrees = join(gitDir, "worktrees");
  const file = join(checkout, ".git");
  let match: string | undefined;
  if (!plainGitDirectory(gitDir)) keep("cannot verify the repository");
  if (present(worktrees)) {
    if (!ownedDirectory(worktrees)) keep("unsafe worktree registration directory");
    for (const name of readdirSync(worktrees)) {
      const admin = join(worktrees, name);
      if (!ownedDirectory(admin)) keep("unsafe worktree registration");
      const named = registeredGitFile(admin);
      if (!named) keep("invalid worktree registration pointer");
      const { pointer, target } = named;
      if (target.startsWith(dirname(checkout) + sep) && target !== file) keep("a worktree was moved inside this parent");
      if (target !== file) continue;
      if (match || !names(pointer, admin, file)) keep("ambiguous worktree registration");
      if (!names(readControlFile(join(admin, "commondir")), admin, gitDir)) keep("inconsistent worktree registration");
      const lock = join(admin, "locked");
      if (present(lock) && !(initializing && readControlFile(lock) === "initializing")) keep("worktree registration is locked");
      match = admin;
    }
  }
  confirmListing(gitDir, checkout, match);
  return match;
}

function confirmListing(gitDir: string, checkout: string, match: string | undefined): void {
  const worktreePaths = listedWorktrees(gitDir);
  // Older Git prints the literal relative pointer and refuses removal. Do not
  // rewrite the pointer, or mistake that disagreement for a missing registration.
  if (match && worktreePaths.includes(relative(match, checkout))) {
    keep("this Git cannot resolve the relative registration", "retry with Git supporting worktree.useRelativePaths");
  }
  const count = worktreePaths.filter(path => path === checkout).length;
  if (count !== (match ? 1 : 0)) keep("Git could not confirm the worktree registration");
}

interface RunnerLeftovers {
  directories: Map<string, string>;
  links: Map<string, string>;
}

// Match only the direct links made by createKimiHome. Compare the stored link
// bytes with the caller's configured paths without opening or resolving a target.
function kimiLinks(cwd: string, directory: string, names: string[], original?: RunnerLeftovers): Map<string, string> {
  const env = reviewEnv();
  const source = resolve(cwd, env.KIMI_CODE_HOME || join(env.HOME ?? homedir(), KIMI_CONFIG_DIRECTORY));
  const links = new Map<string, string>();
  if (names.includes("sessions")) keep("kimi-home contains Kimi session data",
    "inspect and save any logs you need, then delete kimi-home/sessions before retrying");
  for (const name of names) {
    const file = join(directory, name);
    const stat = lstatSync(file, { bigint: true });
    if (!["config.toml", "credentials", "oauth", "device_id"].includes(name) ||
        !stat.isSymbolicLink() || stat.nlink !== 1n || (process.getuid && stat.uid !== BigInt(process.getuid())) ||
        !readlinkSync(file, { encoding: "buffer" }).equals(Buffer.from(join(source, name)))) {
      keep("kimi-home contains unexpected files or links",
        "retry with the original KIMI_CODE_HOME or inspect and delete unexpected entries in kimi-home, never their targets");
    }
    const id = stat.dev + ":" + stat.ino;
    if (original && original.links.get(file) !== id) keep("a kimi-home link appeared or was replaced during removal");
    links.set(file, id);
  }
  return links;
}

// An interrupted run can leave its private directories beside the worktree.
// Never recurse into them or accept a new directory during the Git checks.
// Only build may hold anything: it is a build tool's output, deleted with it.
function runnerLeftovers(cwd: string, parent: string, allowChanged: boolean, original?: RunnerLeftovers): RunnerLeftovers {
  const found: RunnerLeftovers = { directories: new Map(), links: new Map() };
  for (const name of readdirSync(parent)) {
    if (name === RETAINED_MARKER || name === "checkout") continue;
    if (!["launch", "hub-state", "kimi-home", "node_modules", "build"].includes(name)) {
      keep("parent contains other files or a moved worktree", "inspect and save them outside the parent before retrying");
    }
    if (!allowChanged) keep("parent still contains " + name, "inspect it and use --changed PATH to discard runner leftovers");
    const directory = join(parent, name);
    const stat = lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || (stat.mode & 0o777n) !== 0o700n ||
        (process.getuid && stat.uid !== BigInt(process.getuid()))) {
      keep(name + " is not a private runner directory", "inspect it and move it outside the parent before retrying");
    }
    const id = stat.dev + ":" + stat.ino;
    if (original && original.directories.get(directory) !== id) keep(name + " appeared or was replaced during removal");
    found.directories.set(directory, id);
    if (name === "build") continue;
    const contents = readdirSync(directory);
    if (name === "kimi-home") found.links = kimiLinks(cwd, directory, contents, original);
    else if (name === "hub-state" && contents.includes("cli-audit")) keep("hub-state contains audit data",
      "inspect and save any audit records you need, then delete hub-state/cli-audit before retrying");
    else if (contents.length) keep(name + " contains other files",
      "inspect and save what you need, then delete the remaining contents of " + name + " before retrying");
  }
  return found;
}

// Resolving alone would accept spellings Git did not write, such as doubled or trailing separators.
function linkedAdmin(checkout: string): string | undefined {
  const link = readControlFile(join(checkout, ".git"));
  if (!link?.startsWith("gitdir: ")) return;
  const pointer = link.slice("gitdir: ".length);
  const admin = resolve(checkout, pointer);
  return names(pointer, checkout, admin) ? admin : undefined;
}

export function checkLink(checkout: string, admin: string | undefined): void {
  if (!ownedDirectory(checkout)) keep("checkout is a symlink or not an owned directory");
  const file = join(checkout, ".git");
  if (!present(file)) keep("missing .git link", "inspect the checkout and repair its link from the reviewed repository");
  if (!admin || linkedAdmin(checkout) !== admin) {
    keep("invalid .git link or missing registration");
  }
}

function removeOne(cwd: string, entry: ScannedCheckout, allowChanged: boolean): Removal {
  const { path, checkout, original } = entry;
  try {
    using lock = lockParent(path, original);
    const directory = dirname(path);
    const file = join(path, RETAINED_MARKER);
    const checkIdentity = () => {
      const current = parentIdentity(path);
      if (current.device !== original.device || current.inode !== original.inode) keep("parent was replaced");
    };
    if (retainedDirectory(cwd, "list") !== directory) keep("retained directory changed");
    checkIdentity();
    // Capture runner identities before any Git call. For an existing checkout,
    // let a registration or link failure take precedence over the runner refusal.
    let leftovers: RunnerLeftovers | Refusal;
    try { leftovers = runnerLeftovers(cwd, path, allowChanged); }
    catch (error) {
      if (!(error instanceof Refusal) || !present(checkout)) throw error;
      leftovers = error;
    }
    accessSync(directory, constants.W_OK | constants.X_OK);
    accessSync(path, constants.W_OK | constants.X_OK);
    const hadMarker = present(file);
    const saved = hadMarker ? readBytes(file) : undefined;
    if (hadMarker && !saved) keep("unsafe retention marker");
    const checkMarker = () => {
      if (present(file) !== hadMarker || (saved && !readBytes(file)?.equals(saved))) keep("retention marker changed");
    };
    const gitDir = repositoryDirectory(cwd);
    const marker = verifiedMarker(path, receiptIndex(directory).get(original.parent));
    if (marker && marker.gitDir !== gitDir) keep("different Git directory", "run this command from the repository that owns the checkout");
    const initial = present(checkout) ? lstatSync(checkout, { bigint: true }) : undefined;
    const exists = initial !== undefined;
    if (initial && !initial.isDirectory()) keep("checkout is a symlink or not a directory");
    if (!exists && entry.state === "unchanged") keep("checkout disappeared", "inspect its registration and retry");
    if (cwd === path || cwd.startsWith(path + sep)) keep("inside the retained parent", "run removal from the reviewed repository outside this parent");
    const admin = registration(gitDir, checkout);
    const checkCheckout = () => {
      if (present(checkout) !== exists) keep("checkout appeared or disappeared", "inspect it and retry");
      if (initial) {
        const current = lstatSync(checkout, { bigint: true });
        if (current.dev !== initial.dev || current.ino !== initial.ino) keep("checkout was replaced", "inspect it and retry");
        checkLink(checkout, admin);
      }
    };
    const needsConsent = !allowChanged && (!marker || entry.state === "unknown" || entry.state === "changed" ||
      (entry.state === "gone" && exists));
    if (leftovers instanceof Refusal || needsConsent) {
      checkIdentity();
      checkCheckout();
      if (leftovers instanceof Refusal) throw leftovers;
      keep("checkout changed or unverified", "inspect it and name it with --changed PATH to discard changes");
    }

    // An explicitly named empty parent has no registration to remove. A missing
    // checkout with a surviving registration still requires verified evidence.
    if (!exists && !marker && (admin || hadMarker)) {
      if (!admin && leftovers.directories.size === 0) {
        keep("only an unverified marker remains",
          `manually delete the marker ${shown(file)}, then remove the empty directory ${shown(path)}`);
      }
      keep("cannot verify the registration of a missing checkout without a verified marker");
    }
    const checkParent = () => {
      checkIdentity();
      return runnerLeftovers(cwd, path, allowChanged, leftovers);
    };
    const checkTarget = () => {
      checkParent();
      checkCheckout();
    };
    checkTarget();
    if (admin) {
      const filters = workspaceFilterOptions(cwd);
      if (exists) filters.push(...workspaceFilterOptions(checkout));
      checkTarget();
      const state = marker ? stateOf(checkout, marker) : "unknown";
      if (!allowChanged && (exists ? state !== "unchanged" : state !== "gone")) {
        keep("checkout changed", "inspect it and name it with --changed PATH");
      }
      checkTarget();
      if (present(join(admin, "locked"))) keep("worktree registration is locked");
      checkMarker();
      if (marker && !verifiedMarker(path, receiptIndex(directory).get(original.parent))) keep("retention evidence changed");
      // Git owns both the worktree and its registration, including when the directory
      // has already gone. Never recursively delete a parent or sweep other registrations.
      const force = exists && allowChanged && state !== "unchanged" ? ["--force"] : [];
      const removed = reviewGit(gitDir, [...filters, "-c", "core.fileMode=true", "worktree", "remove", ...force, "--", checkout]);
      if (removed.status !== 0) keep("git worktree remove failed", "inspect locks and save any populated submodules before manual git worktree remove --force");
    }
    if (registration(gitDir, checkout) || present(checkout) || (admin && present(admin))) {
      keep("cannot confirm removal of the checkout and its registration");
    }
    const remaining = checkParent();
    checkMarker();
    for (const link of remaining.links.keys()) unlinkSync(link);
    // rmSync unlinks a symbolic link inside build and never follows it.
    for (const leftover of remaining.directories.keys()) {
      if (basename(leftover) === "build") rmSync(leftover, { recursive: true });
      else rmdirSync(leftover);
    }
    // A late file prevents rmdir. Preserve the original marker for a retry in that case.
    if (saved) {
      checkMarker();
      unlinkSync(file);
    }
    try { rmdirSync(path); }
    catch (error) {
      if (saved) writeFileSync(file, saved, { flag: "wx", mode: 0o600 });
      throw error;
    }
    return { path, removed: true };
  } catch (error) {
    return { path, removed: false, reason: error instanceof Refusal ? error.message + ". " + error.next :
      "cannot verify or remove this checkout, inspect the parent, repository and worktree registration permissions" };
  }
}

// A moved worktree can look gone. Warn from Git's view alone, without
// opening skipped parents or making their contents affect the result.
function warnMovedWorktrees(cwd: string, directory: string, skipped: Map<string, ScannedCheckout>): void {
  let paths: string[];
  try { paths = listedWorktrees(cwd); }
  catch { return; } // Advisory only. Each selected removal must still verify its own registration.
  for (const target of paths) {
    if (!target.startsWith(directory + sep)) continue;
    const name = target.slice(directory.length + 1).split(sep, 1)[0]!;
    const entry = skipped.get(name);
    if (entry && target !== entry.checkout) {
      console.error(terminalText("arev: skipped " + shown(entry.path) + ". Inspect the moved worktree before cleanup."));
    }
  }
}

function removeCheckouts(cwd: string, paths: readonly string[], options: { all: boolean; changed: readonly string[] }): Removal[] {
  const directory = retainedDirectory(cwd, "list");
  const entries = directory ? scanCheckouts(directory, "retained", Date.now()) : [];
  const byPath = new Map<string, ScannedCheckout>();
  if (directory) {
    // Accept the configured home spelling as well as the physical one, but never
    // follow an arbitrary named parent or checkout symlink to choose a target.
    const home = reviewHome();
    const configured = join(home, relative(realpathSync(home), directory));
    for (const entry of entries) {
      for (const parent of [entry.path, join(configured, basename(entry.path))]) {
        byPath.set(parent, entry);
        byPath.set(join(parent, "checkout"), entry);
      }
    }
  }
  const selected = new Map<ScannedCheckout, boolean>();
  for (const name of [...paths, ...options.changed]) {
    const entry = byPath.get(resolve(cwd, name));
    if (!entry) return [{ path: name, removed: false, reason:
      "not a listed checkout of this project. Old temporary checkouts are read-only. Inspect and save changes, then run git worktree remove with the listed checkout path from the reviewed repository" }];
    selected.set(entry, selected.get(entry) || options.changed.includes(name));
  }
  if (options.all && directory) {
    const skipped = new Map<string, ScannedCheckout>();
    for (const entry of entries) {
      if (selected.has(entry)) continue;
      if (entry.state === "unchanged") selected.set(entry, false);
      else if (entry.state !== "unknown") skipped.set(basename(entry.path), entry);
    }
    if (skipped.size) warnMovedWorktrees(cwd, directory, skipped);
  }
  return Array.from(selected, ([entry, allowChanged]) => removeOne(cwd, entry, allowChanged));
}

function removalCommand(cwd: string, args: readonly string[]): number {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, options: {
      all: { type: "boolean" }, changed: { type: "string", multiple: true }, json: { type: "boolean" },
    } });
  } catch { throw new PacketUsageError("Pass --all, a checkout path or --changed PATH."); }
  const { values, positionals } = parsed;
  const changed = values.changed ?? [];
  const names = [...positionals, ...changed];
  if ((!values.all && !names.length) || names.some(name => !name.trim())) {
    throw new PacketUsageError("Pass --all or nonempty checkout paths. --changed requires a path.");
  }
  let results: Removal[];
  try { results = removeCheckouts(cwd, positionals, { all: !!values.all, changed }); }
  catch (error) {
    if (values.json) console.log(JSON.stringify({ removals: [] }));
    throw error instanceof Refusal ? error : storageRefusal(false);
  }
  const removals = results.map(result => ({ ...result, path: shown(result.path) }));
  if (values.json) console.log(JSON.stringify({ removals }));
  else if (!removals.length) console.log("No unchanged retained reviewer checkouts to remove.");
  else for (const result of removals) console.log(terminalText(result.removed
    ? "removed " + result.path : "kept " + result.path + ": " + result.reason));
  return removals.some(result => !result.removed) ? EXIT.fail : EXIT.ok;
}

function age(ms: number | null): string {
  if (ms === null) return "unknown";
  const hours = ms / 3_600_000;
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : hours >= 1 ? `${Math.floor(hours)}h` : `${Math.floor(ms / 60_000)}m`;
}

export function checkoutsCommand(cwd: string, args: readonly string[]): number {
  if (args[0] === "remove") return removalCommand(cwd, args.slice(1));
  if (args[0] !== "list" || args.length > 2 || (args.length === 2 && args[1] !== "--json")) {
    throw new PacketUsageError(`Run arev ${commands.find(command => command.name === "checkouts")!.syntax}.`);
  }
  const { checkouts, legacyError } = listCheckouts(cwd);
  if (legacyError && !checkouts.length && args[1] !== "--json") throw legacyError;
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
