import { createHash, createHmac, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionMeta, ActionResult, ConsolePlugin, InboxItem, InboxVerb } from "@staix/agent-console/contract";
import { anchorStatus, reviewAnchorContractProblems, type ReviewAnchor, type ReviewMaterial } from "../anchor.ts";
import { isPacketCopyFolder, readPacketCopy, validCopyHash } from "../copies.ts";
import { deniedReportPath } from "../deny.ts";
import { frame, sanitize } from "../frame.ts";
import {
  Refusal, readLedgerSnapshotAt, reviewHome, secretShaped, withholdSecrets,
  type LedgerEvent,
} from "../ledger.ts";
import { COVERAGE_PREFIX, consoleRationale, ledgerEventsView, resolveFindingAt } from "../record.ts";

type RecordEvent = Extract<LedgerEvent, { type: "record" }>;
type Finding = ReturnType<typeof ledgerEventsView>["findings"][number];
const dispositions = ["fixed", "false_positive", "accepted"] as const;
type Disposition = typeof dispositions[number];
const labels = { fixed: "Mark fixed", false_positive: "Mark false positive", accepted: "Accept finding" };
const verbs: InboxVerb[] = dispositions.map(as => ({
  id: `resolve.${as}`, label: labels[as], destructive: true, ...(as === "fixed" ? {} : { reason: "required" }),
}));
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safe = (value: string): string => withholdSecrets(sanitize(value)).text;
const safePath = (path: string): string => deniedReportPath(path) ? "<withheld>" : safe(path);
const prose = (value: string): string => withholdSecrets(frame(safe(value))).text;

type ProjectLedger = { project: string } & ({ file: string; error?: never } | { error: Refusal; file?: never });
const reviewRootProject = ".";

