import { deniedReportPath } from "./deny.ts";
import { frame } from "./frame.ts";
import { delegationMatchesRecord, keepDescription, readLedger, recordIncomplete, secretShaped, shown, withholdSecrets, type LedgerEvent, type RecordFinding } from "./ledger.ts";
import type { PacketSubject } from "./packet.ts";
import { reviewGit } from "./review-git.ts";
import { replayWithoutDelegations } from "./view.ts";

export const impactGuidance = [
  "A finding is blocking only when you verify it and a realistic caller or user meets it in a supported flow, causing a wrong result, data loss, a broken documented contract, or a crossed security boundary. Start the finding text with the user or caller who meets it and the documented flow they are in.",
  "Before reporting a new blocker, check the strongest reason it could be wrong, such as a caller guard, an input invariant or an explicit contract exception.",
  "Trace a reachable input through the relevant check. State the expected and actual behavior and cite the narrowest supporting location or check. A source trace can establish the failure. Claim a command ran only if you ran it.",
  "Do not drop a suspected defect because it may be intended. Omit a new suspicion if the evidence disproves it. If a material condition remains uncertain, report it as advisory within the cap and say what you checked and what would settle it. With a zero cap, omit it.",
  "For a blocker already held by this PR, keep its exact id and answer it with evidence or leave it open.",
].join("\n");
export const advisoryCapGuidance = "The advisory cap never changes a finding's severity. Drop the weakest advisory finding instead.";
/** #303: the same rule `assertApprovalObligations` enforces, so a reviewer is told before the report is refused. */
export const approvalGuidance = "An approval is refused while a blocking finding this PR already holds stays open: report it open under verdict changes_requested, or report it fixed or false_positive with the evidence that settles it.";

const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function changedPaths(cwd: string, before: string, head: string, withheldSide: (path: string) => boolean): string[] {
  if (!fullOid.test(before) || !fullOid.test(head)) return ["The last reviewed head is unavailable."];
  const diff = reviewGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", before, head, "--"]);
  if (diff.status !== 0) return ["The last reviewed head is unavailable for a path comparison."];
  // Git may list a rename as a deletion and an addition. Screen each name just as the packet screens each side.
  const paths = diff.stdout.split("\0").filter(path => path && !deniedReportPath(path) && !withheldSide(path));
  return ["Paths changed since the last reviewed head:", ...(paths.length === 0 ? ["> (none visible)"] : paths.map(frame))];
}

export function previousRounds(cwd: string, subject: PacketSubject, withheldSide: (path: string) => boolean): string[] {
  const pr = subject.pr;
  if (pr === undefined) return [];
  const events = readLedger(cwd);
  // A later report can omit an id. Select the PR's last record before carrying any dispositions forward.
  const last = events.findLast(event => event.type === "record" && event.record.packet.subject.pr === pr);
  if (last?.type !== "record") return [];
  const lastHead = last.record.packet.subject.head;
  const findings = new Map<string, RecordFinding>();
  // #303: a delegated resolution answers only the record its instruction named. `approvalObligations` drops every one
  // of them, because the record being written is not in the ledger yet and the replay would match a delegation against
  // whichever record the head holds, so a disposition this set names is not shown as settled for that approval.
  const delegated = new Set<string>();
  for (const event of events) {
    if (event.type === "record" && event.record.packet.subject.pr === pr) {
      for (const finding of event.record.findings) findings.set(finding.id, keepDescription(findings.get(finding.id), finding));
    } else if (event.type === "resolve" && event.pr === pr && delegationMatchesRecord(event, last)) {
      const finding = findings.get(event.finding);
      if (finding) {
        findings.set(event.finding, { ...finding, disposition: event.as });
        if (event.delegation === undefined) delegated.delete(event.finding); else delegated.add(event.finding);
      }
    }
  }
  // #311: the note says an approval must report the id again, so it is decided by the replay that judges the approval,
  // not by the order the resolutions arrived in. That replay ignores every delegation, which leaves a delegated answer
  // unsettled - and a thread-wide one that came earlier, or an advisory, settled or never blocking. It is asked at the
  // thread's last recorded head, because the head under review has no packet in the ledger yet.
  const open = delegated.size === 0 ? new Set<string>() : new Set(replayWithoutDelegations(events, lastHead, pr).openBlocking);
  return [
    "Previous rounds:",
    "Last reviewed head:", frame(shown(lastHead)),
    ...[...findings.values()].map(finding => {
      const firstLine = finding.text.split(/[\r\n\p{Zl}\p{Zp}]/u, 1)[0] ?? "";
      const summary = secretShaped(finding.text) ? "<withheld>" : withholdSecrets(firstLine).text;
      const by = delegated.has(finding.id) && open.has(finding.id) ? " (a delegated resolve answered only the record it named; an approval must report it again)" : "";
      return frame(withholdSecrets(`${finding.id} (${finding.severity}, ${finding.disposition}): ${summary}${by}`).text);
    }),
    ...changedPaths(cwd, lastHead, subject.head, withheldSide),
    "Reuse the earlier id when reporting the same defect. Check each fixed finding against the new head.",
    "Except for an id an approval must answer, do not report a false_positive or accepted finding again unless this head changed the code it rests on. Cite that change.",
    approvalGuidance,
  ];
}

