import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as core from "@staix/agent-review/core";
import { argumentError } from "@staix/mcp-stdio";
import { MCP_TOOLS } from "../src/mcp.ts";
import { appendEvent, canonicalJson } from "../src/ledger.ts";
import { ledgerEventsView } from "../src/record.ts";
import { recurrences } from "../src/recurrence.ts";
import { previousRounds } from "../src/review-rounds.ts";
import { inReviewSession } from "../src/review-git.ts";
import { fixture } from "./packet-fixture.ts";

const pr = 7, finding = "bugs:missing-check", actor = "fixture-peer";
const blocker: core.RecordFinding = { id: finding, term: "bugs", severity: "blocking", disposition: "open",
  origin: "introduced", text: "Check the input." };
const at = "2026-01-01T00:00:00Z";

// Write historical v1 records directly. New approval checks must not affect this fixture.
function historical() {
  const { dir, home, git, write, cli } = fixture();
  const commit = (content: string) => {
    write("item.ts", content);
    git("add", ".");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD").trim();
  };
  write("REVIEW.md", "[review]\nstop_after = 2\n");
  const base = commit("base");
  git("update-ref", "refs/remotes/origin/main", base);
  const sourceHead = commit("source"), head = commit("approved");
  const append = (event: core.LedgerEvent) => appendEvent(dir, event, { home });
  const seed = (sha: string, findings: core.RecordFinding[], thread = pr, patch: Partial<core.ReviewRecordV1> = {}) => {
    const record: core.ReviewRecordV1 = {
      v: 1, packet: { id: sha.padEnd(64, "0"), subject: { head: sha, pr: thread, kind: "range", base, mergeBase: base },
        units: [{ path: "item.ts" }] },
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", implementer: "codex", sameFamilyFallback: false },
      coverage: { reviewed: ["item.ts"], skipped: [] }, findings, call: { ok: true },
      verdict: findings.some(f => f.severity === "blocking" && f.disposition === "open") ? "changes_requested" : "approved",
      ...patch,
    };
    const id = core.recordId(record);
    append({ v: 1, type: "record", at, id, record });
    return id;
  };
  const snapshot = () => core.conductorSnapshot(dir, { home });
  const gate = () => core.gateReport(dir, { home, head, pr });
  const target = (sourceRecord: string, record: string) => {
    const { project, revision } = snapshot();
    return { kind: "resolve_carried", project, revision, pr, head, record, sourceHead, sourceRecord, finding,
      as: "fixed", evidence: ["item.ts:1"], rationale: "Checked the corrected input guard." } as const;
  };
  const pair = () => target(seed(sourceHead, [blocker]), seed(head, []));
  return { dir, home, base, head, sourceHead, seed, snapshot, append, gate, cli, target, pair };
}

test("#304 historical approval carries the blocker and ordinary delegated resolve still refuses both records", () => {
  const { dir, home, snapshot, gate, pair } = historical();
  const { sourceHead, sourceRecord, ...action } = pair();
  const before = snapshot();
  expect(gate()).toMatchObject({ verdict: "approved", ok: false, open: ["blocking findings are open: " + finding] });
  for (const pins of [{ head: action.head, record: action.record }, { head: sourceHead, record: sourceRecord }]) {
    expect(() => core.applyConductorAction(dir, { ...action, ...pins, kind: "resolve" },
      (_, digest) => ({ actor, instruction: "legacy", digest }), { home })).toThrow(core.Refusal);
  }
  expect(snapshot()).toEqual(before);
});

const verify = (expected: core.CarriedFindingAction, instruction = "direct-1") =>
  (request: core.CarriedFindingAction, digest: string) => {
    expect(Object.isFrozen(request) && Object.isFrozen(request.evidence)).toBe(true);
    expect(digest).toBe(createHash("sha256").update(canonicalJson(expected)).digest("hex"));
    return Bun.deepEquals(request, expected) ? { actor, instruction, digest } : undefined;
  };

