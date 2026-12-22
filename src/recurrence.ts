import { parseArgs } from "node:util";
import { join } from "node:path";
import { frame } from "./frame.ts";
import { positionalFindingId } from "./findings.ts";
import { FINDING_CATEGORIES, delegationMatchesRecord, findingCategory, keepDescription, readLedgerAt, Refusal, reviewHome, secretShaped, shown, type FindingCategory, type LedgerEvent, type RecordFinding } from "./ledger.ts";
import { projectLedgers, unreadProjectEntries } from "./project-ledgers.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { COVERAGE_PREFIX } from "./record.ts";

export interface Recurrence {
  id: string;
  pass: string;
  prs: { project: string; pr: number; heads: string[]; dispositions: string[] }[];
  text: string;
}

function atOrAfter(at: string, cutoff: string): boolean {
  const elapsed = Date.parse(at) - Date.parse(cutoff);
  if (elapsed !== 0) return elapsed > 0;
  // UTC fractions can extend past the three digits Date retains. Compare any remaining digits at equal precision.
  const a = at.slice(23, -1), b = cutoff.slice(23, -1);
  return a.padEnd(b.length, "0") >= b.padEnd(a.length, "0");
}

/**
 * Semantic ids whose latest state is open or accepted in at least `min` distinct PRs. Each ledger is replayed in file order per (PR, id):
 * a record sets the state it reports and a later resolve overrides it. A delegated override requires the PR's latest
 * record, even when that record omits the finding. A false_positive later accepted counts again.
 * Issue #232: a category counts the same way as `category:<name>`, once per PR, from every finding that is not false_positive.
 */
export function recurrences(ledgers: { project: string; events: LedgerEvent[] }[], min: number, since?: string): Recurrence[] {
  const found = new Map<string, Recurrence & { at: string }>();
  for (const { project, events } of ledgers) {
    const prOfHead = new Map<string, number>();
    const lastRecord = new Map<number, Extract<LedgerEvent, { type: "record" }>>();
    for (const event of events) {
      if (event.type !== "record") continue;
      const { head, pr } = event.record.packet.subject;
      if (pr === undefined) continue;
      prOfHead.set(head, pr);
      lastRecord.set(pr, event);
    }
    interface State { id: string; pass: string; pr: number; disposition: string; heads: string[]; text: string; category?: FindingCategory; at: string }
    const states = new Map<string, State>();
    // #231, #232: the description and category are followed through every record; --since limits only what is counted.
    const described = new Map<string, { finding: RecordFinding; category?: FindingCategory }>();
    for (const event of events) {
      if (event.type === "resolve") {
        const pr = event.pr ?? prOfHead.get(event.head);
        if (pr === undefined || !delegationMatchesRecord(event, lastRecord.get(pr))) continue;
        const state = states.get(`${pr}\0${event.finding}`);
        if (state) state.disposition = event.as;
        continue;
      }
      if (event.type !== "record") continue;
      const { head, pr } = event.record.packet.subject;
      if (pr === undefined) continue;
      const inWindow = since === undefined || atOrAfter(event.at, since);
      for (const finding of event.record.findings) {
        if (positionalFindingId(finding.id)) continue;
        const key = `${pr}\0${finding.id}`;
        const { text } = keepDescription(described.get(key)?.finding, finding);
        // Only a finding that names no category keeps the earlier one; one this version does not know replaces it with none.
        const category = finding.category === undefined && finding.addedCategory === undefined
          ? described.get(key)?.category : findingCategory(finding);
        described.set(key, { finding: { ...finding, text }, category });
        if (!inWindow) continue;
        const state = states.get(key) ?? { id: finding.id, pass: finding.term, pr, disposition: "", heads: [], text, at: "" };
        state.pass = finding.term;
        state.disposition = finding.disposition;
        if (!state.heads.includes(head)) state.heads.push(head);
        state.text = text;
        state.category = category;
        state.at = event.at;
        states.set(key, state);
      }
    }
    const add = (id: string, pass: string, state: State) => {
      const key = `${pass}:${id}`;
      const entry = found.get(key) ?? { id, pass, prs: [], text: "", at: "" };
      found.set(key, entry);
      // Only a category meets the same PR again, through its next finding.
      let row = entry.prs.find(item => item.project === project && item.pr === state.pr);
      if (row === undefined) entry.prs.push(row = { project, pr: state.pr, heads: [], dispositions: [] });
      // Every ledger-derived string goes through the screen item.id goes through, so a malformed ledger cannot print one.
      row.heads = [...new Set([...row.heads, ...state.heads.filter(head => !secretShaped(head))])];
      row.dispositions = [...new Set([...row.dispositions, state.disposition].filter(value => !secretShaped(value)))];
      if (!entry.at || atOrAfter(state.at, entry.at)) { entry.at = state.at; entry.text = state.text; }
    };
    for (const state of states.values()) {
      if (state.disposition === "open" || state.disposition === "accepted") add(state.id, state.pass, state);
      if (state.category !== undefined && state.disposition !== "false_positive") add(`category:${state.category}`, "category", state);
    }
  }
  return [...found.values()].filter(item => item.prs.length >= min && !secretShaped(item.id) && !secretShaped(item.pass))
    .map(({ at: _at, ...item }) => item).sort((a, b) => b.prs.length - a.prs.length || (a.pass + a.id < b.pass + b.id ? -1 : 1));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
// Match the report writer's finding id syntax. Coverage resolutions carry a skipped path instead.
const validFindingId = (value: unknown): boolean => typeof value === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(value);
function validResolutionId(value: unknown): boolean {
  if (typeof value !== "string" || !value.startsWith(COVERAGE_PREFIX)) return validFindingId(value);
  const path = value.slice(COVERAGE_PREFIX.length);
  return path.length > 0 && Buffer.byteLength(path) <= 512 && !/[\p{Cc}\p{Cf}\\]/u.test(path);
}
/** The PR check export-ledger.ts applies: a positive safe integer. */
const optionalPr = (value: unknown) => value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);

