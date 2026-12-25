import { roundSignal } from "../src/review-rounds.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mcpHandlers } from "../src/mcp.ts";
import { modelFamily, reviewerFamilyKnown } from "../src/family.ts";
import { gateInspection, gateReport, type GateInspection } from "../src/gate.ts";
import { appendEvent, ledgerPath, recordId, Refusal, secretShaped, type LedgerEvent, type PacketBlock, type ReviewRecordV1 } from "../src/ledger.ts";
import { applyConductorAction, conductorSnapshot, parseReviewRecord, resolveCommand, resolveFinding } from "../src/record.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

/** `GH_TIMEOUT_MS` in `src/gate.ts`: the bound a case that asserts a call returns inside it compares against. */
const GH_BOUND_MS = 15_000;
/** `GH_READ_MAX_BUFFER` in `src/gate.ts`: the reply bound the pulls read takes, which a real list stays under. */
const GH_READ_BOUND = 16 * 1024 * 1024;

function gitOut(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV });
  if (result.status !== 0) throw new Error(`${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

interface Fixture { repo: string; home: string; older: string; base: string; head: string }

/**
 * A repository with three commits, so a record for one head can be checked against another. `REVIEW.md` is committed
 * in the oldest commit, so it is at every merge base this fixture can name; `null` leaves it out, which is the case a
 * record made with `--light` exists for. The ledger's home is a sibling of the worktree, never inside it.
 */
function fixture(review: string | null = "# Review\n- Every change is reviewed against its packet.\n"): Fixture {
  const root = temp("arev-gate-");
  const repo = join(root, "repo"), home = join(root, "agenthub");
  mkdirSync(repo);
  gitOut(repo, ["init", "-q", "-b", "main"]);
  gitOut(repo, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, body] of Object.entries(files)) {
      const target = join(repo, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    gitOut(repo, ["add", "."]);
    gitOut(repo, ["commit", "-qm", message]);
    return gitOut(repo, ["rev-parse", "HEAD"]);
  };
  const older = commit({ ...(review === null ? {} : { "REVIEW.md": review }), "src/a.ts": "export const a = 1;\n" }, "older");
  const base = commit({ "src/a.ts": "export const a = 2;\n" }, "base");
  const head = commit({ "src/a.ts": "export const a = 3;\n" }, "head");
  // The gate reads its merge base the way `arev rules` does, from the origin default branch, so the fixture gives the
  // remote one: `base` is upstream, which makes a packet built from `base` be at the current merge base.
  gitOut(repo, ["update-ref", "refs/remotes/origin/main", base]);
  gitOut(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  return { repo, home, older, base, head };
}

/** Move the origin default branch, so a test can check a record against a base that has since moved. */
function upstream(repo: string, sha: string): void {
  gitOut(repo, ["update-ref", "refs/remotes/origin/main", sha]);
}

test("PR packet, record and offline gates use the recorded non-default target", () => {
  const { repo, home, older, base, head } = fixture();
  const target = "release/stable";
  const ref = `refs/remotes/origin/${target}`;
  upstream(repo, older);
  gitOut(repo, ["update-ref", ref, base]);
  const bin = temp("arev-base-gh-");
  const source = join(bin, "gh");
  const env = { AGENTHUB_HOME: home, PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` };
  const fake = (baseRefName: string) => {
    const metadata = JSON.stringify({ baseRefOid: base, headRefOid: head, baseRefName });
    writeFileSync(source, `#!/bin/sh\nprintf '%s\\n' '${metadata}'\n`, { mode: 0o755 });
  };
  fake("--help");
  const invalid = run(repo, env, "packet", "--pr", "7", "--json");
  expect(invalid.code).toBe(1);
  expect(invalid.stderr).toContain("invalid baseRefName");
  expect(invalid.stderr).not.toContain("invalid baseRefName --help");
  const canary = "ghp_" + "a".repeat(36);
  fake(canary);
  const secret = run(repo, env, "packet", "--pr", "7", "--json");
  expect(secret.code).toBe(1);
  expect(secret.stderr).toContain("invalid baseRefName");
  expect(secret.stdout + secret.stderr).not.toContain("ghp_");
  expect(secret.stdout + secret.stderr).not.toContain("a".repeat(36));
  fake(target);
  const built = run(repo, env, "packet", "--pr", "7", "--json");
  expect(built.code, built.stderr).toBe(0);
  const { packet } = JSON.parse(built.stdout);
  expect(packet.subject).toMatchObject({ head, baseRef: target, mergeBase: base });
  const report = join(bin, "report.json");
  writeFileSync(report, JSON.stringify({ ...reportFor(packet.subject), packet }));
  const recorded = run(repo, env, "record", report);
  expect(recorded.code, recorded.stderr).toBe(0);
  const unexpected = join(bin, "unexpected-gh");
  writeFileSync(source, `#!/bin/sh\n: > ${JSON.stringify(unexpected)}\nexit 1\n`);
  const check = (...args: string[]) => run(repo, env, "gate", ...args, "--json");
  const context = { cwd: repo, env, sessionId: "offline-gate-fixture" };
  const mcpGate = mcpHandlers().arev_gate;
  for (const flags of [[], ["--pr", "7"]]) {
    const result = check(...flags);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, mergeBase: base });
  }
  expect(mcpGate({ pr: 7 }, context)).toMatchObject({ ok: true, mergeBase: base });
  gitOut(repo, ["update-ref", ref, older]);
  const stale = check("--pr", "7");
  expect(stale.code).toBe(1);
  const expected = { ok: false, mergeBase: older, open: [expect.stringContaining("current merge base")] };
  expect(JSON.parse(stale.stdout)).toMatchObject(expected);
  expect(mcpGate({ pr: 7 }, context)).toMatchObject(expected);
  gitOut(repo, ["update-ref", "-d", ref]);
  const missing = check("--pr", "7");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain(`git fetch origin ${target}`);
  expect(existsSync(unexpected)).toBe(false);
});

const PACKET = "d".repeat(64);
type Subject = PacketBlock["subject"];

const packetFor = (subject: Subject): PacketBlock => ({
  id: PACKET,
  profile: "code",
  subject,
  units: [{ path: "src/a.ts", status: "M", insertions: 1, deletions: 0 }],
  rules: [{ name: "REVIEW.md", sha256: "e".repeat(64), appliesTo: ["src/a.ts"] }],
});

const reportFor = (subject: Subject, changes: Record<string, unknown> = {}) => ({
  v: 1,
  packet: { id: PACKET, subject },
  reviewer: { id: "claude", modelFamily: "anthropic", started: "self", implementer: "codex", sameFamilyFallback: false },
  coverage: { reviewed: ["src/a.ts"], skipped: [] },
  findings: [],
  verdict: "approved",
  call: { ok: true },
  ...changes,
});

/** The record a reviewer files for a packet, through the real validator, so a test can only seed what it accepts. */
const recordFor = (subject: Subject, changes: Record<string, unknown> = {}, options: { light?: boolean } = {}): ReviewRecordV1 =>
  parseReviewRecord(reportFor(subject, changes), { packet: packetFor(subject), ...(options.light ? { light: true } : {}) });

// Issue #207: a Pi run attestation stores the host's family, as every run attestation did at 0.22.0.
test("a run attestation for host pi stores family pi whatever model it names", () => {
  const subject: Subject = { kind: "range", base: "a".repeat(40), head: "b".repeat(40), mergeBase: "a".repeat(40) };
  const packet = packetFor(subject);
  const run = (model: string) => parseReviewRecord(reportFor(subject), { packet, run: {
    packetId: packet.id, host: "pi", model, implementer: "claude", sameFamilyFallback: false } }).reviewer;
  expect(run("qwen-coder")).toMatchObject({ id: "pi", model: "qwen-coder", modelFamily: "pi" });
  expect(run("unknown")).toMatchObject({ id: "pi", model: "unknown", modelFamily: "pi" });
  // Issue #210: only the additive observedFamily, which arev run sets from Pi's stream, changes the stored family.
  expect(parseReviewRecord(reportFor(subject), { packet, run: { packetId: packet.id, host: "pi", model: "qwen-coder",
    implementer: "claude", sameFamilyFallback: false, observedFamily: "qwen" } }).reviewer)
    .toMatchObject({ id: "pi", model: "qwen-coder", modelFamily: "alibaba" });
});

const blocking = (changes: Record<string, unknown> = {}) => ({
  id: "bugs:open-one", term: "bugs", severity: "blocking", disposition: "open", origin: "introduced",
  text: "the review did not read src/a.ts", ...changes,
});

/** Append the packet, the record and any later events a case needs, and return the record's id. */
function seed(options: { repo: string; home: string; subject: Subject; record: ReviewRecordV1; extra?: LedgerEvent[] }): string {
  const { repo, home, subject, record, extra = [] } = options;
  const id = recordId(record);
  appendEvent(repo, { v: 1, type: "packet", at: "2026-01-01T00:00:00.000Z", packet: packetFor(subject) }, { home });
  appendEvent(repo, { v: 1, type: "record", at: "2026-01-01T00:00:01.000Z", id, record }, { home });
  for (const event of extra) appendEvent(repo, event, { home });
  return id;
}

/**
 * A `gh` that records its arguments instead of making a network call: the status write's to `argsPath`, the pull-request
 * read's to `argsPath.read`. `FAKE_GH_PULLS` is the JSON the read returns - a page array when the case exercises
 * pagination - `FAKE_GH_READ_ERROR` makes the read fail, `FAKE_GH_ERROR` makes the write fail, and `FAKE_GH_HANG_READ` /
 * `FAKE_GH_HANG_WRITE` make that call wait for the deadline. The stubborn read and the hanging write ignore
 * SIGTERM. The two flood cases exceed their respective output limits.
 */
