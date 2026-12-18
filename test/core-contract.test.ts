/**
 * Issue #201: a consumer that loads agent-review by range relies on `CORE_CONTRACT`. This test records the observable
 * output of the consumer-facing core calls on a fixed fixture, keyed by the contract major. A changed or removed value
 * fails while the major stays; an added field does not, because a range consumer ignores fields it does not read.
 * When a change is meant, bump the major and regenerate the snapshot with `AREV_CONTRACT_WRITE=1 bun test
 * test/core-contract.test.ts`; the write is refused while the major stays and existing output changed.
 *
 * Derived identities (record and packet ids are content hashes) change with any added field, so the test checks that
 * each id is the hash of its content and that every reference names it, then compares a placeholder. Event timestamps
 * are checked for presence and ISO format and compared as a placeholder.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as core from "@staix/agent-review/core";
import manifest from "../package.json";
import { fixture } from "./packet-fixture.ts";

test("package.json coreContract matches the runtime export", () => {
  expect(manifest.coreContract).toBe(core.CORE_CONTRACT);
});

// #311: a host reads the version the README states, so it must be the one the manifest declares.
test("#311 the README states the contract version package.json declares", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  expect(/`CORE_CONTRACT` is `"(\d+\.\d+\.\d+)"/.exec(readme)?.[1], "README does not state `CORE_CONTRACT` is \"x.y.z\"").toBe(manifest.coreContract);
});

/**
 * #311: a host gates a capability on a range the README states, so the range is read from the README rather than
 * restated here. Each paragraph names the major that added the API with its floor minor, then the current contract
 * major; any other major, newer or older, is refused because the host has nothing to check it against.
 */
function statedRange(lead: string): { major: number; minor: number; latest: number } {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const start = readme.indexOf(lead);
  expect(start, `README does not open with "${lead}"`).toBeGreaterThan(-1);
  // The README wraps its prose, so the paragraph is compared with its line breaks folded.
  const paragraph = readme.slice(start, readme.indexOf("\n\n", start)).replace(/\s+/g, " ");
  const found = /major (\d+) at minor (\d+) or later, or (?:for|with) major (\d+)/.exec(paragraph);
  if (found === null) throw new Error(`the README paragraph starting "${lead}" does not state a supported range`);
  return { major: Number(found[1]), minor: Number(found[2]), latest: Number(found[3]) };
}

/** The range test a host runs before importing the API, without its capability checks. */
function inRange(range: { major: number; minor: number; latest: number }, contract: string): boolean {
  const [major, minor] = contract.split(".").map(Number);
  return (major === range.major && minor! >= range.minor) || major === range.latest;
}

test("#304 the host enables carried fixes only with a compatible declared and loaded capability", () => {
  const range = statedRange("Enable this operation only with core");
  // `applyCarriedFinding` arrived in 3.3.0, and the README must name the major the contract is at today.
  expect({ major: range.major, minor: range.minor }, "3.3.0 added the carried-fix API").toEqual({ major: 3, minor: 3 });
  expect(range.latest, "the README must name the major package.json's coreContract is at").toBe(Number(manifest.coreContract.split(".")[0]));
  const supports = (contract: string, loaded: Partial<typeof core>) => inRange(range, contract) && loaded.CORE_CONTRACT === contract &&
    typeof loaded.conductorSnapshot === "function" && typeof loaded.applyCarriedFinding === "function";
  expect(supports(manifest.coreContract, core)).toBe(true);
  expect(inRange(range, "3.3.0")).toBe(true);
  expect(inRange(range, "3.2.0")).toBe(false);
  // A major the README does not name is refused in both directions, whatever the contract is at today.
  expect(inRange(range, "5.0.0")).toBe(false);
  expect(inRange(range, "2.9.0")).toBe(false);
  expect(supports(manifest.coreContract, { ...core, applyCarriedFinding: undefined })).toBe(false);
  expect(supports(manifest.coreContract, { ...core, CORE_CONTRACT: undefined })).toBe(false);
});