export interface RoundSignal {
  round: number;
  changesRequested: number;
  stop: boolean;
  latched: boolean;
  blockingIds: number;
  paths: string[];
}

/**
 * #180: a reviewed head is a distinct head with a record for the PR, judged by its last record. The signal stops the PR
 * once `stopAfter` heads had open blocking findings and the last two heads each named a blocking id no earlier head named.
 * A head is new-blocking by its last record; it is compared against every id, at any severity, from every record of
 * earlier heads, so a re-review that drops an id or raises an advisory to blocking does not count as new.
 * #188: replay each record in ledger order after the last decision so later records cannot clear the stop.
 * #205: a head stops counting once each of its open blocking findings is resolved accepted or false_positive before
 * the next record for the PR, unless the stop has already fired.
 */
function replayRounds(events: readonly LedgerEvent[], pr: number, stopAfter: number) {
  const decision = events.findLastIndex(event => event.type === "decision" && event.pr === pr);
  const heads = new Map<string, number>();
  const latest: { requested: boolean; blocking: string[] }[] = [];
  const firstNamed = new Map<string, number>();
  const blocking = new Set<string>(), paths = new Set<string>();
  let changesRequested = 0, stop = false;
  let stoppedAfter: number | undefined;
  // #205: the open blocking ids of the latest record and whether each one's last resolve settles it, judged at the next
  // record for the PR or the end of the replay. A fired stop stays.
  let pending: { index: number; head: string; record: Extract<LedgerEvent, { type: "record" }>; settled: Map<string, boolean> } | undefined;
  const settle = () => {
    if (pending !== undefined && stoppedAfter === undefined && [...pending.settled.values()].every(Boolean)) {
      changesRequested -= 1;
      latest[pending.index]!.requested = false;
    }
    pending = undefined;
  };
  for (let i = decision + 1; i < events.length; i++) {
    const event = events[i]!;
    if (event.type === "resolve" && pending !== undefined && event.head === pending.head
      // A delegated resolution always names its thread. Only legacy entries can infer a PR from the head.
      && (event.pr === pr || event.pr === undefined) && delegationMatchesRecord(event, pending.record) && pending.settled.has(event.finding)) {
      pending.settled.set(event.finding, event.as === "accepted" || event.as === "false_positive");
    }
    if (event.type !== "record" || event.record.packet.subject.pr !== pr) continue;
    // #205: any next record for the PR, incomplete included, closes the settling window.
    settle();
    // #197: a record that reviewed no path is not a round, so a reviewer that read nothing cannot latch a PR.
    if (recordIncomplete(event.record)) continue;
    const { packet, findings } = event.record;
    const head = packet.subject.head;
    const index = heads.get(head) ?? heads.size;
    heads.set(head, index);
    // #196: a head is a round when its record has an open blocking finding at record time, not by its verdict, so an
    // older changes_requested record without one does not count.
    const requested = findings.some(finding => finding.severity === "blocking" && finding.disposition === "open");
    changesRequested += Number(requested) - Number(latest[index]?.requested ?? false);
    const headBlocking: string[] = [];
    for (const finding of findings) {
      firstNamed.set(finding.id, Math.min(firstNamed.get(finding.id) ?? index, index));
      if (finding.severity !== "blocking") continue;
      headBlocking.push(finding.id);
      blocking.add(finding.id);
      const path = finding.path;
      if (path !== undefined && !deniedReportPath(path) && !secretShaped(path)) paths.add(path);
    }
    latest[index] = { requested, blocking: headBlocking };
    if (requested) pending = { index, head, record: event, settled: new Map(findings
      .filter(finding => finding.severity === "blocking" && finding.disposition === "open").map(finding => [finding.id, false])) };
    // The convergence window stays fixed at the two most recently introduced heads. A re-review can
    // change either head's verdict or name an id earlier in head order, but cannot undo a fired stop.
    stop = changesRequested >= stopAfter && latest.length >= 2 &&
      latest.slice(-2).every((entry, offset) =>
        entry.blocking.some(id => firstNamed.get(id) === latest.length - 2 + offset));
    if (stop) stoppedAfter ??= changesRequested;
  }
  settle();
  const signal: RoundSignal = { round: heads.size, changesRequested, stop, latched: stoppedAfter !== undefined,
    blockingIds: blocking.size, paths: [...paths].sort() };
  return { signal, stoppedAfter };
}

