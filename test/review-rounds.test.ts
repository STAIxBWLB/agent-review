import { expect, test } from "bun:test";
import { recordId, type LedgerEvent, type ReviewRecordV1 } from "../src/ledger.ts";
import { DEFAULT_STOP_AFTER } from "../src/review-md.ts";
import { renderRoundSignal, repeatedDecision, roundSignal } from "../src/review-rounds.ts";

const at = "2026-01-01T00:00:00Z";
function rec(head: string, ids: string[], verdict: "approved" | "changes_requested" = "changes_requested", pr = 7): LedgerEvent {
  const record: ReviewRecordV1 = {
    v: 1, packet: { id: "c".repeat(64), subject: { head: head.repeat(40), pr } },
    reviewer: { id: "r", modelFamily: "f", started: "manual", sameFamilyFallback: false },
    coverage: { reviewed: [], skipped: [] }, verdict, call: { ok: true },
    findings: ids.map(id => ({ id, term: "bugs" as const, severity: "blocking" as const, disposition: "open" as const, origin: "introduced" as const, path: `${id}.ts`, text: "t" })),
  };
  return { v: 1, type: "record", at, id: recordId(record), record };
}

test("five changes_requested heads whose last two add new blocking ids stop at the default", () => {
  const events = ["1", "2", "3", "4", "5"].map(head => rec(head, [`bugs:n${head}`]));
  expect(DEFAULT_STOP_AFTER).toBe(5);
  expect(roundSignal(events, 7, DEFAULT_STOP_AFTER)).toEqual({ round: 5, changesRequested: 5, stop: true, latched: true, blockingIds: 5,
    paths: ["bugs:n1.ts", "bugs:n2.ts", "bugs:n3.ts", "bugs:n4.ts", "bugs:n5.ts"] });
  expect(roundSignal(events.slice(0, 4), 7, DEFAULT_STOP_AFTER).stop).toBe(false);
});

test("converging rounds do not stop: the last head repeats an earlier id", () => {
  const events = [...["1", "2", "3", "4"].map(head => rec(head, [`bugs:n${head}`])), rec("5", ["bugs:n1"])];
  expect(roundSignal(events, 7, 5)).toMatchObject({ changesRequested: 5, stop: false });
});

test("an id from an earlier record of a re-reviewed head still counts as named", () => {
  const events = [rec("0", ["bugs:old"]), rec("0", [], "approved"), ...["1", "2", "3", "4"].map(head => rec(head, [`bugs:n${head}`])),
    rec("5", ["bugs:old"])];
  expect(roundSignal(events, 7, 5)).toMatchObject({ changesRequested: 5, stop: false, blockingIds: 5 });
});

test("a head is new-blocking by its last record: a re-review that swaps a new id for a repeated one leaves an earlier stop latched", () => {
  const events = [...["1", "2", "3", "4"].map(head => rec(head, [`bugs:n${head}`])), rec("5", ["bugs:n5"]), rec("5", ["bugs:n4"])];
  expect(roundSignal(events, 7, 5)).toMatchObject({ changesRequested: 5, stop: false, latched: true, blockingIds: 5 });
});

test("an advisory id raised to blocking on a later head is not new", () => {
  const advisory = rec("1", ["bugs:a"]);
  if (advisory.type === "record") advisory.record.findings[0]!.severity = "advisory";
  const events = [advisory, rec("2", ["bugs:b"]), rec("3", ["bugs:a"])];
  // #196: the advisory-only head is not a round, whatever its verdict.
  expect(roundSignal(events, 7, 3)).toMatchObject({ changesRequested: 2, stop: false, blockingIds: 2 });
});

test("approved heads and other PRs are not counted, and a re-reviewed head is judged by its last record", () => {
  const events = [rec("1", ["bugs:a"]), rec("2", [], "approved"), rec("3", ["bugs:b"]), rec("9", ["bugs:x"], "changes_requested", 8),
    rec("4", ["bugs:c"]), rec("2", ["bugs:d"])];
  expect(roundSignal(events, 7, 4)).toEqual({ round: 4, changesRequested: 4, stop: true, latched: true, blockingIds: 4,
    paths: ["bugs:a.ts", "bugs:b.ts", "bugs:c.ts", "bugs:d.ts"] });
  expect(roundSignal(events.slice(0, 5), 7, 3)).toMatchObject({ changesRequested: 3, stop: true });
  expect(roundSignal(events.slice(0, 5), 7, 4)).toMatchObject({ changesRequested: 3, stop: false });
});