function fakeGh(argsPath: string): string {
  const bin = temp("arev-bin-");
  const path = join(bin, "gh");
  writeFileSync(path, [
    "#!/bin/sh",
    'case "$*" in',
    "  *repos/*/pulls*)",
    `    for arg in "$@"; do printf '%s\\n' "$arg" >> ${JSON.stringify(argsPath)}.read; done`,
    '    if [ -n "$FAKE_GH_HANG_READ" ]; then sleep 25; fi',
    "    if [ -n \"$FAKE_GH_STUBBORN_READ\" ]; then trap '' TERM; exec sleep 600; fi",
    `    if [ -n "$FAKE_GH_FLOOD_READ" ]; then head -c ${GH_READ_BOUND + 1} /dev/zero | tr '\\0' x; exit 0; fi`,
    '    if [ -n "$FAKE_GH_READ_ERROR" ]; then printf "%s\\n" "$FAKE_GH_READ_ERROR" >&2; exit 1; fi',
    '    printf \'%s\' "${FAKE_GH_PULLS:-[]}"',
    "    exit 0 ;;",
    "esac",
    `: > ${JSON.stringify(argsPath)}`,
    `for arg in "$@"; do printf '%s\\n' "$arg" >> ${JSON.stringify(argsPath)}; done`,
    "if [ -n \"$FAKE_GH_HANG_WRITE\" ]; then trap '' TERM; exec sleep 600; fi",
    'if [ -n "$FAKE_GH_FLOOD_WRITE" ]; then head -c 40000 /dev/zero | tr \'\\0\' x; exit 0; fi',
    'if [ -n "$FAKE_GH_ERROR" ]; then printf "%s\\n" "$FAKE_GH_ERROR" >&2; exit 1; fi',
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(path, 0o755);
  return bin;
}

function run(cwd: string, env: Record<string, string>, ...args: string[]) {
  const result = spawnSync(process.execPath, [resolve(import.meta.dir, "../bin/arev.js"), ...args],
    { cwd, encoding: "utf8", env: { ...GIT_ENV, ...env } });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const events = (repo: string, home: string): LedgerEvent[] => {
  const path = ledgerPath(repo, { home });
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as LedgerEvent);
};

/**
 * The gate and post events, in file order. An evaluation the post preflight refuses is still an answer the ledger holds,
 * so it leaves one `gate` event and no `post` event; only a refusal by the decision itself leaves neither.
 */
const gating = (repo: string, home: string): LedgerEvent[] =>
  events(repo, home).filter(event => event.type === "gate" || event.type === "post");

test("the gate passes a head whose review is complete", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  const id = seed({ repo, home, subject, record: recordFor(subject) });

  const result = gateReport(repo, { head, home });
  expect(result).toEqual({ head, base, mergeBase: base, record: id, verdict: "approved", coverage: { reviewed: 1, skipped: 0, accepted: 0 }, ok: true, open: [] });
  // Same inputs, same answer: the gate reads the ledger and git only (AC4).
  expect(gateReport(repo, { head, home })).toEqual(result);
  // The head defaults to the repository's own HEAD.
  expect(gateReport(repo, { home })).toEqual(result);
  expect(() => gateReport(repo, { head: "abc1234", home })).toThrow("--head must be a full commit SHA");
  // A `--head` that is not hexadecimal is named by its length, never echoed: the argument is the caller's text.
  const refusal = (value: string) => {
    try {
      gateReport(repo, { head: value, home });
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };
  expect(refusal(`ghp_${"a".repeat(36)}`)).toBe("--head must be a full commit SHA (got 40 characters that are not a hexadecimal commit SHA)");
});

test("skipped units block independently and show their stored coverage ids", () => {
  const { repo, home, base, head } = fixture();
  const subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const packet = {
    ...packetFor(subject),
    // #197: one reviewed unit keeps this a partial-coverage case rather than an incomplete record.
    units: [{ path: "src/a.ts" }, { path: "--- from fixture" }, { path: "src/c.ts" }],
    excluded: [{ path: "--- from generated", reason: "generated" }],
  };
  const raw = reportFor(subject, { coverage: { reviewed: ["src/c.ts"], skipped: [
    { path: "src/a.ts", reason: "not inspected" },
    { path: "--- from fixture", reason: "not inspected" },
    { path: "--- from generated", reason: "excluded by packet" },
  ] } });
  const record = parseReviewRecord(raw, { packet });
  const recordEvent = { v: 1, type: "record", at: "2026-01-01T00:00:01.000Z", id: recordId(record), record } as const;
  appendEvent(repo, recordEvent, { home });
  const env = { AGENTHUB_HOME: home };
  const flags = ["--pr", "7", "--head", head];
  const text = run(repo, env, "gate", ...flags);
  expect(text.code).toBe(1);
  for (const id of ["coverage:src/a.ts", "coverage:> --- from fixture"]) {
    expect(text.stdout).toContain(`arev resolve '${id}' --pr 7 --head ${head} --as accepted --rationale '<reason>'`);
  }
  expect(text.stdout).not.toContain("coverage:> --- from generated");
  const before = run(repo, env, "gate", ...flags, "--json");
  expect(before.code).toBe(1);
  expect(JSON.parse(before.stdout)).toEqual(gateReport(repo, { head, pr: 7, home }));
  expect(JSON.parse(before.stdout)).toMatchObject({
    coverage: { reviewed: 1, skipped: 2, accepted: 0 },
    open: ["coverage:src/a.ts", "coverage:> --- from fixture"].map(id =>
      `${id} was skipped; review it in a new record, or have a person accept the skip with arev resolve --as accepted --rationale`),
  });

  const shown = run(repo, env, "show", ...flags, "--json");
  expect(shown.code).toBe(0);
  expect(JSON.parse(shown.stdout).openBlocking).toEqual(["coverage:src/a.ts", "coverage:> --- from fixture"]);

  // A disposition on the same path from a different head or PR does not waive this gate.
  for (const other of [{ head: base, pr: 7 }, { head, pr: 8 }]) {
    appendEvent(repo, { v: 1, type: "resolve", at: recordEvent.at, finding: "coverage:src/a.ts",
      as: "accepted", rationale: "different review", ...other }, { home });
  }
  expect(gateReport(repo, { head, pr: 7, home }).coverage?.accepted).toBe(0);

  const file = ledgerPath(repo, { home });
  const bytes = readFileSync(file);
  const mcpResolve = mcpHandlers().arev_resolve;
  const context = { cwd: repo, env, sessionId: "coverage-gate-fixture" };
  expect(() => mcpResolve({ finding: "coverage:> --- from fixture", as: "accepted", pr: 7, head }, context))
    .toThrow("refused over MCP");
  expect(readFileSync(file)).toEqual(bytes);
  for (const as of ["accepted", "fixed", "false_positive"]) {
    const refusal = run(repo, env, "resolve", "coverage:src/a.ts", ...flags, "--as", as, "--rationale", "fixture", "--evidence", "src/a.ts:1");
    expect(refusal.code).toBe(1);
    expect(refusal.stderr).toContain(as === "accepted" ? "interactive terminal" : "can only be accepted");
    expect(readFileSync(file)).toEqual(bytes);
  }

  const saved = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY, home: process.env.AGENTHUB_HOME };
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.env.AGENTHUB_HOME = home;
    expect(resolveCommand(repo, ["coverage:unknown.ts", ...flags, "--as", "accepted", "--rationale", "fixture"])).toBe(1);
    expect(error.mock.calls.flat().join(" ")).toContain("No record in the selected review thread lists that skipped path");
    expect(readFileSync(file)).toEqual(bytes);
    for (const id of ["coverage:src/a.ts", "coverage:> --- from fixture"]) {
      expect(resolveCommand(repo, [id, ...flags, "--as", "accepted", "--rationale", "owner accepted this skip"])).toBe(0);
    }
  } finally {
    process.stdin.isTTY = saved.stdin;
    process.stdout.isTTY = saved.stdout;
    if (saved.home === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = saved.home;
    log.mockRestore();
    error.mockRestore();
  }

  const rerecorded = { ...record, reviewer: { ...record.reviewer, id: "qwen" } };
  appendEvent(repo, { ...recordEvent, id: recordId(rerecorded), record: rerecorded }, { home });
  const after = run(repo, env, "gate", ...flags, "--json");
  expect(after.code, after.stderr).toBe(0);
  expect(JSON.parse(after.stdout)).toMatchObject({ open: [], coverage: { reviewed: 1, skipped: 2, accepted: 2 } });
});

test("the gate quotes the skipped path in a no-PR coverage command", () => {
  const { repo, home, base, head } = fixture();
  const subject = { kind: "range", base, head, mergeBase: base };
  const path = "src/it's $draft.ts";
  const packet = { ...packetFor(subject), units: [{ path: "src/a.ts" }, { path }] };
  const report = reportFor(subject, { coverage: { reviewed: ["src/a.ts"], skipped: [{ path, reason: "not inspected" }] } });
  const record = parseReviewRecord(report, { packet });
  appendEvent(repo, { v: 1, type: "record", at: "2026-01-01T00:00:01.000Z", id: recordId(record), record }, { home });
  const result = run(repo, { AGENTHUB_HOME: home }, "gate", "--head", head);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain(`arev resolve 'coverage:src/it'\\''s $draft.ts' --pr none --head ${head} --as accepted --rationale '<reason>'`);
});

test("a packet with no review units retains its gate result", () => {
  const { repo, home, base, head } = fixture();
  const subject = { kind: "range", base, head, mergeBase: base };
  const packet = { ...packetFor(subject), units: [], excluded: [{ path: "generated", reason: "generated" }] };
  const record = parseReviewRecord(reportFor(subject, { coverage: { reviewed: [], skipped: [] } }), { packet });
  appendEvent(repo, { v: 1, type: "record", at: "2026-01-01T00:00:01.000Z", id: recordId(record), record }, { home });
  expect(gateReport(repo, { head, home })).toMatchObject({
    ok: true, open: [], coverage: { reviewed: 0, skipped: 0, accepted: 0 },
  });
});

test("a head with no record fails, and a record for an older head never passes", () => {
  const { repo, older, base, head, home } = fixture();
  const empty = gateReport(repo, { head, home });
  expect(empty).toMatchObject({ head, ok: false, open: [`no record for head ${head}; run arev record with the report for this head`] });
  expect(empty.base).toBeUndefined();
  expect(empty.record).toBeUndefined();

  // A record for the middle commit passes there and nowhere later: the gate never reads the newest record. The remote's
  // upstream is still `older`, so the record's own merge base is the current one for that head.
  upstream(repo, older);
  const subject: Subject = { kind: "range", base: older, head: base, mergeBase: older };
  const id = seed({ repo, home, subject, record: recordFor(subject) });

  expect(gateReport(repo, { head, home })).toMatchObject({ head, ok: false, open: [`no record for head ${head}; run arev record with the report for this head`] });
  expect(gateReport(repo, { head: base, home })).toEqual({ head: base, base: older, mergeBase: older, record: id, verdict: "approved", coverage: { reviewed: 1, skipped: 0, accepted: 0 }, ok: true, open: [] });
});

test("an unrecorded file-set head names the missing record, exits 1 and writes nothing (#74)", () => {
  const { repo, home } = fixture();
  const fileSetHead = "a".repeat(64);
  const before = existsSync(ledgerPath(repo, { home })) ? readFileSync(ledgerPath(repo, { home }), "utf8") : undefined;
  const result = run(repo, { AGENTHUB_HOME: home }, "gate", "--head", fileSetHead);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`no review is recorded for file-set head ${fileSetHead}`);
  expect(result.stderr).toContain("arev packet --files ...");
  expect(result.stderr).toContain("arev record <report.json>");
  expect(result.stderr).not.toContain("No merge base found");
  expect(result.stdout).toBe("");
  const after = existsSync(ledgerPath(repo, { home })) ? readFileSync(ledgerPath(repo, { home }), "utf8") : undefined;
  expect(after).toBe(before);
  expect(gating(repo, home)).toEqual([]);
});

