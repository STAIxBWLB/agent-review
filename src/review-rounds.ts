import { deniedReportPath } from "./deny.ts";
import { frame } from "./frame.ts";
import { readLedger, secretShaped, shown, withholdSecrets, type LedgerEvent, type RecordFinding } from "./ledger.ts";
import type { PacketSubject } from "./packet.ts";
import { reviewGit } from "./review-git.ts";

export const advisoryCapGuidance = "The advisory cap never changes a finding's severity. Drop the weakest advisory finding instead.";

const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
type RecordEvent = Extract<LedgerEvent, { type: "record" }>;

function changedPaths(cwd: string, before: string, head: string): string[] {
  if (!fullOid.test(before) || !fullOid.test(head)) return ["The last reviewed head is unavailable."];
  const diff = reviewGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", before, head, "--"]);
  if (diff.status !== 0) return ["The last reviewed head is unavailable for a path comparison."];
  const paths = diff.stdout.split("\0").filter(path => path && !deniedReportPath(path) && !secretShaped(path));
  return ["Paths changed since the last reviewed head:", ...(paths.length === 0 ? ["> (none visible)"] : paths.map(frame))];
}

export function previousRounds(cwd: string, subject: PacketSubject): string[] {
  if (subject.pr === undefined) return [];
  const findings = new Map<string, RecordFinding>();
  let lastHead: string | undefined;
  for (const event of readLedger(cwd)) {
    if (event.type === "record" && event.record.packet.subject.pr === subject.pr) {
      lastHead = event.record.packet.subject.head;
      for (const finding of event.record.findings) findings.set(finding.id, finding);
    } else if (event.type === "resolve" && event.pr === subject.pr) {
      const finding = findings.get(event.finding);
      if (finding) findings.set(event.finding, { ...finding, disposition: event.as });
    }
  }
  if (lastHead === undefined) return [];
  return [
    "Previous rounds:",
    "Last reviewed head:", frame(shown(lastHead)),
    ...[...findings.values()].map(finding => {
      const firstLine = finding.text.split(/[\r\n\p{Zl}\p{Zp}]/u, 1)[0] ?? "";
      const summary = secretShaped(finding.text) ? "<withheld>" : withholdSecrets(firstLine).text;
      return frame(withholdSecrets(`${finding.id} (${finding.severity}, ${finding.disposition}): ${summary}`).text);
    }),
    ...changedPaths(cwd, lastHead, subject.head),
    "Reuse the earlier id when reporting the same defect. Check each fixed finding against the new head.",
    "Do not report a false_positive or accepted finding again unless this head changed the code it rests on. Cite that change.",
  ];
}

export interface RoundSignal {
  round: number;
  changesRequested: number;
  stop: boolean;
  blockingIds: number;
  paths: string[];
}

/**
 * #180: a reviewed head is a distinct head with a record for the PR, judged by its last record. The signal stops the PR
 * once `stopAfter` heads were changes_requested and the last two heads each named a blocking id no earlier head named.
 */
export function roundSignal(events: readonly LedgerEvent[], pr: number, stopAfter: number): RoundSignal {
  const last = new Map<string, RecordEvent>(), order: string[] = [];
  for (const event of events) {
    if (event.type !== "record" || event.record.packet.subject.pr !== pr) continue;
    const head = event.record.packet.subject.head;
    if (!last.has(head)) order.push(head);
    last.set(head, event);
  }
  const seen = new Set<string>(), paths = new Set<string>(), adds: boolean[] = [];
  let changesRequested = 0;
  for (const head of order) {
    const { record } = last.get(head)!;
    if (record.verdict === "changes_requested") changesRequested++;
    let added = false;
    for (const finding of record.findings) {
      if (finding.severity !== "blocking") continue;
      if (!seen.has(finding.id)) { seen.add(finding.id); added = true; }
      const path = finding.path;
      if (path !== undefined && !deniedReportPath(path) && !secretShaped(path)) paths.add(path);
    }
    adds.push(added);
  }
  // ponytail: the convergence window is fixed at two heads; make it a REVIEW.md key if a project needs another width.
  const stop = changesRequested >= stopAfter && adds.length >= 2 && adds.slice(-2).every(Boolean);
  return { round: order.length, changesRequested, stop, blockingIds: seen.size, paths: [...paths].sort() };
}

export function renderRoundSignal(events: readonly LedgerEvent[], pr: number, stopAfter: number): string[] {
  const signal = roundSignal(events, pr, stopAfter);
  const lines = [`Review round ${signal.round} for PR ${pr}.`];
  if (!signal.stop) return lines;
  return [
    ...lines,
    `changes_requested on ${signal.changesRequested} heads; the last two heads each added new blocking ids.`,
    `Blocking finding ids since round 1: ${signal.blockingIds}. Paths: ${signal.paths.map(path => JSON.stringify(path)).join(", ") || "(none recorded)"}.`,
    "Stop patching. Ask the person to choose a redesign, a narrower spec, or a split.",
  ];
}
