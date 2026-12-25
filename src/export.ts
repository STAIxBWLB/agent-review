import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { exportLedgerJsonl } from "./export-ledger.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { storedFamily } from "./family.ts";
import { frame } from "./frame.ts";
import { assertSafeExchange } from "./import.ts";
import { delegationMatchesRecord, keepDescription, readLedger, shown, type LedgerEvent, type RecordFinding, type ReviewRecordV1 } from "./ledger.ts";
import { PR_NUMBER, RECORD_SELECTOR, inThread, ledgerEventsView, matchingReviewRecords, resolveHead, type ReviewView, type ThreadSelector } from "./record.ts";
import { commitOid } from "./review-git.ts";
import { basisWords } from "./view.ts";

type RecordEvent = Extract<LedgerEvent, { type: "record" }>;
type EffectiveFinding = ReviewView["findings"][number];

const HUB_TEXT_MAX = 2048;
const HUB_FINDINGS_MAX = 64 * 1024;
const HUB_TEXT_MARKER = " [...]";
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** Cut a framed rationale on a UTF-8 boundary, keeping the marker on the last quoted line. */
function truncateFramed(text: string, limit: number, measure: (value: string) => number): string {
  const body = text.endsWith(HUB_TEXT_MARKER) ? text.slice(0, -HUB_TEXT_MARKER.length) : text;
  const chars = [...body];
  const marked = (length: number) => `${chars.slice(0, length).join("").trimEnd() || ">"}${HUB_TEXT_MARKER}`;
  let lo = 0, hi = chars.length;
  while (lo < hi) {
    const middle = Math.ceil((lo + hi) / 2);
    if (measure(marked(middle)) <= limit) lo = middle;
    else hi = middle - 1;
  }
  return marked(lo);
}

function framedRationale(body: string): string {
  const framed = frame(body);
  return Buffer.byteLength(framed) <= HUB_TEXT_MAX ? framed : truncateFramed(framed, HUB_TEXT_MAX, Buffer.byteLength);
}

type FilledRationale = { rationale: string };

/** Apply the Hub's compact JSON cap by trimming only rationales filled during this export. */
function boundHubFindings<T>(findings: T[], filled: FilledRationale[]): T[] {
  let excess = jsonBytes(findings) - HUB_FINDINGS_MAX;
  if (excess <= 0) return findings;
  const longestFirst = filled.map(finding => ({ finding, size: jsonBytes(finding.rationale) }))
    .sort((a, b) => b.size - a.size);
  for (const { finding, size } of longestFirst) {
    const shortened = truncateFramed(finding.rationale, size - excess, jsonBytes);
    const saved = size - jsonBytes(shortened);
    if (saved <= 0) continue;
    finding.rationale = shortened;
    excess -= saved;
    if (excess <= 0) return findings;
  }
  throw new Error("Hub findings exceed 64 KiB after trimming generated rationales. Shorten the authored finding text or export a narrower review.");
}

/**
 * One finding as a hub argument. A hub argument has no field for the description, and `rationale` is where the hub reads
 * one, so that is the field this fills: OCR and brief imports store the description in `text` alone, and a finding
 * carried forward from an earlier review has no matching original hub argument to take words from. Dropping `text` here
 * exported such a finding with its id, path and disposition and nothing said about it.
 *
 * A rationale already on the finding is left exactly as it is, and the substitution is framed because the hub reads that
 * field as untrusted text, within that field's bound.
 */
function hubFinding(finding: EffectiveFinding, filled: FilledRationale[]) {
  const { text, evidence: _evidence, kind: _kind, ...args } = finding;
  if (finding.rationale !== undefined || text === undefined) return args;
  const generated = { ...args, rationale: framedRationale(text) };
  filled.push(generated);
  return generated;
}