test("a 64-hex commit head in a SHA-256 repository keeps the commit path (#74)", () => {
  const root = temp("arev-gate-sha256-");
  const repo = join(root, "repo"), home = join(root, "agenthub");
  mkdirSync(repo);
  gitOut(repo, ["init", "-q", "--object-format=sha256", "-b", "main"]);
  gitOut(repo, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  gitOut(repo, ["add", "a.txt"]);
  gitOut(repo, ["-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "-m", "head"]);
  const head = gitOut(repo, ["rev-parse", "HEAD"]).trim();
  gitOut(repo, ["update-ref", "refs/remotes/origin/main", head]);
  expect(head).toHaveLength(64);
  expect(gateReport(repo, { head, home })).toMatchObject({ head, ok: false,
    open: [`no record for head ${head}; run arev record with the report for this head`] });
});

test("an unresolved 64-hex head in a SHA-256 repository names both causes, exits 1 and writes nothing (#74 AC3)", () => {
  const root = temp("arev-gate-sha256-unresolved-");
  const repo = join(root, "repo"), home = join(root, "agenthub");
  mkdirSync(repo);
  gitOut(repo, ["init", "-q", "--object-format=sha256", "-b", "main"]);
  gitOut(repo, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  gitOut(repo, ["add", "a.txt"]);
  gitOut(repo, ["-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "-m", "head"]);
  gitOut(repo, ["update-ref", "refs/remotes/origin/main", gitOut(repo, ["rev-parse", "HEAD"]).trim()]);
  const missing = "b".repeat(64);
  const before = existsSync(ledgerPath(repo, { home })) ? readFileSync(ledgerPath(repo, { home }), "utf8") : undefined;
  const result = run(repo, { AGENTHUB_HOME: home }, "gate", "--head", missing);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`head ${missing} may be a file-set head with no recorded review, or a commit that has not been fetched`);
  expect(result.stderr).toContain("arev packet --files ...");
  expect(result.stderr).toContain("arev record <report.json>");
  expect(result.stderr).toContain("fetch the missing history and retry");
  expect(result.stdout).toBe("");
  const after = existsSync(ledgerPath(repo, { home })) ? readFileSync(ledgerPath(repo, { home }), "utf8") : undefined;
  expect(after).toBe(before);
  expect(gating(repo, home)).toEqual([]);
});

test("an open blocking finding fails the gate by name until a disposition settles it", () => {
  const { repo, base, head } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  const gated = (...extra: LedgerEvent[]) => {
    const home = temp("arev-hub-");
    seed({ repo, home, subject, record: recordFor(subject, { findings: [blocking()], verdict: "changes_requested" }), extra });
    return gateReport(repo, { head, home });
  };
  const resolve = (as: "fixed" | "false_positive" | "accepted", more: Partial<Extract<LedgerEvent, { type: "resolve" }>> = {}): LedgerEvent =>
    ({ v: 1, type: "resolve", at: "2026-01-02T00:00:00.000Z", head, finding: "bugs:open-one", as, ...more });

  const open = gated();
  expect(open.ok).toBe(false);
  expect(open.open).toEqual(["blocking findings are open: bugs:open-one"]);

  expect(gated(resolve("fixed", { evidence: ["src/a.ts:3"] })).open).toEqual([]);
  expect(gated(resolve("fixed", { evidence: ["src/a.ts:3"] })).ok).toBe(true);
  expect(gated(resolve("false_positive", { evidence: ["bun test test/findings.test.ts"] })).ok).toBe(true);
  expect(gated(resolve("accepted", { rationale: "the person accepted the risk" })).ok).toBe(true);
  // Round 10's scope: with no PR named, a resolve counts at its own exact head, so one written at an unrelated head
  // settles nothing here: a resolve is not a statement about reviews it never named.
  const elsewhere = gated({ ...resolve("fixed"), head: "f".repeat(40) } as LedgerEvent);
  expect(elsewhere.open).toEqual(["blocking findings are open: bugs:open-one"]);
  // Inside one PR thread the resolve counts wherever the branch moved, which is what `resolve` writes on the event.
  const threaded: Subject = { ...subject, pr: 7 };
  const gatedThread = (...extra: LedgerEvent[]) => {
    const home = temp("arev-hub-");
    seed({ repo, home, subject: threaded, record: recordFor(threaded, { findings: [blocking()], verdict: "changes_requested" }), extra });
    return gateReport(repo, { head, home });
  };
  expect(gatedThread().open).toEqual(["blocking findings are open: bugs:open-one"]);
  expect(gatedThread({ ...resolve("fixed"), head: "f".repeat(40), pr: 7 } as LedgerEvent).open).toEqual([]);
});

test("AC4: a historical fixed resolve without evidence or by still reads, shows and passes the gate", () => {
  const { repo, home, base, head } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  const resolve = { v: 1, type: "resolve", at: "2026-01-02T00:00:00.000Z", head, finding: "bugs:open-one", as: "fixed" } as const;
  seed({ repo, home, subject, record: recordFor(subject, { findings: [blocking()], verdict: "changes_requested" }), extra: [resolve] });
  expect(events(repo, home).at(-1)).toEqual(resolve);
  const env = { AGENTHUB_HOME: home };
  const show = run(repo, env, "show", "--json");
  expect(show.code, show.stderr).toBe(0);
  const view = JSON.parse(show.stdout);
  expect(view.openBlocking).toEqual([]);
  expect(view).not.toHaveProperty("resolutions");
  expect(run(repo, env, "show").stdout).not.toContain(" by ");
  expect(gateReport(repo, { home, head })).toMatchObject({ ok: true, open: [] });
});

test("a self-review needs both the fallback and [gate] same_family = allow; a declared fallback needs allow", () => {
  const denying = fixture();
  const allowing = fixture('# Review\n[gate]\nsame_family = "allow"\n');
  const at = (repo: string, base: string, head: string) => ({ kind: "range" as const, base, head, mergeBase: base });
  const gated = (repo: string, base: string, head: string, reviewer: Record<string, unknown>) => {
    const home = temp("arev-hub-"), subject: Subject = at(repo, base, head);
    seed({ repo, home, subject, record: recordFor(subject, { reviewer }) });
    return gateReport(repo, { head, home });
  };
  const selfReview = { id: "codex", modelFamily: "openai", started: "self", implementer: "codex", sameFamilyFallback: true };
  const fallback = { id: "claude", modelFamily: "anthropic", started: "self", implementer: "codex", sameFamilyFallback: true };

  const bare = gated(denying.repo, denying.base, denying.head, { id: "codex", modelFamily: "openai", started: "self", implementer: "codex", sameFamilyFallback: false });
  expect(bare.ok).toBe(false);
  expect(bare.open).toEqual(['the reviewer codex is the implementer; a self-review passes only with sameFamilyFallback and [gate] same_family = "allow"']);

  const denied = gated(denying.repo, denying.base, denying.head, selfReview);
  expect(denied.ok).toBe(false);
  // A self-review's one message names the whole requirement, fallback included.
  expect(denied.open).toEqual(['the reviewer codex is the implementer; a self-review passes only with sameFamilyFallback and [gate] same_family = "allow"']);

  expect(gated(allowing.repo, allowing.base, allowing.head, selfReview).ok).toBe(true);

  const declared = gated(denying.repo, denying.base, denying.head, fallback);
  expect(declared.open).toEqual(['the reviewer claude declares a same-family fallback and REVIEW.md does not set [gate] same_family = "allow"']);
  expect(gated(allowing.repo, allowing.base, allowing.head, fallback).ok).toBe(true);
});

test("issue #190: a suffixed peer id of the implementer's family is a same-family review; unknown and cross families pass", () => {
  const denying = fixture();
  const allowing = fixture('# Review\n[gate]\nsame_family = "allow"\n');
  const gated = (f: { repo: string; base: string; head: string }, reviewer: Record<string, unknown>) => {
    const home = temp("arev-hub-"), subject: Subject = { kind: "range", base: f.base, head: f.head, mergeBase: f.base };
    seed({ repo: f.repo, home, subject, record: recordFor(subject, { reviewer }) });
    return gateReport(f.repo, { head: f.head, home });
  };
  // AC2
  const runner = { id: "claude-arev-runner", modelFamily: "anthropic", started: "self", implementer: "claude", sameFamilyFallback: false };
  const refused = gated(denying, runner);
  expect(refused.ok).toBe(false);
  expect(refused.open).toEqual(["the reviewer claude-arev-runner is the implementer's family (anthropic); a same-family review passes only with sameFamilyFallback and [gate] same_family = \"allow\""]);
  expect(gated(allowing, { ...runner, sameFamilyFallback: true }).ok).toBe(true);
  expect(gated(denying, { ...runner, sameFamilyFallback: true }).ok).toBe(false);
  // AC3: jcode's family is unknown.
  expect(gated(denying, { id: "codex", modelFamily: "openai", started: "self", implementer: "jcode", sameFamilyFallback: false }).ok).toBe(true);
  // AC4: legacy cross reviews in either direction, with free-text families as old ledgers hold them.
  expect(gated(denying, { id: "codex", modelFamily: "gpt", started: "self", implementer: "claude", sameFamilyFallback: false }).ok).toBe(true);
  expect(gated(denying, { id: "claude", modelFamily: "claude", started: "self", implementer: "codex", sameFamilyFallback: false }).ok).toBe(true);
});

test("issue #209: an unknown reviewer family fails the gate unless [gate] same_family = allow", () => {
  const denying = fixture();
  const allowing = fixture('# Review\n[gate]\nsame_family = "allow"\n');
  const gated = (f: { repo: string; base: string; head: string }, reviewer: Record<string, unknown>) => {
    const home = temp("arev-hub-"), subject: Subject = { kind: "range", base: f.base, head: f.head, mergeBase: f.base };
    seed({ repo: f.repo, home, subject, record: recordFor(subject, { reviewer }) });
    return gateReport(f.repo, { head: f.head, home });
  };
  // AC1: a Pi run on a local model, as an old record replays it too.
  const pi = { id: "pi", modelFamily: "local-model", started: "self", implementer: "codex", sameFamilyFallback: false };
  const refused = gated(denying, pi);
  expect(refused.ok).toBe(false);
  expect(refused.open).toEqual(["the reviewer pi's model family (local-model) is unknown, so independence cannot be checked; it passes only with [gate] same_family = \"allow\""]);
  expect(gated(allowing, pi).ok).toBe(true);
  // AC2: a known family different from the implementer's still passes, a Pi record with an observed family included.
  expect(gated(denying, { ...pi, modelFamily: "anthropic" }).ok).toBe(true);
  // Same-id and same-family keep their messages.
  expect(gated(denying, { ...pi, id: "codex", modelFamily: "local-model" }).open)
    .toEqual(['the reviewer codex is the implementer; a self-review passes only with sameFamilyFallback and [gate] same_family = "allow"']);
  expect(gated(denying, { ...pi, modelFamily: "openai" }).open)
    .toEqual(['the reviewer pi is the implementer\'s family (openai); a same-family review passes only with sameFamilyFallback and [gate] same_family = "allow"']);
  // A versioned id naming another family does not hide a recorded family that matches the implementer's.
  expect(gated(denying, { ...pi, id: "qwen3-coder", modelFamily: "openai" }).open)
    .toEqual(['the reviewer qwen3-coder is the implementer\'s family (openai); a same-family review passes only with sameFamilyFallback and [gate] same_family = "allow"']);
});

test("issue #209: a version number on a model name still maps its family", () => {
  expect(modelFamily("qwen3-coder")).toBe("alibaba");
  expect(modelFamily("qwen3")).toBe("alibaba");
  expect(modelFamily("gpt5")).toBe("openai");
  expect(modelFamily("gpt-5.1")).toBe("openai");
  expect(modelFamily("kimi-k2")).toBe("moonshot");
  expect(modelFamily("glm-5")).toBeUndefined();
  expect(modelFamily("3")).toBeUndefined();
  expect(reviewerFamilyKnown({ id: "pi", modelFamily: "qwen3-coder" })).toBe(true);
  expect(reviewerFamilyKnown({ id: "pi", modelFamily: "local-model" })).toBe(false);
});

test("a failed reviewer call fails the gate", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  seed({ repo, home, subject, record: recordFor(subject, {
    findings: [blocking({ disposition: "fixed", evidence: ["src/a.ts:3"] })],
    call: { ok: false, error: "the reviewer call timed out" },
  }) });
  const result = gateReport(repo, { head, home });
  expect(result.ok).toBe(false);
  expect(result.open).toEqual(["the reviewer call failed: the reviewer call timed out"]);
});

test("a head two PRs share refuses without --pr, and each PR gates on its own record", () => {
  const { repo, base, head, home } = fixture();
  const seven: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const eight: Subject = { kind: "range", base, head, mergeBase: base, pr: 8 };
  const sevenId = seed({ repo, home, subject: seven, record: recordFor(seven) });
  const eightId = seed({ repo, home, subject: eight, record: recordFor(eight, {
    findings: [blocking({ id: "bugs:eight-only" })], verdict: "changes_requested",
  }) });

  // One commit reviewed by two PRs: the newest record at the head is whichever was written last, so a gate that read it
  // would pass PR 7 on PR 8's changes_requested or fail PR 8 on PR 7's approval. The gate refuses instead.
  const outcome = (pr?: number): { message: string; next: string } | string => {
    try {
      gateReport(repo, { head, home, ...(pr === undefined ? {} : { pr }) });
      return "passed";
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { message: error.message, next: error.next };
    }
  };
  expect(outcome()).toEqual({
    message: `head ${head} is reviewed in more than one thread (PR 7, PR 8), so arev cannot tell which review you mean`,
    next: "pass --pr 7 or --pr 8 to choose the review thread",
  });
  // A --pr the head knows nothing about is refused too, rather than answered with an empty review of it.
  expect(outcome(9)).toEqual({
    message: `no packet or record at head ${head} belongs to PR 9`,
    next: "pass --pr 7 or --pr 8 for this head",
  });

  // With the thread named, each PR reads only its own record, verdict and open findings.
  expect(gateReport(repo, { head, home, pr: 7 })).toMatchObject({ head, ok: true, record: sevenId, verdict: "approved", open: [] });
  expect(gateReport(repo, { head, home, pr: 8 })).toMatchObject({
    head, ok: false, record: eightId, verdict: "changes_requested", open: ["blocking findings are open: bugs:eight-only"],
  });

  // Fail closed through the command too: never a status for a head the gate did not judge.
  const refusedArgs = join(home, "gh-args.txt");
  const refused = run(repo, { PATH: `${fakeGh(refusedArgs)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home }, "gate", "--head", head, "--post");
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(refused.stderr).toContain("is reviewed in more than one thread (PR 7, PR 8)");
  expect(refused.stderr).toContain("→ pass --pr 7 or --pr 8 to choose the review thread");
  // With a `gh` on PATH that records every call, the stub proves none was made, so the case stays offline even if the
  // guard stops refusing.
  expect(existsSync(refusedArgs)).toBe(false);
  expect(existsSync(`${refusedArgs}.read`)).toBe(false);
  // This refusal is the decision's own, before any evaluation exists to record, so there is no gate event either.
  expect(gating(repo, home)).toEqual([]);

  // The flag reaches the decision through the command, and names the record it settled on.
  const threadedRun = run(repo, { AGENTHUB_HOME: home }, "gate", "--head", head, "--pr", "7");
  expect(threadedRun.code).toBe(0);
  expect(threadedRun.stdout).toContain(`record ${sevenId}`);

  const badPr = run(repo, { AGENTHUB_HOME: home }, "gate", "--pr", "seven");
  expect(badPr.code).toBe(2);
  expect(badPr.stderr).toContain("Invalid PR number. Pass a positive integer to --pr, or none for a review with no PR.");
});

test("a review with no PR is a thread of its own, named --pr none", () => {
  const { repo, base, head, home } = fixture();
  const plain: Subject = { kind: "range", base, head, mergeBase: base };
  const seven: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const plainId = seed({ repo, home, subject: plain, record: recordFor(plain) });
  const sevenId = seed({ repo, home, subject: seven, record: recordFor(seven, {
    findings: [blocking({ id: "bugs:seven-only" })], verdict: "changes_requested",
  }) });

  // The two threads share the SHA, so the default read refuses, spelling the no-PR thread the way the view does.
  const outcome = (): { message: string; next: string } | string => {
    try {
      gateReport(repo, { head, home });
      return "passed";
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { message: error.message, next: error.next };
    }
  };
  expect(outcome()).toEqual({
    message: `head ${head} is reviewed in more than one thread (no PR, PR 7), so arev cannot tell which review you mean`,
    next: "pass --pr none or --pr 7 to choose the review thread",
  });

  // Each named thread reads only its own record: the no-PR review is its own head's, never PR 7's at the same SHA.
  expect(gateReport(repo, { head, home, pr: "none" })).toMatchObject({ head, ok: true, record: plainId, verdict: "approved", open: [] });
  expect(gateReport(repo, { head, home, pr: 7 })).toMatchObject({
    head, ok: false, record: sevenId, verdict: "changes_requested", open: ["blocking findings are open: bugs:seven-only"],
  });

  // The spelling the refusal printed is one the command accepts, so its next step is a command that runs.
  const named = run(repo, { AGENTHUB_HOME: home }, "gate", "--pr", "none");
  expect(named.code).toBe(0);
  expect(named.stdout).toContain(`record ${plainId}`);
  expect(named.stdout).toContain("gate: passes");
});

test("--post refuses a head more than one thread reviewed, because a commit status is per commit", () => {
  const { repo, base, head, home } = fixture();
  const seven: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const eight: Subject = { kind: "range", base, head, mergeBase: base, pr: 8 };
  const sevenId = seed({ repo, home, subject: seven, record: recordFor(seven) });
  seed({ repo, home, subject: eight, record: recordFor(eight, {
    findings: [blocking({ id: "bugs:eight-only" })], verdict: "changes_requested",
  }) });

  // PR 7's gate passes, and that is the trap: a status lives on the commit, so posting PR 7's success would satisfy a
  // required check on PR 8, whose own review at this head was changes_requested. The post refuses before any GitHub call.
  const args = join(home, "gh-args.txt");
  const refused = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home }, "gate", "--pr", "7", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`head ${head} has packets or records in more than one thread (PR 7, PR 8), and a commit status is per commit, so a status posted for one PR shows on the others`);
  expect(refused.stderr).toContain("→ push a distinct commit for each PR and post the gate from that PR's own head");
  // `gh` is never spawned. The evaluation is recorded before the preflight that refused the write, and the write it
  // refused is not.
  expect(existsSync(args)).toBe(false);
  const recorded = gating(repo, home);
  expect(recorded.map(event => event.type)).toEqual(["gate"]);
  expect(recorded[0]).toMatchObject({ head, ok: true, record: sevenId });

  // The question without --post is unchanged: the named thread gates on its own record and says which one.
  const answered = run(repo, { AGENTHUB_HOME: home }, "gate", "--pr", "7");
  expect(answered.code).toBe(0);
  expect(answered.stdout).toContain(`record ${sevenId}`);
  expect(answered.stdout).toContain("gate: passes");
});

test("--post refuses a shared head even when the other thread has only built its packet", () => {
  const { repo, base, head, home } = fixture();
  const seven: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const eight: Subject = { kind: "range", base, head, mergeBase: base, pr: 8 };
  seed({ repo, home, subject: seven, record: recordFor(seven) });
  // PR 8 built its packet for this head and has not recorded a review yet: its checks still live on this commit, so a
  // success posted from PR 7 would satisfy them. The set is "a packet or a record", never a record alone.
  appendEvent(repo, { v: 1, type: "packet", at: "2026-01-01T00:00:02.000Z", packet: packetFor(eight) }, { home });

  const args = join(home, "gh-args.txt");
  const refused = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home }, "gate", "--pr", "7", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`head ${head} has packets or records in more than one thread (PR 7, PR 8)`);
  expect(existsSync(args)).toBe(false);
  // The packet-only thread refused the write after the evaluation, so the gate event stands and no post follows it.
  const recorded = gating(repo, home);
  expect(recorded.map(event => event.type)).toEqual(["gate"]);
  expect(recorded[0]).toMatchObject({ head, ok: true });
});

test("--post refuses a head an open PR heads where the ledger knows only one thread", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });

  // PR 8 heads the same commit and arev never built a packet for it, so the ledger cannot see it: only GitHub can. The
  // closed PR and the open PR with another head are not threads this status can leak onto.
  const args = join(home, "gh-args.txt");
  const pulls = JSON.stringify([
    { number: 7, state: "open", head: { sha: head }, base: { sha: base } },
    { number: 8, state: "open", head: { sha: head } },
    { number: 6, state: "closed", head: { sha: head } },
    { number: 5, state: "open", head: { sha: "a".repeat(40) } },
  ]);
  const refused = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_PULLS: pulls }, "gate", "--pr", "7", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`head ${head} heads open PR 8 besides PR 7, and a commit status is per commit: a success posted here would satisfy their checks, though the gate did not pass for that PR`);
  expect(refused.stderr).toContain("→ push a distinct commit for each PR and post the gate from that PR's own head");
  // The metadata read happened; the status write never did. The evaluation is in the ledger, the post it refused is not.
  expect(readFileSync(`${args}.read`, "utf8")).toContain(`repos/owner/repo/commits/${head}/pulls`);
  expect(existsSync(args)).toBe(false);
  const recorded = gating(repo, home);
  expect(recorded.map(event => event.type)).toEqual(["gate"]);
  expect(recorded[0]).toMatchObject({ head, ok: true });

  // The same head with only its own PR open posts, so the guard is the other PR and not the read itself.
  const only = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_PULLS: JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: base } }]) }, "gate", "--pr", "7", "--post");
  expect(only.stderr).toBe("");
  expect(only.code).toBe(0);

  // A review that names no PR thread is not that pull request's pass either, so it cannot turn it green.
  const plain = fixture();
  const unthreaded: Subject = { kind: "range", base: plain.base, head: plain.head, mergeBase: plain.base };
  seed({ repo: plain.repo, home: plain.home, subject: unthreaded, record: recordFor(unthreaded) });
  const plainArgs = join(plain.home, "gh-args.txt");
  const unowned = run(plain.repo,
    { PATH: `${fakeGh(plainArgs)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: plain.home, FAKE_GH_PULLS: JSON.stringify([{ number: 8, state: "open", head: { sha: plain.head } }]) },
    "gate", "--post");
  expect(unowned.code).toBe(1);
  expect(unowned.stderr).toContain("and this review names no PR thread");
  expect(existsSync(plainArgs)).toBe(false);
});

test("a status goes to the repository origin names, and a non-GitHub origin refuses the post", () => {
  const { repo, base, head, home } = fixture();
  gitOut(repo, ["remote", "set-url", "origin", "https://gitlab.com/owner/repo.git"]);
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  // The ledger the gate reads is keyed by origin, so the record is seeded under the origin this case gates from.
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  const refused = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, GH_REPO: "owner/repo" }, "gate", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("a status is posted to the GitHub repository origin names, and this repository's origin does not name one");
  expect(refused.stderr).toContain("→ set origin to the GitHub repository URL (gh repo view --json url prints it)");
  // Even with gh able to resolve a repository for itself, neither call is made.
  expect(existsSync(args)).toBe(false);
  expect(existsSync(`${args}.read`)).toBe(false);
  // The evaluation happened; only the write it was refused after is missing.
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
});

test("both gh calls name github.com, so GH_HOST cannot redirect the read or the status", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const id = seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  const pulls = JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: base } }]);

  const posted = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, GH_HOST: "elsewhere.example", FAKE_GH_PULLS: pulls },
    "gate", "--post");
  expect(posted.stderr).toBe("");
  expect(posted.code).toBe(0);

  // The environment names another host for gh, and neither call is sent there: the read and the write each pin the host.
  const argv = (path: string): string[] => readFileSync(path, "utf8").trim().split("\n").filter(Boolean);
  expect(argv(`${args}.read`))
    .toEqual(["api", "--hostname", "github.com", "--paginate", "--slurp", `repos/owner/repo/commits/${head}/pulls`]);
  expect(argv(args).slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
  expect(argv(args)).toContain(`repos/owner/repo/statuses/${head}`);
  expect(argv(args)).toContain(`description=arev/gate: record ${id}`);
});

