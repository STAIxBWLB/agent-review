import { fstatSync, readSync } from "node:fs";
import { join } from "node:path";
import { deniedReportPath } from "./deny.ts";
import { storedFamily } from "./family.ts";
import { frame } from "./frame.ts";
import { RESOLVE_DISPOSITIONS, Refusal, reviewHome, secretShaped, shown, withLedgerReaderAt } from "./ledger.ts";
import { projectLedgers, reviewRootProject, unreadProjectEntries } from "./project-ledgers.ts";

const schema = "agent-review.ledger-export/v1";
const passedTypes = new Set(["packet", "evidence.attached", "gate", "post", "decision"]);
const verdicts = new Set(["approved", "changes_requested"]);
const dispositions = new Set(["open", "fixed", "false_positive", "accepted", "deferred"]);
const origins = new Set(["introduced", "pre_existing", "indeterminate"]);
const passes = new Set(["bugs", "security", "compliance"]);
const severities = new Set(["blocking", "advisory"]);
const utf8 = new TextDecoder("utf-8", { fatal: true });

type Fields = Record<string, unknown>;
const object = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
const text = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown): value is string | undefined => value === undefined || text(value);
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const enumValue = (allowed: Set<string>, value: unknown): value is string => text(value) && allowed.has(value);
const prose = (value: string): string => secretShaped(value) ? "<withheld>" : shown(frame(value));

function decodeCursor(cursor: string | undefined): Map<string, number> {
  if (cursor === undefined) return new Map();
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) throw new Error();
    const value = object(JSON.parse(utf8.decode(bytes)));
    const offsets = object(value?.offsets);
    if (value?.v !== 1 || !offsets) throw new Error();
    const result = new Map<string, number>();
    for (const [project, offset] of Object.entries(offsets)) {
      if (!project || secretShaped(project) || (offset !== 0 && !positive(offset))) throw new Error();
      result.set(project, offset as number);
    }
    return result;
  } catch {
    throw new Refusal("The ledger export cursor is invalid.", "run the export again without --cursor");
  }
}

/** Read only complete lines from the file size observed when this ledger was opened. */
function* completeLines(fd: number, offset: number, size: number): Generator<{ raw: Buffer; end: number }> {
  let parts: Buffer[] = [];
  for (let position = offset; position < size;) {
    const buffer = Buffer.allocUnsafe(Math.min(size - position, 64 * 1024));
    const count = readSync(fd, buffer, 0, buffer.length, position);
    if (count === 0) return;
    const chunk = buffer.subarray(0, count);
    let start = 0;
    for (let newline = chunk.indexOf(10); newline !== -1; newline = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, newline));
      yield { raw: Buffer.concat(parts), end: position + newline + 1 };
      parts = [];
      start = newline + 1;
    }
    if (start < count) parts.push(chunk.subarray(start));
    position += count;
  }
}

function findingRow(value: unknown, withText: boolean): Fields | undefined {
  const finding = object(value);
  if (!finding) return undefined;
  const { id, term, severity, disposition, origin, path, text: body } = finding;
  if (!text(id) || !enumValue(passes, term) || !enumValue(severities, severity) ||
      !enumValue(dispositions, disposition) || !enumValue(origins, origin) || !optionalText(path) || !text(body)) return undefined;
  return {
    id: shown(id), pass: term, severity, disposition, origin,
    path: path === undefined ? null : deniedReportPath(path) ? "<withheld>" : shown(path),
    ...(withText ? { text: prose(body) } : {}),
  };
}

function recordRow(event: Fields, projectId: string, at: string, withText: boolean): Fields | undefined {
  const record = object(event.record);
  const packet = object(record?.packet);
  const subject = object(packet?.subject);
  const reviewer = object(record?.reviewer);
  if (!record || !packet || !subject || !reviewer || !Array.isArray(record.findings) || !text(event.id) ||
      !text(packet.id) || !text(subject.head) || !optionalText(subject.base) || !optionalText(subject.mergeBase) ||
      (subject.pr !== undefined && !positive(subject.pr)) || !enumValue(verdicts, record.verdict) ||
      !text(reviewer.id) || !text(reviewer.modelFamily) || !optionalText(reviewer.model)) return undefined;
  const findings = record.findings.map(value => findingRow(value, withText));
  if (findings.some(finding => finding === undefined)) return undefined;
  return {
    type: "record", schema, projectId, recordId: shown(event.id), packetId: shown(packet.id),
    pr: subject.pr ?? null, headSha: shown(subject.head), baseSha: subject.base === undefined ? null : shown(subject.base),
    mergeBaseSha: subject.mergeBase === undefined ? null : shown(subject.mergeBase), verdict: record.verdict, at,
    reviewer: { id: shown(reviewer.id), modelFamily: shown(storedFamily(reviewer.modelFamily)),
      model: reviewer.model === undefined ? null : shown(reviewer.model) },
    findings,
  };
}

