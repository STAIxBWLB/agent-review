/** A separate trusted-host operation for omissions in historical PR approvals (#304). */
import { createHash } from "node:crypto";
import { types } from "node:util";
import { positionalFindingId } from "./findings.ts";
import { sanitize } from "./frame.ts";
import {
  appendEventAt, canonicalJson, eventShaped, ledgerPath, readLedgerSnapshotAt, recordId, recordIncomplete,
  Refusal, reviewHome, reviewProjectId, withLedgerLockAt, type LedgerEvent,
} from "./ledger.ts";
import { COVERAGE_PREFIX, ledgerEventsView, type ConductorConfirmation, type ConductorResult } from "./record.ts";

export type CarriedFindingAction = Readonly<{
  kind: "resolve_carried";
  project: string;
  revision: string;
  pr: number;
  head: string;
  record: string;
  sourceHead: string;
  sourceRecord: string;
  finding: string;
  as: "fixed";
  evidence: readonly string[];
  rationale: string;
}>;

function refuse(message: string): never {
  throw new Refusal(message, "Refresh the PR review and confirm the exact carried fix in the configured conductor session.");
}

// Both the instruction and its receipt have closed, all-required shapes. Never invoke accessors
// or a caller's iterator while binding the digest to the data the host sees.
function exactFields(value: unknown, keys: readonly string[], array = false): boolean {
  if (!value || typeof value !== "object" || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
  if (Reflect.ownKeys(value).length !== keys.length + Number(array)) return false;
  return keys.every(key => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && Object.hasOwn(field, "value");
  });
}

const fullHead = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hash = /^[a-f0-9]{64}$/;
const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && !!value.trim() && Buffer.byteLength(value) <= max && Buffer.byteLength(sanitize(value)) <= max;

function exactAction(raw: CarriedFindingAction): CarriedFindingAction {
  if (!exactFields(raw, ["kind", "project", "revision", "pr", "head", "record", "sourceHead", "sourceRecord",
    "finding", "as", "evidence", "rationale"]) || raw.kind !== "resolve_carried" || raw.as !== "fixed" ||
      !Number.isSafeInteger(raw.pr) || raw.pr < 1 || typeof raw.project !== "string" ||
      ![raw.record, raw.sourceRecord, raw.revision].every(id => typeof id === "string" && hash.test(id)) ||
      ![raw.head, raw.sourceHead].every(id => typeof id === "string" && fullHead.test(id)) ||
      raw.sourceHead === raw.head || raw.sourceHead.length !== raw.head.length || raw.sourceRecord === raw.record ||
      typeof raw.finding !== "string" || !/^[A-Za-z0-9._:-]{1,96}$/.test(raw.finding) ||
      raw.finding.startsWith(COVERAGE_PREFIX) || positionalFindingId(raw.finding)) {
    refuse("A carried fix needs a numbered PR, two distinct full record and head pairs and a semantic finding ID.");
  }
  const refs = raw.evidence;
  if (types.isProxy(refs) || !Array.isArray(refs) || !refs.length || refs.length > 16 ||
      !exactFields(refs, Array.from({ length: refs.length }, (_, i) => String(i)), true) ||
      !refs.every(ref => bounded(ref, 512)) || !bounded(raw.rationale, 2048)) {
    refuse("A carried fix requires bounded evidence references and a rationale.");
  }
  const action = Object.freeze({ ...raw, evidence: Object.freeze([...refs]) });
  if (eventShaped(action)) refuse("The carried action matches a secret pattern.");
  return action;
}