test("--post reads every page of the pulls reply, so an open PR on page 2 still refuses", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // `gh api --paginate --slurp` prints one array per page: PR 8 heads this commit on the second one.
  const pages = JSON.stringify([
    [{ number: 7, state: "open", head: { sha: head }, base: { sha: base } }],
    [{ number: 8, state: "open", head: { sha: head }, base: { sha: base } }],
  ]);
  const refused = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_PULLS: pages }, "gate", "--pr", "7", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`head ${head} heads open PR 8 besides PR 7, and a commit status is per commit`);
  // The status write never happened; the evaluation that preceded it is in the ledger, the post is not.
  expect(existsSync(args)).toBe(false);
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
});

test("--post re-checks the review's merge base against the PR's own base, so a retargeted PR is never posted", () => {
  const { repo, older, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7, baseRef: "main" };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  const posted = (baseSha: string) => run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_PULLS: JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: baseSha } }]) },
    "gate", "--pr", "7", "--post");

  // The PR now merges into `older`, whose merge base with this head is `older`, not the `base` the record was made
  // against: the record reviewed a different change than the one this PR would land.
  const retargeted = posted(older);
  expect(retargeted.code).toBe(1);
  expect(retargeted.stderr).toContain(`PR 7 now merges into a base whose merge base is ${older}, and the record was made against ${base}, so the review is of a different change`);
  expect(retargeted.stderr).toContain(`→ re-review the PR as it now merges with arev packet --pr 7 and post from the new head - the PR's merge base must equal the reviewed one`);
  // No status is posted for the different change.
  expect(existsSync(args)).toBe(false);

  // A base this checkout does not hold is refused with the step that fetches it, never a fetch of arev's own.
  const absent = "9".repeat(40);
  const unfetched = posted(absent);
  expect(unfetched.code).toBe(1);
  expect(unfetched.stderr).toContain(`the base commit ${absent} of PR 7 is not in this checkout`);
  expect(unfetched.stderr).toContain("→ fetch it (git fetch origin) and post again");
  expect(existsSync(args)).toBe(false);

  // The reply's value is data that `rev-parse` and `merge-base` take as an argument, so only a full commit SHA is
  // passed on: an option-shaped value never reaches git, and neither does a prefix git would happily resolve.
  const injected = posted("--upload-pack=touch /tmp/pwned");
  expect(injected.code).toBe(1);
  expect(injected.stderr).toContain("GitHub reports a base commit for PR 7 that is not a full commit SHA");
  expect(injected.stderr).toContain("→ re-review against the PR's current base with arev packet --pr 7");
  expect(injected.stderr).not.toContain("upload-pack");
  expect(existsSync(args)).toBe(false);
  const abbreviated = posted(base.slice(0, 12));
  expect(abbreviated.code).toBe(1);
  expect(abbreviated.stderr).toContain("GitHub reports a base commit for PR 7 that is not a full commit SHA");
  expect(existsSync(args)).toBe(false);

  // And a PR whose reply names no base commit cannot be checked against the record's base at all.
  const unbased = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_PULLS: JSON.stringify([{ number: 7, state: "open", head: { sha: head } }]) },
    "gate", "--pr", "7", "--post");
  expect(unbased.code).toBe(1);
  expect(unbased.stderr).toContain("GitHub reports no base commit for PR 7");
  expect(existsSync(args)).toBe(false);

  // The reviewed base is the PR's own base once: the check passes and the status is written.
  const unchanged = posted(base);
  expect(unchanged.stderr).toBe("");
  expect(unchanged.code).toBe(0);
  expect(existsSync(args)).toBe(true);
});

test("a record that names no implementer fails the gate, because independence cannot be checked", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  seed({ repo, home, subject, record: recordFor(subject, {
    reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
  }) });
  const result = gateReport(repo, { head, home });
  expect(result.ok).toBe(false);
  // The absence is not a pass: a reviewer whose implementer is unknown cannot be shown to be someone else.
  expect(result.open).toEqual(["the record names no implementer, so independence cannot be checked; run arev record <report> --implementer <peer>"]);
});

test("REVIEW.md must be at the merge base unless the record says --light", () => {
  const { repo, base, head } = fixture(null);
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  // Each home holds one record, because the gate reads the newest record for the head.
  const gated = (light: boolean) => {
    const home = temp("arev-hub-");
    const id = seed({ repo, home, subject, record: recordFor(subject, {}, { light }) });
    return { id, ...gateReport(repo, { head, home }) };
  };

  const strict = gated(false);
  expect(strict.ok).toBe(false);
  expect(strict.open).toEqual([`REVIEW.md is not at the merge base ${base}; record the review with --light only when it was made without one`]);

  // The flag lives on the record (spec #1, Decisions 2026-11-26): the reviewer states it there, and the gate reads it.
  const light = gated(true);
  expect(light).toMatchObject({ head, base, ok: true, open: [] });
  expect(light.record).toBe(light.id);
});

test("a record made against an old merge base fails and names both bases", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  seed({ repo, home, subject, record: recordFor(subject) });
  expect(gateReport(repo, { head, home }).ok).toBe(true);

  // The branch now merges into `head` itself, so the record's base is no longer the current one: AC4 gates the base too.
  upstream(repo, head);
  const moved = gateReport(repo, { head, home });
  expect(moved.ok).toBe(false);
  expect(moved.open).toEqual([`record made against merge base ${base}; current merge base is ${head}; rerun arev packet`]);
  // The record's own base is still reported, beside the one the gate checked against.
  expect(moved).toMatchObject({ base, mergeBase: head });
});

test("a workspace or commit record fails even at the current merge base", () => {
  const { repo, head } = fixture();
  // The branch has moved and its own head is upstream, so the base condition is satisfied and only the kind is wrong.
  upstream(repo, head);
  const at = (kind: string): Subject => ({ kind, base: head, head, mergeBase: head });
  const gated = (kind: string) => {
    const home = temp("arev-hub-");
    const subject = at(kind);
    seed({ repo, home, subject, record: recordFor(subject) });
    return gateReport(repo, { head, home });
  };

  // A workspace record reviewed uncommitted changes, and a commit record reviewed one commit: neither reviewed the branch.
  expect(gated("workspace").open).toEqual(["record subject is workspace; record a range or PR review"]);
  expect(gated("workspace").ok).toBe(false);
  expect(gated("commit").open).toEqual(["record subject is commit; record a range or PR review"]);
});

