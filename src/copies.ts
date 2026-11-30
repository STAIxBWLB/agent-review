import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  readdirSync, realpathSync, renameSync, rmSync, rmdirSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ReviewMaterial } from "./anchor.ts";
import { deniedReportPath } from "./deny.ts";
import { frame, safeCopyText } from "./frame.ts";
import { ledgerPath, Refusal, reviewHome, secretShaped, shown, type PacketBlock } from "./ledger.ts";

export type CopyInput = NonNullable<PacketBlock["subjectHashes"]>[number] & { bytes: Buffer };

const HASH = /^[a-f0-9]{64}$/;
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function entry(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function directoryRefusal(path: string): Refusal {
  return new Refusal(`The reviewed-copy folder ${shown(path)} must be a real directory.`,
    "Move the conflicting entry aside or replace it with a real directory, then run the command again.");
}

function conflict(path: string): Refusal {
  return new Refusal(`The existing reviewed copy at ${shown(path)} does not match this packet.`,
    "Check that folder, move or delete it, then run the command again.");
}

function cleanupCopy(path: string, remove: () => void): void {
  try { remove(); }
  catch {
    console.error(`arev: could not remove the reviewed copy folder ${shown(path)}. Check that folder and delete it by hand.`);
  }
}

/** Match exactly the expected bytes through a regular, bounded, non-symlink file read. */
function matchesFile(path: string, expected: Buffer): boolean {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== expected.length) return false;
    const actual = Buffer.alloc(expected.length + 1);
    let size = 0;
    while (size < actual.length) {
      const count = readSync(fd, actual, size, actual.length - size, null);
      if (count === 0) break;
      size += count;
    }
    return actual.subarray(0, size).equals(expected);
  } finally {
    closeSync(fd);
  }
}

function verifyExisting(path: string, files: ReadonlyMap<string, Buffer>): void {
  try {
    if (entry(path)?.isDirectory() && readdirSync(path).length === files.size &&
        [...files].every(([name, bytes]) => matchesFile(join(path, name), bytes))) return;
  } catch { /* Fail closed on unreadable or replaced copy files. */ }
  throw conflict(path);
}

