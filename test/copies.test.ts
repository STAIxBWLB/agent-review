import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { writePacketCopy } from "../src/copies.ts";
import { ledgerPath, readLedger, Refusal, type LedgerEvent } from "../src/ledger.ts";
import { packetSettings, writePacketBundle } from "../src/packet-cli.ts";
import { buildPacket, type ReviewPacket } from "../src/packet.ts";
import { fixture } from "./packet-fixture.ts";

// Opt-out packet and ledger bytes from the synthetic fixture on 067bdb5.
const BASE_DEFAULT = {
  "packetId": "eb38608c229e38fa8d3e80d666e46347376fc8ecd0e870c91f1d45bf7acca837",
  "eventSha256": "9edbfd39128de24c2d54e065aaf167fad3ddfd9af195290b4e999ca7853e68ba",
  "bundleHashes": {
    "brief.md": "81fb5dca79dafac8ea7ffe91b146e7936d68f1f73d7a8c2abcadcb66e992bdaa",
    "diff.patch": "59d64a0d2109ebdf640cc9170956727dcc76a40ed2b7e021702d31205ac8eef8",
    "packet.json": "21fba8758d401e8208a57f2a56b327989f55cfe497d61f4eee0b765fa5e0540d",
    "rules.md": "01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b"
  }
};

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const book = (f: ReturnType<typeof fixture>, cwd = f.dir) => ledgerPath(cwd, { home: f.home });
const packetPath = (f: ReturnType<typeof fixture>, out: string) =>
  JSON.parse(fs.readFileSync(join(f.dir, out, "packet.json"), "utf8")) as ReviewPacket;
const document = (out: string, ...files: string[]) =>
  ["packet", "--profile", "document", "--files", ...files, "--out", out];
const latest = (f: ReturnType<typeof fixture>, cwd = f.dir): Extract<LedgerEvent, { type: "packet" }> =>
  readLedger(cwd, { home: f.home }).findLast(event => event.type === "packet")!;
const copyRoot = (f: ReturnType<typeof fixture>, cwd = f.dir) => join(dirname(book(f, cwd)), "copies");
const core = ({ at: _at, ...event }: LedgerEvent) => event;

function verifyCopy(f: ReturnType<typeof fixture>, packet: ReviewPacket, cwd = f.dir) {
  const folder = join(copyRoot(f, cwd), packet.id);
  const manifestPath = join(folder, "manifest.json");
  const bytes = fs.readFileSync(manifestPath);
  const event = latest(f, cwd);
  expect(event.copy).toEqual({ manifestSha256: hash(bytes) });
  expect(event.packet).toEqual(packet);
  expect(event.packet).not.toHaveProperty("copy");
  const manifest = JSON.parse(bytes.toString("utf8")) as {
    v: number; packetId: string; files: { path: string; role: string; sha256: string; bytes: number }[];
  };
  expect(manifest.v).toBe(1);
  expect(manifest.packetId).toBe(packet.id);
  expect(manifest.files.map(file => file.path)).toEqual(manifest.files.map(file => file.path).sort());
  for (const file of manifest.files) {
    const copied = fs.readFileSync(join(folder, file.sha256));
    expect(copied).toEqual(fs.readFileSync(join(f.dir, file.path)));
    expect(copied.length).toBe(file.bytes);
    expect(hash(copied)).toBe(file.sha256);
    expect(fs.statSync(join(folder, file.sha256)).mode & 0o777).toBe(0o600);
  }
  expect(fs.readdirSync(folder).sort()).toEqual(["manifest.json", ...new Set(manifest.files.map(file => file.sha256))].sort());
  expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  expect(fs.statSync(dirname(folder)).mode & 0o777).toBe(0o700);
  expect(fs.statSync(manifestPath).mode & 0o777).toBe(0o600);
  return { folder, manifest };
}