test("#304 one attributed fix follows the current record across all readers, never the source or its replacement", () => {
  const { dir, home, base, seed, snapshot, gate, pair, cli } = historical();
  const action = pair();
  const { sourceHead, sourceRecord, head, record } = action;
  seed(sourceHead, [blocker], 8);
  seed(head, [], 8);
  const before = snapshot();
  const request = { ...action, revision: before.revision };
  const apply = () => core.applyCarriedFinding(dir, request, verify(request), { home });
  const result = apply();
  expect(result).toMatchObject({ status: "applied", event: {
    type: "resolve", finding, as: "fixed", pr, head, actor, by: "agent", evidence: request.evidence,
    rationale: request.rationale, delegation: { instruction: "direct-1", project: request.project, record,
      revision: before.revision, source: { record: sourceRecord, head: sourceHead } },
  } });
  expect(apply()).toEqual({ ...result, status: "already_applied" });
  expect(snapshot().events).toEqual([...before.events, result.event]);
  expect(gate().ok).toBe(true);
  const view = (sha: string, thread = pr) => ledgerEventsView(snapshot().events, sha, thread);
  expect(view(head, 8).openBlocking).toEqual([finding]);
  expect(view(sourceHead).openBlocking).toEqual([finding]);
  const rounds = () => inReviewSession({ cwd: dir, env: { ...process.env, AGENTHUB_HOME: home } }, () =>
    previousRounds(dir, { kind: "range", base, mergeBase: base, head, pr }, () => false).join("\n"));
  const recurring = () => recurrences([snapshot()], 1).find(row => row.id === finding)?.prs.map(row => row.pr);
  expect(rounds()).toContain(finding + " (blocking, fixed)");
  expect(recurring()).toEqual([8]);
  const show = cli("show", "--head", head, "--pr", String(pr), "--json");
  expect(show.status, show.stderr).toBe(0);
  expect(JSON.parse(show.stdout)).toMatchObject({ openBlocking: [], resolutions: [
    { findingId: finding, as: "fixed", actor, by: "agent", instruction: "direct-1", record },
  ] });
  const earlier = cli("export", "--to", "ares", "--record", sourceRecord);
  expect(earlier.status, earlier.stderr).toBe(0);
  expect(JSON.parse(earlier.stdout).findings[0]).toMatchObject({ id: finding, disposition: "open" });
  expect(snapshot().events).toEqual([...before.events, result.event]);

  seed(head, [], pr, { light: true });
  expect(gate().ok).toBe(false);
  expect(view(head).openBlocking).toEqual([finding]);
  expect(rounds()).toContain(finding + " (blocking, open)");
  expect(recurring()?.sort()).toEqual([7, 8]);
  const replaced = snapshot();
  expect(apply().status).toBe("already_applied");
  expect(snapshot()).toEqual(replaced);
});

test("#304 the host confirms exactly one immutable action, and a stale confirmation cannot write", () => {
  const { dir, home, pair, snapshot, seed, head } = historical();
  const action = pair();
  const before = snapshot();
  const confirm = verify(action);
  const apply = (check: Parameters<typeof core.applyCarriedFinding>[2]) => core.applyCarriedFinding(dir, action, check, { home });
  expect(() => apply(() => undefined)).toThrow(core.Refusal);
  const altered = { ...action, evidence: ["another.ts:2"] };
  expect(() => core.applyCarriedFinding(dir, altered, () =>
    ({ actor, instruction: "ref", digest: createHash("sha256").update(canonicalJson(action)).digest("hex") }), { home }))
    .toThrow(core.Refusal);
  expect(() => apply(() => ({ actor, instruction: "ref", digest: "a".repeat(64) }))).toThrow(core.Refusal);
  expect(() => apply((_, digest) => ({ actor: "person", instruction: "ref", digest }))).toThrow(core.Refusal);
  expect(() => apply((_, digest) => ({ actor, instruction: "ref", digest, other: 1 }))).toThrow(core.Refusal);
  expect(snapshot()).toEqual(before);
  let concurrent = before;
  expect(() => apply((request, digest) => {
    seed(head, [], pr, { light: true });
    concurrent = snapshot();
    return confirm(request, digest);
  })).toThrow("ledger changed");
  expect(snapshot()).toEqual(concurrent);
  const currentRevision = { ...action, revision: snapshot().revision };
  expect(() => core.applyCarriedFinding(dir, currentRevision, verify(currentRevision), { home })).toThrow(core.Refusal);
  expect(snapshot()).toEqual(concurrent);
});

