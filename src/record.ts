/**
 * `ReviewRecordV1` (spec #1, Contract) — the report a reviewer records for one packet — its validation (AC3), and the
 * three commands that read and append records: `arev record`, `arev resolve`, `arev show`.
 *
 * The record's `packet` is the packet arev built and put in the ledger for that head, not the copy the report carries:
 * the report's copy is a claim, checked by `id` and `subject.head`, so a packet shape change never has to be re-ported
 * here. `arev show` replays the ledger through the ported finding lifecycle (`src/findings.ts`), which is what carries
 * an unresolved blocking finding to later heads and settles it once an explicit disposition names it.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { types } from "node:util";
import { EXIT, errorLine } from "@staix/cli-output";
import { parseReviewAnchor, reviewAnchorErrorMessage, type ReviewAnchor } from "./anchor.ts";
import { blocksApproval, findingTally, ledgerFindingsForHead, positionalFindingId, type ReviewFinding, type ReviewFindingSet, type ReviewFindingTally } from "./findings.ts";
import { deniedReportPath } from "./deny.ts";
import { storedFamily } from "./family.ts";
import { sanitize } from "./frame.ts";
import { decisionCommand, repeatedDecision, roundSignal } from "./review-rounds.ts";
import {
  FINDING_CATEGORIES, MAX_REPORT_BYTES, RESOLVE_DISPOSITIONS, REVIEW_DECISIONS, Refusal, delegationMatchesRecord, keepDescription,
  recordIncomplete, appendEvent, appendEventAt, canonicalJson, eventShaped, ledgerPath, lineShaped, readLedger,
  readLedgerSnapshotAt, recordId, reviewHome, reviewProjectId, secretShaped, shown, stringsIn, withLedgerLock,
  withLedgerLockAt, type Delegation, type FindingCategory, type LedgerEvent, type PacketBlock, type RecordFinding,
  type ReviewDecision, type ReviewRecordV1, type RubricScore,
} from "./ledger.ts";
import { bindPacketContract, buildPacket, PacketUsageError, type PacketRequest } from "./packet.ts";
import { commitOid, mergeBaseOid, repositoryRoot, reviewGit } from "./review-git.ts";
import { DEFAULT_ADVISORY_CAP, MAX_ADVISORY_CAP, parseReviewMd } from "./review-md.ts";
import { readRules } from "./rules.ts";

export const COVERAGE_PREFIX = "coverage:";

type CoverageSkip = ReviewRecordV1["coverage"]["skipped"][number];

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

const MAX_FINDINGS = MAX_ADVISORY_CAP, MAX_FINDING_BYTES = 64 * 1024;
const MAX_ID = 96, MAX_PATH = 512, MAX_TEXT = 2048, MAX_REF = 512, MAX_NAME = 128, MAX_FAMILY = 64, MAX_EVIDENCE = 16;
const TERMS = ["bugs", "security", "compliance"] as const, SEVERITIES = ["blocking", "advisory"] as const;
const DISPOSITIONS = ["open", "fixed", "false_positive", "accepted"] as const, ORIGINS = ["introduced", "pre_existing", "indeterminate"] as const;
const FINDING_FIELDS = ["id", "kind", "term", "severity", "path", "anchor", "text", "disposition", "rationale", "origin", "evidence", "category"];
const CATEGORIES = Object.keys(FINDING_CATEGORIES) as FindingCategory[];
const RECORD_FIELDS = ["v", "packet", "reviewer", "coverage", "findings", "verdict", "call", "rubricSha256", "rubricScores"];

function refuse(message: string, next: string): never {
  throw new Refusal(message, next);
}

const FULL_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** A commit id as a caller may type it on the command line: hexadecimal, full or abbreviated. */
const COMMITISH = /^(?:[a-f0-9]{4,64})$/;
/**
 * A `--head` value as the ledger spells heads. An abbreviation is a commit id the caller may type, so it is resolved
 * against this repository: comparing it to `subject.head` would report the ledger's silence for a head arev never
 * looked up. A value that resolves to no commit here is refused by name, because "no review at that head" and "that is
 * not a head here" are different facts. Callers shape-check the value with `COMMITISH` first, so this echo is hex.
 */
export function resolveHead(cwd: string, value: string): string {
  const result = reviewGit(cwd, ["rev-parse", "--verify", "-q", `${value}^{commit}`]);
  if (result.status === 0) return result.stdout.replace(/\r?\n$/, "");
  // What counts as full is the repository's own object format: 40 hexadecimal characters is a whole OID in a SHA-1
  // repository and a prefix in a SHA-256 one, where git resolves it but a length test alone would read it as a head.
  if (fullOidHere(cwd, value)) return value;
  // A file set has a full content ID even when this repository uses 40-character Git object names.
  if (PACKET_ID.test(value) && readLedger(cwd).some(event => event.type === "packet" &&
      event.packet.subject.kind === "file-set" && event.packet.subject.head === value)) return value;
  throw new Refusal(`--head ${value} does not name a commit in this repository`,
    "pass the full head SHA (40 characters, or 64 in a SHA-256 repository), or fetch that commit and retry");
}

/**
 * Whether `value` is written out in full for this repository, so a head the ledger records for a commit this checkout
 * does not hold is still readable by its full OID. The format is read from git, and an unreadable one (no repository
 * here) accepts either length: nothing on this side can then tell a prefix from a head.
 */
function fullOidHere(cwd: string, value: string): boolean {
  if (!FULL_OID.test(value)) return false;
  const format = reviewGit(cwd, ["rev-parse", "--show-object-format"]);
  if (format.status !== 0) return true;
  return value.length === (format.stdout.trim() === "sha256" ? 64 : 40);
}
/** A packet id is the sha256 of the packet's canonical JSON: a report's claim on it is checked before it is looked up. */
const PACKET_ID = /^[a-f0-9]{64}$/;
/** A review thread is a PR number, in the shape `arev packet --pr` takes it; `arev gate` reads it here too. */
export const PR_NUMBER = /^[1-9][0-9]*$/;
/** The JSON type of a report value: what a refusal says when it may not say the value itself. */
const jsonType = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "an array" : typeof value;
/**
 * The only report text a refusal echoes: a plain identifier in the finding-id charset that matches no secret pattern. A
 * report is untrusted data and stderr is output, so any other value is named by its type instead (AGENTS.md: never
 * write a secret value to output).
 */
const echoName = (value: unknown): string =>
  typeof value === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(value) && !secretShaped(value) ? value : jsonType(value);

/** A plain own-data object with only the named fields: accessors, proxies, hidden fields and inherited keys are refused. */
function closed(raw: unknown, fields: readonly string[], what: string): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || types.isProxy(raw)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(raw)) || Object.getOwnPropertySymbols(raw).length) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(raw);
  if (Object.values(descriptors).some(field => !Object.hasOwn(field, "value") || !field.enumerable)) return undefined;
  if (Object.keys(descriptors).some(key => !fields.includes(key))) {
    refuse(`${what} has an unknown field (${Object.keys(descriptors).filter(key => !fields.includes(key)).map(echoName).join(", ")})`,
      `use only: ${fields.join(", ")}`);
  }
  return raw as Record<string, unknown>;
}

/** A dense own-data array within `max` entries. */
function rows(raw: unknown, max: number): unknown[] | undefined {
  if (!Array.isArray(raw) || types.isProxy(raw) || Object.getPrototypeOf(raw) !== Array.prototype
    || Object.getOwnPropertySymbols(raw).length || raw.length > max) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(raw);
  if (Object.keys(descriptors).length !== raw.length + 1) return undefined;
  if (!Object.entries(descriptors).every(([key, field]) => key === "length" || Object.hasOwn(field, "value") && field.enumerable)) return undefined;
  return raw;
}

/** An own data property, read without invoking an accessor. */
function own(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && Object.hasOwn(field, "value") ? field.value : undefined;
}

function text(raw: unknown, max: number, field: string, kind: "text" | "path" = "text"): string {
  const fix = `correct ${field} in the report and run arev record again`;
  if (typeof raw !== "string") return refuse(`${field} must be a string`, fix);
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed) > max) return refuse(`${field} must be 1-${max} UTF-8 bytes`, fix);
  if (kind === "path" && /[\p{Cc}\p{Cf}\\]/u.test(trimmed)) return refuse(`${field} must be a repository-relative path without control characters`, fix);
  if (kind === "path" && deniedReportPath(trimmed)) return refuse(`${field} is a denied repository path`, fix);
  const clean = sanitize(trimmed);
  if (Buffer.byteLength(clean) > max) return refuse(`${field} exceeds ${max} UTF-8 bytes after framing`, fix);
  return clean;
}

/** The same bounds for a value typed on the command line rather than in the report. */
function cliText(raw: unknown, max: number, field: string): string {
  const fix = `fix ${field} and retry`;
  if (typeof raw !== "string" || !raw.trim() || Buffer.byteLength(raw.trim()) > max) return refuse(`${field} must be 1-${max} UTF-8 bytes`, fix);
  const clean = sanitize(raw.trim());
  if (Buffer.byteLength(clean) > max) return refuse(`${field} exceeds ${max} UTF-8 bytes after framing`, fix);
  return clean;
}