test("default document output matches the base and copy does not change packet or bundle bytes", () => {
  const f = fixture();
  f.write("draft.md", "A synthetic draft.\n");
  const result = f.cli(...document("plain", "draft.md"));
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
  const packet = packetPath(f, "plain");
  const event = latest(f);
  const bundleHashes = Object.fromEntries(fs.readdirSync(join(f.dir, "plain")).sort()
    .map(file => [file, hash(fs.readFileSync(join(f.dir, "plain", file)))]));
  expect({ packetId: packet.id, eventSha256: hash(JSON.stringify(core(event))), bundleHashes }).toEqual(BASE_DEFAULT);
  expect(fs.existsSync(copyRoot(f))).toBe(false);

  const kept = f.cli(...document("with-copy", "draft.md"), "--keep-copy");
  expect(kept.status, kept.stderr).toBe(0);
  expect(kept.stderr).toContain("kept 1 input file(s), skipped 0");
  expect(kept.stdout).toBe("");
  expect(packetPath(f, "with-copy")).toEqual(packet);
  for (const [name, digest] of Object.entries(bundleHashes)) {
    expect(hash(fs.readFileSync(join(f.dir, "with-copy", name)))).toBe(digest);
  }
  verifyCopy(f, packet);
  expect(f.cli(...document("rebuild", "draft.md")).status).toBe(0);
  expect(core(latest(f))).toEqual(core(event));
  expect(fs.existsSync(join(copyRoot(f), packet.id))).toBe(true);
});

test("unsupported profiles and sources reject keep-copy before writing and other commands keep their exit codes", () => {
  const f = fixture();
  for (const args of [
    ["packet"], ...["code", "material", "rubric"].map(profile => ["packet", "--profile", profile, "--files", "draft.md", "--out", "out"]),
    ["import", "--from", "ares", ".", "--profile", "material", "--out", "out"],
    ["import", "--from", "brief", "report.json"], ["import", "--from", "ocr", "report.json"],
    ...["host", "rules", "export", "run", "status", "record", "resolve", "show", "evidence", "gate", "mcp", "--version", "--help"]
      .map(command => [command]),
    ["setup", "console"],
  ]) {
    const result = f.cli(...args, "--keep-copy");
    expect(result.status, args.join(" ") + " " + result.stderr).toBe(args[0] === "setup" ? 1 : 2);
    expect(result.stdout).toBe("");
    expect(fs.readdirSync(f.home)).toEqual([]);
    expect(fs.readdirSync(f.dir)).toEqual([".git"]);
  }
});

test("copies are byte-for-byte, cover document and paper roles, and deduplicate identical content", () => {
  const f = fixture();
  const shared = Buffer.from("검토 자료.\n");
  f.write("draft.md", shared);
  f.write("source.md", shared);
  f.write("checklist.md", "1. Check the claims.\n");
  const doc = f.cli(...document("doc", "draft.md"), "--sources", "material=source.md", "--contract", "checklist.md", "--keep-copy");
  expect(doc.status, doc.stderr).toBe(0);
  const { manifest } = verifyCopy(f, packetPath(f, "doc"));
  expect(manifest.files.map(({ role }) => role)).toEqual(["contract", "artifact", "source:material"]);

  f.write("evidence.json", '{"v":1}\n');
  const paper = f.cli("packet", "--profile", "paper", "--files", "draft.md", "--evidence", "evidence.json",
    "--contract", "checklist.md", "--out", "paper", "--keep-copy");
  expect(paper.status, paper.stderr).toBe(0);
  expect(verifyCopy(f, packetPath(f, "paper")).manifest.files.map(({ role }) => role)).toEqual(["contract", "artifact", "evidence"]);

  f.write("study/paper/build/manuscript.md", shared);
  f.write("study/paper/build/evidence.json", '{"v":1}\n');
  const imported = f.cli("import", "--from", "ares", "study", "--profile", "paper", "--out", "imported", "--keep-copy");
  expect(imported.status, imported.stderr).toBe(0);
  expect(verifyCopy(f, packetPath(f, "imported"), join(f.dir, "study")).manifest.files.map(({ role }) => role))
    .toEqual(["evidence", "artifact"]);
});