function checkRecords(events: LedgerEvent[], action: CarriedFindingAction): void {
  const { pr, head, record, sourceHead, sourceRecord, finding } = action;
  const thread = events.filter((event): event is Extract<LedgerEvent, { type: "record" }> =>
    event.type === "record" && event.record.packet.subject.pr === pr);
  const current = thread.at(-1);
  if (!current || current.id !== record || current.record.packet.subject.head !== head || recordId(current.record) !== record ||
      current.record.verdict !== "approved" || !current.record.call.ok || recordIncomplete(current.record) ||
      current.record.findings.some(item => item.id === finding)) {
    refuse("The latest PR record must be the selected approval and omit the finding.");
  }

  // Omission on intermediate heads is fine. A re-report, including a reopen, changes the source.
  const source = thread.findLast(event => event.record.findings.some(item => item.id === finding));
  const reported = source?.record.findings.filter(item => item.id === finding);
  if (!source || source.id !== sourceRecord || source.record.packet.subject.head !== sourceHead ||
      recordId(source.record) !== sourceRecord || thread.filter(event => event.id === sourceRecord).length !== 1 ||
      reported?.length !== 1 || reported[0]?.disposition !== "open") {
    refuse("Select the last unambiguous report of this open finding in the same PR.");
  }
  // Use the gate's lifecycle, including ordinary settlements and superseded record-scoped consent.
  if (!ledgerEventsView(events, head, pr).openBlocking.includes(finding)) {
    refuse("The selected finding is no longer an open blocker on this approval.");
  }
}

/** The host authenticates the session, direct instruction, task and live PR pins. No ordinary resolve fallback. */
export function applyCarriedFinding(cwd: string, raw: CarriedFindingAction,
  confirm: (action: CarriedFindingAction, digest: string) => ConductorConfirmation | undefined,
  options: { home?: string } = {},
): ConductorResult {
  const action = exactAction(raw);
  const { project, revision, pr, head, record, sourceHead, sourceRecord, finding, evidence, rationale } = action;
  const home = reviewHome(options.home), file = ledgerPath(cwd, { home });
  if (project !== reviewProjectId(cwd)) refuse("The action belongs to another repository.");
  const digest = createHash("sha256").update(canonicalJson(action)).digest("hex");
  const receipt = typeof confirm === "function" ? confirm(action, digest) : undefined;
  // #332: a carried fix always needs an instruction the host matched operand by operand.
  const matched = exactFields(receipt, ["actor", "instruction", "digest"]) ||
    exactFields(receipt, ["actor", "instruction", "digest", "basis"]) && (receipt?.basis === undefined || receipt.basis === "matched");
  if (!receipt || !matched || receipt.digest !== digest ||
      typeof receipt.actor !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(receipt.actor) ||
      /^(person|user|agent)$/i.test(receipt.actor) || typeof receipt.instruction !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(receipt.instruction) || eventShaped(receipt)) {
    refuse("No valid host confirmation for this carried fix.");
  }
  const { actor, instruction } = receipt;
  return withLedgerLockAt(file, { home }, () => {
    if (project !== reviewProjectId(cwd) || ledgerPath(cwd, { home }) !== file) {
      refuse("The review repository changed during confirmation.");
    }
    const snapshot = readLedgerSnapshotAt(file, { home });
    const prior = snapshot.events.filter(event =>
      (event.type === "decision" || event.type === "resolve") && event.delegation?.instruction === instruction);
    const event = {
      v: 1, type: "resolve", at: prior[0]?.at ?? new Date().toISOString(), pr, head, finding, as: "fixed",
      by: "agent", actor, evidence: evidence.map(sanitize), rationale: sanitize(rationale),
      delegation: { instruction, digest, revision, project, record, source: { head: sourceHead, record: sourceRecord } },
    } as const;
    if (prior.length) {
      if (prior.length !== 1 || canonicalJson(prior[0]) !== canonicalJson(event)) {
        refuse("Conflicting or ambiguous use of this instruction.");
      }
      return { status: "already_applied", event };
    }
    if (snapshot.revision !== revision) refuse("The ledger changed after confirmation.");
    checkRecords(snapshot.events, action);
    appendEventAt(file, event, { home, revision });
    return { status: "applied", event };
  });
}