/** Validate the same rationale bytes for console preview and record creation. */
export function consoleRationale(value: string): string {
  return cliText(value, MAX_TEXT, "Rationale");
}

function oneOf<const T extends string>(raw: unknown, allowed: readonly T[], field: string): T {
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    return refuse(`${field} must be ${allowed.map(value => `"${value}"`).join(" or ")}`, `set ${field} in the report and run arev record again`);
  }
  return raw as T;
}

function optionalText(row: Record<string, unknown>, key: string, max: number, field: string, kind: "text" | "path" = "text"): string | undefined {
  return row[key] === undefined ? undefined : text(row[key], max, field, kind);
}

export interface RunAttestation {
  packetId: string;
  host: string;
  model: string;
  implementer: string;
  sameFamilyFallback: boolean;
  /**
   * The family of a model the run observed the reviewer answer with (Pi's JSON stream, issue #210). Only `arev run`
   * sets it; without it a run record stores the host's family, as every existing attestation does.
   */
  observedFamily?: string;
}

export interface RecordOptions {
  /** A trusted attestation supplied only by the run command. */
  run?: RunAttestation;
  /** Override the command named in report-validation repair guidance. */
  retryCommand?: string;
  /** The packet arev built for this head, as the ledger holds it. */
  packet: PacketBlock;
  /** REVIEW.md's cap when the packet carries it, else `DEFAULT_ADVISORY_CAP`. */
  maxAdvisories?: number;
  /** `--implementer`; when the report also states one, the two must agree. */
  implementer?: string;
  /** `--light`: the review was made without a REVIEW.md. Only the flag states it; the report may not carry it. */
  light?: boolean;
}

/**
 * Validate one report against the packet for its head (AC3) and return it with the ledger's packet block.
 *
 * Refused: a packet id that is not the packet for that head, coverage that omits a unit, a positional finding id,
 * more advisory findings than the cap, and an empty finding list without `call.ok: true`. An `accepted` finding is
 * refused too, from any caller: accepting a risk is the person's decision, taken through `arev resolve --as accepted`
 * and never stated by a report. A `false_positive` without evidence is refused because AC4's gate could never pass on it.
 */
export function parseReviewRecord(raw: unknown, options: RecordOptions): ReviewRecordV1 {
  const { retryCommand } = options;
  try {
    return validateReviewRecord(raw, options);
  } catch (error) {
    if (retryCommand && error instanceof Refusal && error.next.includes("arev record")) {
      throw new Refusal(error.message, error.next.replaceAll("arev record", () => retryCommand));
    }
    throw error;
  }
}

function validateRubricScores(row: Record<string, unknown>, packet: PacketBlock): RubricScore[] | undefined {
  const retry = "use the bound rubric from packet.json and run arev record again";
  const rubric = packet.rubric;
  if (packet.profile !== "rubric") {
    if (row.rubricSha256 !== undefined || row.rubricScores !== undefined) {
      refuse("rubric scores apply only to a rubric packet", "remove the rubric fields from this report");
    }
    return undefined;
  }
  if (!rubric || row.rubricSha256 !== rubric.sha256) refuse("rubricSha256 does not match the packet's rubric", retry);
  const scores = rows(row.rubricScores, rubric.criteria.length);
  if (!scores || scores.length !== rubric.criteria.length) refuse("rubricScores must score every bound rubric criterion once", retry);
  const byId = new Map<string, RubricScore>();
  const scales = new Map(rubric.criteria.map(({ id, scale }) => [id, scale]));
  for (const entry of scores) {
    const item = closed(entry, ["id", "score"], "a rubric score");
    const id = item?.id, score = item?.score;
    if (typeof id !== "string" || !scales.has(id) || byId.has(id)) {
      refuse("rubricScores contains an unknown or duplicate criterion id", retry);
    }
    if (scales.get(id) === "binary" ? typeof score !== "boolean"
      : typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5) {
      refuse("rubricScores contains a value outside its criterion scale", retry);
    }
    byId.set(id, { id, score: score as boolean | number });
  }
  return rubric.criteria.map(({ id }) => byId.get(id)!);
}

function findingKind(value: unknown, packet: PacketBlock, field: string): string | undefined {
  if (value === undefined) return undefined;
  const profile = packet.profile;
  const supportsClaims = profile === "document" || profile === "paper" || profile === "material";
  if (supportsClaims && value === "unsupported-claim") return value;
  if (profile === "document" && typeof value === "string" &&
      packet.checklistItems?.some(number => value === `checklist-${number}`)) return value;
  if (profile === "material" &&
      (value === "screening-disagreement" || value === "card-fidelity" || value === "citation-support")) return value;
  return refuse(`${field} is not allowed by the packet profile and checklist`,
    `use a kind defined for this packet, or omit ${field}`);
}