function projectLedgers(review: string): ProjectLedger[] {
  const files: ProjectLedger[] = [];
  const pending = [{ dir: review, parts: [] as string[] }];
  while (pending.length) {
    const { dir, parts } = pending.pop()!;
    const project = parts.join("/") || reviewRootProject;
    let exists = false;
    try {
      if (!lstatSync(dir).isDirectory()) {
        throw new Refusal("The review directory must be a real directory, not a symlink or another file type.",
          "Use a real directory under AGENTHUB_HOME/review and refresh Reviews.");
      }
      exists = true;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (parts.at(-1) === "copies" && isPacketCopyFolder(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.name === "ledger.jsonl" && parts.length && !entry.isDirectory()) {
          files.push({ file: path, project });
        } else if (entry.isDirectory()) {
          pending.push({ dir: path, parts: [...parts, entry.name] });
        } else if (entry.isSymbolicLink()) {
          files.push({ project: [...parts, entry.name].join("/"), error: new Refusal(
            "The review entry is a symlink.",
            "Remove it, or replace it with a real review directory, then refresh Reviews.",
          ) });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!exists && project === reviewRootProject && code === "ENOENT") continue;
      files.push({ project, error: error instanceof Refusal ? error : new Refusal(
        code === "ENOENT" ? "The review directory disappeared during discovery." : "The review directory could not be read.",
        "Check that the directory exists and is readable, then refresh Reviews.",
      ) });
    }
  }
  return files.sort((a, b) => a.project.localeCompare(b.project));
}

function latestRecords(events: LedgerEvent[]): RecordEvent[] {
  const records = new Map<string, RecordEvent>();
  for (const event of events) {
    if (event.type !== "record") continue;
    const { head, pr } = event.record.packet.subject;
    records.set(hash([head, pr]), event);
  }
  return [...records.values()];
}

const threadKey = ({ pr, head }: RecordEvent["record"]["packet"]["subject"]): number | string => pr ?? head;

function newestByThread(events: LedgerEvent[]): Map<number | string, RecordEvent> {
  const records = new Map<number | string, RecordEvent>();
  for (const event of events) {
    if (event.type === "record") records.set(threadKey(event.record.packet.subject), event);
  }
  return records;
}

// Hash each component so a failed ancestor can still be identified from a descendant's opaque route.
const projectKey = (project: string): string => project.split("/").map(hash).join("/");
function matchesProject(ledger: ProjectLedger, target: string): boolean {
  const requested = target.split(":")[0];
  const key = projectKey(ledger.project);
  return requested === key || (ledger.error !== undefined &&
    (ledger.project === reviewRootProject || requested?.startsWith(key + "/") === true));
}
const findingKey = (reviewKey: string, id: string): string => reviewKey + ":" + hash(id);

const isText = (value: unknown): value is string => typeof value === "string";
const isHead = (value: unknown): boolean => isText(value) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const isPr = (value: unknown): boolean => value === undefined || (Number.isSafeInteger(value) && Number(value) > 0);

const eventTypes = new Set<LedgerEvent["type"]>(["packet", "record", "resolve", "gate", "post", "evidence.attached"]);

function validEvent(event: LedgerEvent): boolean {
  if (!event || event.v !== 1 || !isText(event.at) || !Number.isFinite(Date.parse(event.at))) return false;
  const validPacket = (packet: RecordEvent["record"]["packet"] | undefined): boolean =>
    !!packet && isText(packet.id) && isHead(packet.subject?.head) && isPr(packet.subject?.pr);
  switch (event.type) {
    case "packet": return validPacket(event.packet);
    case "record": {
      const { packet, reviewer, coverage, findings } = event.record ?? {};
      return isText(event.id) && validPacket(packet) && !!reviewer && isText(reviewer.id) &&
        isText(reviewer.modelFamily) && (reviewer.model === undefined || isText(reviewer.model)) &&
        typeof reviewer.sameFamilyFallback === "boolean" &&
        Array.isArray(coverage?.reviewed) && coverage.reviewed.every(isText) &&
        Array.isArray(coverage?.skipped) && coverage.skipped.every(item => isText(item?.path) && isText(item?.reason)) &&
        Array.isArray(findings) && findings.every(finding => !!finding && isText(finding.id) &&
          (finding.severity === "blocking" || finding.severity === "advisory") &&
          (finding.disposition === "open" || dispositions.includes(finding.disposition)) &&
          (finding.path === undefined || isText(finding.path)) && isText(finding.text));
    }
    case "resolve":
      return isHead(event.head) && isPr(event.pr) && isText(event.finding) && dispositions.includes(event.as);
    case "gate": return isHead(event.head) && typeof event.ok === "boolean";
    case "post": return isHead(event.head) && isText(event.record) && event.status === "success";
    case "evidence.attached": return isHead(event.head) && isText(event.packetId) && isText(event.findingId);
    default: return false;
  }
}

function unavailableProject(project: string, error: unknown, at: string) {
  const key = projectKey(project);
  const name = project === reviewRootProject ? "Review home" : safe(project);
  const cause = error instanceof Refusal ? safe(error.message) : "The review ledger could not be read or projected.";
  const next = error instanceof Refusal && !error.next.includes("selected project")
    ? safe(error.next) : "Inspect this project's ledger.jsonl under AGENTHUB_HOME/review and refresh Reviews.";
  const message = `${name}: ${cause} ${next}`;
  return {
    key, project: name, unavailable: true as const, message,
    alert: { id: key, project: name, group: "alert", kind: "ledger-unavailable",
      title: `${name} unavailable`, detail: message, at, verbs: [], link: { panel: "reviews", params: { key } } } satisfies InboxItem,
  };
}

function gateStatus(events: LedgerEvent[], event: RecordEvent): "pass" | "blocked" | "stale" {
  const { head, pr, mergeBase, kind } = event.record.packet.subject;
  const index = events.findLastIndex(item => item.type === "gate" && item.head === head && item.record === event.id);
  const gate = events[index];
  if (gate?.type !== "gate" || index < events.lastIndexOf(event) || gate.base !== (kind === "file-set" ? undefined : mergeBase)) return "stale";
  const changed = events.slice(index + 1).some(item => {
    if (item.type === "evidence.attached") return item.head === head && item.packetId === event.record.packet.id;
    const subject = item.type === "record" ? item.record.packet.subject : item.type === "resolve" ? item : undefined;
    return subject !== undefined && subject.pr === pr && (pr !== undefined || subject.head === head);
  });
  return changed ? "stale" : gate.ok ? "pass" : "blocked";
}

type CopyReader = NonNullable<ReturnType<typeof readPacketCopy>>;
type LineRange = { startLine: number; endLine: number };
const MAX_EXCERPT_LINES = 40, MAX_EXCERPT_BYTES = 4 * 1024;

function anchorExcerpt(text: string, range: LineRange) {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  if (range.startLine < 1 || range.endLine > lines.length) return undefined;
  let startLine = Math.max(1, range.startLine - 2);
  const requestedEnd = Math.min(lines.length, range.endLine + 2);
  let endLine = Math.min(requestedEnd, startLine + MAX_EXCERPT_LINES - 1);
  let shortened = endLine < requestedEnd;

  const wholeRange = range.startLine === 1 && range.endLine === lines.length;
  // Leave out context if it would expose the whole file.
  if (!wholeRange && startLine === 1 && endLine === lines.length) {
    if (endLine > range.endLine) endLine--;
    else if (startLine < range.startLine) startLine++;
    shortened = true;
  }
  const raw = lines.slice(startLine - 1, endLine).join("\n");
  const plain = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character => character === "\n" ? character : "");
  if (!plain) return undefined;

  const framed = Buffer.from(prose(plain));
  if (wholeRange && !shortened && framed.length <= MAX_EXCERPT_BYTES) return undefined;
  let size = Math.min(framed.length, MAX_EXCERPT_BYTES);
  const byteCut = size < framed.length;
  if (byteCut) {
    shortened = true;
    // Stop before any UTF-8 code point that crosses the byte limit.
    while ((framed[size]! & 0xc0) === 0x80) size--;
  }
  const prefix = framed.subarray(0, size).toString("utf8");
  const excerpt = withholdSecrets(byteCut ? prefix.replace(/\n(?:> ?)?$/, "") : prefix).text;
  return { startLine, endLine: startLine + excerpt.split("\n").length - 1, text: excerpt, shortened };
}