export function writePacketCopy(cwd: string, packetId: string, inputs: readonly CopyInput[]): {
  manifestSha256: string;
  discard(): void;
} {
  if (!HASH.test(packetId) || inputs.some(input => !HASH.test(input.sha256))) {
    throw new Error("Cannot name the reviewed copy from its hashes. Rebuild the packet and retry.");
  }
  const review = join(reviewHome(), "review");
  const copies = join(dirname(ledgerPath(cwd)), "copies");
  const path = join(copies, packetId);
  const sorted = [...inputs].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const manifest = Buffer.from(JSON.stringify({
    v: 1, packetId, files: sorted.map(({ path, role, sha256, bytes }) => ({ path, role, sha256, bytes: bytes.length })),
  }, null, 2) + "\n");
  const manifestSha256 = sha256(manifest);
  const files = new Map<string, Buffer>([["manifest.json", manifest], ...sorted.map(({ sha256, bytes }) => [sha256, bytes] as const)]);
  const reused = { manifestSha256, discard() {} };
  const created: string[] = [];
  const prune = () => {
    for (const dir of created.reverse()) {
      try { rmdirSync(dir); } catch { /* Existing or concurrently used folders stay. */ }
    }
    created.length = 0;
  };

  let temporary: string | undefined;
  let installed = false;
  try {
    mkdirSync(reviewHome(), { recursive: true, mode: 0o700 });
    let dir = review;
    for (const part of ["", ...relative(review, copies).split(sep)]) {
      dir = join(dir, part);
      if (!entry(dir)) {
        try {
          mkdirSync(dir, { mode: 0o700 });
          created.push(dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      if (!entry(dir)?.isDirectory()) throw directoryRefusal(dir);
    }

    if (entry(path)) {
      verifyExisting(path, files);
      return reused;
    }
    temporary = mkdtempSync(join(copies, `${packetId}.tmp-`));
    for (const [name, bytes] of files) writeFileSync(join(temporary, name), bytes, { flag: "wx", mode: 0o600 });
    const staged = lstatSync(temporary);
    try {
      renameSync(temporary, path);
      temporary = undefined;
      installed = true;
    } catch (error) {
      if (!entry(path)) throw error;
      verifyExisting(path, files);
      return reused;
    }
    return { manifestSha256, discard() {
      cleanupCopy(path, () => {
        const current = entry(path);
        if (current?.dev === staged.dev && current.ino === staged.ino) rmSync(path, { recursive: true });
      });
      prune();
    } };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal(`Cannot write the reviewed copy at ${shown(path)}.`,
      "Check that the review folder is writable, then run the command again.");
  } finally {
    const leftover = temporary;
    if (leftover !== undefined) cleanupCopy(leftover, () => rmSync(leftover, { recursive: true, force: true }));
    // Pruning is deferred for a committed copy until its caller rolls back.
    if (!installed) prune();
  }
}

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_COPY_BYTES = 256 * 1024;

export function isPacketCopyFolder(name: string): boolean {
  return /^[a-f0-9]{64}(?:\.tmp-[A-Za-z0-9]+)?$/.test(name);
}

export function validCopyHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}

function boundedCopyRead(directory: string, name: string, limit: number): Buffer | undefined {
  if (realpathSync(directory) !== directory) return undefined;
  const path = join(directory, name);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    const named = lstatSync(path);
    if (!info.isFile() || !named.isFile() || info.dev !== named.dev || info.ino !== named.ino ||
        info.size > limit || realpathSync(directory) !== directory) return undefined;
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    return length === info.size ? bytes.subarray(0, length) : undefined;
  } finally {
    closeSync(fd);
  }
}

type AvailableMaterial = Extract<ReviewMaterial, { state: "available" }>;
type CopyReader = (path: string) => AvailableMaterial | undefined;

function validReviewedPath(path: string): boolean {
  return path.length > 0 && path.trim() === path && !isAbsolute(path) &&
    !/[\p{Cc}\p{Cf}\\]/u.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..") &&
    !deniedReportPath(path) && !secretShaped(path);
}

/** Read one reference-verified manifest and only the requested, ledger-bound files. */
export function readPacketCopy(file: string, home: string, packet: PacketBlock, manifestSha256: string): CopyReader | undefined {
  if ((packet.profile !== "paper" && packet.profile !== "document") ||
      !validCopyHash(packet.id) || !validCopyHash(manifestSha256) || !Array.isArray(packet.subjectHashes)) return undefined;
  const subjects = packet.subjectHashes;
  try {
    const review = join(reviewHome(home), "review");
    if (file !== resolve(file) || basename(file) !== "ledger.jsonl") return undefined;
    const project = relative(review, dirname(file));
    if (!project || project === ".." || project.startsWith(".." + sep) || isAbsolute(project)) return undefined;
    let directory = join(realpathSync(reviewHome(home)), "review");
    for (const part of ["", ...project.split(sep), "copies", packet.id]) {
      directory = join(directory, part);
      if (!lstatSync(directory).isDirectory()) return undefined;
    }
    const manifest = boundedCopyRead(directory, "manifest.json", MAX_MANIFEST_BYTES);
    if (!manifest || sha256(manifest) !== manifestSha256) return undefined;
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest)) as {
      v?: unknown; packetId?: unknown; files?: unknown;
    } | null;
    if (parsed?.v !== 1 || parsed.packetId !== packet.id || !Array.isArray(parsed.files)) return undefined;
    const entries: ({ path?: unknown; role?: unknown; sha256?: unknown; bytes?: unknown } | null)[] = parsed.files;

    const checked = new Map<string, AvailableMaterial | undefined>();
    const read = (path: string): AvailableMaterial | undefined => {
      if (!validReviewedPath(path)) return undefined;
      const matches = entries.filter(item => item?.path === path);
      const item = matches.length === 1 ? matches[0] : undefined;
      if (!item || typeof item.role !== "string" ||
          !["artifact", "evidence", "contract", "source:material", "source:vault", "source:instructions"].includes(item.role) ||
          !validCopyHash(item.sha256) || typeof item.bytes !== "number" ||
          !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > MAX_COPY_BYTES ||
          !subjects.some(subject => subject?.path === path && subject.role === item.role && subject.sha256 === item.sha256)) return undefined;
      const bytes = boundedCopyRead(directory, item.sha256, item.bytes);
      if (!bytes || bytes.length !== item.bytes || sha256(bytes) !== item.sha256) return undefined;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!safeCopyText(text) || text.includes("\0") || secretShaped(text) || secretShaped(frame(text))) return undefined;
      return { state: "available", path, side: "head", text, rawHash: item.sha256, contentHash: item.sha256 };
    };
    return path => {
      if (!checked.has(path)) {
        let material: AvailableMaterial | undefined;
        try { material = read(path); } catch { /* Unavailable copy text is never sent to the console. */ }
        checked.set(path, material);
      }
      return checked.get(path);
    };
  } catch {
    return undefined;
  }
}