function validateReviewRecord(raw: unknown, options: RecordOptions): ReviewRecordV1 {
  const cap = options.maxAdvisories ?? DEFAULT_ADVISORY_CAP;
  if (!Number.isSafeInteger(cap) || cap < 0 || cap > MAX_FINDINGS) refuse(`the advisory cap ${cap} is not an integer in 0-${MAX_FINDINGS}`, `fix review.advisory_cap in the packet, or omit it for the default ${DEFAULT_ADVISORY_CAP}`);
  const row = closed(raw, RECORD_FIELDS, "the report");
  if (!row) refuse("the report must be a plain JSON object with own data fields only", "write the report as JSON with no accessors, prototypes or hidden fields");
  if (row.v !== 1) refuse(`the report's v must be the number 1 (got ${jsonType(row.v)}); this arev reads v: 1`, "set v to 1 in the report");

  const claim = row.packet;
  const declaredId = own(claim, "id"), declaredHead = own(own(claim, "subject"), "head");
  const head = options.packet.subject.head;
  if (declaredId !== options.packet.id) {
    refuse(`the report's packet id is not the packet for head ${head} (${options.packet.id})`,
      `build the report from the packet.json arev wrote for ${head}: arev packet --pr N --out DIR`);
  }
  if (declaredHead !== head) refuse(`the report's packet subject head is not ${head}`, `write the report from the packet.json arev wrote for ${head}`);

  const reviewerRow = closed(row.reviewer, ["id", "modelFamily", "model", "started", "implementer", "sameFamilyFallback"], "reviewer");
  if (!reviewerRow) refuse("reviewer must be a plain object with id, modelFamily, started and sameFamilyFallback", "add the reviewer block to the report");
  let reviewer: ReviewRecordV1["reviewer"];
  if (options.run) {
    const { host, model, implementer, sameFamilyFallback, observedFamily } = options.run;
    if (options.run.packetId !== options.packet.id) {
      refuse("The reviewer reported a different packet from the one given to this run", "use the packet issued for this review");
    }
    reviewer = { id: host, modelFamily: storedFamily(observedFamily ?? host), model, implementer, sameFamilyFallback, started: "run" };
  } else {
    const declaredImplementer = optionalText(reviewerRow, "implementer", MAX_NAME, "reviewer.implementer");
    const flaggedImplementer = options.implementer === undefined ? undefined : cliText(options.implementer, MAX_NAME, "--implementer");
    if (declaredImplementer !== undefined && flaggedImplementer !== undefined && declaredImplementer !== flaggedImplementer) {
      refuse(`--implementer ${shown(flaggedImplementer)} disagrees with the report's reviewer.implementer ${echoName(declaredImplementer)}`,
        "drop one of them; --implementer overrides only when the report states none");
    }
    if (typeof reviewerRow.sameFamilyFallback !== "boolean") refuse("reviewer.sameFamilyFallback must be true or false", "set it in the report: true when the reviewer is the implementer's family and the gate may allow it");
    reviewer = {
      id: text(reviewerRow.id, MAX_NAME, "reviewer.id"),
      modelFamily: storedFamily(text(reviewerRow.modelFamily, MAX_FAMILY, "reviewer.modelFamily")),
      started: oneOf(reviewerRow.started, ["self", "manual"] as const, "reviewer.started"),
      sameFamilyFallback: reviewerRow.sameFamilyFallback,
      ...(reviewerRow.model === undefined ? {} : { model: text(reviewerRow.model, MAX_NAME, "reviewer.model") }),
      ...((declaredImplementer ?? flaggedImplementer) === undefined ? {} : { implementer: declaredImplementer ?? flaggedImplementer }),
    };
  }

  const coverageRow = closed(row.coverage, ["reviewed", "skipped"], "coverage");
  if (!coverageRow) refuse("coverage must be a plain object with reviewed and skipped", "add the coverage block to the report");
  const reviewedRows = rows(coverageRow.reviewed, 4096);
  if (!reviewedRows) refuse("coverage.reviewed must be an array of at most 4096 paths", "list every unit you read under coverage.reviewed");
  const skippedRows = rows(coverageRow.skipped, 4096);
  if (!skippedRows) refuse("coverage.skipped must be an array of at most 4096 objects", "list every unit you did not read under coverage.skipped with a reason");
  const coverage: ReviewRecordV1["coverage"] = {
    reviewed: reviewedRows.map((path, index) => text(path, MAX_PATH, `coverage.reviewed[${index}]`, "path")),
    skipped: skippedRows.map((entry, index) => {
      const skipped = closed(entry, ["path", "reason"], `coverage.skipped[${index}]`);
      if (!skipped) refuse(`coverage.skipped[${index}] must be a plain object with path and reason`, "give each skipped unit a path and a reason");
      return { path: text(skipped.path, MAX_PATH, `coverage.skipped[${index}].path`, "path"), reason: text(skipped.reason, MAX_TEXT, `coverage.skipped[${index}].reason`) };
    }),
  };
  // Compared as the report wrote them, not by the stored spelling: `text` frames a path for display, so a real path that
  // begins with a framed header (`--- from x`) would otherwise never match the unit the packet names.
  const exactPath = (raw: unknown): string => (typeof raw === "string" ? raw.trim() : "");
  const covered = new Set([...reviewedRows.map(exactPath), ...skippedRows.map(entry => exactPath(own(entry, "path")))]);
  const missing = (options.packet.units ?? []).map(unit => unit.path).filter(path => !covered.has(path));
  if (missing.length > 0) {
    refuse(`coverage omits ${missing.length} packet unit(s): ${missing.slice(0, 5).map(shown).join(", ")}${missing.length > 5 ? ", ..." : ""}`,
      "review or skip every unit in the packet's units, then run arev record again");
  }

  const findingRows = rows(row.findings, MAX_FINDINGS);
  if (!findingRows) refuse(`findings must be an array of at most ${MAX_FINDINGS} entries`, "record at most 64 findings in one report");
  const ids = new Set<string>();
  const findings = findingRows.map((entry, index): RecordFinding => {
    const at = `findings[${index}]`;
    const finding = closed(entry, FINDING_FIELDS, at);
    if (!finding) refuse(`${at} must be a plain object with only ${FINDING_FIELDS.join(", ")}`, `correct ${at} in the report`);
    const id = text(finding.id, MAX_ID, `${at}.id`);
    if (!/^[A-Za-z0-9._:-]+$/.test(id)) refuse(`${at}.id must match ^[A-Za-z0-9._:-]{1,96}$`, "use a semantic id such as compliance:unpinned-dependency");
    if (id.startsWith(COVERAGE_PREFIX)) {
      refuse(`${at}.id uses the reserved coverage: prefix`, "report skipped paths in coverage.skipped and use a different finding id");
    }
    if (ids.has(id)) refuse(`${at}.id ${echoName(id)} repeats an earlier finding's id`, "give each finding its own id");
    ids.add(id);
    if (positionalFindingId(id)) {
      refuse(`${at}.id ${echoName(id)} is a positional label, which names a different finding on every review`,
        "rename it to a semantic id (the defect, not its number), such as security:denied-path-in-brief");
    }
    const path = optionalText(finding, "path", MAX_PATH, `${at}.path`, "path");
    let anchor: ReviewAnchor | undefined;
    if (finding.anchor !== undefined) {
      try {
        anchor = parseReviewAnchor(finding.anchor);
      } catch (error) {
        refuse(`${at}.anchor is invalid: ${reviewAnchorErrorMessage(error)}`, `correct ${at}.anchor and run arev record again`);
      }
    }
    if (path !== undefined && anchor && path !== anchor.path) refuse(`${at}.path and ${at}.anchor.path differ`, "use the same repository-relative path in both");
    const rationale = optionalText(finding, "rationale", MAX_TEXT, `${at}.rationale`);
    const disposition = oneOf(finding.disposition, DISPOSITIONS, `${at}.disposition`);
    const evidenceRows = finding.evidence === undefined ? undefined : rows(finding.evidence, MAX_EVIDENCE);
    if (finding.evidence !== undefined && !evidenceRows) refuse(`${at}.evidence must be an array of at most ${MAX_EVIDENCE} refs`, "list each evidence ref as a string such as path:line");
    const evidence = evidenceRows?.map((ref, position) => text(ref, MAX_REF, `${at}.evidence[${position}]`));
    if (disposition === "accepted") {
      // A recorded report never carries this, at a terminal or anywhere else: running `arev record` is not the person's
      // decision, and `arev gate` reads the disposition this writes. Only `arev resolve --as accepted` states it, and that
      // command needs a report of the id first, so the next step starts by recording the finding as open.
      refuse(`${at} states accepted; accepted is the person's decision and is not a report's to make`,
        `record the finding as open, then run arev resolve ${shown(id)} --as accepted --rationale "<what was accepted>" from your own terminal`);
    }
    if (disposition === "false_positive" && !evidence?.length) {
      refuse(`${at} is a false_positive without evidence`, "add evidence (path:line or a command's output) that settles it, or record it as open");
    }
    const kind = findingKind(finding.kind, options.packet, `${at}.kind`);
    return {
      id,
      ...(kind === undefined ? {} : { kind }),
      term: oneOf(finding.term, TERMS, `${at}.term`),
      severity: oneOf(finding.severity, SEVERITIES, `${at}.severity`),
      disposition,
      origin: oneOf(finding.origin, ORIGINS, `${at}.origin`),
      text: text(finding.text, MAX_TEXT, `${at}.text`),
      ...(path === undefined ? {} : { path }),
      ...(anchor === undefined ? {} : { anchor }),
      ...(rationale === undefined ? {} : { rationale }),
      ...(evidence === undefined ? {} : { evidence }),
      ...(finding.category === undefined ? {} : { category: oneOf(finding.category, CATEGORIES, `${at}.category`) }),
    };
  });
  if (findings.filter(finding => finding.severity === "advisory").length > cap) {
    refuse(`${findings.filter(finding => finding.severity === "advisory").length} advisory findings exceed the cap of ${cap}`,
      "drop the weakest advisories or raise review.advisory_cap in REVIEW.md");
  }
  if (Buffer.byteLength(JSON.stringify(findings)) > MAX_FINDING_BYTES) refuse(`the findings exceed ${MAX_FINDING_BYTES} bytes`, "shorten their text");
  // Issue #136: a run record states the call arev observed, the way its reviewer block does: `arev run` records only
  // after the reviewer exited 0 within the timeout with a report it parsed. The reviewer's own call field is not read.
  let call: ReviewRecordV1["call"] = { ok: true };
  if (!options.run) {
    const callRow = closed(row.call, ["ok", "error"], "call");
    if (!callRow) refuse("call must be a plain object with ok and an optional error", "add call: { ok: true } or call: { ok: false, error } to the report");
    if (typeof callRow.ok !== "boolean") refuse("call.ok must be true or false", "set call.ok to whether the review call itself succeeded");
    call = { ok: callRow.ok, ...(callRow.error === undefined ? {} : { error: text(callRow.error, MAX_TEXT, "call.error") }) };
  }
  if (findings.length === 0 && call.ok !== true) refuse("an empty finding list is accepted only with call.ok true", "a failed call cannot report a clean review; set call.ok to false and name the failure, or record what you found");

  const rubricScores = validateRubricScores(row, options.packet);
  const verdict = oneOf(row.verdict, ["approved", "changes_requested"] as const, "verdict");
  // #196: the verdict must agree with the blocking findings, from every write path (CLI, MCP, arev run, import, core).
  const openBlocking = findings.find(finding => finding.severity === "blocking" && finding.disposition === "open");
  if (verdict === "approved" && openBlocking !== undefined) {
    refuse(`the verdict is approved while blocking finding ${echoName(openBlocking.id)} is open; change the verdict or the finding's severity`,
      `set verdict to changes_requested, or change ${echoName(openBlocking.id)} to severity advisory if it does not block`);
  }
  if (verdict === "changes_requested" && !findings.some(finding => finding.severity === "blocking")) {
    refuse("the verdict is changes_requested but no finding is blocking; change the verdict or a finding's severity",
      "set verdict to approved, or change the finding that requires the change to severity blocking");
  }
  return {
    v: 1,
    packet: options.packet,
    reviewer,
    coverage,
    findings,
    ...(rubricScores === undefined ? {} : { rubricScores }),
    verdict,
    call,
    // Only `--light` states this: the report is untrusted content, and the flag is the reviewer's claim about the run.
    ...(options.light ? { light: true } : {}),
    // #197: stored, not refused, so the verdict text is kept; the gate and the stop read it.
    ...(recordIncomplete({ packet: options.packet, coverage } as ReviewRecordV1) ? { incomplete: "no coverage" as const } : {}),
  };
}

/** What `arev show` prints and `arev gate` reads (V1 T4). Evidence rides beside the lifecycle, which has no field for it. */
export interface EvidenceState {
  findingId: string;
  status: "needs_evidence" | "evidence_attached" | Exclude<RecordFinding["disposition"], "open">;
}