function anchoredRange(anchor: ReviewAnchor, text: string): LineRange | undefined {
  const lineCount = text.split("\n").length - Number(text.endsWith("\n"));
  for (const selector of anchor.selectors) {
    if (selector.kind === "lineRange" && selector.endLine <= lineCount) return selector;
  }
  return undefined;
}

function reviewCopy(file: string, home: string, events: LedgerEvent[], record: RecordEvent): CopyReader {
  let reader: CopyReader | undefined;
  let checked = false;
  return path => {
    if (!checked) {
      checked = true;
      const packet = record.record.packet;
      const event = events.findLast(item => item.type === "packet" && item.packet.id === packet.id &&
        validCopyHash(item.copy?.manifestSha256));
      if (event?.type === "packet" && event.copy) {
        reader = readPacketCopy(file, home, packet, event.copy.manifestSha256);
      }
    }
    return reader?.(path);
  };
}

function findingDetails(finding: Finding, key: string, read?: CopyReader) {
  const anchor = finding.anchor && reviewAnchorContractProblems(finding.anchor).length === 0 ? finding.anchor : undefined;
  const path = finding.path ?? anchor?.path;
  let placement: ReturnType<typeof anchorStatus> | undefined;
  let excerpt: ReturnType<typeof anchorExcerpt> | undefined;
  if (anchor) {
    const side = anchor.side ?? "head";
    const material: ReviewMaterial = (side === "head" ? read?.(anchor.path) : undefined) ??
      { state: "unavailable", path: anchor.path, side };
    placement = anchorStatus(anchor, material);
    if (material.state === "available") {
      const range = placement.status === "moved" ? placement.range
        : placement.status === "anchored" ? anchoredRange(anchor, material.text) : undefined;
      if (range) excerpt = anchorExcerpt(material.text, range);
    }
  }
  const detail = finding.id.startsWith(COVERAGE_PREFIX) && finding.rationale !== undefined
    ? [finding.text, `Acceptance rationale: ${finding.rationale}`].filter(Boolean).join("\n") : finding.text;
  return {
    key: findingKey(key, finding.id), id: safe(finding.id), severity: finding.severity,
    disposition: finding.disposition, ...(path === undefined ? {} : { path: safePath(path) }),
    ...(detail === undefined ? {} : { text: prose(detail) }),
    ...(finding.anchor === undefined ? {} : { anchorStatus: placement?.status ?? "unavailable" }),
    ...(excerpt === undefined ? {} : { excerpt }),
  };
}