test("every evaluation appends a gate event, and two runs agree", () => {
  const { repo, older, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  const id = seed({ repo, home, subject, record: recordFor(subject) });

  const first = run(repo, { AGENTHUB_HOME: home }, "gate", "--json");
  const second = run(repo, { AGENTHUB_HOME: home }, "gate", "--json");
  expect(first.code).toBe(0);
  expect(second.code).toBe(0);
  // The same ledger and git state give the same answer, and writing the gate event does not change the next one.
  expect(second.stdout).toBe(first.stdout);
  expect(JSON.parse(first.stdout)).toMatchObject({ head, ok: true, record: id });

  const failed = run(repo, { AGENTHUB_HOME: home }, "gate", "--json", "--head", older);
  expect(failed.code).toBe(1);

  const gates = events(repo, home).filter((event): event is Extract<LedgerEvent, { type: "gate" }> => event.type === "gate");
  expect(gates).toHaveLength(3);
  expect(gates.slice(0, 2).map(({ head: at, base: from, ok, record, open }) => ({ at, from, ok, record, open })))
    .toEqual([{ at: head, from: base, ok: true, record: id, open: undefined }, { at: head, from: base, ok: true, record: id, open: undefined }]);
  expect(gates[2]).toMatchObject({ head: older, ok: false, open: [`no record for head ${older}; run arev record with the report for this head`] });
});

test("the gate takes no --light flag, and a bad [gate] setting refuses by name", () => {
  const { repo, base, head, home } = fixture(null);
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  seed({ repo, home, subject, record: recordFor(subject, {}, { light: true }) });

  // The light record passes with no flag anywhere on the command line; the flag is not accepted at all.
  expect(run(repo, { AGENTHUB_HOME: home }, "gate", "--head", head).code).toBe(0);
  const flag = run(repo, { AGENTHUB_HOME: home }, "gate", "--light");
  expect(flag.code).toBe(2);
  expect(flag.stderr).toContain("gate takes --head <sha>, --pr <n|none>, --post and --json");

  // A key arev does not read is refused from REVIEW.md itself, through the one parser both commands use.
  const typo = fixture('# Review\n[gate] same_famly = "allow"\n');
  const typoSubject: Subject = { kind: "range", base: typo.base, head: typo.head, mergeBase: typo.base };
  const typoHome = temp("arev-hub-");
  seed({ repo: typo.repo, home: typoHome, subject: typoSubject, record: recordFor(typoSubject) });
  expect(() => gateReport(typo.repo, { head: typo.head, home: typoHome })).toThrow("REVIEW.md sets [gate] same_famly, which arev does not read");
});

test("gate --post sets the arev/gate status on the full head and writes the post event", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base };
  const id = seed({ repo, home, subject, record: recordFor(subject, { findings: [blocking({ severity: "advisory" })] }) });
  const args = join(home, "gh-args.txt");

  const posted = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, GH_REPO: "someone/elsewhere" }, "gate", "--post", "--json");
  expect(posted.stderr).toBe("");
  expect(posted.code).toBe(0);
  expect(JSON.parse(posted.stdout)).toMatchObject({ head, ok: true, record: id });

  // The pull requests at this head were read first, from the same repository the status goes to.
  expect(readFileSync(`${args}.read`, "utf8")).toContain(`repos/owner/repo/commits/${head}/pulls`);
  const argv = readFileSync(args, "utf8").trim().split("\n");
  expect(argv.slice(0, 5)).toEqual(["api", "--hostname", "github.com", "--method", "POST"]);
  // The target comes from origin, not from gh: `GH_REPO` names another repository in this environment, and the status
  // still goes to the repository the ledger and the review are keyed to.
  expect(argv[5]).toBe(`repos/owner/repo/statuses/${head}`);
  expect(argv).toContain("state=success");
  expect(argv).toContain("context=arev/gate");
  expect(argv).toContain(`description=arev/gate: record ${id}`);

  const posted_ = events(repo, home).at(-1);
  expect(posted_).toMatchObject({ type: "post", head, record: id, status: "success" });

  const shown = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home }, "gate", "--post");
  expect(shown.stderr).toBe("");
  expect(shown.code).toBe(0);
  expect(shown.stdout).toBe(`head ${head} base ${base}\nrecord ${id} verdict approved\ngate: passes\n` +
    `posted arev/gate success on ${head} for record ${id}\n`);
});

test("a gate that fails posts nothing, and a failed write is not recorded as posted", () => {
  const failing = fixture();
  const emptyArgs = join(failing.home, "gh-args.txt");
  const env = (args: string, more: Record<string, string> = {}) =>
    ({ PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: failing.home, ...more });

  const nothing = run(failing.repo, env(emptyArgs), "gate", "--post", "--head", failing.head);
  expect(nothing.code).toBe(1);
  expect(nothing.stdout).toContain("gate: fails at");
  expect(existsSync(emptyArgs)).toBe(false);
  expect(events(failing.repo, failing.home).some(event => event.type === "post")).toBe(false);

  // A record that exists and still fails: the case a post-on-pass guard that only checked for a record would miss.
  const subject: Subject = { kind: "range", base: failing.base, head: failing.head, mergeBase: failing.base };
  seed({ repo: failing.repo, home: failing.home, subject, record: recordFor(subject, { findings: [blocking()], verdict: "changes_requested" }) });
  const openArgs = join(failing.home, "gh-open.txt");
  const open = run(failing.repo, env(openArgs), "gate", "--post", "--head", failing.head);
  expect(open.code).toBe(1);
  expect(open.stdout).toContain("blocking findings are open: bugs:open-one");
  expect(existsSync(openArgs)).toBe(false);
  expect(events(failing.repo, failing.home).some(event => event.type === "post")).toBe(false);

  const passing = fixture();
  const passingSubject: Subject = { kind: "range", base: passing.base, head: passing.head, mergeBase: passing.base };
  const id = seed({ repo: passing.repo, home: passing.home, subject: passingSubject, record: recordFor(passingSubject) });
  const args = join(passing.home, "gh-args.txt");
  const refused = run(passing.repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: passing.home, FAKE_GH_ERROR: "HTTP 403: Resource not accessible by integration" },
    "gate", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`cannot post the arev/gate status on ${passing.head}`);
  expect(refused.stderr).toContain("HTTP 403: Resource not accessible by integration");
  expect(refused.stderr).toContain("gh is authenticated");
  expect(events(passing.repo, passing.home).some(event => event.type === "post" && event.record === id)).toBe(false);
});

test("a secret-shaped gh diagnostic is withheld from both refusals and from the ledger", () => {
  // gh's stderr is data read from outside arev, so it is screened like a path or a report field: a token-shaped line
  // leaves `<withheld>` where the detail was. The plain 403 above is the other half of that pair, still echoed.
  const token = `ghp_${"A".repeat(36)}`;
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  const env = (more: Record<string, string>) => ({ PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, ...more });
  // The whole ledger, not just the events a reader parses: no line of it may carry the token.
  const ledgerText = () => readFileSync(ledgerPath(repo, { home }), "utf8");

  // The read of the open pull requests fails with the token on stderr.
  const read = run(repo, env({ FAKE_GH_READ_ERROR: `HTTP 401: bad credentials (${token})` }), "gate", "--pr", "7", "--post");
  expect(read.code).toBe(1);
  expect(read.stderr).toContain(`cannot read the open pull requests at ${head}: <withheld>`);
  expect(read.stderr).not.toContain(token);
  expect(ledgerText()).not.toContain(token);
  // The evaluation that ran before the preflight is in the ledger; the status write is not.
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);

  // The status write fails with the token on stderr, after the read succeeded and listed only this PR.
  const write = run(repo,
    { ...env({ FAKE_GH_ERROR: `HTTP 403: Resource not accessible by integration (${token})` }),
      FAKE_GH_PULLS: JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: base } }]) },
    "gate", "--pr", "7", "--post");
  expect(write.code).toBe(1);
  expect(write.stderr).toContain(`cannot post the arev/gate status on ${head}: <withheld>`);
  expect(write.stderr).not.toContain(token);
  expect(ledgerText()).not.toContain(token);
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate", "gate"]);
});

test("a gh read that runs out of time is refused on its bound, with the retry, and posts nothing", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // The stub sits there until the gate's own 15 s bound kills it, which is the case a status check in a hook meets on a
  // network that never answers: the gate gives up and says so, rather than leaving the hook waiting.
  const read = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_HANG_READ: "1" }, "gate", "--pr", "7", "--post");
  expect(read.code).toBe(1);
  expect(read.stderr).toContain(`cannot read the open pull requests at ${head}: gh did not answer within 15 s`);
  // The retry names the head this run gated and the thread it was asked about, so it gates the same subject rather than
  // whatever HEAD points at when someone runs it.
  expect(read.stderr).toContain(`→ retry arev gate --post --head ${head} --pr 7 once github.com is reachable from this machine`);
  // Nothing about a killed call is invented: the evaluation is in the ledger, the status write never happened.
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
}, 25_000);

test("a status write that runs out of time is refused on the same bound, after a read that succeeded", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const id = seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  const write = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_HANG_WRITE: "1",
      FAKE_GH_PULLS: JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: base } }]) },
    "gate", "--post");
  expect(write.code).toBe(1);
  expect(write.stderr).toContain(`cannot post the arev/gate status on ${head}: gh did not answer within 15 s`);
  // A write that ran out of time may already have landed, so the next step looks for the status before writing it again.
  // The lookup names this write's record, because an older status on the same head carries the same context for another
  // review - and the retry it ends with names the head alone: `--pr` is added when the run was given it, never invented.
  expect(write.stderr).toContain(`check for an existing arev/gate status on ${head} whose description names record ${id} (gh api --hostname github.com repos/owner/repo/commits/${head}/statuses`);
  expect(write.stderr).toContain("may already have landed");
  expect(write.stderr).toContain("another record's status carries the same context");
  expect(write.stderr).toContain(`so retry arev gate --post --head ${head} once github.com is reachable from this machine`);
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
  // The write's stub traps the signal and never exits either, so the bound is asserted here the same way: this case's
  // own 25 s allowance is only reachable if the write call returns at the 15 s deadline rather than with the child.
}, 25_000);

test("a gh call that ignores the signal it was sent still returns inside the bound, as a refusal", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // With a 500 ms timeout on Bun 1.5.0 (macOS), a two-second sleep ignoring SIGTERM returned after
  // 2012 ms with status 0. SIGKILL returned after 503 ms with null status. Both reported ETIMEDOUT.
  // The stub sleeps for 600 s, so the test's 17 s deadline also guards against losing SIGKILL.
  const started = Date.now();
  const read = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_STUBBORN_READ: "1" },
    "gate", "--pr", "7", "--post");
  const elapsed = Date.now() - started;
  expect(read.code).toBe(1);
  expect(read.stderr).toContain(`cannot read the open pull requests at ${head}: gh did not answer within 15 s`);
  expect(read.stderr).toContain(`→ retry arev gate --post --head ${head} --pr 7 once github.com is reachable from this machine`);
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
  // The bound plus the child process and CLI startup, not the stub's own lifetime.
  expect(elapsed).toBeLessThan(GH_BOUND_MS + 2_000);
}, 17_000);

test("a pulls reply over the read's own bound is refused by its size, with the manual read as the next step", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // The read's bound and the write's are not the same number, so the refusal names the one it reached. The repair
  // repeats the read the gate made, flags included: without `--paginate --slurp` the same endpoint answers one document
  // per page, so a by-hand list without them is not the list the gate asked for.
  const read = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_FLOOD_READ: "1" }, "gate", "--post");
  expect(read.code).toBe(1);
  expect(read.stderr).toContain(`cannot read the open pull requests at ${head}: gh printed more than the ${GH_READ_BOUND} bytes this call keeps`);
  expect(read.stderr).toContain(`read the same list by hand (gh api --hostname github.com --paginate --slurp repos/owner/repo/commits/${head}/pulls)`);
  // Size is not the deadline, and a repair is not the retry: the same read returns the same oversized reply.
  expect(read.stderr).not.toContain("gh did not answer within");
  expect(read.stderr).not.toContain("retry arev gate");
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
}, 17_000);

test("a gh reply over the buffer is refused by its size, and the next step is not the retry", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // On Bun 1.5.0 (macOS), the 40,000-byte probe with maxBuffer 32,000 returned all 40,000 bytes,
  // null status, SIGKILL and ENOBUFS. The gate must reject the reply by size even when stdout looks complete.
  const write = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_FLOOD_WRITE: "1",
      FAKE_GH_PULLS: JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: base } }]) },
    "gate", "--post");
  expect(write.code).toBe(1);
  expect(write.stderr).toContain(`cannot post the arev/gate status on ${head}: gh printed more than the 32000 bytes this call keeps`);
  expect(write.stderr).toContain("does not get smaller");
  expect(write.stderr).not.toContain("retry arev gate");
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate"]);
});