interface Attribution {
  by: "person" | "agent";
  actor?: string;
  instruction?: string;
  record?: string | null;
}

function attribution(event: ActionEvent, by: Attribution["by"]): Attribution {
  const { actor, delegation } = event;
  return { by,
    ...(typeof actor === "string" ? { actor: receiptActor.test(actor) ? shown(actor) : "<withheld>" } : {}),
    ...(delegation ? {
      instruction: typeof delegation.instruction === "string" && instructionRef.test(delegation.instruction)
        ? shown(delegation.instruction) : "<withheld>",
      record: delegation.record === null ? null : typeof delegation.record === "string" && PACKET_ID.test(delegation.record)
        ? delegation.record : "<withheld>",
    } : {}),
  };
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
  resolutions?: (Attribution & { findingId: string; head: string; as: ResolveOptions["as"]; issue?: string })[];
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
 * The request that rebuilds a stored packet from its own subject. A subject that is a fixed base and head rebuilds to
 * the same packet; a workspace subject does not, because it names HEAD while the tree is what moved.
 */
function rebuildRequest(subject: PacketBlock["subject"]): PacketRequest | undefined {
  if (subject.kind === "range" && subject.base) {
    // The PR number rides along: a packet built with `--pr` carries it in its subject, so a rebuild without it would
    // produce a different id and refuse every report written from a PR packet.
    return { kind: "range", base: subject.base, head: subject.head, ...(subject.pr === undefined ? {} : { pr: subject.pr, baseRef: subject.baseRef }) };
  }
  if (subject.kind === "commit") return { kind: "commit", commit: subject.head };
  if (subject.kind === "workspace") return { kind: "workspace" };
  // ponytail: a `files` packet does not keep the scope paths it was built from, so it cannot be rebuilt and its report
  // is still checked against the stored event alone. Ceiling: an edit after `arev packet --files P...` leaves a stale
  // packet accepted for the same head. Lifting it needs the scope paths stored on the packet event.
  return undefined;
}

function packetEventById(events: readonly LedgerEvent[], packetId: string) {
  return events.findLast((event): event is Extract<LedgerEvent, { type: "packet" }> =>
    event.type === "packet" && event.packet.id === packetId);
}

/** Recheck only the packet and review constraints used by the prepared record. */
export function assertPacketStillCurrent(prepared: Extract<LedgerEvent, { type: "packet" }>, events: readonly LedgerEvent[]): void {
  const current = packetEventById(events, prepared.packet.id);
  const payload = ({ packet, review }: typeof prepared) => canonicalJson({ packet, review });
  if (current === undefined || payload(current) !== payload(prepared)) {
    throw new Refusal("The ledger packet changed while the review was being prepared",
      "rebuild the packet and retry recording the review");
  }
}

/** Check the exact packet ID and rebuild the subject before reusing its review obligations. */
export function requireCurrentPacket(cwd: string, head: string, packetId: string, events = readLedger(cwd)) {
  if (!FULL_OID.test(head) || !PACKET_ID.test(packetId)) {
    throw new Refusal("The review does not name a full head and packet ID", "use the head and id from packet.json");
  }
  const packetEvent = packetEventById(events, packetId);
  if (!packetEvent || packetEvent.type !== "packet") {
    throw new Refusal(`no packet ${packetId} is in the ledger`,
      `run arev packet for the head this report reviews (arev packet --pr N --out DIR), then write the report from its packet.json`);
  }
  if (packetEvent.packet.subject.head !== head) {
    throw new Refusal(`the packet ${packetId} is for head ${packetEvent.packet.subject.head}, not ${head}`,
      `write the report from the packet.json arev wrote for ${head}, or fix packet.subject.head to the head that packet describes`);
  }
  const request = rebuildRequest(packetEvent.packet.subject);
  if (request) {
    let rebuilt: string;
    try {
      const packet = buildPacket(cwd, request).packet;
      // The review names the contract captured with its packet. Rebuild Git data without re-reading mutable text.
      rebuilt = bindPacketContract(packet, packetEvent.packet.contract).id;
    } catch (error) {
      // A packet that cannot be rebuilt cannot be shown to match, and an unrun check is not a pass.
      throw new Refusal(`arev cannot rebuild the packet for head ${head} to check the report against: ${shown(error instanceof Error ? error.message : "unknown error")}`,
        `fetch the reviewed commits and retry, or rerun arev packet for ${head} and rewrite the report from its packet.json`);
    }
    if (rebuilt !== packetEvent.packet.id) {
      throw new Refusal(`the packet changed since arev packet (${packetEvent.packet.id} was recorded, ${rebuilt} is what arev builds for head ${head} now)`,
        "rerun arev packet and rewrite the report from the new packet.json; a workspace subject counts every uncommitted file, the report included, so keep the report outside the worktree");
    }
  }
  return packetEvent;
}

/** The review thread a packet belongs to: its PR number, or `undefined` for a packet built without one. */
const threadOf = (subject: PacketBlock["subject"] | undefined): number | undefined => subject?.pr;

/** The subject of an event that carries a packet, so a thread or a head can be read from either kind. */
const subjectOf = (event: LedgerEvent): PacketBlock["subject"] | undefined =>
  event.type === "record" ? event.record.packet.subject : event.type === "packet" ? event.packet.subject : undefined;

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
function threadAtHead(events: readonly LedgerEvent[], head: string, selector?: ThreadSelector): number | undefined {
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
 * The blocking findings the ledger holds open in a record's thread at its head, minus the ones the record itself
 * settles. #303: `parseReviewRecord` refuses an approval whose own report leaves a blocking finding open, but it cannot
 * see an id the report never mentions, so an approval could abandon a blocker the head carries and a later rejection
 * would escalate work the approval had already agreed to.
 *
 * The replay is the gate's own, so the gate's rules decide what blocks: a carried `important` finding of this PR, but not
 * an open `pre_existing` one, not an advisory, and not an id a thread-wide `arev resolve` settled. A delegated
 * resolution belongs to the record its instruction named, and the replay would match it against whichever record the head
 * already holds: this record is not in the ledger yet, so a delegation for that other record says nothing about this
 * one, and every delegated resolution is dropped rather than settling an id for a review it never saw.
 *
 * A record's findings carry no `state` (`RecordFinding` has no such field, from any write path), so nothing derived here
 * can be `needs_validation`.
 */
export function approvalObligations(events: readonly LedgerEvent[], record: ReviewRecordV1): string[] {
  const { head, pr } = record.packet.subject;
  // A record without a PR reviews one head and has no branch for a blocker to carry along: its thread is exactly that
  // head, so a later head is a different review and carries nothing. A record that is not an approval abandons nothing.
  if (pr === undefined || record.verdict !== "approved") return [];
  const thread = events.filter(event => event.type !== "resolve" || event.delegation === undefined);
  const settled = new Map(record.findings.map(finding => [finding.id, finding]));
  return ledgerEventsView(thread, head, pr).openBlocking.filter(id => {
    const reported = settled.get(id);
    // Repeating the id while it stays open does not settle it, and neither does downgrading it: the replay keeps a
    // blocker blocking when a later report still calls it open, so a report that never names the id is the same case.
    if (reported?.disposition !== "fixed" && reported?.disposition !== "false_positive") return true;
    // A settle this head cannot check is a claim: a fix or a false positive needs the evidence that settles it.
    return reported.evidence === undefined || reported.evidence.length === 0;
  });
}

/**
 * A report refused for what it says, not for a failure of the ledger: `arev run` reports this cause as the report's own
 * (#303). Every other refusal from the recording step there stays a recording error (#242).
 */
export class ApprovalObligationRefusal extends Refusal {}

/**
 * Refuse an approval that abandons a blocker still open in its thread. Callers run it under the ledger lock on the
 * snapshot they append to, after the packet is rechecked, so a concurrent resolve or reopen is honoured and a refusal
 * leaves the ledger as it was. Diagnostics list ids only, bounded and screened: a finding's text is reviewed content.
 */
export function assertApprovalObligations(events: readonly LedgerEvent[], record: ReviewRecordV1): void {
  const open = approvalObligations(events, record);
  if (open.length === 0) return;
  const listed = open.slice(0, 5).map(echoName).join(", ") + (open.length > 5 ? `, and ${open.length - 5} more` : "");
  throw new ApprovalObligationRefusal(
    `the approval abandons ${open.length === 1 ? "a blocking finding" : `${open.length} blocking findings`} this PR still has open: ${listed}`,
    "revisit each finding on this head: report it open with verdict changes_requested, or report it fixed or false_positive with the evidence that settles it");
}

const interactive = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);
const stderrTty = (): boolean => Boolean(process.stderr.isTTY);

/**
 * A malformed invocation, thrown rather than printed: `src/cli.ts` answers a `PacketUsageError` with `EXIT.usage` and
 * the command's own help, so record, resolve and show refuse a bad invocation the way packet already does.
 */
const usageError = (message: string): never => {
  throw new PacketUsageError(message);
};

function failure(error: unknown): number {
  if (!(error instanceof Refusal)) throw error;
  for (const line of errorLine("arev", error.message, "", { tty: stderrTty(), next: error.next })) console.error(line);
  return EXIT.fail;
}

interface Parsed { positionals: string[]; flags: Record<string, string[]> }
function parseArgs(args: readonly string[], spec: { value: readonly string[]; boolean: readonly string[] }): Parsed | undefined {
  const positionals: string[] = [], flags: Record<string, string[]> = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    if (spec.boolean.includes(arg)) {
      flags[arg] = [...(flags[arg] ?? []), ""];
      continue;
    }
    if (!spec.value.includes(arg)) return undefined;
    const value = args[++index];
    if (value === undefined || value.startsWith("-")) return undefined;
    flags[arg] = [...(flags[arg] ?? []), value];
  }
  return { positionals, flags };
}