test("denied paths, withheld contracts and text needing cleanup are never copied or named in the summary", () => {
  const f = fixture();
  f.write("clean.md", "Clean input.\n");
  f.write("windows.md", "CRLF input.\r\n");
  f.write("escape.md", "Terminal input." + String.fromCharCode(27) + "[31m\n");
  f.write("hub.md", "[agent-hub example]\n");
  f.write(".env", "Denied input.\n");
  const canary = "ghp_" + "x".repeat(36);
  f.write("checklist.md", "1. A private value: " + canary + "\n");
  const files = ["clean.md", "windows.md", "escape.md", "hub.md", ".env"];
  const plain = f.cli(...document("plain", ...files), "--contract", "checklist.md");
  expect(plain.status, plain.stderr).toBe(0);
  expect(plain.stderr).toBe("arev: 1 secret-shaped value in contract checklist checklist.md was withheld\n");
  const result = f.cli(...document("bundle", ...files), "--contract", "checklist.md", "--keep-copy");
  expect(result.status, result.stderr).toBe(0);
  const summary = "arev: kept 1 input file(s), skipped 5 (1 excluded, 1 secret pattern, 3 text would change).\n";
  expect(result.stderr).toBe(plain.stderr + summary);
  expect(result.stdout + result.stderr + plain.stdout + plain.stderr).not.toContain(canary);
  const { manifest } = verifyCopy(f, packetPath(f, "bundle"));
  expect(manifest.files.map(file => file.path)).toEqual(["clean.md"]);
  expect(fs.readFileSync(join(f.dir, "bundle", "contract.md"), "utf8")).not.toContain(canary);
  f.write("secret.md", canary + "\n");
  expect(f.cli(...document("refused", "secret.md"), "--keep-copy").status).toBe(1);
  expect(fs.existsSync(join(f.dir, "refused"))).toBe(false);

  const empty = fixture();
  empty.write("windows.md", "CRLF only.\r\n");
  const built = empty.cli(...document("bundle", "windows.md"), "--keep-copy");
  expect(built.status, built.stderr).toBe(0);
  expect(built.stderr).toBe("arev: kept 0 input file(s), skipped 1 (0 excluded, 0 secret pattern, 1 text would change).\n");
  expect(latest(empty).copy).toBeUndefined();
  expect(fs.existsSync(copyRoot(empty))).toBe(false);
});

test("matching copies are reused and mismatched contents or symlinks are refused", () => {
  const f = fixture();
  f.write("draft.md", "Reusable copy.\n");
  const run = (out: string) => f.cli(...document(out, "draft.md"), "--keep-copy");
  const first = run("first");
  expect(first.status, first.stderr).toBe(0);
  const packet = packetPath(f, "first");
  const { folder, manifest } = verifyCopy(f, packet);
  const previous = fs.statSync(folder).ino;
  const second = run("second");
  expect(second.status, second.stderr).toBe(0);
  expect(fs.statSync(folder).ino).toBe(previous);
  const ledger = fs.readFileSync(book(f));
  const manifestPath = join(folder, "manifest.json");
  const manifestBytes = fs.readFileSync(manifestPath);
  fs.appendFileSync(manifestPath, " ");
  const badManifest = run("bad-manifest");
  expect(badManifest.status).toBe(1);
  expect(badManifest.stderr).toContain("Check that folder, move or delete it");
  expect(fs.readFileSync(manifestPath)).toEqual(Buffer.concat([manifestBytes, Buffer.from(" ")]));
  fs.writeFileSync(manifestPath, manifestBytes);
  const stored = join(folder, manifest.files[0]!.sha256);
  fs.writeFileSync(stored, "Changed bytes.\n");
  const badCopy = run("bad");
  expect(badCopy.status).toBe(1);
  expect(badCopy.stderr).toContain(folder);
  expect(fs.readFileSync(stored, "utf8")).toBe("Changed bytes.\n");
  expect(fs.existsSync(join(f.dir, "bad"))).toBe(false);
  expect(fs.readFileSync(book(f))).toEqual(ledger);

  fs.writeFileSync(stored, "Reusable copy.\n");
  for (const [index, target] of [stored, folder, copyRoot(f), dirname(book(f))].entries()) {
    const outside = join(f.home, `unrelated-${index}`);
    fs.renameSync(target, outside);
    fs.symlinkSync(outside, target);
    const symlink = run("linked");
    expect(symlink.status).toBe(1);
    expect(symlink.stderr).toContain(index < 2 ? "does not match this packet" : "must be a real directory");
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(join(f.dir, "linked"))).toBe(false);
    fs.unlinkSync(target);
    fs.renameSync(outside, target);
    expect(fs.readFileSync(stored, "utf8")).toBe("Reusable copy.\n");
    expect(fs.readFileSync(book(f))).toEqual(ledger);
  }
});