function exportHub(event: RecordEvent, view: Pick<ReviewView, "findings">): unknown {
  const { record, source } = event;
  const filled: FilledRationale[] = [];
  const original = source?.format === "hub" ? source.report.hub_review : undefined;
  if (original && typeof original === "object" && !Array.isArray(original)) {
    const args = original as Record<string, unknown>;
    if (!Array.isArray(args.findings) && view.findings.length === 0) return original;
    const originalFindings = new Map((Array.isArray(args.findings) ? args.findings : []).map(item => [item?.id, item]));
    const baseline = new Map(record.findings.map(finding => [finding.id, finding]));
    const findings = view.findings.map(current => {
      const item = originalFindings.get(current.id);
      const previous = baseline.get(current.id);
      if (!item || !previous) return hubFinding(current, filled);
      return {
        ...Object.fromEntries(Object.entries(item).filter(([key]) => key !== "kind")),
        ...(previous.term === current.pass ? {} : { pass: current.pass }),
        ...((previous.severity === "blocking" ? "important" : "nit") === current.severity ? {} : { severity: current.severity }),
        ...(previous.disposition === current.disposition ? {} : { disposition: current.disposition }),
        ...(previous.rationale === current.rationale ? {} : { rationale: current.rationale }),
      };
    });
    return { ...args, findings: boundHubFindings(findings, filled) };
  }

  const sourceNote = source?.report.note;
  const note = [
    ...(typeof sourceNote === "string" ? [sourceNote] : []),
    ...view.findings.flatMap(finding => finding.text === undefined ? [] : [`${finding.id}: ${finding.text}`]),
  ].join("\n") || `Review recorded for ${record.packet.subject.head}.`;
  const findings = view.findings.map(finding => hubFinding(finding, filled));
  return { verdict: record.verdict, note, coverage: record.coverage, findings: boundHubFindings(findings, filled) };
}

function frameReceiptFinding(finding: EffectiveFinding): EffectiveFinding {
  const { text, rationale, evidence, reopen_reason, blocker, boundary } = finding;
  return {
    ...finding,
    ...(text === undefined ? {} : { text: frame(text) }),
    ...(rationale === undefined ? {} : { rationale: frame(rationale) }),
    ...(evidence === undefined ? {} : { evidence: evidence.map(frame) }),
    ...(reopen_reason === undefined ? {} : { reopen_reason: frame(reopen_reason) }),
    ...(blocker === undefined ? {} : { blocker: frame(blocker) }),
    ...(boundary === undefined ? {} : { boundary: {
      principal: frame(boundary.principal), control: frame(boundary.control),
      resource: frame(boundary.resource), result: frame(boundary.result),
    } }),
  };
}

function selectExportRecord(
  events: readonly LedgerEvent[], selector: string, head?: string, thread?: ThreadSelector,
): RecordEvent {
  const matches = matchingReviewRecords(events, selector, head, thread);
  if (matches.length > 1) throw new Error("The record prefix is ambiguous. Pass the full record id to --record.");
  const event = matches[0];
  if (event) return event;
  throw new Error("No review record matches --record. Check the record id and the selected head or PR.");
}

function selectAresRecord(events: readonly LedgerEvent[], head?: string, thread?: ThreadSelector): RecordEvent {
  const records = events.filter((event): event is RecordEvent => event.type === "record");
  const inScope = records.filter(({ record: { packet: { subject } } }) =>
    (head === undefined || subject.head === head) &&
    (thread === undefined || subject.pr === (thread === "none" ? undefined : thread)));
  const newest = inScope.at(-1);
  if (!newest) throw new Error("No review record matches the head. Import or record a review first.");
  const target = newest.record.packet.subject.head;
  const candidates = records.filter(event => event.record.packet.subject.head === target);
  if (candidates.length > 1) {
    const commands = candidates.map(({ id, record }) =>
      `${shown(id)} (${shown(record.reviewer.id)}, ${shown(record.reviewer.modelFamily)}): arev export --to ares --head ${shown(target)} --record ${shown(id)}`);
    throw new Error(["Multiple review records match the head. Choose a record:", ...commands].join("\n"));
  }
  return newest;
}

function selectedRecordFindings(events: readonly LedgerEvent[], event: RecordEvent): EffectiveFinding[] {
  const { head, pr } = event.record.packet.subject;
  // #231: only the description comes from the thread's earlier records; every other field is the selected record's own.
  const described = new Map<string, RecordFinding>();
  for (const earlier of events.slice(0, events.lastIndexOf(event) + 1)) {
    if (earlier.type !== "record" || earlier.record.packet.subject.pr !== pr) continue;
    if (pr === undefined && earlier.record.packet.subject.head !== head) continue;
    for (const finding of earlier.record.findings) described.set(finding.id, keepDescription(described.get(finding.id), finding));
  }
  const own = { ...event, record: { ...event.record, findings: event.record.findings.map(finding => described.get(finding.id) ?? finding) } };
  const findings = ledgerEventsView([own], head, pr ?? "none", { includeSettled: true }).findings;
  const resolutions = new Map<string, Extract<LedgerEvent, { type: "resolve" }>>();
  for (const later of events.slice(events.lastIndexOf(event) + 1)) {
    if (later.type === "resolve" && inThread(later.pr, later.head, pr, head) && delegationMatchesRecord(later, event)) {
      resolutions.set(later.finding, later);
    }
  }
  return findings.map(finding => {
    const resolution = resolutions.get(finding.id);
    if (!resolution) return finding;
    const { evidence: _evidence, ...reported } = finding;
    return {
      ...reported,
      disposition: resolution.as,
      ...(resolution.rationale === undefined ? {} : { rationale: resolution.rationale }),
      ...(resolution.evidence?.length ? { evidence: resolution.evidence } : {}),
    };
  });
}

