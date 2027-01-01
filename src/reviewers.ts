import { join } from "node:path";
import { parseArgs } from "node:util";
import { shownPath } from "./deny.ts";
import { modelFamily, storedFamily } from "./family.ts";
import { readLedgerAt, RESOLVE_DISPOSITIONS, reviewedUnits, reviewHome,
  type LedgerEvent, type PacketBlock, type ReviewRecordV1 } from "./ledger.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { projectLedgers, unreadProjectEntries } from "./project-ledgers.ts";
import { malformedEventIndex } from "./recurrence.ts";
import { FULL_OID, isDecision, ledgerEventsView, PACKET_ID } from "./view.ts";

function options(args: readonly string[]) {
  const usage = new PacketUsageError("Use arev reviewers (--all | --project ID) [--since YYYY-MM-DD] [--json].");
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], tokens: true, options: {
      all: { type: "boolean" }, project: { type: "string" }, since: { type: "string" }, json: { type: "boolean" },
    } });
  } catch { throw usage; }
  const { all, project, since, json } = parsed.values;
  if (parsed.tokens.length !== Object.keys(parsed.values).length || !!all === (project !== undefined) ||
      (project !== undefined && (!project.trim() || project.startsWith("-")))) throw usage;
  if (since !== undefined) {
    const date = new Date(since + "T00:00:00Z");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== since) throw usage;
  }
  return { project, since, json };
}

const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const head = (value: unknown) => text(value) && FULL_OID.test(value);
const hash = (value: unknown) => text(value) && PACKET_ID.test(value);
function validPacket(packet: PacketBlock) {
  const pr = packet?.subject?.pr;
  return hash(packet?.id) && head(packet.subject?.head) && (pr === undefined || (Number.isSafeInteger(pr) && pr > 0)) &&
    (packet.profile === undefined || ["code", "paper", "rubric", "document", "material"].includes(packet.profile)) &&
    [packet.units, packet.excluded].every(list => list === undefined || (Array.isArray(list) && list.every(unit => text(unit?.path))));
}

// malformedEventIndex checks UTC timestamps, record structure, PRs and finding IDs.
// Check the additional fields used for selection, grouping and native disposition replay.
function validEvent(event: LedgerEvent): boolean {
  if (event.v !== 1) return false;
  switch (event.type) {
    case "packet": return validPacket(event.packet);
    case "record": {
      const { reviewer, packet, findings, verdict, call, coverage, incomplete, v } = event.record;
      return v === 1 && hash(event.id) && validPacket(packet) && text(reviewer?.id) && text(reviewer.modelFamily) &&
        (reviewer.model === undefined || typeof reviewer.model === "string") &&
        (reviewer.implementer === undefined || text(reviewer.implementer)) && typeof reviewer.sameFamilyFallback === "boolean" &&
        ["run", "self", "manual"].includes(reviewer.started) && typeof call?.ok === "boolean" &&
        ["approved", "changes_requested"].includes(verdict) && (incomplete === undefined || incomplete === "no coverage") &&
        Array.isArray(coverage?.reviewed) && coverage.reviewed.every(text) && Array.isArray(coverage.skipped) &&
        coverage.skipped.every(skip => text(skip?.path) && text(skip.reason)) &&
        findings.every(f => ["bugs", "security", "compliance"].includes(f.term) &&
          ["blocking", "advisory"].includes(f.severity) && ["introduced", "pre_existing", "indeterminate"].includes(f.origin) &&
          (f.disposition === "open" || RESOLVE_DISPOSITIONS.includes(f.disposition)));
    }
    case "resolve": return head(event.head) && RESOLVE_DISPOSITIONS.includes(event.as) &&
      (event.delegation === undefined || hash(event.delegation?.record));
    case "decision": return Number.isSafeInteger(event.pr) && event.pr > 0 && isDecision(event.as) && text(event.rationale);
    case "gate": return head(event.head) && typeof event.ok === "boolean";
    case "post": return head(event.head) && hash(event.record) && event.status === "success";
    case "evidence.attached": return head(event.head) && hash(event.packetId) && text(event.findingId) && hash(event.referenceSha256);
    default: return false;
  }
}