test("#304 malformed, out-of-scope and incorrectly pinned actions have no fallback", () => {
  const { dir, home, pair, snapshot, base } = historical();
  const action = pair(), before = snapshot();
  for (const change of [
    { project: "other" }, { pr: 8 }, { pr: "none" }, { pr: 0 }, { head: base }, { sourceHead: base },
    { sourceHead: action.head }, { record: "0".repeat(64) }, { sourceRecord: "0".repeat(64) },
    { sourceRecord: action.sourceRecord.slice(0, 10) }, { revision: "0".repeat(64) }, { kind: "resolve" },
    { finding: "coverage:item.ts" }, { finding: "bugs:other" }, { as: "false_positive" }, { as: "accepted" },
    { as: "deferred" }, { rationale: "" }, { evidence: [] }, { evidence: ["  "] }, { evidence: Array(1) },
    { evidence: undefined }, { evidence: ["a".repeat(513)] }, { evidence: Array(17).fill("item.ts:1") },
    { actor }, { confirmed: true }, { instruction: "unsolicited" },
  ]) {
    const invalid = { ...action, ...change } as core.CarriedFindingAction;
    expect(() => core.applyCarriedFinding(dir, invalid, verify(invalid), { home })).toThrow(core.Refusal);
  }
  const getter = Object.defineProperty({ ...action }, "pr", { get() { throw new Error("getter executed"); } });
  expect(() => core.applyCarriedFinding(dir, getter, verify(action), { home })).toThrow(core.Refusal);
  expect(() => core.applyConductorAction(dir, action as unknown as core.ConductorAction, () => undefined, { home }))
    .toThrow(core.Refusal);
  expect(snapshot()).toEqual(before);
});

test("#332 AC3: a carried fix keeps requiring a matched instruction", () => {
  const { dir, home, pair, snapshot } = historical();
  const action = pair(), before = snapshot();
  const confirm = (basis: unknown) => (_: core.CarriedFindingAction, digest: string) =>
    ({ actor, instruction: "direct-1", digest, basis }) as core.ConductorConfirmation;
  for (const basis of ["reported", "guessed", null, 1n]) {
    expect(() => core.applyCarriedFinding(dir, action, confirm(basis), { home })).toThrow(core.Refusal);
  }
  expect(snapshot()).toEqual(before);
  const result = core.applyCarriedFinding(dir, action, confirm("matched"), { home });
  expect(result.event.delegation).not.toHaveProperty("basis");
  expect(core.applyCarriedFinding(dir, action, verify(action), { home }).status).toBe("already_applied");
});

test("#304 a used instruction cannot name another actor, subject, operation, rationale or evidence", () => {
  const { dir, home, pair, snapshot, sourceHead } = historical();
  const action = pair(), instruction = "direct-1";
  core.applyCarriedFinding(dir, action, verify(action), { home });
  const before = snapshot();
  for (const change of [{ sourceHead: "0".repeat(40) }, { sourceRecord: "0".repeat(64) }, { pr: 8 }, { finding: "bugs:other" },
    { evidence: ["item.ts:2"] }, { rationale: "New instruction" }, { revision: before.revision }]) {
    const altered = { ...action, ...change };
    expect(() => core.applyCarriedFinding(dir, altered, verify(altered), { home })).toThrow("Conflicting");
  }
  expect(() => core.applyCarriedFinding(dir, action, (_, digest) => ({ actor: "other", instruction, digest }), { home }))
    .toThrow("Conflicting");
  expect(() => core.applyConductorAction(dir, { kind: "decide", as: "continue", pr, record: action.sourceRecord,
    head: sourceHead, project: action.project, revision: before.revision, rationale: "Continue" },
    (_, digest) => ({ actor, instruction, digest }), { home })).toThrow("Conflicting");
  expect(snapshot()).toEqual(before);
});

test("#304 stale and ambiguous sources cannot resolve a reopened or re-reported finding", () => {
  const { dir, home, base, sourceHead, head, seed, append, snapshot, target } = historical();
  const old = seed(sourceHead, [blocker]);
  append({ v: 1, type: "resolve", at, head: sourceHead, pr, finding, as: "fixed", evidence: ["item.ts:1"] });
  const reopened = seed(base, [{ ...blocker, text: "The failure returned." }]);
  const record = seed(head, []);
  const before = snapshot();
  const stale = target(old, record);
  expect(() => core.applyCarriedFinding(dir, stale, verify(stale), { home })).toThrow("last unambiguous");
  expect(snapshot()).toEqual(before);
  // Another report can repeat the same full record ID, which is ambiguous even with both hashes.
  seed(base, [{ ...blocker, text: "The failure returned." }]);
  const ambiguous = { ...target(reopened, seed(head, [], pr, { light: true })), sourceHead: base };
  const after = snapshot();
  expect(() => core.applyCarriedFinding(dir, ambiguous, verify(ambiguous), { home })).toThrow("last unambiguous");
  expect(snapshot()).toEqual(after);
});