function exportAres(event: RecordEvent, findings: EffectiveFinding[]) {
  const { packet, reviewer, rubricScores } = event.record;
  const { id, modelFamily, model, started, sameFamilyFallback } = reviewer;
  let attestation: { packetSha256: string; host: string; model: string; started: "run" } | undefined;
  if (started === "run") {
    if (!model) throw new Error("The recorded run has no reviewer model for its ares attestation. Repeat the review with arev run to record the model, or record a self or manual review for a receipt without attestation.");
    // Match writePacketBundle's packet.json bytes, including its final newline.
    const packetSha256 = createHash("sha256").update(JSON.stringify(packet, null, 2) + "\n").digest("hex");
    attestation = { packetSha256, host: id, model, started };
  }
  // appendEvent writes compact JSON followed by LF. The entry hash covers the JSON payload.
  const ledgerEntrySha256 = createHash("sha256").update(JSON.stringify(event)).digest("hex");
  const receipt = {
    v: 1,
    packetId: packet.id,
    profile: packet.profile ?? "code",
    subjectHashes: packet.subjectHashes ?? [],
    reviewer: { id, modelFamily: storedFamily(modelFamily), ...(model === undefined ? {} : { model }), started, sameFamilyFallback },
    ...(attestation === undefined ? {} : { attestation }),
    findings,
    ...(rubricScores === undefined ? {} : { rubricScores }),
    ledgerEntrySha256,
  };
  assertSafeExchange(receipt);
  return { ...receipt, findings: receipt.findings.map(frameReceiptFinding) };
}

function renderFinding(finding: EffectiveFinding): string {
  const line = finding.anchor?.selectors.find(selector => selector.kind === "lineRange");
  const path = finding.path ?? finding.anchor?.path;
  const location = path && line ? `${path}:${line.startLine}${line.endLine === line.startLine ? "" : `-${line.endLine}`}` : path;
  return frame([
    `${finding.id} (${finding.pass}, ${finding.severity === "important" ? "blocking" : "advisory"}, ${finding.disposition})`,
    location,
    finding.text,
    finding.rationale,
    ...(finding.evidence ?? []),
  ].filter(Boolean).join("\n"));
}

/** #332: decisions and settlements the host did not match operand by operand, scoped to the exported record's thread. */
function reportedActions(events: readonly LedgerEvent[], selected: RecordEvent): string[] {
  const { head, pr } = selected.record.packet.subject;
  const view = ledgerEventsView(events.filter(event => event.type !== "record" || event === selected), head, pr ?? "none");
  return [
    ...(view.decisions ?? []).map(entry => ({ entry, what: `Decision ${entry.as} for PR ${entry.pr}`, head: entry.head })),
    ...(view.resolutions ?? []).map(entry => ({ entry, what: `${entry.findingId} ${entry.as}`, head: entry.head })),
  ].flatMap(({ entry, what, head: at }) => entry.basis === undefined ? []
    // A decision covers the whole PR, so each line pins the head and record it was made on, not the exported ones.
    : [`${what} at ${at ?? "an unknown head"} by ${entry.actor ?? "unknown"} (instruction ${entry.instruction}, record ${entry.record ?? "none"}), ${basisWords(entry.basis)}`]);
}

function renderMarkdown(record: ReviewRecordV1, view: Pick<ReviewView, "record" | "findings">, reported: string[], source?: RecordEvent["source"]): string {
  const subject = record.packet.subject;
  return [
    "# Review record",
    frame([
      `Head: ${subject.head}`,
      `Base: ${subject.base ?? "unavailable"}`,
      `Merge base: ${subject.mergeBase ?? "unavailable"}`,
      `Packet: ${record.packet.id}`,
      `Record: ${view.record ?? "unavailable"}`,
      `Reviewer: ${record.reviewer.id} (${record.reviewer.model ?? record.reviewer.modelFamily})`,
      `Verdict: ${record.verdict}`,
      `Call: ${record.call.ok ? "succeeded" : "failed"}`,
      ...(record.call.error ? [record.call.error] : []),
      ...(record.light ? ["Mode: light"] : []),
      ...(source ? [`Imported from: ${source.format}`] : []),
    ].join("\n")),
    "## Coverage",
    frame([
      ...record.coverage.reviewed.map(path => `Reviewed: ${path}`),
      ...record.coverage.skipped.map(({ path, reason }) => `Skipped: ${path} (${reason})`),
    ].join("\n") || "No paths recorded."),
    "## Findings",
    ...(view.findings.length ? view.findings.map(renderFinding) : ["> No findings recorded."]),
    ...(reported.length ? ["## Reported conductor actions", frame(reported.join("\n"))] : []),
  ].join("\n\n");
}