function reviewerLabels({ reviewer, packet, coverage, findings }: ReviewRecordV1) {
  function label(value: string) {
    // piStream bounds provider and model separately. Either may contain namespaces, and their joined ID
    // can also be the recorded family when arev run could not recognize one.
    if (value.length > 128 && !(reviewer.started === "run" && reviewer.id === "pi" &&
        value === reviewer.model && /^.{1,128}\/.{1,128}$/.test(value))) return "<withheld>";
    // Keep run's ID alphabet, including namespaces such as @cf. Empty or dot-prefixed segments and :/
    // look like paths or URLs, so withhold them along with the report's own source names.
    if (!/^[a-z0-9][a-z0-9._:@-]*(?:\/[a-z0-9_:@-][a-z0-9._:@-]*)*$/i.test(value) || value.includes(":/") ||
        coverage.reviewed.includes(value) || [packet.units, packet.excluded, coverage.skipped, findings]
          .some(list => list?.some(item => item.path === value))) return "<withheld>";
    return shownPath(value);
  }
  return { host: label(reviewer.id), family: label(storedFamily(reviewer.modelFamily)),
    model: reviewer.model === undefined ? null : label(reviewer.model) };
}

function outcome(record: ReviewRecordV1, thread: LedgerEvent[], pr: number) {
  const blockers = new Set(record.findings.filter(f => f.origin === "introduced" && f.severity === "blocking" &&
    f.disposition === "open").map(f => f.id));
  const effective = blockers.size === 0 ? [] : ledgerEventsView(thread, record.packet.subject.head, pr, { includeSettled: true }).findings;
  const dispositions = effective.filter(f => blockers.has(f.id)).map(f => f.disposition);
  if (dispositions.length !== blockers.size) throw new Error("Incomplete finding replay.");
  return { dispositions, requested: record.verdict === "changes_requested",
    advisories: record.findings.filter(f => f.severity === "advisory").length,
    implementer: modelFamily(record.reviewer.implementer ?? "") ?? "unknown" };
}

function ineligible(record: ReviewRecordV1) {
  if (record.packet.subject.pr === undefined) return "noPr";
  if ((record.packet.profile ?? "code") !== "code") return "nonCode";
  if (!record.call.ok) return "failed";
  if (record.incomplete) return "incomplete";
  if (!reviewedUnits(record).reviewed) return "noUnits";
}

// Buffer one project's observations before contributing anything. A bad final row invalidates the entire project.
function projectObservations(events: LedgerEvent[], since?: string) {
  if (malformedEventIndex(events) !== -1 || !events.every(validEvent)) throw new Error("Malformed ledger.");
  // Preserve event identity (including the reader's binding of carried resolutions to exact occurrences).
  const threads = Map.groupBy(events, event => event.type === "record" ? event.record.packet.subject.pr :
    event.type === "packet" ? event.packet.subject.pr : "pr" in event ? event.pr : undefined);
  const selected = new Set<number>(), packets = new Map<string, Set<string>>();
  const rows = [];
  let beforeSince = 0;
  for (const event of events) {
    if (event.type !== "record") continue;
    const { record, at } = event;
    const { packet, reviewer } = record, { pr } = packet.subject;
    const reason = ineligible(record);
    const first = !reason && pr !== undefined && !selected.has(pr);
    if (first) selected.add(pr);
    if (since && at.slice(0, 10) < since) { beforeSince++; continue; }

    const mode = reviewer.started, identity = reviewerLabels(record);
    // Every eligible run in the window counts toward overlap, even after a manual or out-of-window first review.
    if (!reason && mode === "run") {
      const { model } = identity;
      const key = pr + ":" + packet.id;
      const labels = packets.get(key) ?? new Set<string>();
      if (model !== null && model !== "<withheld>" && model.toLowerCase() !== "unknown") labels.add(model);
      packets.set(key, labels);
    }
    const excluded = reason ?? (!first ? "repeat" : mode === "run" ? undefined : `${mode}First` as const);
    const result = first && mode === "run" ? outcome(record, threads.get(pr)!, pr) : undefined;
    rows.push({ identity, mode, at, excluded, result } as const);
  }
  return { rows, beforeSince, packets: packets.size, shared: [...packets.values()].filter(labels => labels.size > 1).length };
}

const rate = (count: number, total: number) => ({ count, total, rate: total ? count / total : null });

type Observation = ReturnType<typeof projectObservations>["rows"][number];