test("a competing copy is verified after rename and is never removed by this run", () => {
  const f = fixture();
  const packetId = "1".repeat(64), bytes = Buffer.from("Racing copy.\n");
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = f.home;
  const spy = spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (typeof source !== "string" || typeof destination !== "string") throw new Error("expected copy paths");
    fs.cpSync(source, destination, { recursive: true });
    throw Object.assign(new Error("simulated competing rename"), { code: "EEXIST" });
  });
  try {
    const copy = writePacketCopy(f.dir, packetId, [{ path: "draft.md", role: "artifact", sha256: hash(bytes), bytes }]);
    copy.discard();
    const installed = join(copyRoot(f), packetId);
    expect(fs.readFileSync(join(installed, hash(bytes)))).toEqual(bytes);
    expect(fs.readdirSync(copyRoot(f))).toEqual([packetId]);
  } finally {
    spy.mockRestore();
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
  }
});

test("bundle and ledger failures roll back only copies made by that attempt", () => {
  for (const step of ["bundle", "ledger"]) for (const existing of [false, true]) {
    const f = fixture();
    f.write("draft.md", "Rollback fixture.\n");
    if (existing) {
      const first = f.cli(...document("first", "draft.md"), "--keep-copy");
      expect(first.status, first.stderr).toBe(0);
    }
    const ledgerFile = book(f);
    if (step === "bundle") f.write("output/packet.json", "Unrelated file.");
    else {
      fs.mkdirSync(dirname(ledgerFile), { recursive: true });
      fs.appendFileSync(ledgerFile, '{"torn":');
    }
    const before = fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile) : undefined;
    const copiesBefore = existing ? fs.readdirSync(copyRoot(f)) : [];
    const failure = f.cli(...document("output", "draft.md"), "--keep-copy");
    expect(failure.status).toBe(1);
    expect(failure.stderr).toContain(step === "bundle" ? "Cannot write packet files" : "missing its final newline");
    if (before) expect(fs.readFileSync(ledgerFile)).toEqual(before);
    else expect(fs.existsSync(ledgerFile)).toBe(false);
    if (step === "bundle") {
      expect(fs.readdirSync(join(f.dir, "output"))).toEqual(["packet.json"]);
      expect(fs.readFileSync(join(f.dir, "output", "packet.json"), "utf8")).toBe("Unrelated file.");
    } else expect(fs.existsSync(join(f.dir, "output"))).toBe(false);
    expect(fs.existsSync(copyRoot(f)) ? fs.readdirSync(copyRoot(f)) : []).toEqual(copiesBefore);
  }
});

test("a copied packet refuses a review home inside its worktree", () => {
  const f = fixture({ AGENTHUB_HOME: "inside" });
  f.write("draft.md", "Synthetic input.\n");
  const result = f.cli(...document("output", "draft.md"), "--keep-copy");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("inside the reviewed worktree");
  expect(fs.existsSync(join(f.dir, "inside"))).toBe(false);
  expect(fs.existsSync(join(f.dir, "output"))).toBe(false);
});

test("bundle delivery keeps the bytes already read even if the input changes", () => {
  const f = fixture();
  const original = Buffer.from("Original bytes.\n");
  f.write("draft.md", original);
  const bundle = buildPacket(f.dir, { kind: "file-set", profile: "document", paths: ["draft.md"] }, { keepCopy: true });
  f.write("draft.md", "Changed after reading.\n");
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = f.home;
  try {
    writePacketBundle(f.dir, bundle, packetSettings(f.dir, bundle), join(f.dir, "out"));
    expect(fs.readFileSync(join(copyRoot(f), bundle.packet.id, hash(original)))).toEqual(original);
    expect(latest(f).copy?.manifestSha256).toBe(hash(fs.readFileSync(join(copyRoot(f), bundle.packet.id, "manifest.json"))));
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
  }
});