export function roundSignal(events: readonly LedgerEvent[], pr: number, stopAfter: number): RoundSignal {
  return replayRounds(events, pr, stopAfter).signal;
}

export function decisionCommand(pr: number): string {
  return `arev decide --pr ${pr} --as redesign|narrow|split|continue --rationale "..."`;
}

/** Follows a terminal command in a refusal: the one other route by which the person's decision is recorded (#332). */
export const CONDUCTOR_ROUTE = ", or a host with an authorized conductor can record the person's decision";

export function reviewStopItem(events: readonly LedgerEvent[], pr: number, stopAfter: number): string | undefined {
  const { stoppedAfter } = replayRounds(events, pr, stopAfter);
  if (stoppedAfter === undefined) return undefined;
  return `review stopped for PR ${pr} after ${stoppedAfter} heads with open blocking findings; a person records the choice with ${decisionCommand(pr)}`;
}

/** #197: a record that reviewed no path is not a review of the PR. */
const completeReview = (event: LedgerEvent, pr: number): event is Extract<LedgerEvent, { type: "record" }> =>
  event.type === "record" && event.record.packet.subject.pr === pr && !recordIncomplete(event.record);

/** #233: when the PR's last decision already says `as` and no review followed it, the time it was recorded. */
export function repeatedDecision(events: readonly LedgerEvent[], pr: number, as: string): string | undefined {
  const last = events.findLast(event => completeReview(event, pr) || (event.type === "decision" && event.pr === pr));
  return last?.type === "decision" && last.as === as ? last.at : undefined;
}

export function renderRoundSignal(events: readonly LedgerEvent[], pr: number, stopAfter: number): string[] {
  const { signal, stoppedAfter } = replayRounds(events, pr, stopAfter);
  const lines = [`Review round ${signal.round} for PR ${pr}.`];
  // #233: a decision restarts the round number, so the totals are stated beside it.
  const decisions = events.filter(event => event.type === "decision" && event.pr === pr).length;
  if (decisions > 0) {
    const heads = new Set(events.flatMap(event => completeReview(event, pr) ? [event.record.packet.subject.head] : [])).size;
    lines.push(`In total, heads reviewed: ${heads}, decisions recorded: ${decisions}. The round number restarts at each decision.`);
  }
  if (!signal.latched) return lines;
  return [
    ...lines,
    signal.stop
      ? `open blocking findings on ${signal.changesRequested} heads; the last two heads each added new blocking ids.`
      : `Review stopped after ${stoppedAfter} heads with open blocking findings.`,
    `Blocking finding ids since round 1: ${signal.blockingIds}. Paths: ${signal.paths.map(path => JSON.stringify(path)).join(", ") || "(none recorded)"}.`,
    "Stop patching. Ask the person to choose a redesign, a narrower spec, or a split.",
  ];
}