export function exportCommand(cwd: string, args: readonly string[]): void {
  const usage = "Choose arev export --to hub|markdown|ares [--head SHA] [--pr N|none] [--record ID] or arev export --to jsonl (--all | --project ID) [--cursor C] [--limit N] [--with-text].";
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, tokens: true,
      options: { to: { type: "string" }, head: { type: "string" }, pr: { type: "string" }, record: { type: "string" },
        all: { type: "boolean" }, project: { type: "string" }, cursor: { type: "string" }, limit: { type: "string" },
        "with-text": { type: "boolean" } } });
  } catch {
    throw new PacketUsageError(usage);
  }
  const { values, positionals, tokens } = parsed;
  const flags = tokens.filter(token => token.kind === "option").map(token => token.name);
  if (positionals.length !== 0 || flags.length !== new Set(flags).size) throw new PacketUsageError(usage);
  const { to, all, project, cursor, limit, "with-text": withText } = values;
  if (to === "jsonl") {
    if (Boolean(all) === (project !== undefined) || project === "" ||
        values.head !== undefined || values.pr !== undefined || values.record !== undefined) {
      throw new PacketUsageError(usage);
    }
    const count = limit === undefined ? 1000 : Number(limit);
    if (limit !== undefined && (!PR_NUMBER.test(limit) || !Number.isSafeInteger(count))) {
      throw new PacketUsageError("Pass a positive integer to --limit.");
    }
    exportLedgerJsonl({ project, cursor, limit: count, withText: withText === true }, console.log);
    return;
  }
  if ((to !== "hub" && to !== "markdown" && to !== "ares") ||
      [all, project, cursor, limit, withText].some(value => value !== undefined)) throw new PacketUsageError(usage);
  const record = values.record;
  if (record !== undefined && !RECORD_SELECTOR.test(record)) {
    throw new PacketUsageError("Pass a full record id or at least 8 hexadecimal characters to --record.");
  }
  const pr = values.pr;
  if (pr !== undefined && pr !== "none" && (!PR_NUMBER.test(pr) || !Number.isSafeInteger(Number(pr)))) {
    throw new PacketUsageError("Pass a positive integer to --pr, or none for a review with no PR.");
  }
  const thread: ThreadSelector | undefined = pr === undefined || pr === "none" ? pr : Number(pr);
  const events = readLedger(cwd);
  const head = values.head === undefined ? undefined
    : /^[a-f0-9]{4,64}$/.test(values.head) ? resolveHead(cwd, values.head) : commitOid(cwd, values.head);
  const selected = record === undefined ? undefined : selectExportRecord(events, record, head, thread);
  if (values.to === "ares") {
    const event = selected ?? selectAresRecord(events, head, thread);
    const subject = event.record.packet.subject;
    const findings = record === undefined
      ? ledgerEventsView(events, subject.head, subject.pr ?? "none", { includeSettled: true }).findings
      : selectedRecordFindings(events, event);
    const receipt = exportAres(event, findings);
    assertSafeExchange(receipt);
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }
  const view = selected === undefined ? ledgerEventsView(events, head, thread, { includeSettled: true })
    : { record: selected.id, head: selected.record.packet.subject.head, findings: selectedRecordFindings(events, selected) };
  const event = selected ?? events.findLast((item): item is RecordEvent =>
    item.type === "record" && item.id === view.record && item.record.packet.subject.head === view.head);
  if (!event) throw new Error("No review record matches the head. Import or record a review first.");
  if (values.to === "hub") {
    const output = exportHub(event, view);
    assertSafeExchange(output);
    console.log(JSON.stringify(output, null, 2));
  } else {
    const reported = reportedActions(events, event);
    assertSafeExchange({ reviewer: event.record.reviewer, call: event.record.call,
      coverage: event.record.coverage, findings: view.findings, reported });
    console.log(renderMarkdown(event.record, view, reported, event.source));
  }
}