/**
 * Whether every event has the fields `recurrences` reads. `ledgerEvents` checks syntax only, so a malformed or legacy
 * line is caught here and the whole ledger is reported unread instead of throwing a TypeError mid-count.
 */
export function malformedEventIndex(events: readonly LedgerEvent[]): number {
  return events.findIndex(event => !recurrenceEvent(event));
}

// Round-trip through seconds because Date.parse can silently advance an invalid day or hour.
function validAt(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value.slice(0, 19));
}

function recurrenceEvent(event: LedgerEvent): boolean {
  {
    const value = event as unknown;
    // Without a type the event would be skipped as an unrelated kind, so a resolution could silently vanish.
    if (!isObject(value) || !validAt(value.at) || typeof value.type !== "string" || value.type === "") return false;
    if (value.type === "resolve") {
      return typeof value.head === "string" && validResolutionId(value.finding) && typeof value.as === "string" &&
        optionalPr(value.pr);
    }
    if (value.type !== "record") return true;
    const record = value.record;
    if (!isObject(record) || !isObject(record.packet) || !isObject(record.packet.subject) || !Array.isArray(record.findings)) return false;
    const { subject } = record.packet;
    return typeof subject.head === "string" && optionalPr(subject.pr) &&
      record.findings.every(finding => isObject(finding) && validFindingId(finding.id) && typeof finding.term === "string" &&
        typeof finding.disposition === "string" && typeof finding.text === "string" &&
        (finding.category === undefined || (typeof finding.category === "string" && Object.hasOwn(FINDING_CATEGORIES, finding.category))));
  }
}

/** `file` is printed apart from the step, so a screened path cannot take the fixed action with it. */
interface Unread { project: string; cause: string; next: string; file?: string }
const malformed = (index: number): Omit<Unread, "project"> => ({
  cause: `event ${index + 1} lacks the fields recurrence reads (an event type, a record packet and head, a UTC time, a valid PR, finding id and text, a valid category if present)`,
  next: `inspect event ${index + 1} of the ledger read-only and report it; recurrence leaves this ledger out while it holds that event`,
});
/** A cause or next step can carry a ledger value: one line, terminal-safe, screened before and after it is normalised. */
const terminalLine = (value: string): string => {
  if (secretShaped(value)) return "<withheld>";
  return shown(value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 300));
};
const UNREADABLE: Omit<Unread, "project"> = { cause: "the ledger file could not be opened or parsed",
  next: "check that the ledger file is a readable regular file with one JSON event per line, then run arev recurrence again" };