test("a pulls reply larger than a metadata read's bound is read, not refused by size", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const id = seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // The endpoint returns whole pull request objects, bodies included: one real open pull request measured 19,779 bytes
  // for a 3,574-byte body, so a metadata-sized bound refuses an ordinary list. This reply is over 32 KB and has to be
  // read - the gate passes and posts, rather than failing on the size of a reply it did not need in full.
  const pulls = JSON.stringify([{ number: 7, state: "open", head: { sha: head }, base: { sha: base }, body: "b".repeat(44_000) }]);
  expect(pulls.length).toBeGreaterThan(32_000);
  const posted = run(repo, { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_PULLS: pulls }, "gate", "--post");
  expect(posted.stderr).toBe("");
  expect(posted.code).toBe(0);
  expect(posted.stdout).toContain(`posted arev/gate success on ${head} for record ${id}`);
  expect(gating(repo, home).map(event => event.type)).toEqual(["gate", "post"]);
});

test("a diagnostic carrying URL userinfo is withheld, and the pattern does not swallow an ordinary URL", () => {
  const { repo, base, head, home } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  seed({ repo, home, subject, record: recordFor(subject) });
  const args = join(home, "gh-args.txt");
  // A remote or a diagnostic can carry the credential in the URL rather than in a token-shaped value, which is the shape
  // no earlier pattern caught.
  const credential = "https://oauth2:ghs-Sup3rS3cretValue@github.com/owner/repo";
  const refused = run(repo,
    { PATH: `${fakeGh(args)}:${process.env.PATH ?? ""}`, AGENTHUB_HOME: home, FAKE_GH_READ_ERROR: `HTTP 401: bad credentials for ${credential}` },
    "gate", "--pr", "7", "--post");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`cannot read the open pull requests at ${head}: <withheld>`);
  expect(refused.stderr).not.toContain("Sup3rS3cretValue");

  // The colon before the `@` is what makes a URL a credential: a scheme with a user but no password is not one, and
  // neither is a host:port, so an ssh remote and an ordinary https URL keep passing through the screen.
  expect(secretShaped(credential)).toBe(true);
  expect(secretShaped("ssh://git@github.com/owner/repo")).toBe(false);
  expect(secretShaped("git@github.com:owner/repo")).toBe(false);
  expect(secretShaped("https://github.com:443/owner/repo")).toBe(false);
  expect(secretShaped("https://github.com/owner/repo")).toBe(false);
  // The two edges the first pattern missed, each pinned against the look-alike that must keep passing: an empty user
  // name is still a password in the authority, and an `@` in the query after a port is the query's, not userinfo.
  expect(secretShaped("https://:ghs-Sup3rS3cretValue@github.com/owner/repo")).toBe(true);
  expect(secretShaped("https://example.org:443?to=a@b")).toBe(false);
  expect(secretShaped("https://example.org/x?to=a@b")).toBe(false);
  // Userinfo may carry every sub-delim RFC 3986 allows, so a password with a `,` or a `'` in it is still a credential:
  // a class that excluded those characters let both through, and this is the shape a remote or a diagnostic carries.
  expect(secretShaped("https://u:pa,ss@host")).toBe(true);
  expect(secretShaped("https://u:it's@host")).toBe(true);
  // Markup between two values is not userinfo: the characters a URL cannot carry unencoded end both classes, so a host:
  // port and someone's address around an angle bracket are two values, not one credential.
  expect(secretShaped(`<https://example.org:443>,a@b.example`)).toBe(false);
});

test("AC1, AC3, AC5: a later approval gates only after the person records the PR decision", () => {
  const { repo, home, base, head } = fixture();
  const subject = { kind: "pr", pr: 7, mergeBase: base, base, head } satisfies Subject;
  const env = { AGENTHUB_HOME: home };
  const gate = () => run(repo, env, "gate", "--head", head, "--pr", "7", "--json");
  const at = "2026-01-01T00:00:00Z";
  for (const n of [1, 2, 3, 4, 5]) {
    const earlier = { ...subject, head: String(n).repeat(40) };
    // #196: a round is a head whose record has an open blocking finding.
    const finding = { ...blocking({ id: `bugs:n${n}` }), term: "bugs", severity: "blocking",
      disposition: "open", origin: "introduced" } as const;
    const record: ReviewRecordV1 = { ...recordFor(earlier), verdict: "changes_requested", findings: [finding] };
    appendEvent(repo, { v: 1, type: "record", at, id: recordId(record), record }, { home });
    // Settled after its round, so the later approval carries no open blocker; the round still counted at record time.
    appendEvent(repo, { v: 1, type: "resolve", at, head: earlier.head, pr: 7, finding: `bugs:n${n}`, as: "fixed",
      by: "agent", evidence: ["abc1234"] }, { home });
  }
  seed({ repo, home, subject, record: recordFor(subject) });
  expect(roundSignal(events(repo, home), 7, 5)).toMatchObject({ round: 6, stop: false, latched: true });
  const stopped = gate();
  expect(stopped.code).toBe(1);
  expect(JSON.parse(stopped.stdout).open).toEqual([
    'review stopped for PR 7 after 5 heads with open blocking findings; a person records the choice with arev decide --pr 7 --as redesign|narrow|split|continue --rationale "..."',
  ]);
  // The core condition is unchanged within contract major 4; only the printed gate names the conductor (#332).
  expect(gateReport(repo, { home, head, pr: 7 }).open).toEqual(JSON.parse(stopped.stdout).open);
  expect(run(repo, env, "gate", "--head", head, "--pr", "7").stdout)
    .toContain(`${JSON.parse(stopped.stdout).open[0]}, or a host with an authorized conductor can record the person's decision`);

  const other = { ...subject, pr: 8 };
  seed({ repo, home, subject: other, record: recordFor(other) });
  expect(run(repo, env, "gate", "--head", head, "--pr", "8", "--json").code).toBe(0);
  appendEvent(repo, { v: 1, type: "decision", at, pr: 7, as: "narrow", rationale: "Reviewed scope" }, { home });
  const cleared = gate();
  expect(cleared.code, cleared.stderr).toBe(0);
  expect(JSON.parse(cleared.stdout).open).toEqual([]);
});

describe("#267 open advisories on a passing gate", () => {
  const advisory = blocking({ id: "bugs:cleanup", severity: "advisory" });
  const choices = "fixed|false_positive|accepted|deferred";

  test("the passing PR gate lists open advisories and one next step, then drops each settled id", () => {
    const { repo, home, base, head } = fixture();
    const env = { AGENTHUB_HOME: home };
    const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
    const findings = [advisory, { ...advisory, id: "bugs:second" }];
    const id = seed({ repo, home, subject, record: recordFor(subject, { findings }) });
    const header = `head ${head} base ${base}\nrecord ${id} verdict approved\n`;
    const gate = run(repo, env, "gate");
    expect(gate.code).toBe(0);
    expect(gate.stdout).toBe(header + "gate: passes\nadvisory open bugs:cleanup\nadvisory open bugs:second\n" +
      `arev resolve bugs:cleanup --as ${choices} --pr 7 --head ${head}\n`);

    expect(run(repo, env, "resolve", "bugs:cleanup", "--as", "fixed", "--pr", "7", "--head", head, "--evidence", "src/a.ts:1").code).toBe(0);
    expect(run(repo, env, "gate", "--pr", "7").stdout).toBe(header + "gate: passes\nadvisory open bugs:second\n" +
      `arev resolve bugs:second --as ${choices} --pr 7 --head ${head}\n`);
    expect(run(repo, env, "resolve", "bugs:second", "--as", "deferred", "--issue", "#12").code).toBe(0);
    expect(run(repo, env, "gate").stdout).toBe(header + "deferred bugs:second #12\ngate: passes\n");
  });

  test("JSON bytes and the core result match the pre-#267 gate for the same open advisory", () => {
    const { repo, home, base, head } = fixture();
    const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
    const record = seed({ repo, home, subject, record: recordFor(subject, { findings: [advisory] }) });
    // Preserve the exact field order, indentation and final newline from 64b3720.
    const expected = { head, base, mergeBase: base, record, verdict: "approved" as const, pr: 7,
      coverage: { reviewed: 1, skipped: 0, accepted: 0 }, ok: true, open: [] };
    expect(gateReport(repo, { home })).toEqual(expected);
    const gate = run(repo, { AGENTHUB_HOME: home }, "gate", "--json");
    expect(gate.code).toBe(0);
    expect(gate.stdout).toBe(JSON.stringify(expected, null, 2) + "\n");
  });

  test("the resolve example skips unsafe ledger ids and option-like names", () => {
    const { repo, home, base, head } = fixture();
    const subject: Subject = { kind: "range", base, head, mergeBase: base };
    const record = recordFor(subject, { findings: [{ ...advisory, id: "--help" }, advisory] });
    // A legacy ledger entry may not satisfy today's finding-id checks.
    record.findings.unshift({ ...record.findings[0]!, id: "two words" });
    seed({ repo, home, subject, record });
    const gate = run(repo, { AGENTHUB_HOME: home }, "gate");
    expect(gate.code).toBe(0);
    expect(gate.stdout).not.toContain("two words");
    expect(gate.stdout).toContain("advisory open <withheld>\nadvisory open --help\nadvisory open bugs:cleanup\narev resolve bugs:cleanup ");
  });

  test("a shared head selects only the current no-PR record and a failing gate keeps its output", () => {
    const { repo, home, base, head } = fixture();
    const env = { AGENTHUB_HOME: home };
    const plain: Subject = { kind: "range", base, head, mergeBase: base };
    const pr = { ...plain, pr: 7 };
    seed({ repo, home, subject: plain, record: recordFor(plain, { findings: [{ ...advisory, id: "bugs:earlier" }] }) });
    const local = seed({ repo, home, subject: plain, record: recordFor(plain, { findings: [advisory] }) });
    const other = seed({ repo, home, subject: pr, record: recordFor(pr, {
      findings: [blocking(), { ...advisory, id: "bugs:pr-only" }], verdict: "changes_requested",
    }) });
    const gate = run(repo, env, "gate", "--pr", "none");
    expect(gate.code).toBe(0);
    expect(gate.stdout).toBe(`head ${head} base ${base}\nrecord ${local} verdict approved\ngate: passes\n` +
      `advisory open bugs:cleanup\narev resolve bugs:cleanup --as ${choices} --pr none --head ${head}\n`);
    const failed = run(repo, env, "gate", "--pr", "7");
    expect(failed.code).toBe(1);
    expect(failed.stdout).toBe(`head ${head} base ${base}\nrecord ${other} verdict changes_requested\n` +
      "gate: fails\n  blocking findings are open: bugs:open-one\n");
  });
});

