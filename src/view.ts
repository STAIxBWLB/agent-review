/**
 * The ledger replay a review is read through. `arev show`, `arev gate` and the packet brief all ask what one head's
 * review thread carries, and `approvalObligations` asks it of an approval's own thread: the replay lives here, below
 * `packet.ts`, because `record.ts` imports `packet.ts` and the brief must not reach back up that chain.
 */
import type { ReviewAnchor } from "./anchor.ts";
import { blocksApproval, findingTally, ledgerFindingsForHead, type ReviewFinding, type ReviewFindingSet, type ReviewFindingTally } from "./findings.ts";
import { sanitize } from "./frame.ts";
import {
  RESOLVE_DISPOSITIONS, REVIEW_DECISIONS, Refusal, delegationMatchesRecord, keepDescription, recordId, recordIncomplete, shown,
  type LedgerEvent, type PacketBlock, type RecordFinding, type ReviewDecision, type ReviewRecordV1,
} from "./ledger.ts";

export const COVERAGE_PREFIX = "coverage:";

type CoverageSkip = ReviewRecordV1["coverage"]["skipped"][number];

/** The review thread a packet belongs to: its PR number, or `undefined` for a packet built without one. */
export const threadOf = (subject: PacketBlock["subject"] | undefined): number | undefined => subject?.pr;

/** The subject of an event that carries a packet, so a thread or a head can be read from either kind. */
const subjectOf = (event: LedgerEvent): PacketBlock["subject"] | undefined =>
  event.type === "record" ? event.record.packet.subject : event.type === "packet" ? event.packet.subject : undefined;

/**
 * Whether a record or resolve belongs to the view's thread at its head. A numbered thread follows its branch, so any
 * head of it is in scope; the thread with no PR has no branch to follow, so it is exactly its own head's review - and
 * never a head where a numbered PR also recorded, because those two threads share the SHA and nothing else.
 */
export function inThread(subjectThread: number | undefined, subjectHead: string, thread: number | undefined, target: string | undefined): boolean {
  if (subjectThread !== thread) return false;
  return thread !== undefined || subjectHead === target;
}

/**
 * Every review thread that has a record or a packet at one head, in the order the ledger wrote them. Exported for
 * `arev gate`: a commit status belongs to the commit, so `--post` has to see a head more than one thread claims.
 */
export function threadsAtHead(events: readonly LedgerEvent[], head: string): (number | undefined)[] {
  const threads: (number | undefined)[] = [];
  for (const event of events) {
    const subject = subjectOf(event);
    if (!subject || subject.head !== head) continue;
    const thread = threadOf(subject);
    if (!threads.includes(thread)) threads.push(thread);
  }
  return threads;
}

/**
 * The threads a head is *reviewed* in: only those with a record there. A packet with no report yet is a review nobody
 * filed, so it must not make a head ambiguous - `arev packet --pr 8` at a head already reviewed without a PR would
 * otherwise hide that review behind a refusal.
 */
function recordedThreadsAtHead(events: readonly LedgerEvent[], head: string): (number | undefined)[] {
  const threads: (number | undefined)[] = [];
  for (const event of events) {
    if (event.type !== "record" || event.record.packet.subject.head !== head) continue;
    const thread = threadOf(event.record.packet.subject);
    if (!threads.includes(thread)) threads.push(thread);
  }
  return threads;
}

/**
 * The review thread a caller names: a PR number, or `none` for the thread with no PR - the exact-head review a packet
 * built without `--pr` produces. `undefined` means undecided, never "the thread with no PR".
 */
export type ThreadSelector = number | "none";

/** The spellings to pass, in the ledger's own order, so a refusal's next step is a command a person can copy. */
const prFlags = (threads: readonly (number | undefined)[]): string =>
  threads.map(thread => thread === undefined ? "--pr none" : `--pr ${thread}`).join(" or ");

/**
 * The thread of one head: the selector a caller named, else the one thread that head is reviewed in. A head SHA two PRs
 * share - one branch opened against two bases - has a record for each, and no default read is right there, so it is
 * refused by name with the candidates rather than answered with whichever event was written last. A head with no record
 * at all still names the thread of its packet, so `arev show` can report a packet nobody has reviewed yet.
 */