function eventRow(raw: Buffer, projectId: string, withText: boolean): Fields | "passed" | undefined {
  let event: Fields | undefined;
  try { event = object(JSON.parse(utf8.decode(raw))); } catch { return undefined; }
  if (!event || event.v !== 1 || !text(event.at) || !text(event.type)) return undefined;
  if (passedTypes.has(event.type)) return "passed";
  const at = shown(event.at);
  if (event.type === "record") return recordRow(event, projectId, at, withText);
  const { finding, as, head, pr, rationale } = event;
  // #195 Design 4: an unknown disposition is a newer writer's, so the export refuses it rather than skipping the row.
  if (event.type === "resolve" && as !== undefined && !(RESOLVE_DISPOSITIONS as readonly unknown[]).includes(as)) {
    throw new Refusal(`a ledger resolve uses the disposition ${typeof as === "string" ? shown(as) : "<invalid>"}, which this arev does not know`,
      "upgrade arev (and agent-hub's pinned core) to the version that wrote this ledger, then run the export again");
  }
  if (event.type !== "resolve" || !text(finding) || !text(head) || !enumValue(dispositions, as) || as === "open" ||
      (pr !== undefined && !positive(pr)) || !optionalText(rationale)) return undefined;
  return {
    type: "resolve", schema, projectId, finding: shown(finding), disposition: as, head: shown(head), pr: pr ?? null, at,
    ...(withText && rationale !== undefined ? { rationale: prose(rationale) } : {}),
  };
}

export function exportLedgerJsonl(
  options: { project?: string; cursor?: string; limit: number; withText: boolean }, emit: (line: string) => void,
): void {
  const offsets = decodeCursor(options.cursor);
  const home = reviewHome();
  const review = join(home, "review");
  const unreadProjects = new Set<string>();
  const entries = projectLedgers(review);
  // The review root itself failing means no project could be discovered, which is a refusal, not one unread project.
  const root = entries.find(entry => entry.project === reviewRootProject && entry.error !== undefined);
  if (root?.error) throw root.error;
  // Only a project ledger that could not be discovered is unread; a stray entry inside a read project is not.
  for (const { project } of unreadProjectEntries(entries, new Set(offsets.keys()))) if (options.project === undefined) unreadProjects.add(project);
  // A project the cursor already knows whose ledger was not discovered this time (its directory, or one above it, became
  // a link or unreadable, or a directory took the ledger's place) is unread; its offset stays in the cursor.
  if (options.project === undefined) {
    const discovered = new Set(entries.flatMap(entry => entry.file === undefined ? [] : [entry.project]));
    for (const project of offsets.keys()) if (!discovered.has(project)) unreadProjects.add(project);
  }
  const ledgers = entries.filter(({ file, project }) => {
    const readable = file !== undefined && !secretShaped(project);
    if (options.project !== undefined) return readable && project === options.project;
    if (file !== undefined && !readable) unreadProjects.add(project);
    return readable;
  });
  if (options.project !== undefined && ledgers.length === 0) {
    throw new Refusal("No ledger matches --project.", `list project directories under ${shown(review)} and pass a project id from there`);
  }
  // Keep one page in memory so a refused cursor cannot leave a partial page on stdout.
  const rows: Fields[] = [];
  let passed = 0, skipped = 0;
  ledgers.sort((a, b) => a.project < b.project ? -1 : a.project > b.project ? 1 : 0);
  for (const { file, project } of ledgers) {
    if (file === undefined) continue;
    const offset = offsets.get(project) ?? 0;
    let opened = false;
    try {
      withLedgerReaderAt(file, home, fd => {
        opened = true;
        const size = fstatSync(fd).size;
        const previous = Buffer.alloc(1);
        if (offset > size || (offset > 0 && (readSync(fd, previous, 0, 1, offset - 1) !== 1 || previous[0] !== 10))) {
          throw new Refusal("A ledger export cursor offset is outside the ledger or off a line boundary.",
            "run the export again without --cursor");
        }
        // Remember even an unstarted child so a later discovery failure cannot hide it as a stray link.
        offsets.set(project, offset);
        if (rows.length >= options.limit) return;
        for (const { raw, end } of completeLines(fd, offset, size)) {
          const row = eventRow(raw, project, options.withText);
          if (row === "passed") passed++;
          else if (row === undefined) skipped++;
          else rows.push(row);
          offsets.set(project, end);
          if (rows.length === options.limit) break;
        }
      });
    } catch (error) {
      if (opened || options.project !== undefined) throw error;
      unreadProjects.add(project);
    }
  }
  const nextCursor = Buffer.from(JSON.stringify({ v: 1, offsets: Object.fromEntries(offsets) })).toString("base64url");
  const unread = [...unreadProjects].map(shown).sort();
  for (const row of rows) emit(JSON.stringify(row));
  emit(JSON.stringify({ type: "trailer", schema, exported: rows.length, passed, skipped, nextCursor,
    unread, incomplete: skipped > 0 || unread.length > 0 }));
}