test("#283 a host detects the additive API, verifies one frozen request and recognizes its receipt", () => {
  const range = statedRange("Before loading this feature");
  // `applyConductorAction` arrived in 3.2.0, and the README must name the major the contract is at today.
  expect({ major: range.major, minor: range.minor }, "3.2.0 added the conductor API").toEqual({ major: 3, minor: 2 });
  expect(range.latest, "the README must name the major package.json's coreContract is at").toBe(Number(manifest.coreContract.split(".")[0]));
  expect(inRange(range, manifest.coreContract)).toBe(true);
  expect(inRange(range, "3.2.0")).toBe(true);
  expect(inRange(range, "3.1.0")).toBe(false);
  expect(inRange(range, "5.0.0")).toBe(false);
  expect(inRange(range, "2.9.0")).toBe(false);
  expect(core.CORE_CONTRACT).toBe(manifest.coreContract);
  expect(typeof core.applyConductorAction).toBe("function");
  expect(typeof core.conductorSnapshot).toBe("function");
  const { dir, home, git, write } = fixture();
  write("REVIEW.md", "Review the change.\n");
  git("add", "REVIEW.md");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  write("item.ts", "export const item = 0;\n");
  git("add", "item.ts");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD").trim();
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  try {
    const bundle = core.buildPacket(dir, { kind: "range", base, head });
    core.appendPacketEvent(dir, bundle, core.packetSettings(dir, bundle));
    const finding = "bugs:contract";
    const record = core.recordReview(dir, {
      v: 1, packet: { id: bundle.packet.id, subject: { head } },
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", implementer: "codex", sameFamilyFallback: false },
      coverage: { reviewed: ["item.ts"], skipped: [] },
      findings: [{ id: finding, term: "bugs", severity: "blocking", disposition: "open", origin: "introduced", text: "Check item." }],
      verdict: "changes_requested", call: { ok: true },
    }, { label: "fixture" });
    const { project, revision, events } = core.conductorSnapshot(dir);
    const action = { project, revision, head, pr: "none", kind: "resolve", record: record.id, finding,
      as: "fixed", evidence: ["item.ts:1"] } as const satisfies core.ConductorAction;
    const verify = (request: core.ConductorAction, digest: string): core.ConductorConfirmation | undefined => {
      expect(Object.isFrozen(request)).toBe(true);
      if (request.kind !== "resolve" || !Bun.deepEquals(request, action)) return;
      expect(Object.isFrozen(request.evidence)).toBe(true);
      return { actor: "fixture-peer", instruction: "fixture-ref", digest };
    };
    expect(() => core.applyConductorAction(dir, { ...action, evidence: ["other:2"] }, verify)).toThrow(core.Refusal);
    expect(core.readLedger(dir)).toEqual(events);
    const result: core.ConductorResult = core.applyConductorAction(dir, action, verify);
    expect(result.status).toBe("applied");
    expect(result.event).toMatchObject({ type: "resolve", by: "agent", actor: "fixture-peer", finding,
      delegation: { instruction: "fixture-ref", record: record.id, project, revision } });
    expect(core.applyConductorAction(dir, action, verify)).toEqual({ ...result, status: "already_applied" });
    expect(core.readLedger(dir)).toEqual([...events, result.event]);
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
  }
});

const SNAPSHOT = new URL("./fixtures/core-contract.json", import.meta.url);
const FIXED_DATE = "2026-01-01T00:00:00+0000";

/** The paths where `actual` drops or changes a value `expected` holds. Keys `actual` adds are allowed. */
export function contractDrift(expected: unknown, actual: unknown, path = "$"): string[] {
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(expected) !== Array.isArray(actual)) return [path];
    if (Array.isArray(expected) && expected.length !== (actual as unknown[]).length) return [`${path}.length`];
    return Object.entries(expected).flatMap(([key, value]) =>
      contractDrift(value, (actual as Record<string, unknown>)[key], `${path}.${key}`));
  }
  return Object.is(expected, actual) ? [] : [path];
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Replace every `at` (after checking it is an ISO instant) and every derived identity with a placeholder. */
function stable(value: unknown, identities: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map(item => stable(item, identities));
  if (typeof value === "string") return identities.get(value) ?? value;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (key !== "at") return [key, stable(item, identities)];
    expect(typeof item === "string" && ISO.test(item), `event at must be an ISO instant, got ${String(item)}`).toBe(true);
    return [key, "<at>"];
  }));
}