export function threadAtHead(events: readonly LedgerEvent[], head: string, selector?: ThreadSelector): number | undefined {
  const present = threadsAtHead(events, head);
  if (selector === "none") {
    if (!present.includes(undefined)) {
      throw new Refusal(`no packet or record at head ${shown(head)} has no PR`,
        present.length === 0 ? "run arev packet for that head first" : `pass ${prFlags(present)} for this head`);
    }
    return undefined;
  }
  if (selector !== undefined) {
    if (!present.includes(selector)) {
      const message = `no packet or record at head ${shown(head)} belongs to PR ${selector}`;
      if (present.length === 0) {
        const latest = events.findLast(event =>
          event.type === "record" && event.record.packet.subject.pr === selector)
          ?? events.findLast(event => event.type === "packet" && event.packet.subject.pr === selector);
        const subject = latest && subjectOf(latest);
        if (subject) {
          const target = latest.type === "record" ? "recorded review" : "packet";
          throw new Refusal(message, `pass --head ${shown(subject.head)} to select the latest ${target} for PR ${selector}`);
        }
        throw new Refusal(message, `run arev packet --pr ${selector} for that head, then write its review there`);
      }
      throw new Refusal(message, present.every(thread => thread === undefined)
        ? "this head's review names no PR; drop --pr"
        : `pass ${prFlags(present)} for this head`);
    }
    return selector;
  }
  const recorded = recordedThreadsAtHead(events, head);
  if (recorded.length > 1) {
    throw new Refusal(`head ${shown(head)} is reviewed in more than one thread (${recorded.map(thread => thread === undefined ? "no PR" : `PR ${thread}`).join(", ")}), so arev cannot tell which review you mean`,
      `pass ${prFlags(recorded)} to choose the review thread`);
  }
  if (recorded.length === 1) return recorded[0];
  // Unreviewed, and only packets: more than one thread there is still two things to mean, so it is refused the same way.
  if (present.length > 1) {
    throw new Refusal(`head ${shown(head)} has packets for more than one thread (${present.map(thread => thread === undefined ? "no PR" : `PR ${thread}`).join(", ")}), so arev cannot tell which review you mean`,
      `pass ${prFlags(present)} to choose the review thread`);
  }
  return present[0];
}

export function coverageState(record: ReviewRecordV1, events: readonly LedgerEvent[]) {
  const { head, pr } = record.packet.subject;
  const excluded = new Set(record.packet.excluded?.map(({ path }) => path));
  const reviewable = new Set(record.packet.units?.filter(({ path }) => !excluded.has(path))
    .map(({ path }) => sanitize(path.trim())));
  const acceptedById = new Map<string, Extract<LedgerEvent, { type: "resolve" }>>();
  const authoredIds = new Set<string>();
  for (const event of events) {
    if (event.type === "record" && inThread(threadOf(event.record.packet.subject), event.record.packet.subject.head, pr, head)) {
      for (const finding of event.record.findings) {
        if (finding.id.startsWith(COVERAGE_PREFIX)) authoredIds.add(finding.id);
      }
    } else if (event.type === "resolve" && event.as === "accepted" && event.head === head && event.pr === pr &&
        !authoredIds.has(event.finding) && (!event.delegation || event.delegation.record === recordId(record))) {
      acceptedById.set(event.finding, event);
    }
  }
  const skips = new Map<string, CoverageSkip>();
  for (const skip of record.coverage.skipped) {
    if (reviewable.has(skip.path)) skips.set(skip.path, skip);
  }
  const open: CoverageSkip[] = [];
  const accepted: (CoverageSkip & { rationale?: string })[] = [];
  for (const skip of skips.values()) {
    const resolution = acceptedById.get(COVERAGE_PREFIX + skip.path);
    if (resolution === undefined) open.push(skip);
    else accepted.push({ ...skip, ...(resolution.rationale === undefined ? {} : { rationale: resolution.rationale }) });
  }
  const reviewed = new Set(record.coverage.reviewed.filter(path => reviewable.has(path))).size;
  return { open, accepted, counts: { reviewed, skipped: skips.size, accepted: accepted.length } };
}

export const FULL_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** A packet id is the sha256 of the packet's canonical JSON: a report's claim on it is checked before it is looked up. */
export const PACKET_ID = /^[a-f0-9]{64}$/;
export const receiptActor = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const instructionRef = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const isDecision = (value: unknown): value is ReviewDecision => REVIEW_DECISIONS.some(choice => choice === value);

export type ActionEvent = Extract<LedgerEvent, { type: "decision" | "resolve" }>;