function projectRow(project: string, event: RecordEvent, events: LedgerEvent[]) {
  const { head, pr } = event.record.packet.subject;
  const key = projectKey(project) + ":" + hash([head, pr]);
  const view = ledgerEventsView(events, head, pr ?? "none", { includeSettled: true, includeCoverage: true });
  const reviewer = event.record.reviewer;
  return {
    key, view,
    row: { key, project: safe(project), head: safe(head), pr, reviewer: safe(reviewer.id),
      model: safe(reviewer.model ?? reviewer.modelFamily), sameFamilyFallback: reviewer.sameFamilyFallback,
      openBlocking: view.openBlocking.length, gate: gateStatus(events, event) },
  };
}

function findingOpenedAt(events: LedgerEvent[], record: RecordEvent, id: string): string {
  const thread = threadKey(record.record.packet.subject);
  let lastReport: RecordEvent | undefined;
  let openedAt = record.at;
  for (const [index, event] of events.entries()) {
    if (event.type !== "record" || threadKey(event.record.packet.subject) !== thread) continue;
    const finding = event.record.findings.find(item => item.id === id);
    if (!finding) continue;
    if (finding.disposition === "open") {
      const prior = lastReport?.record.packet.subject;
      // Consult the same lifecycle replay as the review view, with the previous report's head as the target.
      const wasOpen = prior && ledgerEventsView(events.slice(0, index), prior.head, prior.pr ?? "none",
        { includeSettled: true }).openBlocking.includes(id);
      if (!wasOpen) openedAt = event.at;
    }
    lastReport = event;
  }
  return openedAt;
}

function disposition(input: { action: string } & Record<string, unknown>): Disposition | undefined {
  return dispositions.find(as => input.action === `resolve.${as}` || (input.action === "resolve" && input.as === as));
}

function person(meta?: ActionMeta): meta is ActionMeta {
  return !!meta && meta.via === "console" && meta.actor?.kind === "person" && meta.actor.id === meta.identity &&
    typeof meta.identity === "string" && !!meta.identity.trim() && !secretShaped(meta.identity);
}

