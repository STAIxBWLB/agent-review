import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ledgerPath, recordId, type LedgerEvent, type ReviewRecordV1 } from "../src/ledger.ts";
import { fixture } from "./packet-fixture.ts";

const schema = "agent-review.ledger-export/v1";
const at = "2026-01-01T00:00:00Z";
const head = "a".repeat(40), base = "b".repeat(40), mergeBase = "c".repeat(40), packetId = "d".repeat(64);
const projectId = "github.com/owner/alpha", otherProject = "github.com/owner/beta";
const findingId = "bugs:sample";

function record(pr?: number): Extract<LedgerEvent, { type: "record" }> {
  const value: ReviewRecordV1 = {
    v: 1,
    packet: { id: packetId, subject: { head, base, mergeBase, ...(pr === undefined ? {} : { pr }) } },
    reviewer: { id: "fixture-reviewer", modelFamily: "fixture-family", started: "self", sameFamilyFallback: false },
    findings: [{ id: findingId, term: "bugs", severity: "blocking", disposition: "open", origin: "introduced",
      path: "src/a.ts", text: "Check the validation." }],
    coverage: { reviewed: [], skipped: [] },
    verdict: "changes_requested",
    call: { ok: true },
  };
  return { v: 1, type: "record", at, id: recordId(value), record: value };
}

const resolve: LedgerEvent = { v: 1, type: "resolve", at, head, pr: 7, finding: findingId, as: "fixed",
  rationale: "Checked in a regression test." };

function ledgerFixture() {
  const repo = fixture(), outside = fixture();
  repo.git("remote", "add", "origin", "https://github.com/owner/alpha.git");
  const review = join(repo.home, "review");
  const ledger = (project: string) => join(review, project, "ledger.jsonl");
  const write = (project: string, ...events: LedgerEvent[]) => {
    const path = ledger(project);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map(event => JSON.stringify(event) + "\n").join(""));
  };
  const run = (...args: string[]) => Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../bin/arev.js"), "export", "--to", "jsonl", ...args],
    { cwd: outside.home, env: { ...process.env, AGENTHUB_HOME: repo.home } },
  );
  const read = (...args: string[]) => {
    const result = run(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const rows = result.stdout.toString().trimEnd().split("\n").map(line => JSON.parse(line));
    const trailer = rows.pop();
    expect(trailer).toMatchObject({ type: "trailer", schema, exported: rows.length });
    return { rows, trailer };
  };
  return { repo, outside, review, ledger, write, run, read };
}

function snapshotReviewHome(review: string) {
  return readdirSync(review, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name);
    const value = entry.isSymbolicLink() ? readlinkSync(path) : entry.isFile() ? readFileSync(path).toString("hex") : null;
    return [path, value] as const;
  }).sort(([left], [right]) => left.localeCompare(right));
}

test("JSONL records match their stored event and show while resolve keeps its own schema", () => {
  const f = ledgerFixture(), first = record(7);
  expect(f.ledger(projectId)).toBe(ledgerPath(f.repo.dir, { home: f.repo.home }));
  f.write(projectId, first, resolve, { v: 1, type: "decision", at, pr: 7, as: "continue", rationale: "Reviewed scope" });
  f.write(otherProject, record());
  const { rows, trailer } = f.read("--all");
  expect(rows).toEqual([
    { type: "record", schema, projectId, recordId: first.id, packetId, pr: 7, headSha: head,
      baseSha: base, mergeBaseSha: mergeBase, verdict: first.record.verdict, at,
      reviewer: { id: "fixture-reviewer", modelFamily: "fixture-family", model: null },
      findings: [{ id: findingId, pass: "bugs", severity: "blocking", disposition: "open", origin: "introduced",
        path: "src/a.ts" }] },
    { type: "resolve", schema, projectId, finding: findingId, disposition: "fixed", head, pr: 7, at },
    { ...rows[0], projectId: otherProject, recordId: record().id, pr: null },
  ]);
  expect(trailer).toMatchObject({ passed: 1, skipped: 0, unread: [], incomplete: false });
  const show = f.repo.cli("show", "--head", head, "--pr", "7", "--json");
  expect(show.status, show.stderr).toBe(0);
  expect(JSON.parse(show.stdout)).toMatchObject({ record: first.id, packet: packetId, pr: 7, head, base, verdict: first.record.verdict });
  expect(f.read("--project", otherProject).rows).toEqual([rows[2]]);
});