/** Screen decoded reports before validation or staging can expose any value. */
export function assertReviewReportSafe(raw: unknown, label: string): void {
  // The raw screen cannot see a JSON escape, which the parse has now decoded: `\u0041` spells `A`, so a report can carry
  // a secret-shaped value past it. Every string the parsed report holds is screened the same way, still naming no value.
  const serialized = JSON.stringify(raw) ?? "";
  if (Buffer.byteLength(serialized) > MAX_REPORT_BYTES) {
    throw new Refusal(`the report ${label} exceeds ${MAX_REPORT_BYTES} bytes`, "shorten the report's text and retry");
  }
  if ([...stringsIn(raw)].some(secretShaped) || lineShaped(serialized)) {
    throw new Refusal(`the report ${label} matches a secret pattern, so nothing from it was recorded or shown`,
      "remove the secret-shaped value from the report, then write it again");
  }
}

/** Validate and append one report for callers that already have its decoded value. */
export function recordReview(
  cwd: string, raw: unknown, options: { label: string; implementer?: string; light?: boolean; run?: RunAttestation },
) {
  const { implementer, light, run } = options;
  const label = shown(options.label);
  assertReviewReportSafe(raw, label);
  const head = own(own(own(raw, "packet"), "subject"), "head");
  // The head is checked before it is ever echoed: it is report text, and the refusals below print it.
  if (typeof head !== "string" || !FULL_OID.test(head)) {
    throw new Refusal(`the report ${label} has no full commit SHA at packet.subject.head`,
      "write the report from the packet.json arev wrote: arev packet --pr N --out DIR");
  }
  // The report names the packet it was written from, and that is the one it is checked against: one head SHA can carry
  // a packet for each of two PRs opened against different bases, so the newest packet for the head is not the report's.
  const packetId = own(own(raw, "packet"), "id");
  if (typeof packetId !== "string" || !PACKET_ID.test(packetId)) {
    throw new Refusal(`the report ${label} has no packet id at packet.id`,
      "write the report from the packet.json arev wrote: arev packet --pr N --out DIR");
  }
  const packetEvent = requireCurrentPacket(cwd, head, packetId);
  const cap = packetEvent.review?.advisory_cap ?? DEFAULT_ADVISORY_CAP;
  const record = parseReviewRecord(raw, { packet: packetEvent.packet, maxAdvisories: cap, run,
    ...(implementer === undefined ? {} : { implementer }), ...(light ? { light: true } : {}) });
  const id = recordId(record);
  withLedgerLock(ledgerPath(cwd), () => {
    const current = readLedger(cwd);
    assertPacketStillCurrent(packetEvent, current);
    assertApprovalObligations(current, record);
    appendEvent(cwd, { v: 1, type: "record", at: new Date().toISOString(), id, record });
  });
  const blockingOpen = record.findings.filter(finding => finding.severity === "blocking" && finding.disposition === "open").length;
  return { id, head: record.packet.subject.head, verdict: record.verdict, call: record.call, findings: record.findings.length, blockingOpen };
}

/** `arev record <report.json> [--implementer NAME] [--light] [--json]`. */
export function recordCommand(cwd: string, args: readonly string[]): number {
  const parsed = parseArgs(args, { value: ["--implementer"], boolean: ["--json", "--light"] });
  if (!parsed) return usageError("record takes one report file and --implementer <name> | --light | --json");
  if (parsed.positionals.length !== 1) return usageError(`record takes exactly one report file (got ${parsed.positionals.length})`);
  const file = resolve(parsed.positionals[0]!);
  try {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      throw new Refusal(`cannot read the report ${shown(file)}`, "pass the path of the report JSON you wrote");
    }
    if (Buffer.byteLength(source) > MAX_REPORT_BYTES) throw new Refusal(`the report ${shown(file)} exceeds ${MAX_REPORT_BYTES} bytes`, "shorten the report's text and retry");
    // A report is untrusted text and every refusal below can name a value out of it, so the file is screened before it is
    // parsed and before any of it reaches a message. The ledger screens each event again as it is written; this screen is
    // what keeps a secret-shaped value out of stderr, and it names no value at all.
    if (lineShaped(source)) {
      throw new Refusal(`the report ${shown(file)} matches a secret pattern, so nothing from it was recorded or shown`,
        "remove the secret-shaped value from the report, then write it again");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(source);
    } catch {
      throw new Refusal(`${shown(file)} is not valid JSON`, "fix the report file and run arev record again");
    }
    const implementer = parsed.flags["--implementer"]?.at(-1);
    const { id, head, verdict, call, findings, blockingOpen } = recordReview(cwd, raw, {
      label: file, ...(implementer === undefined ? {} : { implementer }),
      ...(parsed.flags["--light"] === undefined ? {} : { light: true }),
    });
    if (parsed.flags["--json"] !== undefined) {
      console.log(JSON.stringify({ id, head, verdict, call, findings, blockingOpen }, null, 2));
    } else {
      console.log(`recorded ${id} for head ${head}`);
      console.log(`  ${findings} finding(s), ${blockingOpen} blocking open; next: arev show, then arev gate`);
    }
    return EXIT.ok;
  } catch (error) {
    return failure(error);
  }
}

export const RECORD_SELECTOR = /^[a-f0-9]{8,64}$/i;

export function matchingReviewRecords(
  events: readonly LedgerEvent[], selector: string, head?: string, pr?: ThreadSelector,
): Extract<LedgerEvent, { type: "record" }>[] {
  const prefix = selector.toLowerCase();
  const matches = new Map<string, Extract<LedgerEvent, { type: "record" }>>();
  for (const event of events) {
    if (event.type !== "record" || !event.id.startsWith(prefix)) continue;
    const subject = event.record.packet.subject;
    if (head !== undefined && subject.head !== head) continue;
    if (pr !== undefined && subject.pr !== (pr === "none" ? undefined : pr)) continue;
    matches.set(event.id, event);
  }
  return [...matches.values()];
}

interface ResolveOptions {
  as: "fixed" | "false_positive" | "accepted" | "deferred"; evidence?: readonly string[];
  /** #195: the issue that tracks a deferred finding: `#N`, `owner/repo#N` or an issue URL. Required for `deferred`. */
  issue?: string;
  rationale?: string; head?: string; pr?: ThreadSelector; record?: string; person: boolean;
}