describe("#195 deferred disposition", () => {
  const advisory = { id: "bugs:advisory-one", term: "bugs", severity: "advisory", disposition: "open", origin: "introduced", text: "a later cleanup" };
  const setup = (extra: LedgerEvent[] = []) => {
    const { repo, home, base, head } = fixture();
    const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
    seed({ repo, home, subject, extra,
      record: recordFor(subject, { findings: [blocking(), advisory], verdict: "changes_requested" }) });
    return { repo, home, head, env: { AGENTHUB_HOME: home } };
  };
  const decision = (as: "narrow" | "split" | "continue"): LedgerEvent =>
    ({ v: 1, type: "decision", at: "2026-01-01T00:00:02.000Z", pr: 7, as, rationale: "moves the cleanup out" });

  test("AC1: an agent defers an advisory finding with --issue from the CLI and MCP; a missing or malformed issue is refused by command", () => {
    const { repo, home, env } = setup();
    const missing = run(repo, env, "resolve", "bugs:advisory-one", "--as", "deferred");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("--as deferred needs --issue");
    expect(missing.stderr).toContain("arev resolve bugs:advisory-one --as deferred --issue");
    for (const bad of ["12", "#0", "owner#3", "https://github.com/o/r/pull/3", "#12 ; rm"]) {
      const malformed = run(repo, env, "resolve", "bugs:advisory-one", "--as", "deferred", "--issue", bad);
      expect(malformed.code).toBe(1);
      expect(malformed.stderr).toContain("--issue must be #N, owner/repo#N or an issue URL");
    }
    const fixedWithIssue = run(repo, env, "resolve", "bugs:advisory-one", "--as", "fixed", "--evidence", "abc1234", "--issue", "#12");
    expect(fixedWithIssue.stderr).toContain("--issue applies only to --as deferred");
    const ok = run(repo, env, "resolve", "bugs:advisory-one", "--as", "deferred", "--issue", "#12");
    expect(ok.code, ok.stderr).toBe(0);
    expect(events(repo, home).at(-1)).toMatchObject({ type: "resolve", as: "deferred", issue: "#12", by: "agent", pr: 7 });

    const context = { cwd: repo, env, sessionId: "deferred-fixture" };
    const mcp = mcpHandlers().arev_resolve;
    expect(() => mcp({ finding: "bugs:advisory-one", as: "deferred" }, context)).toThrow("--as deferred needs --issue");
    expect(mcp({ finding: "bugs:advisory-one", as: "deferred", issue: "https://github.com/owner/repo/issues/12" }, context))
      .toMatchObject({ as: "deferred", issue: "https://github.com/owner/repo/issues/12" });
    expect(mcp({ finding: "bugs:advisory-one", as: "deferred", issue: "owner/repo#12" }, context)).toMatchObject({ issue: "owner/repo#12" });
  });

  test("AC2: an agent defers a blocking finding only after a narrow or split decision; a person always may", () => {
    const refused = setup();
    const agent = run(refused.repo, refused.env, "resolve", "bugs:open-one", "--as", "deferred", "--issue", "#12");
    expect(agent.code).toBe(1);
    expect(agent.stderr).toContain("PR 7 has no narrow or split decision");
    expect(agent.stderr).toContain("arev decide --pr 7 --as narrow");
    expect(agent.stderr).toContain("--as accepted");
    // A continue decision is not a narrowing.
    const continued = setup([decision("continue")]);
    expect(run(continued.repo, continued.env, "resolve", "bugs:open-one", "--as", "deferred", "--issue", "#12").code).toBe(1);
    for (const as of ["narrow", "split"] as const) {
      const decided = setup([decision(as)]);
      const ok = run(decided.repo, decided.env, "resolve", "bugs:open-one", "--as", "deferred", "--issue", "#12");
      expect(ok.code, ok.stderr).toBe(0);
    }
    const person = setup();
    const previous = process.env.AGENTHUB_HOME;
    process.env.AGENTHUB_HOME = person.home;
    try {
      expect(resolveFinding(person.repo, "bugs:open-one", { as: "deferred", issue: "#12", person: true, pr: 7 }))
        .toMatchObject({ as: "deferred", issue: "#12" });
    } finally {
      if (previous === undefined) delete process.env.AGENTHUB_HOME;
      else process.env.AGENTHUB_HOME = previous;
    }
    expect(events(person.repo, person.home).at(-1)).toMatchObject({ as: "deferred", by: "person" });
  });

  test("AC3: the gate passes a head whose only blocking findings are deferred; show and gate print the issue", () => {
    const { repo, env, head } = setup([decision("narrow")]);
    expect(run(repo, env, "gate", "--head", head, "--pr", "7").code).toBe(1);
    expect(run(repo, env, "resolve", "bugs:open-one", "--as", "deferred", "--issue", "owner/repo#12").code).toBe(0);
    const gated = run(repo, env, "gate", "--head", head, "--pr", "7");
    expect(gated.code, gated.stdout + gated.stderr).toBe(0);
    expect(gated.stdout).toContain("deferred bugs:open-one owner/repo#12");
    expect(gated.stdout).toContain("gate: passes");
    const json = JSON.parse(run(repo, env, "gate", "--head", head, "--pr", "7", "--json").stdout);
    expect(json).toMatchObject({ ok: true, deferred: [{ finding: "bugs:open-one", issue: "owner/repo#12" }] });
    const shown = run(repo, env, "show", "--pr", "7");
    expect(shown.stdout).toContain("1 deferred");
    expect(shown.stdout).toContain("resolve bugs:open-one deferred owner/repo#12 by agent");
    const settled = run(repo, env, "show", "--pr", "7", "--json");
    expect(JSON.parse(settled.stdout).counts.deferred).toBe(1);
  });

  test("AC2: authorization reads the replay's effective severity across records, not the last raw report", () => {
    const { repo, home, older, base, head } = fixture();
    const first: Subject = { kind: "range", base: older, head: base, mergeBase: older, pr: 7 };
    const second: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
    seed({ repo, home, subject: first, record: recordFor(first, { findings: [blocking()], verdict: "changes_requested" }) });
    appendEvent(repo, { v: 1, type: "packet", at: "2026-01-01T00:00:03.000Z", packet: packetFor(second) }, { home });
    const later = recordFor(second, { findings: [blocking({ severity: "advisory" })] });
    appendEvent(repo, { v: 1, type: "record", at: "2026-01-01T00:00:04.000Z", id: recordId(later), record: later }, { home });
    const env = { AGENTHUB_HOME: home };
    const agent = run(repo, env, "resolve", "bugs:open-one", "--as", "deferred", "--issue", "#12", "--pr", "7");
    expect(agent.code).toBe(1);
    expect(agent.stderr).toContain("PR 7 has no narrow or split decision");
  });

  test("a legacy authored finding whose id starts with coverage: defers like any other advisory finding", () => {
    const { repo, home, base, head } = fixture();
    const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
    const record = recordFor(subject, { findings: [{ ...advisory }] });
    const legacy = { ...record, findings: record.findings.map(finding => ({ ...finding, id: "coverage:legacy-note" })) };
    seed({ repo, home, subject, record: legacy });
    const ok = run(repo, { AGENTHUB_HOME: home }, "resolve", "coverage:legacy-note", "--as", "deferred", "--issue", "#12");
    expect(ok.code, ok.stderr).toBe(0);
    expect(events(repo, home).at(-1)).toMatchObject({ as: "deferred", finding: "coverage:legacy-note" });
  });

  test("Design 4: a resolve disposition this arev does not know is refused with an upgrade message", () => {
    const { repo, home, head, env } = setup();
    appendEvent(repo, { v: 1, type: "resolve", at: "2026-01-03T00:00:00.000Z", head, finding: "bugs:open-one", pr: 7,
      as: "postponed" as never }, { home });
    for (const args of [["show", "--pr", "7"], ["gate", "--head", head, "--pr", "7"]]) {
      const result = run(repo, env, ...args);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("resolves a finding as postponed, which this arev does not know");
      expect(result.stderr).toContain("upgrade arev");
    }
  });

  test("AC4: a ledger without deferred events shows and gates without the new fields", () => {
    const { repo, env, head } = setup();
    const shown = run(repo, env, "show", "--pr", "7", "--json");
    expect(JSON.parse(shown.stdout).counts).not.toHaveProperty("deferred");
    expect(run(repo, env, "show", "--pr", "7").stdout).not.toContain("deferred");
    const gated = JSON.parse(run(repo, env, "gate", "--head", head, "--pr", "7", "--json").stdout);
    expect(gated).not.toHaveProperty("deferred");
  });
});

test("#197 AC1, AC3: a record that reviewed no path is stored incomplete, fails the gate by name and is marked in show", () => {
  const { repo, home, base, head } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const record = recordFor(subject, { coverage: { reviewed: [], skipped: [{ path: "src/a.ts", reason: "not read" }] } });
  expect(record.incomplete).toBe("no coverage");
  seed({ repo, home, subject, record });
  const env = { AGENTHUB_HOME: home };
  const gated = JSON.parse(run(repo, env, "gate", "--head", head, "--pr", "7", "--json").stdout);
  expect(gated.ok).toBe(false);
  expect(gated.open).toContain("the record reviewed no path; review the head again");
  expect(run(repo, env, "show", "--pr", "7").stdout).toContain("incomplete (no coverage)");
  expect(JSON.parse(run(repo, env, "show", "--pr", "7", "--json").stdout).incomplete).toBe("no coverage");
  // A complete record carries no flag and shows no marker.
  expect(recordFor(subject)).not.toHaveProperty("incomplete");
});

test("#197: reviewed entries outside the packet's units do not make a record complete", () => {
  const { repo, home, base, head } = fixture();
  const subject: Subject = { kind: "range", base, head, mergeBase: base, pr: 7 };
  const record = recordFor(subject, { coverage: { reviewed: ["src/not-a-unit.ts"], skipped: [{ path: "src/a.ts", reason: "not read" }] } });
  expect(record.incomplete).toBe("no coverage");
  seed({ repo, home, subject, record });
  const env = { AGENTHUB_HOME: home };
  const gated = JSON.parse(run(repo, env, "gate", "--head", head, "--pr", "7", "--json").stdout);
  expect(gated.coverage).toMatchObject({ reviewed: 0 });
  expect(gated.open).toContain("the record reviewed no path; review the head again");
  expect(run(repo, env, "show", "--pr", "7").stdout).toContain("incomplete (no coverage)");
  // A stored record without the flag (written before it existed) is judged by the same effective count.
  const legacy = { ...record };
  delete legacy.incomplete;
  expect(roundSignal([{ v: 1, type: "record", at: "t", id: recordId(legacy), record: legacy }], 7, 1)).toMatchObject({ round: 0 });
});

// Issue #243 AC2: a lean compliance advisory leaves an otherwise eligible gate open; an independent blocking defect does not.
test("a lean compliance advisory passes the gate, and an independent blocking defect still fails it (#243 AC2)", () => {
  const advisory = { id: "compliance:duplicate-normalizer", term: "compliance", severity: "advisory", disposition: "open",
    origin: "introduced", path: "src/a.ts", text: "shrink: reuse the existing normalizer and keep its trailing-slash handling" };
  {
    const { repo, base, head, home } = fixture();
    const subject: Subject = { kind: "range", base, head, mergeBase: base };
    seed({ repo, home, subject, record: recordFor(subject, { findings: [advisory] }) });
    expect(gateReport(repo, { head, home })).toMatchObject({ ok: true, verdict: "approved", open: [] });
  }
  {
    const { repo, base, head, home } = fixture();
    const subject: Subject = { kind: "range", base, head, mergeBase: base };
    seed({ repo, home, subject, record: recordFor(subject, { findings: [advisory, blocking()], verdict: "changes_requested" }) });
    const result = gateReport(repo, { head, home });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.open)).toContain("bugs:open-one");
    expect(JSON.stringify(result.open)).not.toContain("compliance:duplicate-normalizer");
  }
});

test("#283 a PR-only decision requires a latched stop and local head/base history", () => {
  const { repo, home, older, base, head } = fixture("[review]\nstop_after = 2\n");
  for (const [pr, list] of [[7, [older, base]], [8, [older]]] as const) {
    for (const previous of list) {
      const subject: Subject = { kind: "pr", head: previous, mergeBase: older, base: older, pr };
      const record = recordFor(subject, { verdict: "changes_requested", findings: [blocking({ id: "bugs:" + previous })] });
      appendEvent(repo, { v: 1, type: "record", at: "2026-01-01T00:00:00Z", id: recordId(record), record }, { home });
    }
  }
  const { project, revision } = conductorSnapshot(repo, { home });
  const apply = (pr: number, expectedHead: string) => applyConductorAction(repo, {
    kind: "decide", project, revision, head: expectedHead, base, pr, record: null, as: "continue", rationale: "New approach",
  }, (_, digest) => ({ actor: "pilot", instruction: "restart", digest }), { home });
  expect(() => apply(8, head)).toThrow(/stopped PR/);
  expect(() => apply(7, base)).toThrow(/record id/);
  expect(() => apply(7, "f".repeat(40))).toThrow(/unavailable/);
  expect(conductorSnapshot(repo, { home }).revision).toBe(revision);
  expect(apply(7, head).event).toMatchObject({ head, pr: 7, delegation: { record: null, base } });
  const after = events(repo, home);
  expect(roundSignal(after, 7, 2)).toMatchObject({ round: 0, latched: false });
  expect(roundSignal(after, 8, 2).round).toBe(1);
  const view = run(repo, { AGENTHUB_HOME: home }, "show", "--pr", "7", "--head", head, "--json");
  expect(JSON.parse(view.stdout)).toMatchObject({ head, pr: 7, decisions: [{ as: "continue", actor: "pilot", record: null }] });
  expect(gateReport(repo, { home, head, pr: 7 }).ok).toBe(false);
});