test("JSONL cursors resume across projects, appends, and a partial final line", () => {
  const f = ledgerFixture();
  const first = record(7);
  f.write(projectId, first,
    { v: 1, type: "packet", at, packet: first.record.packet },
    { v: 1, type: "evidence.attached", at, head, packetId, findingId, referenceSha256: packetId, identifier: "fixture" },
    { v: 1, type: "gate", at, head, ok: true },
    { v: 1, type: "post", at, head, record: first.id, status: "success" });
  f.write(otherProject, record());
  const pending = Buffer.from(JSON.stringify({ ...resolve, rationale: "x".repeat(70_000) + "검증 완료" }) + "\n");
  const cut = pending.indexOf(Buffer.from("검증")) + 1;
  appendFileSync(f.ledger(projectId), pending.subarray(0, cut));
  const initial = f.read("--all");
  expect(initial.rows.map(row => row.type)).toEqual(["record", "record"]);
  expect(initial.trailer).toMatchObject({ passed: 4, skipped: 0, incomplete: false });
  const offsets = JSON.parse(Buffer.from(initial.trailer.nextCursor, "base64url").toString()).offsets;
  expect(offsets[projectId]).toBe(readFileSync(f.ledger(projectId)).length - cut);
  appendFileSync(f.ledger(projectId), pending.subarray(cut));
  appendFileSync(f.ledger(otherProject), JSON.stringify({ ...resolve, pr: undefined }) + "\n");
  const appended = f.read("--all", "--cursor", initial.trailer.nextCursor);
  expect(appended.rows.map(row => [row.projectId, row.type])).toEqual([[projectId, "resolve"], [otherProject, "resolve"]]);
  expect(f.read("--all", "--cursor", appended.trailer.nextCursor).rows).toEqual([]);

  const expected = f.read("--all", "--limit", "100").rows;
  let page = f.read("--all", "--limit", "1");
  const paged = [];
  while (page.rows.length && paged.length <= expected.length) {
    paged.push(...page.rows);
    page = f.read("--all", "--limit", "1", "--cursor", page.trailer.nextCursor);
  }
  expect(page.trailer.exported).toBe(0);
  expect(paged).toEqual(expected);
});

test("JSONL skips malformed lines, screens opt-in prose and leaves the review home unchanged", () => {
  const f = ledgerFixture(), first = record(7);
  const secret = "sk-" + "x".repeat(32);
  first.record.findings.push({ ...first.record.findings[0]!, id: "bugs:second", text: secret });
  f.write(projectId, first);
  appendFileSync(f.ledger(projectId), "{invalid\n");
  appendFileSync(f.ledger(projectId), JSON.stringify({ ...first, record: {} }) + "\n");
  appendFileSync(f.ledger(projectId), JSON.stringify(resolve) + "\n");
  f.write(otherProject, record());
  const before = snapshotReviewHome(f.review);
  const clean = f.read("--all");
  const verbose = f.read("--all", "--with-text");
  expect(clean.trailer).toMatchObject({ exported: 3, passed: 0, skipped: 2, incomplete: true });
  expect(clean.rows[0].findings[0]).not.toHaveProperty("text");
  expect(clean.rows[1]).not.toHaveProperty("rationale");
  expect(verbose.rows[0].findings.map((finding: { text: string }) => finding.text)).toEqual([
    "> Check the validation.", "<withheld>",
  ]);
  expect(verbose.rows[1].rationale).toBe("> Checked in a regression test.");
  expect(JSON.stringify(verbose)).not.toContain(secret);
  expect(f.read("--all", "--cursor", verbose.trailer.nextCursor).trailer).toMatchObject({ exported: 0, skipped: 0 });
  expect(snapshotReviewHome(f.review)).toEqual(before);
  expect(f.repo.cli("show", "--head", head, "--pr", "7").status).toBe(1);
});