export interface Attribution {
  by: "person" | "agent";
  actor?: string;
  instruction?: string;
  record?: string | null;
  /** Present only when the action was not matched operand by operand (#332). */
  basis?: "reported" | "<withheld>";
}

export const basisWords = (basis: NonNullable<Attribution["basis"]>): string =>
  basis === "reported" ? "reported by the conductor from the person's words" : "with a basis this arev does not know";

function attribution(event: ActionEvent, by: Attribution["by"]): Attribution {
  const { actor, delegation } = event;
  return { by,
    ...(typeof actor === "string" ? { actor: receiptActor.test(actor) ? shown(actor) : "<withheld>" } : {}),
    ...(delegation ? {
      instruction: typeof delegation.instruction === "string" && instructionRef.test(delegation.instruction)
        ? shown(delegation.instruction) : "<withheld>",
      record: delegation.record === null ? null : typeof delegation.record === "string" && PACKET_ID.test(delegation.record)
        ? delegation.record : "<withheld>",
      ...((delegation.basis ?? "matched") === "matched" ? {} : { basis: delegation.basis === "reported" ? "reported" as const : "<withheld>" as const }),
    } : {}),
  };
}

/** What `arev show` prints and `arev gate` reads (V1 T4). Evidence rides beside the lifecycle, which has no field for it. */
export interface EvidenceState {
  findingId: string;
  status: "needs_evidence" | "evidence_attached" | Exclude<RecordFinding["disposition"], "open">;
}

export interface ReviewView {
  head?: string;
  /** The review thread the view was scoped to, so a caller that passed `--pr N` reads which thread it got. */
  pr?: number;
  base?: string;
  mergeBase?: string;
  packet?: string;
  record?: string;
  verdict?: ReviewRecordV1["verdict"];
  call?: ReviewRecordV1["call"];
  /** The record's own lightness, so `arev show` echoes what `arev record --light` wrote. */
  light?: boolean;
  /** #197: the head's record reviewed no path. */
  incomplete?: "no coverage";
  findings: (ReviewFinding & { kind?: string; text?: string; evidence?: string[]; issue?: string })[];
  evidenceStates?: EvidenceState[];
  resolutions?: (Attribution & { findingId: string; head: string; as: (typeof RESOLVE_DISPOSITIONS)[number]; issue?: string })[];
  decisions?: (Attribution & { pr: number; head?: string; as: ReviewDecision })[];
  counts: ReviewFindingTally;
  openBlocking: string[];
}

const lifecycle = (finding: RecordFinding): ReviewFinding => ({
  id: finding.id,
  pass: finding.term,
  severity: finding.severity === "blocking" ? "important" : "nit",
  disposition: finding.disposition,
  ...(finding.path === undefined ? {} : { path: finding.path }),
  ...(finding.rationale === undefined ? {} : { rationale: finding.rationale }),
  ...(finding.anchor === undefined ? {} : { anchor: finding.anchor as ReviewAnchor }),
  ...(finding.origin === "pre_existing" ? { origin: "pre_existing" as const } : {}),
});

/**
 * Replay the ledger into the review of one head, scoped to that head's review thread: the records and resolves whose
 * packet carries the same `subject.pr`, or - for a head whose packet has none - only those recorded at that exact head.
 * The ledger is one file per project, so a resolve in one PR would otherwise settle the same finding id in another.
 *
 * Within a thread, records are finding sets keyed by their head; a resolve is an explicit disposition for its id at the
 * head it was recorded at, carrying the severity and term of the latest report of it. Ordinary resolutions carry to later
 * heads of the PR. Delegated ones apply only to the selected record. An id no report of the thread carried is ignored.
 */