test("copy cleanup failures preserve the bundle or ledger error and remove the output folder", () => {
  for (const step of ["bundle", "ledger"]) {
    const f = fixture();
    f.write("draft.md", "Cleanup failure fixture.\n");
    const previous = process.env.AGENTHUB_HOME;
    process.env.AGENTHUB_HOME = f.home;
    const bundle = buildPacket(f.dir, { kind: "file-set", profile: "document", paths: ["draft.md"] }, { keepCopy: true });
    const folder = join(copyRoot(f), bundle.packet.id);
    const output = join(f.dir, "output");
    const ledger = book(f);
    if (step === "ledger") {
      fs.mkdirSync(dirname(ledger), { recursive: true });
      fs.writeFileSync(ledger, '{"torn":');
    }

    const remove = fs.rmSync, open = fs.openSync;
    const rm = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (path === folder) throw Object.assign(new Error("injected copy cleanup failure"), { code: "EACCES" });
      remove(path, options);
    });
    const openFile = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (step === "bundle" && path === join(output, "diff.patch")) {
        throw Object.assign(new Error("injected bundle write failure"), { code: "EACCES" });
      }
      return open(path, flags, mode);
    });
    const warnings: string[] = [];
    const stderr = spyOn(console, "error").mockImplementation((line: unknown) => warnings.push(String(line)));
    try {
      let failure: unknown;
      try { writePacketBundle(f.dir, bundle, packetSettings(f.dir, bundle), output); }
      catch (error) { failure = error; }
      if (step === "ledger") {
        expect(failure).toBeInstanceOf(Refusal);
        expect((failure as Refusal).message).toContain("missing its final newline");
        expect((failure as Refusal).next).toContain(ledger);
        expect(fs.readFileSync(ledger, "utf8")).toBe('{"torn":');
      } else {
        expect((failure as Error).message).toBe("Cannot write packet files. Choose a writable output directory without existing packet files.");
        expect(fs.existsSync(ledger)).toBe(false);
      }
      expect(warnings).toEqual([`arev: could not remove the reviewed copy folder ${folder}. Check that folder and delete it by hand.`]);
      expect(fs.existsSync(folder)).toBe(true);
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      stderr.mockRestore();
      openFile.mockRestore();
      rm.mockRestore();
      if (previous === undefined) delete process.env.AGENTHUB_HOME;
      else process.env.AGENTHUB_HOME = previous;
    }
  }
});

test("temporary cleanup failure leaves a validated racing copy reusable", () => {
  const f = fixture();
  const packetId = "2".repeat(64), bytes = Buffer.from("Racing copy.\n");
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = f.home;
  let staged: string | undefined;
  const rename = spyOn(fs, "renameSync").mockImplementation((source, destination) => {
    if (typeof source !== "string" || typeof destination !== "string") throw new Error("expected copy paths");
    staged = source;
    fs.cpSync(source, destination, { recursive: true });
    throw Object.assign(new Error("injected competing rename"), { code: "EEXIST" });
  });
  const remove = fs.rmSync;
  const rm = spyOn(fs, "rmSync").mockImplementation((path, options) => {
    if (path === staged) throw Object.assign(new Error("injected temporary cleanup failure"), { code: "EACCES" });
    remove(path, options);
  });
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const copy = writePacketCopy(f.dir, packetId, [{ path: "draft.md", role: "artifact", sha256: hash(bytes), bytes }]);
    copy.discard();
    expect(fs.readFileSync(join(copyRoot(f), packetId, hash(bytes)))).toEqual(bytes);
    expect(stderr.mock.calls.flat().join("\n")).toContain(staged!);
  } finally {
    stderr.mockRestore();
    rm.mockRestore();
    rename.mockRestore();
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
  }
});