test("JSONL refuses invalid selections and cursor offsets without following symlinks", () => {
  const f = ledgerFixture();
  f.write(projectId, record(7));
  f.write(otherProject, record());
  const clean = f.read("--all");
  const outsideLedger = join(f.outside.dir, "ledger.jsonl");
  writeFileSync(outsideLedger, JSON.stringify(record(9)) + "\n");
  symlinkSync(f.outside.dir, join(f.review, "linked-project"));
  mkdirSync(join(f.review, "linked-file"));
  symlinkSync(outsideLedger, f.ledger("linked-file"));
  const secretId = "sk-" + "x".repeat(32);
  symlinkSync(f.outside.dir, join(f.review, secretId));
  const before = snapshotReviewHome(f.review);
  const cursor = Buffer.from(JSON.stringify({ v: 1, offsets: { "linked-file": 17, "linked-project": 42 } }))
    .toString("base64url");
  const partial = f.read("--all", "--cursor", cursor);
  expect(partial.rows).toEqual(clean.rows);
  expect(partial.trailer).toMatchObject({
    unread: ["<withheld>", "linked-file", "linked-project"], incomplete: true, skipped: 0,
  });
  expect(JSON.stringify(partial.trailer)).not.toContain(secretId);
  const offsets = JSON.parse(Buffer.from(partial.trailer.nextCursor, "base64url").toString()).offsets;
  expect(offsets).toMatchObject({ "linked-file": 17, "linked-project": 42 });
  expect(f.run("--project", "linked-file").exitCode).toBe(1);
  expect(f.run("--project", "linked-project").exitCode).toBe(1);
  expect(snapshotReviewHome(f.review)).toEqual(before);
  const unknown = f.run("--project", "../other");
  expect(unknown.exitCode).toBe(1);
  expect(unknown.stderr.toString()).toContain(f.review);
  expect(f.run("--all", "--project", projectId).exitCode).toBe(2);
  expect(f.run().exitCode).toBe(2);
  expect(f.run("--all", "--limit", "0").exitCode).toBe(2);
  for (const offset of [1, readFileSync(f.ledger(otherProject)).length + 1]) {
    const cursor = Buffer.from(JSON.stringify({ v: 1, offsets: { [otherProject]: offset } })).toString("base64url");
    const bad = f.run("--all", "--limit", "1", "--cursor", cursor);
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString()).toBe("");
    expect(bad.stderr.toString()).toContain("run the export again without --cursor");
  }
});

test("#195 Design 4: JSONL refuses a resolve disposition this arev does not know, naming the upgrade", () => {
  const f = ledgerFixture();
  f.write(projectId, record(7));
  appendFileSync(f.ledger(projectId), JSON.stringify({ ...resolve, as: "postponed" }) + "\n");
  const result = f.run("--all");
  expect(result.exitCode).not.toBe(0);
  const stderr = result.stderr.toString();
  expect(stderr).toContain("disposition postponed, which this arev does not know");
  expect(stderr).toContain("upgrade arev");
  const deferred = ledgerFixture();
  deferred.write(projectId, record(7));
  appendFileSync(deferred.ledger(projectId), JSON.stringify({ ...resolve, as: "deferred", issue: "#12" }) + "\n");
  expect(deferred.read("--all").rows.map((row: { type: string; disposition?: string }) => row.disposition ?? row.type))
    .toEqual(["record", "deferred"]);
});

test("export --all lists only undiscovered or unopened project ledgers as unread (#269)", () => {
  const f = ledgerFixture();
  f.write(projectId, record(7));
  // A stray symlink and a nested directory inside a fully read project are not unread projects.
  symlinkSync(f.outside.dir, join(f.review, projectId, "stray-link"));
  mkdirSync(join(f.review, projectId, "notes", "deeper"), { recursive: true });
  symlinkSync(f.outside.dir, join(f.review, projectId, "notes", "deeper", "link"));
  const clean = f.read("--all");
  expect(clean.trailer).toMatchObject({ unread: [], incomplete: false });
  expect(clean.rows).toHaveLength(1);
});

test("export --all reports a ledger that fails before it is opened as unread and keeps reading the rest (#269)", () => {
  const f = ledgerFixture();
  f.write(projectId, record(7));
  // ledger.jsonl is a symlink: discovery finds it, the reader refuses it before opening, so the pre-open branch runs.
  // A symlink fails before open for every user, including root on CI, unlike a chmod-based fixture.
  const target = join(f.outside.dir, "ledger.jsonl");
  writeFileSync(target, JSON.stringify(record(9)) + "\n");
  mkdirSync(join(f.review, otherProject), { recursive: true });
  symlinkSync(target, f.ledger(otherProject));
  // A healthy project that sorts after the failing one is still read and its cursor advances.
  const laterProject = "github.com/owner/gamma";
  f.write(laterProject, record(8));
  const partial = f.read("--all");
  expect(partial.rows.map(row => row.projectId)).toEqual([projectId, laterProject]);
  expect(partial.trailer).toMatchObject({ unread: [otherProject], incomplete: true });
  const offsets = JSON.parse(Buffer.from(partial.trailer.nextCursor, "base64url").toString()).offsets;
  expect(offsets[laterProject]).toBe(readFileSync(f.ledger(laterProject)).length);
  expect(f.run("--project", otherProject).exitCode).toBe(1);
});