test("a decision resets only its PR in ledger order, even when the next review reuses a head and finding", () => {
  const events = ["1", "2", "3", "4", "5"].map(head => rec(head, [`bugs:n${head}`]));
  events.push(rec("6", [], "approved"));
  const decision = { v: 1, type: "decision", at, pr: 8, as: "continue", rationale: "Reviewed scope" } as const;
  events.push(decision);
  expect(roundSignal(events, 7, 5)).toMatchObject({ round: 6, stop: false, latched: true });
  events.push({ ...decision, pr: 7 });
  expect(roundSignal(events, 7, 5)).toMatchObject({ round: 0, changesRequested: 0, stop: false, latched: false });
  events.push(rec("5", ["bugs:n5"]));
  expect(roundSignal(events, 7, 5)).toMatchObject({ round: 1, changesRequested: 1, blockingIds: 1, latched: false });
  events.push(rec("7", ["bugs:n7"]));
  expect(roundSignal(events, 7, 2)).toMatchObject({ round: 2, changesRequested: 2, blockingIds: 2, latched: true });
});

test("#196 AC2: an old changes_requested record without a blocking finding is not a round", () => {
  const empty = rec("1", []);
  const settled = rec("2", ["bugs:s"]);
  if (settled.type === "record") settled.record.findings[0]!.disposition = "fixed";
  const events = [empty, settled, rec("3", ["bugs:a"]), rec("4", ["bugs:b"])];
  expect(roundSignal(events, 7, 3)).toMatchObject({ round: 4, changesRequested: 2, stop: false, latched: false });
  expect(roundSignal(events, 7, 2)).toMatchObject({ changesRequested: 2, stop: true });
});

test("#197 AC2: a record that reviewed no path on a packet with units is not a round", () => {
  const blind = (head: string, id: string): LedgerEvent => {
    const event = rec(head, [id]);
    if (event.type === "record") event.record.packet.units = [{ path: `${id}.ts`, status: "M", insertions: 1, deletions: 0 }];
    return event;
  };
  const events = [rec("1", ["bugs:a"]), blind("2", "bugs:b"), blind("3", "bugs:c"), rec("4", ["bugs:d"])];
  expect(roundSignal(events, 7, 3)).toMatchObject({ round: 2, changesRequested: 2, stop: false, latched: false });
  // The stored flag decides too, whatever the coverage says.
  const flagged = rec("5", ["bugs:e"]);
  if (flagged.type === "record") flagged.record.incomplete = "no coverage";
  expect(roundSignal([...events, flagged], 7, 3)).toMatchObject({ round: 2, changesRequested: 2 });
});

function resolve(head: string, finding: string, as: "accepted" | "false_positive" | "fixed", pr: number | null = 7): LedgerEvent {
  return { v: 1, type: "resolve", at, head: head.repeat(40), finding, as, ...(pr === null ? {} : { pr }) };
}

test("#283 an explicitly delegated no-PR resolution does not settle a numbered PR sharing its head", () => {
  const local = { ...resolve("1", "bugs:a", "accepted", null), by: "agent", actor: "pilot",
    delegation: { project: "fixture", instruction: "local-1", digest: "d".repeat(64), revision: "e".repeat(64), record: "f".repeat(64) } } as const;
  const events = [rec("1", ["bugs:a"]), local, rec("2", ["bugs:b"])];
  expect(roundSignal(events, 7, 2)).toMatchObject({ changesRequested: 2, latched: true });
});

test("#283 round settlement requires the delegated record in the current settling window", () => {
  const first = rec("1", ["bugs:a"]) as Extract<LedgerEvent, { type: "record" }>;
  const acceptance = { ...resolve("1", "bugs:a", "accepted"), by: "agent", actor: "pilot",
    delegation: { project: "fixture", instruction: "accept-1", digest: "d".repeat(64), revision: "e".repeat(64), record: first.id } } as const;
  const next = rec("2", ["bugs:b"]);
  expect(roundSignal([first, acceptance, next], 7, 2).changesRequested).toBe(1);
  const replacement = rec("1", ["bugs:a", "bugs:c"]);
  const events = [first, replacement, acceptance, resolve("1", "bugs:c", "accepted"), next];
  expect(roundSignal(events, 7, 2).changesRequested).toBe(2);
});

test("#205 AC1: a head whose blockers were all accepted before the next record is not a round", () => {
  const events = [rec("1", ["bugs:a", "bugs:b"]), resolve("1", "bugs:a", "accepted"), resolve("1", "bugs:b", "false_positive", null),
    rec("2", ["bugs:c"])];
  const pr = events[2]!;
  expect(pr.type === "resolve" && !("pr" in pr)).toBe(true);
  // A resolve without a PR settles by its head.
  expect(roundSignal(events, 7, 2)).toMatchObject({ round: 2, changesRequested: 1, stop: false, latched: false });
});