function summarize(rows: Observation[]) {
  const usage = [], outcomes = [];
  for (const group of Map.groupBy(rows, row => JSON.stringify([row.mode, row.identity])).values()) {
    const { mode, identity } = group[0]!;
    usage.push({ mode, ...identity, records: group.length });
    if (mode !== "run") continue;
    const blockers = { open: 0, fixed: 0, false_positive: 0, deferred: 0, accepted: 0 };
    const implementers: Record<string, number> = {};
    let firstReviews = 0, changes = 0, fixes = 0, advisories = 0;
    for (const { result } of group) {
      if (!result) continue;
      firstReviews++;
      if (result.requested) changes++;
      if (result.dispositions.includes("fixed")) fixes++;
      for (const disposition of result.dispositions) blockers[disposition]++;
      advisories += result.advisories;
      implementers[result.implementer] = (implementers[result.implementer] ?? 0) + 1;
    }
    outcomes.push({ ...identity, firstReviews, changesRequested: rate(changes, firstReviews),
      prsWithFix: rate(fixes, firstReviews), blockers, advisories, implementers });
  }
  return { usage, outcomes };
}

function report(project?: string, since?: string) {
  const home = reviewHome(), entries = projectLedgers(join(home, "review"));
  const ledgers = entries.filter(entry => entry.file !== undefined && (project === undefined || project === entry.project));
  let skippedProjects = project === undefined ? unreadProjectEntries(entries).length : Number(ledgers.length === 0);
  const excluded = { beforeSince: 0, noPr: 0, nonCode: 0, failed: 0, noUnits: 0, incomplete: 0, manualFirst: 0, selfFirst: 0, repeat: 0 };
  const rows: Observation[] = [];
  let packets = 0, shared = 0, from: string | null = null, to: string | null = null;
  for (const { file } of ledgers) {
    let data;
    try { data = projectObservations(readLedgerAt(file!, { home }), since); }
    catch { skippedProjects++; continue; } // Reader errors can name the project, a path or the offending value.
    excluded.beforeSince += data.beforeSince;
    packets += data.packets;
    shared += data.shared;
    for (const row of data.rows) {
      rows.push(row);
      if (row.excluded) excluded[row.excluded]++;
      // Compare UTC seconds and optional fractional digits without the trailing Z.
      if (from === null || row.at.slice(0, -1) < from.slice(0, -1)) from = row.at;
      if (to === null || row.at.slice(0, -1) > to.slice(0, -1)) to = row.at;
    }
  }
  return { scope: project === undefined ? "all" : "project", since: since ?? null, observed: { from, to },
    partial: skippedProjects > 0, skippedProjects, excluded, ...summarize(rows), overlap: rate(shared, packets) };
}

function render(data: ReturnType<typeof report>) {
  const counts = (values: Record<string, number>) => Object.entries(values).map(([k, n]) => `${k}=${n}`).join(" ") || "none";
  const ratio = (r: ReturnType<typeof rate>) => `${r.count}/${r.total} (${r.rate ?? "n/a"})`;
  const reviewer = (row: Observation["identity"]) => [row.host, row.family, row.model ?? "<absent>"].join(" ");
  const { from, to } = data.observed;
  const lines = [
    `scope: ${data.scope}  since: ${data.since ?? "all dates"}  observed: ${from ? `${from} to ${to}` : "none"}`,
    `partial: ${data.partial}  skipped projects: ${data.skippedProjects}`,
    ...(data.partial ? ["Check the project selection and ledger readability and format, then rerun arev reviewers."] : []),
    `excluded from first reviews: ${counts(data.excluded)}`,
    `packet overlap ${ratio(data.overlap)}`,
    "usage (mode host family model):",
  ];
  for (const row of data.usage) lines.push(`  ${row.mode} ${reviewer(row)}  records ${row.records}`);
  lines.push("automatic outcomes (host family model):");
  for (const row of data.outcomes) {
    lines.push(
      `  ${reviewer(row)}  first reviews ${row.firstReviews}  changes requested ${ratio(row.changesRequested)}  PRs with a fix ${ratio(row.prsWithFix)}`,
      `    blockers ${counts(row.blockers)}  advisories ${row.advisories}`,
      `    implementers ${counts(row.implementers)}`,
    );
  }
  return lines.join("\n");
}

export function reviewersCommand(_cwd: string, args: readonly string[]): number {
  const { project, since, json } = options(args);
  const data = report(project, since);
  console.log(json ? JSON.stringify(data) : render(data));
  return data.partial ? 1 : 0;
}