for (const basis of ["matched", "reported"] as const) test(`AC3, #332 AC5 (${basis}): a conductor decision does not pass a gate, and accepted results stay in the selected PR record`, () => {
  const { repo, base, head, home } = fixture();
  const recordPr = (pr: 7 | 8, findingId: string): string => {
    const subject: Subject = { kind: "range", base, head, mergeBase: base, pr };
    const packet = { ...packetFor(subject), id: String(pr).repeat(64),
      units: [{ path: "src/a.ts" }, { path: "src/b.ts" }] } as PacketBlock;
    const report = {
      ...reportFor(subject, {
        coverage: { reviewed: ["src/a.ts"], skipped: [{ path: "src/b.ts", reason: "not inspected" }] },
        findings: [blocking({ id: findingId })], verdict: "changes_requested",
      }),
      packet: { id: packet.id, subject },
    };
    const record = parseReviewRecord(report, { packet });
    const id = recordId(record);
    appendEvent(repo, { v: 1, type: "packet", at: "2026-12-17T00:00:00.000Z", packet }, { home });
    appendEvent(repo, { v: 1, type: "record", at: "2026-12-17T00:00:01.000Z", id, record }, { home });
    return id;
  };
  const pr7Record = recordPr(7, "bugs:pr-seven");
  recordPr(8, "bugs:pr-eight");

  const before = [7, 8].map(pr => gateReport(repo, { head, pr, home }));
  expect(before.every(result => !result.ok)).toBe(true);
  expect(before[0]!.open).toContain("blocking findings are open: bugs:pr-seven");
  expect(before[1]!.open).toContain("blocking findings are open: bugs:pr-eight");

  const decision = conductorSnapshot(repo, { home });
  applyConductorAction(repo, { kind: "decide", pr: 7, head, record: pr7Record, project: decision.project,
    revision: decision.revision, as: "split", rationale: "Narrow the change before continuing." },
  (_action, digest) => ({ actor: "pilot", instruction: "fixture-decision-1", digest, basis }), { home });

  const afterDecision = [7, 8].map(pr => gateReport(repo, { head, pr, home }));
  expect(afterDecision.every(result => !result.ok)).toBe(true);
  expect(afterDecision[0]!.open).toContain("blocking findings are open: bugs:pr-seven");
  expect(afterDecision[1]!.open).toContain("blocking findings are open: bugs:pr-eight");

  const coverageSnapshot = conductorSnapshot(repo, { home });
  applyConductorAction(repo, { kind: "resolve", pr: 7, head, record: pr7Record, project: coverageSnapshot.project,
    revision: coverageSnapshot.revision, as: "accepted", finding: "coverage:src/b.ts",
    rationale: "The skipped file is outside the narrowed change." },
  (_action, digest) => ({ actor: "pilot", instruction: "fixture-decision-2", digest, basis }), { home });

  const coverage7 = gateReport(repo, { head, pr: 7, home });
  const coverage8 = gateReport(repo, { head, pr: 8, home });
  expect(coverage7.coverage).toMatchObject({ skipped: 1, accepted: 1 });
  expect(coverage8.coverage).toMatchObject({ skipped: 1, accepted: 0 });
  expect(coverage7.ok).toBe(false);
  expect(coverage7.open).toContain("blocking findings are open: bugs:pr-seven");
  expect(coverage8.ok).toBe(false);
  expect(coverage8.open).toContain("blocking findings are open: bugs:pr-eight");

  const findingSnapshot = conductorSnapshot(repo, { home });
  applyConductorAction(repo, { kind: "resolve", pr: 7, head, record: pr7Record, project: findingSnapshot.project,
    revision: findingSnapshot.revision, as: "accepted", finding: "bugs:pr-seven",
    rationale: "The risk was accepted in the conductor session." },
  (_action, digest) => ({ actor: "pilot", instruction: "fixture-decision-3", digest, basis }), { home });

  expect(gateReport(repo, { head, pr: 7, home })).toMatchObject({ ok: true, coverage: { accepted: 1 }, open: [] });
  expect(gateReport(repo, { head, pr: 8, home })).toMatchObject({ ok: false, coverage: { accepted: 0 } });
});

describe("#331 arev gate --inspect", () => {
  const KEYS = ["reason", "ok", "repository", "prMode", "pr", "head", "base", "mergeBase", "record", "openBlockingFindings"];
  const CANARY = "finding-text-canary";
  const prSubject = ({ base, head }: Fixture, pr = 7): Subject => ({ kind: "range", base, head, mergeBase: base, pr });

  /** Run the CLI inspection beside the core call, and hold every inspection to the same read-only, bounded contract. */
  function inspect(f: Fixture, ...flags: string[]): GateInspection {
    const file = ledgerPath(f.repo, { home: f.home });
    const before = existsSync(file) ? readFileSync(file) : undefined;
    const calls = join(temp("arev-inspect-gh-"), "calls");
    const env = { AGENTHUB_HOME: f.home, PATH: `${fakeGh(calls)}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const result = run(f.repo, env, "gate", "--inspect", ...flags);
    expect(result.stderr).toBe("");
    const seen = JSON.parse(result.stdout) as GateInspection;
    expect(Object.keys(seen)).toEqual(KEYS);
    expect(result.code).toBe(seen.reason === "current" ? 0 : 1);
    expect(seen.ok).toBe(seen.reason === "current");
    expect(result.stdout).not.toContain(CANARY);
    expect(result.stdout).not.toContain("bugs:");
    expect(result.stdout).not.toContain(dirname(f.repo));
    expect(existsSync(file) ? readFileSync(file) : undefined).toEqual(before);
    expect(existsSync(calls) || existsSync(`${calls}.read`)).toBe(false);
    const at = (flag: string) => flags.includes(flag) ? flags[flags.indexOf(flag) + 1] : undefined;
    const head = at("--head"), pr = at("--pr");
    const options = { home: f.home, ...(head === undefined ? {} : { head }),
      ...(pr === undefined ? {} : { pr: pr === "none" ? "none" as const : Number(pr) }) };
    expect(gateInspection(f.repo, options)).toEqual(seen);
    // The one decision: the inspection passes exactly where the plain gate does, and names the same evidence.
    let report;
    try { report = gateReport(f.repo, options); }
    catch (error) { expect(error).toBeInstanceOf(Refusal); }
    expect(seen.ok).toBe(report?.ok ?? false);
    if (report) {
      expect(seen).toMatchObject({ head: report.head, base: report.base ?? null, mergeBase: report.mergeBase ?? null, record: report.record ?? null });
    }
    return seen;
  }

  test("AC1: an empty ledger is absent with JSON, and the default gate keeps its output, exit status and event", () => {
    const f = fixture();
    const env = { AGENTHUB_HOME: f.home };
    // T1, the baseline this option exists for: a failure with no JSON on stdout, and a recorded evaluation.
    const plain = run(f.repo, env, "gate", "--head", f.head);
    expect(plain.code).toBe(1);
    expect(plain.stdout).toBe(`head ${f.head}\nrecord (none)\ngate: fails\n  no record for head ${f.head}; run arev record with the report for this head\n`);
    const pr = run(f.repo, env, "gate", "--head", f.head, "--pr", "7", "--json");
    expect(pr).toMatchObject({ code: 1, stdout: "" });
    expect(gating(f.repo, f.home)).toHaveLength(1);
    const none = { ok: false, repository: "owner/repo", head: f.head, base: null, record: null, openBlockingFindings: null, reason: "absent" };
    expect(inspect(f)).toEqual({ ...none, prMode: "unspecified", pr: null, mergeBase: f.base } as GateInspection);
    expect(inspect(f, "--pr", "7")).toEqual({ ...none, prMode: "number", pr: 7, mergeBase: null } as GateInspection);
    expect(inspect(f, "--pr", "none")).toEqual({ ...none, prMode: "none", pr: null, mergeBase: null } as GateInspection);
    // An evaluation never creates the ledger either.
    const empty = fixture();
    expect(inspect(empty).reason).toBe("absent");
    expect(existsSync(ledgerPath(empty.repo, { home: empty.home }))).toBe(false);
  });

  const good = (f: Fixture, changes: Record<string, unknown> = {}, subject = prSubject(f)) =>
    seed({ repo: f.repo, home: f.home, subject, record: recordFor(subject, changes) });
  const expected = (f: Fixture, record: string): GateInspection => ({ reason: "current", ok: true, repository: "owner/repo",
    prMode: "number", pr: 7, head: f.head, base: f.base, mergeBase: f.base, record, openBlockingFindings: 0 });

  test("AC2: the valid control is current with the full tuple", () => {
    const f = fixture();
    const record = good(f);
    expect(inspect(f, "--pr", "7", "--head", f.head)).toEqual(expected(f, record));
  });

  const invalid: [string, (f: Fixture) => { flags?: string[]; differs: Partial<GateInspection> }][] = [
    ["repository", f => {
      gitOut(f.repo, ["remote", "set-url", "origin", "https://github.com/owner/other.git"]);
      return { differs: { reason: "absent", ok: false, repository: "owner/other", record: null } };
    }],
    ["PR", () => ({ flags: ["--pr", "8"], differs: { reason: "absent", ok: false, pr: 8, record: null } })],
    ["PR mode none", () => ({ flags: ["--pr", "none"], differs: { reason: "absent", ok: false, prMode: "none", pr: null } })],
    ["PR mode unspecified", () => ({ flags: [], differs: { reason: "current", ok: true, prMode: "unspecified" } })],
    ["head", f => ({ flags: ["--pr", "7", "--head", f.base], differs: { reason: "stale", ok: false, head: f.base, record: null } })],
    ["base", f => {
      good(f, {}, { ...prSubject(f), base: f.older, mergeBase: f.older });
      return { differs: { reason: "stale", ok: false, base: f.older, mergeBase: f.base } };
    }],
    ["merge base", f => {
      upstream(f.repo, f.older);
      return { differs: { reason: "stale", ok: false, base: f.base, mergeBase: f.older } };
    }],
    ["record", f => ({ differs: { reason: "current", ok: true, record: good(f, { findings: [blocking({ severity: "advisory", text: CANARY })] }) } })],
    ["open findings", f => {
      const record = good(f, { verdict: "changes_requested", findings: [blocking({ text: CANARY }), blocking({ id: "bugs:open-two", text: CANARY })] });
      return { differs: { reason: "unresolved", ok: false, record, openBlockingFindings: 2 } };
    }],
  ];
  for (const [name, change] of invalid) {
    test(`AC2: a different ${name} never gives a pass with the expected tuple`, () => {
      const f = fixture();
      const tuple = expected(f, good(f));
      const { flags = ["--pr", "7"], differs } = change(f);
      const seen = inspect(f, ...flags);
      expect(seen).toMatchObject(differs);
      expect(seen).not.toEqual(tuple);
      // Whatever still passes differs from the tuple a consumer expects in a field it must compare.
      if (seen.ok) expect(KEYS.filter(key => seen[key as keyof GateInspection] !== tuple[key as keyof GateInspection])).toHaveLength(1);
    });
  }

  test("AC2: conditions other than findings are unresolved", () => {
    const cases: [Record<string, unknown>, string | null | undefined][] = [
      [{ call: { ok: false, error: CANARY }, findings: [blocking({ severity: "advisory", text: CANARY })] }, undefined],
      [{ coverage: { reviewed: [], skipped: [{ path: "src/a.ts", reason: CANARY }] } }, undefined],
      [{ reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false } }, undefined],
      [{ reviewer: { id: "codex", modelFamily: "openai", started: "self", implementer: "codex", sameFamilyFallback: false } }, undefined],
      [{}, null],
    ];
    for (const [changes, review] of cases) {
      const f = fixture(review);
      good(f, changes);
      expect(inspect(f, "--pr", "7")).toMatchObject({ reason: "unresolved", openBlockingFindings: 0 });
    }
  });

  test("AC1: refusals are bounded, and an unrecorded file-set head is absent", () => {
    const f = fixture();
    expect(inspect(f, "--head", "a".repeat(64))).toMatchObject({ reason: "absent", head: "a".repeat(64), mergeBase: null });
    const record = good(f);
    expect(inspect(f, "--head", f.repo)).toMatchObject({ reason: "refused", head: null, record: null });
    expect(inspect(f, "--head", f.head.slice(0, 12), "--pr", "7")).toMatchObject({ reason: "refused", head: null, pr: 7 });
    // A missing default branch refuses the evaluation; what the ledger alone says is still named.
    gitOut(f.repo, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    gitOut(f.repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
    expect(inspect(f, "--pr", "7")).toMatchObject({ reason: "refused", record, base: f.base, mergeBase: null, openBlockingFindings: null });
    upstream(f.repo, f.base);
    // Two threads at one head: no default read is right, and naming one is.
    good(f, {}, prSubject(f, 8));
    expect(inspect(f)).toMatchObject({ reason: "refused", prMode: "unspecified", pr: null, head: f.head, record: null });
    expect(inspect(f, "--pr", "8")).toMatchObject({ reason: "current", pr: 8 });
    // A damaged ledger is a refusal that names its file; the inspection does not.
    writeFileSync(ledgerPath(f.repo, { home: f.home }), "not json\n");
    expect(inspect(f, "--pr", "7")).toMatchObject({ reason: "refused", head: null });
  });

  test("a recorded file-set review is current without a merge base", () => {
    const f = fixture();
    const head = "b".repeat(64);
    good(f, {}, { kind: "file-set", head, commit: f.head } as Subject);
    expect(inspect(f, "--head", head)).toMatchObject({ reason: "current", head, base: f.head, mergeBase: null });
  });

  test("an origin that is not on GitHub is null, never a path", () => {
    const f = fixture();
    gitOut(f.repo, ["remote", "set-url", "origin", dirname(f.repo)]);
    expect(inspect(f).repository).toBeNull();
    gitOut(f.repo, ["remote", "remove", "origin"]);
    upstream(f.repo, f.base);
    expect(inspect(f).repository).toBeNull();
  });

  test("--inspect with --post is a usage error and writes nothing", () => {
    const f = fixture();
    good(f);
    const before = readFileSync(ledgerPath(f.repo, { home: f.home }));
    const calls = join(temp("arev-inspect-gh-"), "calls");
    const result = run(f.repo, { AGENTHUB_HOME: f.home, PATH: `${fakeGh(calls)}:/usr/bin:/bin` }, "gate", "--inspect", "--post");
    expect(result).toMatchObject({ code: 2, stdout: "" });
    expect(result.stderr).toContain("--inspect");
    expect(existsSync(calls) || existsSync(`${calls}.read`)).toBe(false);
    expect(readFileSync(ledgerPath(f.repo, { home: f.home }))).toEqual(before);
  });
});