test("#205 AC2: an unresolved or fixed blocker still counts", () => {
  const partly = [rec("1", ["bugs:a", "bugs:b"]), resolve("1", "bugs:a", "accepted"), rec("2", ["bugs:c"])];
  expect(roundSignal(partly, 7, 2)).toMatchObject({ changesRequested: 2, stop: true });
  const fixed = [rec("1", ["bugs:a"]), resolve("1", "bugs:a", "fixed"), rec("2", ["bugs:c"])];
  expect(roundSignal(fixed, 7, 2)).toMatchObject({ changesRequested: 2, stop: true });
  const otherPr = [rec("1", ["bugs:a"]), resolve("9", "bugs:a", "accepted", 8), rec("2", ["bugs:c"])];
  expect(roundSignal(otherPr, 7, 2)).toMatchObject({ changesRequested: 2, stop: true });
  // The last resolve of a blocker counts: accepted, then fixed, is not settled.
  const reopened = [rec("1", ["bugs:a"]), resolve("1", "bugs:a", "accepted"), resolve("1", "bugs:a", "fixed"), rec("2", ["bugs:c"])];
  expect(roundSignal(reopened, 7, 2)).toMatchObject({ changesRequested: 2, stop: true });
  // A resolve scoped to another PR does not settle a blocker on a shared head and id.
  const sharedHead = [rec("1", ["bugs:a"]), resolve("1", "bugs:a", "accepted", 8), rec("2", ["bugs:c"])];
  expect(roundSignal(sharedHead, 7, 2)).toMatchObject({ changesRequested: 2, stop: true });
});

test("#205 AC3: a resolve after the next record changes nothing, and a fired stop stays latched", () => {
  const late = [rec("1", ["bugs:a"]), rec("2", ["bugs:c"]), resolve("1", "bugs:a", "accepted")];
  expect(roundSignal(late, 7, 2)).toMatchObject({ changesRequested: 2, stop: true, latched: true });
  // Below the threshold, a late resolve naming the earlier head does not settle the same id recurring on the pending head.
  const recurring = [rec("1", ["bugs:a"]), rec("2", ["bugs:a"]), resolve("1", "bugs:a", "accepted")];
  expect(roundSignal(recurring, 7, 3)).toMatchObject({ changesRequested: 2, stop: false, latched: false });
  // An incomplete record is not a round but still ends the settling window.
  const blind = rec("2", ["bugs:b"]);
  if (blind.type === "record") blind.record.incomplete = "no coverage";
  const afterBlind = [rec("1", ["bugs:a"]), blind, resolve("1", "bugs:a", "accepted"), rec("3", ["bugs:c"])];
  expect(roundSignal(afterBlind, 7, 2)).toMatchObject({ changesRequested: 2, stop: true, latched: true });
  const fired = [rec("1", ["bugs:a"]), rec("2", ["bugs:c"]), resolve("2", "bugs:c", "accepted")];
  expect(roundSignal(fired, 7, 2)).toMatchObject({ changesRequested: 2, stop: true, latched: true });
});

test("issue #233: after a decision the round text states the totals, and a repeated decision is found", () => {
  const decide = (as: "continue" | "narrow", pr = 7, when = at): LedgerEvent => ({ v: 1, type: "decision", at: when, pr, as, rationale: "r" });
  const blind = rec("8", ["bugs:x"]);
  if (blind.type === "record") blind.record.incomplete = "no coverage";
  const before = [rec("1", ["bugs:a"]), rec("1", ["bugs:a"]), rec("2", ["bugs:b"]), blind, rec("9", ["bugs:c"], "changes_requested", 8)];
  // AC1
  expect(renderRoundSignal([...before, decide("continue", 8)], 7, 5)).toEqual(["Review round 2 for PR 7."]);
  expect(renderRoundSignal([...before, decide("continue"), decide("narrow"), rec("3", ["bugs:d"])], 7, 5)).toEqual([
    "Review round 1 for PR 7.",
    "In total, heads reviewed: 3, decisions recorded: 2. The round number restarts at each decision.",
  ]);
  // AC3
  expect(repeatedDecision([...before, decide("continue", 7, "t1"), decide("continue", 8, "t2")], 7, "continue")).toBe("t1");
  expect(repeatedDecision([...before, decide("continue")], 7, "narrow")).toBeUndefined();
  expect(repeatedDecision([...before, decide("continue")], 8, "continue")).toBeUndefined();
  expect(repeatedDecision([...before, decide("continue"), rec("3", ["bugs:d"])], 7, "continue")).toBeUndefined();
  expect(repeatedDecision([], 7, "continue")).toBeUndefined();
});