function observe() {
  const dates = { GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE };
  const { dir, home, git, write } = fixture(dates);
  const previous = { home: process.env.AGENTHUB_HOME, author: process.env.GIT_AUTHOR_DATE, committer: process.env.GIT_COMMITTER_DATE };
  write("REVIEW.md", "# Review rules\n");
  git("add", "REVIEW.md");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  git("update-ref", "refs/remotes/origin/main", base);
  write("feature.ts", "export const ready = true;\n");
  git("add", "feature.ts");
  git("commit", "-qm", "feature");
  const head = git("rev-parse", "HEAD").trim();
  process.env.AGENTHUB_HOME = home;
  try {
    const bundle = core.buildPacket(dir, { kind: "range", base, head });
    core.appendPacketEvent(dir, bundle, core.packetSettings(dir, bundle));
    const finding = "bugs:feature-validation";
    const recorded = core.recordReview(dir, {
      v: 1,
      packet: { id: bundle.packet.id, subject: { head } },
      reviewer: { id: "claude", modelFamily: "claude", started: "self", implementer: "codex", sameFamilyFallback: false },
      coverage: { reviewed: ["feature.ts"], skipped: [] },
      findings: [{ id: finding, term: "bugs", severity: "blocking", disposition: "open", origin: "introduced",
        text: "Verify the feature readiness check." }],
      verdict: "changes_requested",
      call: { ok: true },
    }, { label: "fixture" });
    const recordEvent = core.readLedger(dir).at(-1);
    const gateBefore = core.gateReport(dir, { head });
    const resolved = core.resolveFinding(dir, finding, { as: "fixed", rationale: "settled by the approval in hub task 1", head, person: false });
    const resolveEvent = core.readLedger(dir).at(-1);
    const gateAfter = core.gateReport(dir, { head });
    const rounds = ["1", "2", "3"].map(n => {
      const record = { ...(recordEvent?.type === "record" ? recordEvent.record : ({} as never)),
        packet: { ...bundle.packet, subject: { ...bundle.packet.subject, head: n.repeat(40), pr: 7 } },
        findings: [{ id: `bugs:n${n}`, term: "bugs", severity: "blocking", disposition: "open", origin: "introduced", text: "t" }] } as core.ReviewRecordV1;
      return { v: 1, type: "record", at: "2026-01-01T00:00:00Z", id: core.recordId(record), record } as const;
    });
    // The identity relationships a consumer relies on, checked before the ids are replaced by placeholders.
    if (recordEvent?.type !== "record" || resolveEvent?.type !== "resolve") throw new Error("the fixture did not write a record and a resolve");
    expect(recordEvent.id).toBe(core.recordId(recordEvent.record));
    expect(recorded.id).toBe(recordEvent.id);
    expect(gateBefore.record).toBe(recordEvent.id);
    expect(gateAfter.record).toBe(recordEvent.id);
    expect(recordEvent.record.packet.id).toBe(bundle.packet.id);
    expect(resolveEvent.head).toBe(head);
    const identities = new Map([[recordEvent.id, "<recordId>"], [bundle.packet.id, "<packetId>"],
      ...rounds.map((round, index) => [round.id, `<roundRecordId:${index}>`] as const)]);
    return stable({
      contract: core.CORE_CONTRACT,
      recordReview: { returned: recorded, event: recordEvent },
      resolveFinding: { returned: resolved, event: resolveEvent },
      gateReport: { before: gateBefore, after: gateAfter },
      roundSignal: { below: core.roundSignal(rounds, 7, 5), stopped: core.roundSignal(rounds, 7, 3),
        // #205: a head whose blocker was accepted before the next record is not a round.
        settled: core.roundSignal([rounds[0]!, { v: 1, type: "resolve", at: "2026-01-01T00:00:00Z", head: "1".repeat(40),
          finding: "bugs:n1", as: "accepted", pr: 7 }, rounds[1]!], 7, 2) },
    }, identities) as Record<string, unknown> & { contract: string };
  } finally {
    for (const [key, value] of [["AGENTHUB_HOME", previous.home], ["GIT_AUTHOR_DATE", previous.author], ["GIT_COMMITTER_DATE", previous.committer]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("#201 AC1: the consumer-facing core output matches the snapshot for this CORE_CONTRACT major", () => {
  const actual = observe();
  const expected = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { contract: string };
  const major = (version: string) => version.split(".")[0];
  const sameMajor = major(actual.contract) === major(expected.contract);
  const { contract: _expected, ...expectedOutput } = expected;
  const { contract: _actual, ...actualOutput } = actual;
  const drift = sameMajor ? contractDrift(expectedOutput, actualOutput) : [];
  // The baseline is compared before any write: regeneration within a major only ever adds fields.
  if (process.env.AREV_CONTRACT_WRITE === "1" && drift.length === 0) writeFileSync(SNAPSHOT, JSON.stringify(actual, null, 2) + "\n");
  else expect(sameMajor, "CORE_CONTRACT's major moved: regenerate the snapshot with AREV_CONTRACT_WRITE=1 (see the file header)").toBe(true);
  expect(drift, "core output changed within the same CORE_CONTRACT major: restore the previous output, or bump the major for an intentional break and regenerate").toEqual([]);
});

test("#201 AC1: an added optional field on the record keeps the comparison green, because ids are compared by relationship", () => {
  const baseline = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { recordReview: { event: { id: string; record: Record<string, unknown> } } };
  expect(baseline.recordReview.event.id).toBe("<recordId>");
  const extended = structuredClone(baseline) as typeof baseline;
  extended.recordReview.event.record.newOptional = true;
  expect(contractDrift(baseline, extended)).toEqual([]);
  // A renamed or removed timestamp still fails: the placeholder keeps the key in the comparison.
  const untimed = structuredClone(baseline) as Record<string, any>;
  delete untimed.recordReview.event.at;
  expect(contractDrift(baseline, untimed)).toEqual(["$.recordReview.event.at"]);
});

test("#201 AC1: contractDrift fails a changed or removed value and allows an added field", () => {
  const recorded = { record: { reviewer: { modelFamily: "anthropic", started: "self" }, findings: [{ id: "a" }] } };
  expect(contractDrift(recorded, { record: { reviewer: { modelFamily: "anthropic", started: "self", model: "m" }, findings: [{ id: "a" }] }, extra: 1 })).toEqual([]);
  expect(contractDrift(recorded, { record: { reviewer: { modelFamily: "claude", started: "self" }, findings: [{ id: "a" }] } }))
    .toEqual(["$.record.reviewer.modelFamily"]);
  expect(contractDrift(recorded, { record: { reviewer: { modelFamily: "anthropic" }, findings: [{ id: "a" }] } }))
    .toEqual(["$.record.reviewer.started"]);
  expect(contractDrift(recorded, { record: { reviewer: { modelFamily: "anthropic", started: "self" }, findings: [] } }))
    .toEqual(["$.record.findings.length"]);
});