test("export --all refuses a review root that is not a real directory instead of naming it a project (#269)", () => {
  const f = ledgerFixture();
  f.write(projectId, record(7));
  const moved = join(f.outside.dir, "review-elsewhere");
  require("node:fs").renameSync(f.review, moved);
  symlinkSync(moved, f.review);
  const result = f.run("--all");
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain("The review directory must be a real directory");
});

test("export --all keeps a nested project the cursor knows as unread, beside its parent's ledger (#269)", () => {
  const f = ledgerFixture();
  const child = `${projectId}/lib`;
  f.write(projectId, record(7));
  f.write(child, record(8));
  const first = f.read("--all");
  expect(first.rows).toHaveLength(2);
  // The child becomes a symlink: discovery reports it as an entry inside a read project, but the cursor knows the id.
  const moved = join(f.outside.dir, "lib-elsewhere");
  require("node:fs").renameSync(join(f.review, child), moved);
  symlinkSync(moved, join(f.review, child));
  const next = f.read("--all", "--cursor", first.trailer.nextCursor);
  expect(next.trailer).toMatchObject({ unread: [child], incomplete: true });
  // Without a cursor that names it, the same link is a stray entry inside a read project.
  expect(f.read("--all").trailer).toMatchObject({ unread: [], incomplete: false });
});

test("export remembers an opened child even when its parent fills the page (#277)", () => {
  const f = ledgerFixture();
  const child = `${projectId}/lib`;
  f.write(projectId, record(7));
  f.write(child, record(8));
  const first = f.read("--all", "--limit", "1");
  expect(first.rows.map(row => row.projectId)).toEqual([projectId]);
  const moved = join(f.outside.dir, "lib");
  renameSync(join(f.review, child), moved);
  symlinkSync(moved, join(f.review, child));
  const next = f.read("--all", "--limit", "1", "--cursor", first.trailer.nextCursor);
  expect(next.trailer).toMatchObject({ exported: 0, unread: [child], incomplete: true });
  expect(JSON.parse(Buffer.from(first.trailer.nextCursor, "base64url").toString()).offsets[child]).toBe(0);
  expect(next.trailer.nextCursor).toBe(first.trailer.nextCursor);
});

test("export names the projects behind an unreadable ancestor and preserves their offsets (#277)", () => {
  const f = ledgerFixture();
  f.write(projectId, record(7));
  f.write(otherProject, record(8));
  const first = f.read("--all");
  const owner = join(f.review, "github.com/owner"), moved = join(f.outside.dir, "owner");
  renameSync(owner, moved);
  symlinkSync(moved, owner);
  // A common prefix ending inside a path component does not make the link an ancestor.
  symlinkSync(moved, join(f.review, "github.com/own"));
  const next = f.read("--all", "--cursor", first.trailer.nextCursor);
  expect(next.trailer).toMatchObject({ exported: 0, incomplete: true, unread: ["github.com/own", projectId, otherProject] });
  expect(next.trailer.nextCursor).toBe(first.trailer.nextCursor);
});

test("export --all keeps cursor-known projects below an intermediate link, or behind a directory ledger, as unread (#269)", () => {
  const f = ledgerFixture();
  const lib = `${projectId}/modules/lib`, other = `${projectId}/other`;
  f.write(projectId, record(7));
  f.write(lib, record(8));
  f.write(other, record(9));
  const first = f.read("--all");
  expect(first.rows).toHaveLength(3);
  // The intermediate directory becomes a link: discovery stops at modules, but the cursor knows modules/lib below it.
  const moved = join(f.outside.dir, "modules-elsewhere");
  require("node:fs").renameSync(join(f.review, projectId, "modules"), moved);
  symlinkSync(moved, join(f.review, projectId, "modules"));
  // A directory takes another known project's ledger path; traversal continues below it.
  require("node:fs").rmSync(f.ledger(other));
  mkdirSync(f.ledger(other));
  f.write(`${other}/ledger.jsonl/nested`, record(10));
  const next = f.read("--all", "--cursor", first.trailer.nextCursor);
  expect(next.trailer.unread).toEqual([lib, other].sort());
  expect(next.trailer.incomplete).toBe(true);
  expect(next.rows.map(row => row.projectId)).toEqual([`${other}/ledger.jsonl/nested`]);
  const offsets = JSON.parse(Buffer.from(next.trailer.nextCursor, "base64url").toString()).offsets;
  const before = JSON.parse(Buffer.from(first.trailer.nextCursor, "base64url").toString()).offsets;
  expect(offsets[lib]).toBe(before[lib]);
  expect(offsets[other]).toBe(before[other]);
});