test("#304 the source must be in this PR and the exact latest record must be an approval omitting the ID", () => {
  const { dir, home, sourceHead, head, seed, target, snapshot } = historical();
  const reject = (action: core.CarriedFindingAction) => {
    const before = snapshot();
    expect(() => core.applyCarriedFinding(dir, action, verify(action), { home })).toThrow(core.Refusal);
    expect(snapshot()).toEqual(before);
  };
  reject(target(seed(sourceHead, [blocker], 8), seed(head, [])));
  const sourceRecord = seed(sourceHead, [blocker]);
  reject(target(sourceRecord, seed(head, [{ ...blocker, id: "bugs:other" }])));
  reject(target(sourceRecord, seed(head, [{ ...blocker, severity: "advisory" }])));
  reject(target(sourceRecord, seed(head, [], pr, { call: { ok: false } })));
  reject(target(sourceRecord, seed(head, [], pr, { incomplete: "no coverage" })));
  const sameHead = seed(head, [blocker]);
  reject({ ...target(sameHead, seed(head, [])), sourceHead: head });
});

test("#304 ordinary settlements and nonblocking debt survive an explicit request", () => {
  const { dir, home, sourceHead, head, seed, target, append, snapshot } = historical();
  for (const source of [{ ...blocker, severity: "advisory" }, { ...blocker, origin: "pre_existing" }, blocker] as const) {
    const earlier = seed(sourceHead, [source]);
    const selected = seed(head, []);
    if (source === blocker) append({ v: 1, type: "resolve", at, pr, head: sourceHead, as: "accepted", finding, by: "person" });
    const action = target(earlier, selected);
    const before = snapshot();
    expect(() => core.applyCarriedFinding(dir, action, verify(action), { home })).toThrow("open blocker");
    expect(snapshot()).toEqual(before);
  }
});

test("#304 one fix never clears an independent blocker or the latched rounds stop", () => {
  const { dir, home, sourceHead, head, base, seed, target, gate, snapshot } = historical();
  const source = seed(sourceHead, [blocker]);
  const other = "bugs:second-check";
  const otherRecord = seed(base, [{ ...blocker, id: other }]);
  const selected = seed(head, []);
  const action = target(source, selected);
  core.applyCarriedFinding(dir, action, verify(action), { home });
  expect(gate().open).toEqual([expect.stringContaining("review stopped"), "blocking findings are open: " + other]);
  const second = { ...target(otherRecord, selected), sourceHead: base, finding: other };
  core.applyCarriedFinding(dir, second, verify(second, "direct-2"), { home });
  expect(gate()).toMatchObject({ ok: false, open: [expect.stringContaining("review stopped")] });
  expect(core.roundSignal(snapshot().events, pr, 2).latched).toBe(true);
});

test("#304 a CLI or MCP caller cannot supply the host proof", () => {
  const { pair, cli, snapshot } = historical();
  const action = pair(), before = snapshot();
  const result = cli("resolve", finding, "--as", "fixed", "--pr", String(pr), "--head", action.head,
    "--record", action.record, "--source-record", action.sourceRecord, "--instruction", "direct-1", "--evidence", "item.ts:1");
  expect(result.status).not.toBe(0);
  const schema = MCP_TOOLS.find(tool => tool.name === "arev_resolve")!.inputSchema;
  const args = { finding, as: "fixed", evidence: ["item.ts:1"] };
  expect(argumentError(args, schema)).toBeUndefined();
  for (const key of ["actor", "instruction", "sourceRecord", "sourceHead", "delegation", "digest"]) {
    expect(argumentError({ ...args, [key]: "test" }, schema)).toContain("unknown argument");
  }
  expect(snapshot()).toEqual(before);
});

test("#304 appending an identical approval cannot revive consent by reusing a content hash", () => {
  const { dir, home, head, seed, pair, gate } = historical();
  const action = pair();
  core.applyCarriedFinding(dir, action, verify(action), { home });
  expect(gate().ok).toBe(true);
  expect(seed(head, [])).toBe(action.record);
  expect(gate().ok).toBe(false);
});

test("#304 both record IDs must match their contents under lock", () => {
  const { dir, home, head, seed, snapshot, pair, append, target } = historical();
  const action = pair();
  const [source, current] = snapshot().events;
  if (source?.type !== "record" || current?.type !== "record") throw new Error("Missing historical pair");
  const forged = "3".repeat(64);
  append({ ...current, id: forged });
  const invalid = target(action.sourceRecord, forged);
  const before = snapshot();
  expect(() => core.applyCarriedFinding(dir, invalid, verify(invalid), { home })).toThrow(core.Refusal);
  expect(snapshot()).toEqual(before);

  const other = "4".repeat(64);
  append({ ...source, id: other });
  const invalidSource = target(other, seed(head, []));
  const after = snapshot();
  expect(() => core.applyCarriedFinding(dir, invalidSource, verify(invalidSource), { home })).toThrow(core.Refusal);
  expect(snapshot()).toEqual(after);
});
