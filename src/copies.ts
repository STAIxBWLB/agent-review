import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  readdirSync, renameSync, rmSync, rmdirSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { ledgerPath, Refusal, reviewHome, shown, type PacketBlock } from "./ledger.ts";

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
