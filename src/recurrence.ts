import { parseArgs } from "node:util";
import { join } from "node:path";
import { frame } from "./frame.ts";
import { positionalFindingId } from "./findings.ts";
import { keepDescription, readLedgerAt, reviewHome, secretShaped, shown, type FindingCategory, type LedgerEvent, type RecordFinding } from "./ledger.ts";
import { projectLedgers } from "./project-ledgers.ts";
import { PacketUsageError } from "./packet-cli.ts";

export interface Recurrence {
  id: string;
  pass: string;
  prs: { project: string; pr: number; heads: string[]; dispositions: string[] }[];
  text: string;
}

/**
 * Semantic ids whose latest state is open or accepted in at least `min` distinct PRs. Each ledger is replayed in file order per (PR, id):
 * a record sets the state it reports and a later resolve overrides it, so the last event wins (a false_positive later accepted counts again).
 * Issue #232: a category counts the same way as `category:<name>`, once per PR, from every finding that is not false_positive.
 */
export function recurrences(ledgers: { project: string; events: LedgerEvent[] }[], min: number, since?: string): Recurrence[] {
  const found = new Map<string, Recurrence & { at: string }>();
  for (const { project, events } of ledgers) {
    const prOfHead = new Map<string, number>();
    for (const event of events) {
      if (event.type === "record" && event.record.packet.subject.pr !== undefined) prOfHead.set(event.record.packet.subject.head, event.record.packet.subject.pr);
    }
    interface State { id: string; pass: string; pr: number; disposition: string; heads: string[]; text: string; category?: FindingCategory; at: string }
    const states = new Map<string, State>();
    // #231, #232: the description and category are followed through every record; --since limits only what is counted.
    const described = new Map<string, RecordFinding>();
    for (const event of events) {
      if (event.type === "resolve") {
        const pr = event.pr ?? prOfHead.get(event.head);
        const state = pr === undefined ? undefined : states.get(`${pr}\0${event.finding}`);
        if (state) state.disposition = event.as;
        continue;
      }
      if (event.type !== "record") continue;
      const { head, pr } = event.record.packet.subject;
      if (pr === undefined) continue;
      for (const finding of event.record.findings) {
        if (positionalFindingId(finding.id)) continue;
        const key = `${pr}\0${finding.id}`;
        const { text } = keepDescription(described.get(key), finding);
        const category = finding.category ?? described.get(key)?.category;
        described.set(key, { ...finding, text, category });
        if (since !== undefined && event.at < since) continue;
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
      row.heads = [...new Set([...row.heads, ...state.heads])];
      row.dispositions = [...new Set([...row.dispositions, state.disposition])];
      if (state.at >= entry.at) { entry.at = state.at; entry.text = state.text; }
    };
    for (const state of states.values()) {
      if (state.disposition === "open" || state.disposition === "accepted") add(state.id, state.pass, state);
      if (state.category !== undefined && state.disposition !== "false_positive") add(`category:${state.category}`, "category", state);
    }
  }
  return [...found.values()].filter(item => item.prs.length >= min && !secretShaped(item.id))
    .map(({ at: _at, ...item }) => item).sort((a, b) => b.prs.length - a.prs.length || (a.pass + a.id < b.pass + b.id ? -1 : 1));
}

const validDate = (value: string): boolean => {
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const prose = (value: string) => shown(frame(value)).replace(/\s+/g, " ").slice(0, 300);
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
  const unread: string[] = [];
  for (const { file, project } of projectLedgers(join(home, "review"))) {
    if (file === undefined) { unread.push(project); continue; }
    try { ledgers.push({ project, events: readLedgerAt(file, { home }) }); } catch { unread.push(project); }
  }
  const items = recurrences(ledgers, values.min === undefined ? 3 : Number(values.min), values.since);
  if (values.json) {
    console.log(JSON.stringify({ recurring: items.map(item => ({ ...item, text: prose(item.text), prs: item.prs.map(row => ({ ...row, project: shown(row.project) })) })), unread: unread.map(shown) }));
  } else if (values.propose) {
    for (const item of items) console.log(amemCommand(item));
  } else {
    for (const item of items) console.log(`${item.id}  ${item.prs.length} PRs  ${item.prs.map(row => `${shown(row.project)}#${row.pr}`).join(" ")}`);
    if (items.length === 0) console.log("No recurring findings.");
  }
  if (unread.length) console.error(`arev: ${unread.length} ledger(s) could not be read: ${unread.map(shown).join(", ")}`);
}