const validDate = (value: string): boolean => {
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
// The raw text is screened as well as the framed one: framing can split a value the decoded-string screen recognises.
const prose = (value: string) => {
  if (secretShaped(value)) return "<withheld>";
  // Collapsing whitespace and cutting can also join or end a match, so the final text is screened once more.
  return shown(shown(frame(value)).replace(/\s+/g, " ").slice(0, 300));
};
/** amem's lowest note text limit: `amem_remember` takes at most 3,000 characters. */
const NOTE_MAX = 3000;

/** Print-only: arev writes nothing to amem; a person or host agent runs the command. */
export const amemCommand = (item: Recurrence): string => {
  // Issue #183: the note body stays within NOTE_MAX. References past the budget become "and N more"; the count stays.
  const refs = item.prs.map(row => `${shown(row.project)}#${row.pr}`);
  const head = `${item.id} recurred in ${refs.length} PRs (`, tail = `). Last text: ${prose(item.text)}`;
  // One pass: listed is the length of the first kept references joined by ", "; keep the largest count that fits.
  let kept = 0, listed = 0;
  for (let n = 0; ; n++) {
    const more = n < refs.length ? `${n ? ", " : ""}and ${refs.length - n} more`.length : 0;
    if (head.length + listed + more + tail.length <= NOTE_MAX) kept = n;
    if (n === refs.length) break;
    listed += (n ? 2 : 0) + refs[n]!.length;
  }
  const list = [...refs.slice(0, kept), ...(kept < refs.length ? [`and ${refs.length - kept} more`] : [])].join(", ");
  return `amem note add --kind finding --title ${quote(`Recurring review finding ${item.id}`)} ${quote(head + list + tail)}`;
};

export function recurrenceCommand(_cwd: string, args: readonly string[]): void {
  const usage = "Use arev recurrence [--since YYYY-MM-DD] [--min N] [--json | --propose].";
  let values;
  try {
    ({ values } = parseArgs({ args: [...args], allowPositionals: false,
      options: { since: { type: "string" }, min: { type: "string" }, json: { type: "boolean" }, propose: { type: "boolean" } } }));
  } catch { throw new PacketUsageError(usage); }
  if (values.json && values.propose) throw new PacketUsageError(usage);
  if (values.since !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(values.since) || !validDate(values.since))) throw new PacketUsageError("Pass --since as YYYY-MM-DD.");
  if (values.min !== undefined && !/^[1-9]\d{0,3}$/.test(values.min)) throw new PacketUsageError("Pass a positive integer to --min.");
  const home = reviewHome();
  const ledgers: { project: string; events: LedgerEvent[] }[] = [];
  const entries = projectLedgers(join(home, "review"));
  const unread: Unread[] = unreadProjectEntries(entries).map(({ project, error }) => ({ project, cause: error.message, next: error.next }));
  for (const { file, project } of entries) {
    if (file === undefined) continue;
    let events: LedgerEvent[];
    try { events = readLedgerAt(file, { home }); } catch (error) {
      unread.push({ project, file, ...(error instanceof Refusal ? { cause: error.message, next: error.next } : UNREADABLE) });
      continue;
    }
    const bad = malformedEventIndex(events);
    if (bad < 0) ledgers.push({ project, events });
    else unread.push({ project, file, ...malformed(bad) });
  }
  const items = recurrences(ledgers, values.min === undefined ? 3 : Number(values.min), values.since);
  if (values.json) {
    console.log(JSON.stringify({ recurring: items.map(item => ({ ...item, text: prose(item.text), prs: item.prs.map(row => ({ ...row, project: shown(row.project) })) })), unread: unread.map(entry => shown(entry.project)) }));
  } else if (values.propose) {
    for (const item of items) console.log(amemCommand(item));
  } else {
    for (const item of items) console.log(`${item.id}  ${item.prs.length} PRs  ${item.prs.map(row => `${shown(row.project)}#${row.pr}`).join(" ")}`);
    if (items.length === 0) console.log("No recurring findings.");
  }
  if (unread.length) {
    // Results are partial: each skipped ledger is named with its cause and the step that makes it readable again.
    console.error(`arev: ${unread.length} ledger(s) could not be read, so these results leave them out:`);
    for (const entry of unread) {
      const ledger = entry.file === undefined ? "" : ` (ledger ${terminalLine(entry.file)})`;
      console.error(`  ${terminalLine(entry.project)}: ${terminalLine(entry.cause)}. Next: ${terminalLine(entry.next)}${ledger}.`);
    }
  }
}