export function ledgerEventsView(
  events: readonly LedgerEvent[], head?: string, pr?: ThreadSelector, options: { includeSettled?: boolean; includeCoverage?: boolean } = {},
): ReviewView {
  // `--pr N` without `--head` reads that PR's newest review: a caller that knows the thread need not name a head, and a
  // head two PRs share cannot answer for both. `--pr none` is a thread too - the one with no PR - so it is `null` here
  // rather than `undefined`, which means "no thread named, take any".
  const selected = pr === "none" ? null : pr;
  const threadOfEvent = (event: LedgerEvent): number | undefined => threadOf(subjectOf(event));
  const newest = (type: LedgerEvent["type"]) => [...events].reverse().find(event =>
    event.type === type && (selected === undefined || threadOfEvent(event) === (selected ?? undefined)));
  const lastRecord = newest("record"), lastPacket = newest("packet");
  const target = head
    ?? (lastRecord?.type === "record" ? lastRecord.record.packet.subject.head : undefined)
    ?? (lastPacket?.type === "packet" ? lastPacket.packet.subject.head : undefined);
  // The thread is the target head's own: the selector when the caller named one, else the only thread that head is
  // reviewed in, refused by name when a head carries two. Every selection below is scoped to it.
  // A stopped run has no packet at its new head. An explicit PR can still show the decision there.
  const stoppedHead = typeof pr === "number" && events.some(event => event.type === "decision" &&
    event.pr === pr && event.delegation?.record === null && event.head === target);
  const thread = target === undefined || stoppedHead ? selected ?? undefined : threadAtHead(events, target, pr);
  const atTarget = (event: LedgerEvent): boolean => {
    const subject = subjectOf(event);
    return subject !== undefined && subject.head === target && threadOf(subject) === thread;
  };
  const packetEvent = [...events].reverse().find(event => event.type === "packet" && atTarget(event));
  const recordEvent = [...events].reverse().find(event => event.type === "record" && atTarget(event));
  // A record's own packet is the one its report was validated against, so it wins over the newest packet event for the
  // head: a later packet (a re-run, a new base) describes a review this head's record never saw.
  const recordedPacket = recordEvent?.type === "record" ? recordEvent.record.packet : undefined;
  // The text and evidence a view prints belong to the records it replays: a record for a later head describes a review
  // this head never had, so a report text from it is not shown here.
  const recordIndex = recordEvent === undefined ? -1 : events.lastIndexOf(recordEvent);

  const sets: ReviewFindingSet[] = [];
  const resolutions: NonNullable<ReviewView["resolutions"]> = [];
  const decisions: NonNullable<ReviewView["decisions"]> = [];
  const latest = new Map<string, RecordFinding>(), shownRecord = new Map<string, RecordFinding>(), evidence = new Map<string, string[]>();
  const issues = new Map<string, string>();
  for (const [index, event] of events.entries()) {
    if (event.type === "record") {
      const subject = event.record.packet.subject;
      if (!inThread(threadOf(subject), subject.head, thread, target)) continue;
      sets.push({ head: subject.head, items: event.record.findings.map(lifecycle) });
      for (const finding of event.record.findings) {
        latest.set(finding.id, finding);
        if (recordIndex !== -1 && index > recordIndex) continue;
        shownRecord.set(finding.id, keepDescription(shownRecord.get(finding.id), finding));
        if (finding.evidence?.length) evidence.set(finding.id, [...finding.evidence]);
        else evidence.delete(finding.id);
      }
    } else if (event.type === "decision" && thread !== undefined && event.pr === thread && isDecision(event.as)) {
      decisions.push({ pr: thread, as: event.as, ...attribution(event, event.by === "agent" ? "agent" : "person"),
        ...(typeof event.head === "string" && FULL_OID.test(event.head) ? { head: event.head } : {}) });
    } else if (event.type === "resolve") {
      // A resolve names the thread it was made in (`arev resolve` writes it from the head it settles), so a resolve in
      // one PR is not replayed in another even when both report the same id. The thread with no PR has no branch to
      // follow, so it is that head's own.
      if (!inThread(event.pr, event.head, thread, target)) continue;
      if (!delegationMatchesRecord(event, recordEvent)) continue;
      if ((event.by === "person" || event.by === "agent") &&
          (event.as === "fixed" || event.as === "false_positive" || event.as === "accepted" || event.as === "deferred")) {
        resolutions.push({ findingId: shown(event.finding), head: shown(event.head), as: event.as, ...attribution(event, event.by),
          ...(event.as === "deferred" && event.issue !== undefined ? { issue: shown(event.issue) } : {}) });
      }
      const reported = latest.get(event.finding);
      if (!reported) continue;
      // #195: a deferral names the issue that tracks it; a later resolve of another kind clears it.
      if (event.as === "deferred" && event.issue !== undefined) issues.set(event.finding, shown(event.issue));
      else issues.delete(event.finding);
      sets.push({
        head: event.head,
        items: [{
          ...lifecycle(reported),
          disposition: event.as,
          ...(event.rationale === undefined ? {} : { rationale: event.rationale }),
        }],
      });
      // A resolve states its own evidence, so one without evidence clears what an earlier one showed.
      if (event.evidence?.length) evidence.set(event.finding, [...event.evidence]);
      else evidence.delete(event.finding);
    }
  }

  const effective = ledgerFindingsForHead(sets, target, options.includeSettled);
  const findings = effective.map(finding => {
    // The lifecycle merges a carried id across every record, so its path and anchor can describe a later head than the
    // one shown. Path, anchor and text all come from the last record at or before this head, like the evidence beside
    // them; only the disposition comes from the replay.
    const source = shownRecord.get(finding.id);
    const base = { ...finding };
    delete base.path;
    delete base.anchor;
    return {
      ...base,
      ...(source?.path === undefined ? {} : { path: source.path }),
      ...(source?.anchor === undefined ? {} : { anchor: source.anchor as ReviewAnchor }),
      ...(source?.text === undefined ? {} : { text: source.text }),
      ...(source?.kind === undefined ? {} : { kind: source.kind }),
      ...(evidence.has(finding.id) ? { evidence: evidence.get(finding.id)! } : {}),
      ...(finding.disposition === "deferred" && issues.has(finding.id) ? { issue: issues.get(finding.id)! } : {}),
    };
  });
  if (options.includeCoverage && recordEvent?.type === "record") {
    const coverage = coverageState(recordEvent.record, events);
    const coverageFinding = ({ path, reason }: CoverageSkip) => ({
      id: COVERAGE_PREFIX + path, path, text: reason, kind: "coverage-skip", pass: "compliance", severity: "important",
    } as const);
    for (const skip of coverage.open) findings.push({ ...coverageFinding(skip), disposition: "open" });
    if (options.includeSettled) {
      for (const skip of coverage.accepted) {
        findings.push({ ...coverageFinding(skip), disposition: "accepted",
          ...(skip.rationale === undefined ? {} : { rationale: skip.rationale }) });
      }
    }
  }
  // `recordedPacket` is the packet the head's record was validated against, taken above so the replay is scoped to the
  // same thread the view reports.
  const subject = recordedPacket?.subject ?? (packetEvent?.type === "packet" ? packetEvent.packet.subject : undefined);
  const packetId = recordedPacket?.id ?? (packetEvent?.type === "packet" ? packetEvent.packet.id : undefined);
  const evidenceStates: EvidenceState[] = [];
  if (recordedPacket && [...shownRecord.values()].some(finding => finding.kind === "unsupported-claim")) {
    const attached = new Set(events.flatMap(event => event.type === "evidence.attached" &&
      event.packetId === packetId && event.head === target ? [event.findingId] : []));
    const claims = options.includeSettled ? effective : ledgerFindingsForHead(sets, target, true);
    for (const { id, disposition } of claims) {
      if (shownRecord.get(id)?.kind !== "unsupported-claim") continue;
      evidenceStates.push({ findingId: id, status: disposition === "open"
        ? attached.has(id) ? "evidence_attached" : "needs_evidence" : disposition });
    }
  }
  return {
    ...(target === undefined ? {} : { head: target }),
    ...(thread === undefined ? {} : { pr: thread }),
    ...(typeof subject?.base === "string" ? { base: subject.base } : {}),
    ...(typeof subject?.mergeBase === "string" ? { mergeBase: subject.mergeBase } : {}),
    ...(packetId === undefined ? {} : { packet: packetId }),
    ...(recordEvent?.type === "record" ? { record: recordEvent.id } : {}),
    ...(recordEvent?.type === "record" ? { verdict: recordEvent.record.verdict, call: recordEvent.record.call } : {}),
    ...(recordEvent?.type === "record" && recordEvent.record.light ? { light: true } : {}),
    ...(recordEvent?.type === "record" && recordIncomplete(recordEvent.record) ? { incomplete: "no coverage" as const } : {}),
    findings,
    ...(evidenceStates.length === 0 ? {} : { evidenceStates }),
    ...(resolutions.length === 0 ? {} : { resolutions }),
    ...(decisions.length === 0 ? {} : { decisions }),
    counts: findingTally(findings),
    openBlocking: findings.filter(blocksApproval).map(finding => finding.id),
  };
}

/**
 * The replay an approval is judged by, and the one a reviewer is told about before writing: every delegated resolution
 * is dropped, because a delegation answers only the record its instruction named and the record being written is not in
 * the ledger yet, so the replay would match it against whichever record that head already holds.
 */
export function replayWithoutDelegations(events: readonly LedgerEvent[], head: string, pr: number): ReviewView {
  return ledgerEventsView(events.filter(event => event.type !== "resolve" || event.delegation === undefined), head, pr);
}