const ISSUE_REF = /^(?:#[1-9]\d{0,9}|[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}#[1-9]\d{0,9}|https:\/\/[A-Za-z0-9.-]{1,253}(?::\d{1,5})?\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9]\d{0,9})$/;

/** #195: an issue ref in one of the three accepted forms, checked for format only (arev makes no network call). */
export function issueRef(value: string): string | undefined {
  const trimmed = value.trim();
  return ISSUE_REF.test(trimmed) && !secretShaped(trimmed) ? trimmed : undefined;
}

/** Append a disposition for a repository using the caller's authority. */
export function resolveFinding(cwd: string, id: string, options: ResolveOptions) {
  return withLedgerLock(ledgerPath(cwd), () => resolveFindingCore(id, options, () => readLedger(cwd),
    head => resolveHead(cwd, head), event => appendEvent(cwd, event)));
}

function requireFixedEvidence(id: string, options: ResolveOptions) {
  if (options.as === "fixed" && !options.evidence?.length) {
    const name = echoName(id);
    const visibleId = name === id ? name : "<id>";
    throw new Refusal("--as fixed needs --evidence",
      `run arev resolve ${visibleId} --as fixed --evidence <commit or path:line>`);
  }
}

/** CLI and MCP require evidence for fixed. Core and confirmed console callers keep their existing contracts. */
export function resolveFindingFromCommand(cwd: string, id: string, options: ResolveOptions) {
  requireFixedEvidence(id, options);
  return resolveFinding(cwd, id, options);
}

/** The console supplies a confirmed, authenticated person and an exact ledger snapshot. */
export function resolveFindingAt(file: string, id: string, options: Omit<ResolveOptions, "person" | "head" | "record"> & {
  home: string; head: string; actor: string; confirmed: true; revision: string;
}) {
  if (options.confirmed !== true || !options.actor?.trim() || secretShaped(options.actor)) {
    throw new Refusal("A confirmed person is required.", "Open the review in a verified console session and confirm the disposition.");
  }
  if (!FULL_OID.test(options.head)) throw new Refusal("A full review head is required.", "Open the recorded head and retry.");
  if (options.as !== "fixed" && !options.rationale?.trim()) {
    throw new Refusal("This disposition requires a rationale.", "Enter a reason and preview the disposition again.");
  }
  const read = () => {
    const snapshot = readLedgerSnapshotAt(file, options);
    if (snapshot.revision !== options.revision) {
      throw new Refusal("The ledger changed after preview.", "Refresh the review and preview the disposition again.");
    }
    return snapshot.events;
  };
  return withLedgerLockAt(file, options, () => resolveFindingCore(id, { ...options, person: true }, read, head => head,
    event => appendEventAt(file, { actor: options.actor, ...event }, options), "console"));
}

function resolveFindingCore(id: string, options: ResolveOptions, read: () => LedgerEvent[],
  resolve: (head: string) => string, append: (event: Extract<LedgerEvent, { type: "resolve" }>) => void,
  source: "core" | "console" | "conductor" = "core",
) {
  const consoleRationaleRequired = source === "console";
  if (source === "conductor") requireFixedEvidence(id, options);
  const { as, rationale, head: headFlag, pr } = options;
  const coveragePath = id.startsWith(COVERAGE_PREFIX) ? id.slice(COVERAGE_PREFIX.length) : undefined;
  const visibleId = shown(id) === "<withheld>" ? "<withheld>" : echoName(id);
  const evidence = (options.evidence ?? []).map((ref, index) => cliText(ref, MAX_REF, `--evidence[${index}]`));
  if (as === "accepted" && !options.person && source !== "conductor") {
    if (coveragePath !== undefined) {
      throw new Refusal("Accepting skipped coverage needs a person's interactive terminal",
        'get the coverage id from arev show and run arev resolve "<coverage-id>" --as accepted --rationale "<reason>" at your terminal');
    }
    throw new Refusal("accepted is the person's decision and is refused outside an interactive terminal", `run arev resolve ${visibleId} --as accepted --rationale "<what was accepted>" from your own terminal`);
  }
  if (as === "accepted" && rationale === undefined) throw new Refusal("--as accepted needs --rationale", `pass --rationale "<what was accepted>"`);
  let issue: string | undefined;
  if (as === "deferred") {
    issue = options.issue === undefined ? undefined : issueRef(options.issue);
    if (issue === undefined) {
      throw new Refusal(options.issue === undefined ? "--as deferred needs --issue" : "--issue must be #N, owner/repo#N or an issue URL",
        `run arev resolve ${visibleId} --as deferred --issue <#N, owner/repo#N or issue URL>`);
    }
  } else if (options.issue !== undefined) {
    throw new Refusal("--issue applies only to --as deferred", `drop --issue, or run arev resolve ${visibleId} --as deferred --issue <ref>`);
  }
  const needsEvidence = as === "false_positive" && !consoleRationaleRequired && evidence.length === 0;
  const requireEvidence = () => {
    if (needsEvidence) {
      throw new Refusal("--as false_positive needs --evidence", `pass --evidence path:line (or the command output) that settles ${visibleId}`);
    }
  };
  if (coveragePath === undefined) requireEvidence();
  const events = read();
  // `--pr N` resolves inside that thread, and without `--head` it reads that PR's newest record rather than the ledger's
  // newest: two PRs can share a head, and the newest record there belongs to whichever was recorded last. `--pr none`
  // is the thread with no PR, so it reads the newest record that names none.
  const newestRecord = [...events].reverse().find(event => event.type === "record"
    && (pr === undefined || threadOf(event.record.packet.subject) === (pr === "none" ? undefined : pr)));
  const head = headFlag === undefined
    ? (newestRecord?.type === "record" ? newestRecord.record.packet.subject.head : undefined)
    : resolve(headFlag);
  if (!head) throw new Refusal("the ledger has no head to resolve against", "pass --head <sha> or record a review first");
  // The thread is the head's own: `--pr` when given, else the only thread that head carries, refused when it carries
  // more than one. The resolve states it on the event, and it refuses an id that thread never reported, so one PR's
  // resolve cannot settle another PR's finding.
  const thread = threadAtHead(events, head, pr);
  const records = events.filter((event): event is Extract<LedgerEvent, { type: "record" }> =>
    event.type === "record" && inThread(threadOf(event.record.packet.subject), event.record.packet.subject.head, thread, head));
  if (options.record !== undefined) {
    if (!RECORD_SELECTOR.test(options.record)) {
      throw new Refusal("Invalid record id. Supply at least 8 hexadecimal characters.", "run arev show --json to get the record id");
    }
    // A numbered PR follows its latest review across head changes. A no-PR thread already selects just this head.
    const latest = records.at(-1);
    if (latest === undefined) throw new Refusal("No review record exists for the selected head and PR.",
      `run arev show --pr ${thread ?? "none"} --head ${shown(head)}`);
    const latestHead = latest.record.packet.subject.head;
    const matches = matchingReviewRecords(records, options.record);
    if (latestHead !== head || matches.length !== 1 || matches[0]?.id !== latest.id) {
      const cause = latestHead !== head ? "The selected head is stale"
        : matches.length > 1 ? "The record prefix is ambiguous" : "The requested record is not the latest";
      throw new Refusal(`${cause}. The latest record is ${shown(latest.id)} at head ${shown(latestHead)}.`,
        `arev show --pr ${thread ?? "none"} --head ${shown(latestHead)}`);
    }
  }
  const reportedFinding = records.some(event => event.record.findings.some(finding => finding.id === id));
  if (source === "conductor" && reportedFinding && !records.at(-1)?.record.findings.some(finding => finding.id === id)) {
    throw new Refusal("The selected record does not report this finding.", "Refresh the review and select a finding on that record.");
  }
  if (coveragePath !== undefined && !reportedFinding) {
    if (as !== "accepted") {
      throw new Refusal("Skipped coverage can only be accepted", "record a new review that covers the path, or have a person use --as accepted with --rationale");
    }
    const selected = records.findLast(event => event.record.packet.subject.head === head);
    const coverage = selected && coverageState(selected.record, events);
    if (!coverage || ![...coverage.open, ...coverage.accepted].some(skip => skip.path === coveragePath)) {
      const listed = records.some(event => event.record.coverage.skipped.some(skip => skip.path === coveragePath));
      throw new Refusal(listed ? "The selected head's latest review does not list that path as a reviewable skip"
        : "No record in the selected review thread lists that skipped path",
        `run arev show --pr ${thread ?? "none"} --head ${shown(head)} to list the open coverage ids`);
    }
  } else if (!reportedFinding) {
    throw new Refusal(thread === undefined
      ? `no record at ${shown(head)} reports the finding ${visibleId}`
      : `no record of PR ${thread} reports the finding ${visibleId}`,
      thread === undefined ? `pass --head of a head whose record reports it, or record that review first` : "run arev show to list the finding ids recorded for that PR");
  }
  if (coveragePath !== undefined && reportedFinding) requireEvidence();
  if (as === "deferred" && !options.person) {
    // #195: an agent defers a blocking finding only after the person narrowed or split the PR; the decision must be in
    // the ledger already, so the gate never passes on a decision it cannot see.
    // The replay's effective severity, not the last raw report: a blocker later reported as advisory is still blocking.
    const effective = ledgerEventsView(events, head, thread ?? "none", { includeSettled: true }).findings.find(finding => finding.id === id);
    const decided = thread !== undefined && events.some(event => event.type === "decision" && event.pr === thread &&
      (event.as === "narrow" || event.as === "split"));
    if (effective?.severity === "important" && !decided) {
      throw new Refusal(`${visibleId} is blocking and ${thread === undefined ? "the review has no PR" : `PR ${thread}`} has no narrow or split decision, so an agent cannot defer it`,
        thread === undefined
          ? `the person runs arev resolve ${visibleId} --as accepted --rationale "<what was accepted>" at their terminal`
          : `the person runs arev decide --pr ${thread} --as narrow --rationale "<what moves out>" (or --as split), or arev resolve ${visibleId} --as accepted --rationale "<what was accepted>" at their terminal`);
    }
  }
  const event: LedgerEvent = {
    v: 1, type: "resolve", at: new Date().toISOString(), head, finding: id, as,
    by: options.person ? "person" : "agent",
    ...(thread === undefined ? {} : { pr: thread }),
    ...(evidence.length ? { evidence } : {}),
    ...(issue === undefined ? {} : { issue }),
    ...(rationale === undefined ? {} : { rationale: consoleRationaleRequired ? consoleRationale(rationale) : cliText(rationale, MAX_TEXT, "--rationale") }),
  };
  append(event);
  return { finding: id, as, head, ...(thread === undefined ? {} : { pr: thread }), evidence, ...(issue === undefined ? {} : { issue }),
    ...(rationale === undefined ? {} : { rationale }) };
}

/** `arev resolve <finding-id> --as fixed|false_positive|accepted|deferred [--issue REF] [--evidence REF]... [--rationale TEXT] [--head SHA] [--pr N|none] [--record ID] [--json]`. */
export function resolveCommand(cwd: string, args: readonly string[]): number {
  const parsed = parseArgs(args, { value: ["--as", "--issue", "--evidence", "--rationale", "--head", "--pr", "--record"], boolean: ["--json"] });
  if (!parsed) return usageError("resolve takes one finding id and --as fixed|false_positive|accepted|deferred, with --issue, --evidence, --rationale, --head, --pr or --record");
  if (parsed.positionals.length !== 1) return usageError(`resolve takes exactly one finding id (got ${parsed.positionals.length})`);
  const id = parsed.positionals[0]!;
  const as = parsed.flags["--as"]?.at(-1);
  if (as !== "fixed" && as !== "false_positive" && as !== "accepted" && as !== "deferred") return usageError("resolve needs --as fixed, --as false_positive, --as accepted or --as deferred");
  const prFlag = parsed.flags["--pr"]?.at(-1);
  if (prFlag !== undefined && prFlag !== "none" && !PR_NUMBER.test(prFlag)) return usageError("Invalid PR number. Pass a positive integer to --pr, or none for a review with no PR.");
  const pr: ThreadSelector | undefined = prFlag === undefined ? undefined : prFlag === "none" ? "none" : Number(prFlag);
  const headFlag = parsed.flags["--head"]?.at(-1);
  if (headFlag !== undefined && !COMMITISH.test(headFlag)) return usageError("--head must be a commit SHA: 4 to 64 hexadecimal characters");
  const recordFlags = parsed.flags["--record"];
  const record = recordFlags?.[0];
  if (recordFlags && (recordFlags.length !== 1 || !RECORD_SELECTOR.test(record ?? ""))) {
    return usageError("Pass one full record id or at least 8 hexadecimal characters to --record.");
  }
  try {
    const rationale = parsed.flags["--rationale"]?.at(-1);
    const issue = parsed.flags["--issue"]?.at(-1);
    const outcome = resolveFindingFromCommand(cwd, id, {
      ...(issue === undefined ? {} : { issue }),
      as, person: interactive(), evidence: parsed.flags["--evidence"] ?? [],
      ...(rationale === undefined ? {} : { rationale }), ...(headFlag === undefined ? {} : { head: headFlag }),
      ...(pr === undefined ? {} : { pr }), ...(record === undefined ? {} : { record }),
    });
    if (parsed.flags["--json"] !== undefined) console.log(JSON.stringify(outcome, null, 2));
    else console.log(`resolved ${id} as ${as} at ${outcome.head}; next: arev show, then arev gate`);
    return EXIT.ok;
  } catch (error) {
    return failure(error);
  }
}

const isDecision = (value: unknown): value is ReviewDecision => REVIEW_DECISIONS.some(choice => choice === value);
function decisionEvent(pr: number, as: ReviewDecision, rationale: string): Extract<LedgerEvent, { type: "decision" }> {
  return { v: 1, type: "decision", at: new Date().toISOString(), pr, as, rationale: cliText(rationale, MAX_TEXT, "--rationale") };
}

type ConductorTarget = { project: string; revision: string; head: string };
export type ConductorAction = Readonly<ConductorTarget & (
  | ({ kind: "decide"; pr: number; as: ReviewDecision; rationale: string } &
      ({ record: string } | { record: null; base: string }))
  | { kind: "resolve"; pr: ThreadSelector; record: string; finding: string; as: ResolveOptions["as"];
      rationale?: string; evidence?: readonly string[]; issue?: string }
)>;
export interface ConductorConfirmation { actor: string; instruction: string; digest: string }
type ActionEvent = Extract<LedgerEvent, { type: "decision" | "resolve" }>;
type DelegatedEvent = ActionEvent & { by: "agent"; actor: string; head: string; delegation: Delegation };
export interface ConductorResult { status: "applied" | "already_applied"; event: DelegatedEvent }

/** The snapshot is read from an existing AREV ledger. Its revision hashes the exact bytes including newlines. */
export function conductorSnapshot(cwd: string, options: { home?: string } = {}) {
  const home = reviewHome(options.home);
  const file = ledgerPath(cwd, { home });
  try {
    return { project: reviewProjectId(cwd), ...readLedgerSnapshotAt(file, { home }) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return refuse("No review ledger exists for this repository.", "Record a review before requesting an action.");
  }
}

const actionRefusal = (message: string): never =>
  refuse(message, "Refresh the review snapshot and confirm the exact action in the configured conductor session.");
const receiptActor = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const instructionRef = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Copy only closed data before calling the host. The caller cannot change the request during confirmation. */
function exactAction(raw: ConductorAction): ConductorAction {
  const common = ["kind", "project", "revision", "head", "pr", "record", "as", "rationale"];
  const row = closed(raw, [...common, "base", "finding", "issue", "evidence"], "conductor action");
  if (!row || Object.values(row).includes(undefined)) return actionRefusal("Expected one complete conductor action.");
  const action = { ...row } as ConductorAction;
  if (typeof action.project !== "string" || !action.project || typeof action.revision !== "string" || !PACKET_ID.test(action.revision) ||
      typeof action.head !== "string" || !FULL_OID.test(action.head) ||
      !(action.pr === "none" || (Number.isSafeInteger(action.pr) && action.pr > 0)) ||
      (action.record !== null && (typeof action.record !== "string" || !PACKET_ID.test(action.record)))) {
    return actionRefusal("The action needs an exact project, snapshot, thread, full head and record selector.");
  }
  if (action.kind === "decide") {
    closed(row, action.record === null ? [...common, "base"] : common, "decision");
    if (typeof action.pr !== "number" || !isDecision(action.as) || typeof action.rationale !== "string" ||
        (action.record === null && (typeof action.base !== "string" || !FULL_OID.test(action.base)))) {
      return actionRefusal("A decision requires a PR, choice, rationale and a record or stopped PR base.");
    }
  } else if (action.kind === "resolve") {
    closed(row, [...common, "finding", "issue", "evidence"], "resolution");
    if (!action.record || !RESOLVE_DISPOSITIONS.includes(action.as) || typeof action.finding !== "string" ||
        !action.finding.trim() || /[\p{Cc}\p{Cf}]/u.test(action.finding) ||
        Buffer.byteLength(action.finding) > MAX_PATH + COVERAGE_PREFIX.length ||
        (action.issue !== undefined && (typeof action.issue !== "string" || !issueRef(action.issue)))) {
      return actionRefusal("A resolution requires a recorded finding, valid disposition and valid issue if supplied.");
    }
    if (action.evidence !== undefined) {
      const evidence = rows(action.evidence, MAX_EVIDENCE);
      if (!evidence) return actionRefusal("Expected a bounded list of evidence references.");
      evidence.forEach(ref => cliText(ref, MAX_REF, "evidence"));
      Object.assign(action, { evidence: Object.freeze([...evidence]) });
    }
  } else return actionRefusal("Unknown conductor action.");
  if (action.rationale !== undefined) cliText(action.rationale, MAX_TEXT, "rationale");
  if (eventShaped(action)) return actionRefusal("The action matches a secret pattern.");
  return Object.freeze(action);
}

function checkTarget(cwd: string, events: LedgerEvent[], action: ConductorAction) {
  const thread = action.pr === "none" ? undefined : action.pr;
  const records = events.filter((event): event is Extract<LedgerEvent, { type: "record" }> =>
    event.type === "record" && inThread(threadOf(event.record.packet.subject), event.record.packet.subject.head, thread, action.head));
  if (action.record !== null) {
    const latest = records.at(-1);
    if (!latest || latest.id !== action.record || latest.record.packet.subject.head !== action.head ||
        recordId(latest.record) !== action.record) {
      actionRefusal("The selected record and head are not the latest in this review thread.");
    }
    return;
  }
  // A stopped run refuses before recording its new head. The host verifies the live PR pins. Use the same
  // merge-base rules as the run and require a latched stop for this PR in the locked snapshot.
  if (records.some(event => event.record.packet.subject.head === action.head)) {
    actionRefusal("This PR head has a review. Supply its full record id.");
  }
  let mergeBase: string;
  try {
    if (commitOid(cwd, action.base) !== action.base || commitOid(cwd, action.head) !== action.head) {
      return actionRefusal("The PR pins must name full commits.");
    }
    mergeBase = mergeBaseOid(cwd, action.base, action.head);
  } catch {
    return actionRefusal("The PR commits or their merge base are unavailable locally.");
  }
  const { stopAfter } = parseReviewMd(readRules(repositoryRoot(cwd), mergeBase, []).rules);
  if (!roundSignal(events, action.pr, stopAfter).latched) actionRefusal("Only a stopped PR can omit the review record.");
}

/** Trusted host boundary. The host authenticates the peer and verifies the direct instruction against this exact
 * request, including the live PR pins. No CLI, MCP handler or ledger field provides that authority. */
export function applyConductorAction(cwd: string, raw: ConductorAction,
  confirm: (action: ConductorAction, digest: string) => ConductorConfirmation | undefined,
  options: { home?: string } = {},
): ConductorResult {
  const action = exactAction(raw);
  const home = reviewHome(options.home), file = ledgerPath(cwd, { home });
  if (action.project !== reviewProjectId(cwd)) actionRefusal("The action belongs to another repository.");
  const digest = createHash("sha256").update(canonicalJson(action)).digest("hex");
  const receipt = closed(typeof confirm === "function" ? confirm(action, digest) : undefined,
    ["actor", "instruction", "digest"], "conductor confirmation");
  const actor = receipt?.actor, instruction = receipt?.instruction;
  if (receipt?.digest !== digest || typeof actor !== "string" || !receiptActor.test(actor) ||
      /^(person|user|agent)$/i.test(actor) || typeof instruction !== "string" || !instructionRef.test(instruction) ||
      eventShaped(receipt)) return actionRefusal("No valid host confirmation for this action.");
  return withLedgerLockAt(file, { home }, () => {
    if (action.project !== reviewProjectId(cwd) || ledgerPath(cwd, { home }) !== file) {
      return actionRefusal("The review repository changed during confirmation.");
    }
    const { events, revision } = readLedgerSnapshotAt(file, { home });
    const prior = events.filter((event): event is ActionEvent =>
      (event.type === "decision" || event.type === "resolve") && event.delegation?.instruction === instruction);
    if (prior.length) {
      const applied = prior[0]!;
      if (prior.length !== 1 || applied.actor !== actor || applied.by !== "agent" ||
          applied.delegation?.digest !== digest || applied.delegation.record !== action.record ||
          applied.delegation.project !== action.project || applied.delegation.revision !== action.revision ||
          applied.head !== action.head || applied.pr !== (action.pr === "none" ? undefined : action.pr) ||
          applied.as !== action.as || (action.kind === "decide" ? applied.type !== "decision" :
            applied.type !== "resolve" || applied.finding !== action.finding)) {
        return actionRefusal("Conflicting or ambiguous use of this instruction.");
      }
      return { status: "already_applied", event: applied as DelegatedEvent };
    }
    if (revision !== action.revision) return actionRefusal("The ledger changed after confirmation.");
    checkTarget(cwd, events, action);
    const delegation: Delegation = { instruction, digest, revision, project: action.project, record: action.record,
      ...(action.record === null ? { base: action.base } : {}) };
    const append = (event: ActionEvent): ConductorResult => {
      const attributed = { ...event, by: "agent" as const, actor, head: action.head, delegation };
      appendEventAt(file, attributed, { home, revision });
      return { status: "applied", event: attributed };
    };
    if (action.kind === "decide") return append(decisionEvent(action.pr, action.as, action.rationale));
    let result: ConductorResult | undefined;
    resolveFindingCore(action.finding, { ...action, person: false }, () => events, head => head,
      event => { result = append(event); }, "conductor");
    return result!;
  });
}

export function decideCommand(cwd: string, args: readonly string[]): number {
  const parsed = parseArgs(args, { value: ["--pr", "--as", "--rationale"], boolean: [] });
  if (!parsed || parsed.positionals.length !== 0) return usageError("decide needs --pr N, --as and --rationale TEXT");
  const prFlag = parsed.flags["--pr"]?.at(-1);
  const pr = Number(prFlag);
  if (prFlag === undefined || !PR_NUMBER.test(prFlag) || !Number.isSafeInteger(pr)) {
    return usageError("decide needs a positive integer for --pr");
  }
  const as = parsed.flags["--as"]?.at(-1);
  if (!isDecision(as)) {
    return usageError("decide needs --as redesign, narrow, split or continue");
  }
  const rationale = parsed.flags["--rationale"]?.at(-1)?.trim();
  if (!rationale) return usageError("decide needs non-empty --rationale TEXT");
  try {
    if (!interactive()) {
      throw new Refusal("Only the person can record a review decision in an interactive terminal",
        `from your own terminal, run ${decisionCommand(pr)}`);
    }
    const event = decisionEvent(pr, as, rationale);
    const repeated = withLedgerLock(ledgerPath(cwd), () => {
      const prior = repeatedDecision(readLedger(cwd), pr, as);
      appendEvent(cwd, event);
      return prior;
    });
    console.log(`Recorded ${as} for PR ${pr}. Review rounds will restart.`);
    if (repeated !== undefined) {
      console.log(`PR ${pr} already had this decision from ${shown(repeated)}, and no review was recorded after it.`);
    }
    return EXIT.ok;
  } catch (error) {
    return failure(error);
  }
}

/** `arev show [--head SHA] [--pr N|none] [--json]`. */
export function showCommand(cwd: string, args: readonly string[]): number {
  const parsed = parseArgs(args, { value: ["--head", "--pr"], boolean: ["--json"] });
  if (!parsed) return usageError("show takes --head <sha>, --pr <n|none> and --json");
  if (parsed.positionals.length > 0) return usageError(`show takes no arguments after its flags (got ${parsed.positionals.length})`);
  const prFlag = parsed.flags["--pr"]?.at(-1);
  if (prFlag !== undefined && prFlag !== "none" && !PR_NUMBER.test(prFlag)) return usageError("Invalid PR number. Pass a positive integer to --pr, or none for a review with no PR.");
  const pr: ThreadSelector | undefined = prFlag === undefined ? undefined : prFlag === "none" ? "none" : Number(prFlag);
  const headFlag = parsed.flags["--head"]?.at(-1);
  if (headFlag !== undefined && !COMMITISH.test(headFlag)) return usageError("--head must be a commit SHA: 4 to 64 hexadecimal characters");
  try {
    // Resolved before the ledger is read: a `--head` that names no commit here is refused on its own terms, whether or
    // not this project has a ledger yet.
    const head = headFlag === undefined ? undefined : resolveHead(cwd, headFlag);
    const events = readLedger(cwd);
    if (events.length === 0) {
      console.log(`no review ledger for ${reviewProjectId(cwd)} yet; next: arev packet --pr N --out DIR`);
      return EXIT.ok;
    }
    const view = ledgerEventsView(events, head, pr, { includeCoverage: true });
    if (parsed.flags["--json"] !== undefined) {
      console.log(JSON.stringify(view, null, 2));
      return EXIT.ok;
    }
    console.log(`head ${view.head ?? "(none)"}${view.pr === undefined ? "" : ` pr ${view.pr}`}${view.base ? ` base ${view.base}` : ""}${view.mergeBase ? ` merge-base ${view.mergeBase}` : ""}`);
    console.log(`packet ${view.packet ?? "(none)"} record ${view.record ?? "(none)"}${view.verdict ? ` verdict ${view.verdict}` : ""}${view.call ? ` call ${view.call.ok ? "ok" : "failed"}` : ""}${view.light ? " light" : ""}${view.incomplete ? " incomplete (no coverage)" : ""}`);
    const counts = view.counts;
    console.log(`findings: ${counts.important} blocking (${counts.openImportant} open), ${counts.nit} advisory (${counts.openNit} open), ${counts.fixed} fixed, ${counts.falsePositive} false_positive, ${counts.accepted} accepted${counts.deferred ? `, ${counts.deferred} deferred` : ""}`);
    for (const finding of view.findings) {
      const oneLine = finding.text ?? "";
      console.log(`  ${finding.severity === "important" ? "!" : "-"} ${finding.id} ${finding.disposition}${finding.issue ? ` (${finding.issue})` : ""}${finding.path ? ` ${finding.path}` : ""}${oneLine ? `: ${oneLine.replace(/\s+/g, " ").slice(0, 160)}` : ""}`);
    }
    const who = (entry: Attribution) => `${entry.by}${entry.actor ? " " + entry.actor : ""}` +
      (entry.instruction ? ` (instruction ${entry.instruction}, record ${entry.record ?? "none"})` : "");
    for (const decision of view.decisions ?? []) {
      console.log(`  decision ${decision.as} for PR ${decision.pr} by ${who(decision)}${decision.head ? " at " + decision.head : ""}`);
    }
    for (const resolution of view.resolutions ?? []) {
      console.log(`  resolve ${resolution.findingId} ${resolution.as}${resolution.issue ? ` ${resolution.issue}` : ""} by ${who(resolution)} at ${resolution.head}`);
    }
    for (const entry of view.evidenceStates ?? []) console.log(`  evidence ${entry.findingId} ${entry.status}`);
    if (view.openBlocking.length) console.log(`gate: fails while these are open: ${view.openBlocking.join(", ")}`);
    return EXIT.ok;
  } catch (error) {
    return failure(error);
  }
}
