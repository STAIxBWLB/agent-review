/**
 * Issue #201: a consumer that loads agent-review by range relies on `CORE_CONTRACT`. This test records the observable
 * output of the consumer-facing core calls on a fixed fixture, keyed by the contract major. A changed or removed value
 * fails while the major stays; an added field does not, because a range consumer ignores fields it does not read.
 * When a change is meant, bump the major and regenerate the snapshot with `AREV_CONTRACT_WRITE=1 bun test
 * test/core-contract.test.ts`.
 */
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as core from "@staix/agent-review/core";
import { fixture } from "./packet-fixture.ts";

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

/** Drop the wall-clock `at` of every event so the output is a function of the fixture alone. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "at").map(([key, item]) => [key, stable(item)]));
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
    return stable({
      contract: core.CORE_CONTRACT,
      recordReview: { returned: recorded, event: recordEvent },
      resolveFinding: { returned: resolved, event: resolveEvent },
      gateReport: { before: gateBefore, after: gateAfter },
      roundSignal: { below: core.roundSignal(rounds, 7, 5), stopped: core.roundSignal(rounds, 7, 3) },
    }) as Record<string, unknown> & { contract: string };
  } finally {
    for (const [key, value] of [["AGENTHUB_HOME", previous.home], ["GIT_AUTHOR_DATE", previous.author], ["GIT_COMMITTER_DATE", previous.committer]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("#201 AC1: the consumer-facing core output matches the snapshot for this CORE_CONTRACT major", () => {
  const actual = observe();
  if (process.env.AREV_CONTRACT_WRITE === "1") writeFileSync(SNAPSHOT, JSON.stringify(actual, null, 2) + "\n");
  const expected = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { contract: string };
  const major = (version: string) => version.split(".")[0];
  // A major bump is the one way to change recorded output; the snapshot is then regenerated for the new major.
  expect(major(actual.contract), "CORE_CONTRACT's major moved: regenerate the snapshot (see the file header)").toBe(major(expected.contract));
  const { contract: _expected, ...expectedOutput } = expected;
  const { contract: _actual, ...actualOutput } = actual;
  expect(contractDrift(expectedOutput, actualOutput), "core output changed within the same CORE_CONTRACT major").toEqual([]);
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
