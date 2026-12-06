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

export function renderRoundSignal(events: readonly LedgerEvent[], pr: number): string[] {
  const records = events.filter((event): event is RecordEvent =>
    event.type === "record" && event.record.packet.subject.pr === pr);
  const round = new Set(records.map(event => event.record.packet.subject.head)).size;
  const lines = [`Review round ${round} for PR ${pr}.`];
  if (round < 4) return lines;
  const ids = new Set<string>(), paths = new Set<string>();
  for (const { record } of records) {
    for (const finding of record.findings) {
      if (finding.severity !== "blocking") continue;
      ids.add(finding.id);
      const path = finding.path;
      if (path !== undefined && !deniedReportPath(path) && !secretShaped(path)) paths.add(path);
    }
  }
  return [
    ...lines,
    `Blocking finding ids since round 1: ${ids.size}. Paths: ${[...paths].sort().map(path => JSON.stringify(path)).join(", ") || "(none recorded)"}.`,
    "Stop patching. Ask the person to choose a redesign, a narrower spec, or a split.",
  ];
}