const fail = (error: string): ActionResult => ({ ok: false, error });
const plugin: ConsolePlugin = {
  manifest: {
    api: 1, tool: "arev", version: "1", title: "Agent Review",
    panels: [{ id: "reviews", title: "Reviews" }],
    capabilities: { actions: ["resolve", ...verbs.map(verb => verb.id)], confirm: true, multiProject: true, inbox: true },
  },
  async open({ home }) {
    const review = join(reviewHome(home), "review");
    const key = randomBytes(32);
    const firstErrorAt = new Map<string, string>();
    function load({ file, project, error: discoveryError }: ProjectLedger, target?: string) {
      try {
        if (discoveryError !== undefined) throw discoveryError;
        const { events, revision } = readLedgerSnapshotAt(file, { home });
        const invalid = events.findIndex(event => !validEvent(event));
        if (invalid !== -1) {
          const type = events[invalid]?.type;
          if (isText(type) && !eventTypes.has(type)) {
            throw new Refusal(`Ledger event ${invalid + 1} has an unknown type and may come from a different arev version.`,
              "Use the arev version that wrote this ledger, then refresh Reviews.");
          }
          throw new Refusal(`Ledger event ${invalid + 1} has an unexpected shape.`,
            "Inspect this project's ledger.jsonl under AGENTHUB_HOME/review and refresh Reviews.");
        }
        const newest = newestByThread(events);
        const reviews = latestRecords(events).map(event => {
          const { key, row, view } = projectRow(project, event, events);
          const eligible = newest.get(threadKey(event.record.packet.subject)) === event;
          const { reviewed, skipped } = event.record.coverage;
          const read = target === key ? reviewCopy(file, home, events, event) : undefined;
          const findings = view.findings.map(finding => ({
            ...findingDetails(finding, key, read), blocking: view.openBlocking.includes(finding.id),
            canResolve: eligible && finding.disposition === "open",
          }));
          return { event, eligible, view, row, detail: { ...row, coverage: {
            reviewed: reviewed.map(safePath),
            skipped: skipped.map(({ path, reason }) => ({ path: safePath(path), reason: safe(reason) })),
          }, findings } };
        });
        firstErrorAt.delete(project);
        return { file, events, revision, reviews };
      } catch (error) {
        const at = firstErrorAt.get(project) ?? new Date().toISOString();
        firstErrorAt.set(project, at);
        return { unavailable: unavailableProject(project, error, at) };
      }
    }

    return {
      assets: { js: readFileSync(new URL("./panel.js", import.meta.url), "utf8") },
      async snapshot(input) {
        const rows = [], items: InboxItem[] = [];
        const target = typeof input.key === "string" ? input.key : undefined;
        for (const ledger of projectLedgers(review)) {
          if (target !== undefined && !matchesProject(ledger, target)) continue;
          const result = load(ledger, input.panel === "reviews" ? target : undefined);
          if (result.unavailable) {
            const { alert, ...row } = result.unavailable;
            if (target !== undefined) return { detail: row };
            rows.push(row);
            items.push(alert);
            continue;
          }
          for (const { event, eligible, view, row, detail } of result.reviews) {
            if (input.panel === "reviews") {
              if (target === row.key) return { detail };
              rows.push(row);
            } else if (input.panel === "inbox" && eligible) {
              for (const raw of view.findings) {
                if (!view.openBlocking.includes(raw.id)) continue;
                const finding = findingDetails(raw, row.key);
                items.push({ id: finding.key, kind: "blocking-finding", group: "review", title: finding.id,
                  detail: finding.text, actor: row.reviewer, project: row.project, at: findingOpenedAt(result.events, event, raw.id),
                  verbs: raw.id.startsWith(COVERAGE_PREFIX) ? verbs.filter(verb => verb.id === "resolve.accepted") : verbs, link: { panel: "reviews", params: { key: row.key } } });
              }
            }
          }
        }
        if (input.panel === "inbox") return { items };
        if (target !== undefined) return { detail: {
          unavailable: true, message: "This review is no longer available. Go back to Reviews and choose a recorded head.",
        } };
        return { rows };
      },
      async action(input, meta) {
        const as = disposition(input);
        if (!as || typeof input.id !== "string") return fail("Choose a finding and disposition from Reviews.");
        if (!person(meta)) return fail("A verified person is required. Open the review in an authenticated console session.");
        const reason = typeof input.reason === "string" ? input.reason.trim() : "";
        if (as !== "fixed" && !reason) return fail("This disposition requires a rationale. Enter a reason and preview it again.");
        if (secretShaped(reason) || secretShaped(frame(reason))) {
          return fail("The rationale matches a secret pattern. Remove the sensitive value and try again.");
        }
        try {
          if (reason) consoleRationale(reason);
          for (const ledger of projectLedgers(review)) {
            if (!matchesProject(ledger, input.id)) continue;
            const result = load(ledger);
            if (result.unavailable) return fail(result.unavailable.message);
            const { file, revision } = result;
            for (const { event, eligible, row, view } of result.reviews) {
              const finding = view.findings.find(item => findingKey(row.key, item.id) === input.id);
              if (!finding || finding.disposition !== "open") continue;
              if (finding.id.startsWith(COVERAGE_PREFIX) && as !== "accepted") {
                return fail("Skipped coverage can only be accepted. Accept the risk or record a new review that covers the path.");
              }
              if (!eligible) return fail("This review head is older than the latest record in its thread. Open the latest review to resolve the finding.");
              const { head, pr } = event.record.packet.subject;
              const fingerprint = createHmac("sha256", key)
                .update(JSON.stringify([input.id, as, reason, meta.identity, meta.node, revision])).digest("hex");
              if (input.confirmed !== true) {
                return { ok: false, needsConfirm: true, fingerprint, verb: labels[as],
                  preview: [`${labels[as]}: ${safe(finding.id)}`, `Head ${safe(head)}`,
                    ...(reason ? [prose(reason)] : [])] };
              }
              if (input.fingerprint !== fingerprint) return fail("The ledger or disposition changed after preview. Refresh the review and preview it again.");
              resolveFindingAt(file, finding.id, { home, head, pr: pr ?? "none", as, actor: meta.identity,
                confirmed: true, revision, ...(reason ? { rationale: reason } : {}) });
              return { ok: true, message: "Finding disposition recorded." };
            }
          }
          return fail("The finding is no longer open in this review. Refresh Reviews and choose an open finding.");
        } catch (error) {
          return error instanceof Refusal ? fail(`${safe(error.message)} ${safe(error.next)}`)
            : fail("The review ledger could not be read or updated. Check the project ledger under review home and retry.");
        }
      },
    };
  },
};
export default plugin;
