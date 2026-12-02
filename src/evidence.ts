import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { deniedReportPath } from "./deny.ts";
import { frame } from "./frame.ts";
import { assertSafeExchange } from "./import.ts";
import { MAX_REPORT_BYTES, Refusal, appendEvent, ledgerPath, readLedger, secretShaped, withLedgerLock } from "./ledger.ts";
import { PacketUsageError } from "./packet-cli.ts";
import { ledgerEventsView, resolveHead } from "./record.ts";

const MAX_PASSAGE_BYTES = 8 * 1024 * 1024;
const DOI = /^10\.\d{4,9}\/\S+$/;
const ARXIV = /^(?:\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[a-z]{2})?\/\d{7})$/i;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function evidenceInput(cwd: string, path: string, limit: number, label: "reference" | "passage"): Buffer {
  try {
    const file = resolve(cwd, path);
    const actual = realpathSync(file);
    if (deniedReportPath(file) || deniedReportPath(actual) || secretShaped(file) || secretShaped(actual)) throw new Error();
    const fd = openSync(actual, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > limit) throw new Error();
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) return bytes.subarray(0, length);
        length += count;
      }
    } finally {
      closeSync(fd);
    }
  } catch { /* Do not echo a supplied path or the underlying read error. */ }
  throw new Refusal(`The evidence ${label} is denied, unreadable, or over ${limit} bytes`,
    `pass a permitted regular file to --${label}`);
}

function verifiedIdentifier(bytes: Buffer): string {
  const unverified = () => new Refusal("The evidence reference is not a verified ares candidate",
    "run ares lit verify for the candidate and pass its verified JSON object to --reference");
  let source: string, parsed: unknown;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = JSON.parse(source);
  } catch { throw unverified(); }
  if (secretShaped(source)) {
    throw new Refusal("The evidence reference matches a secret pattern", "remove the sensitive value before attaching it");
  }
  assertSafeExchange(parsed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unverified();
  const { doi, arxivId, verify } = parsed as Record<string, unknown>;
  if (!verify || typeof verify !== "object" || Array.isArray(verify)) throw unverified();
  const fields = verify as Record<string, unknown>;
  if (fields.syntax !== "ok" || fields.exists !== "yes" || fields.match !== "yes") throw unverified();
  if (typeof doi === "string" && doi.length <= 512 && !/[\p{Cc}\p{Cf}]/u.test(doi) && DOI.test(doi)) return `doi:${doi}`;
  if (typeof arxivId === "string" && arxivId.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(arxivId) && ARXIV.test(arxivId)) return `arxiv:${arxivId}`;
  throw unverified();
}

/** A request is a new file. Never replace an earlier request or leave a partial file behind. */
function writeRequest(cwd: string, path: string, output: unknown): void {
  assertSafeExchange(output);
  const file = resolve(cwd, path);
  let fd: number;
  try { fd = openSync(file, "wx", 0o600); }
  catch { throw new Refusal("Cannot create the evidence request file", "use --out with a new path in a writable directory"); }
  try {
    try { writeFileSync(fd, JSON.stringify(output, null, 2) + "\n"); }
    finally { closeSync(fd); }
  } catch {
    try { unlinkSync(file); } catch { /* Preserve the write failure. */ }
    throw new Refusal("Cannot finish the evidence request file", "check the output directory and available space, then retry");
  }
}

const usage = "Use evidence request [--head SHA] [--finding ID...] --out FILE, evidence attach ID --reference FILE [--passage FILE], or evidence list [--head SHA].";
const flagNames = {
  request: ["head", "finding", "out"], attach: ["reference", "passage"], list: ["head"],
} as const;

export function evidenceCommand(cwd: string, args: readonly string[]): void {
  const [action, ...rest] = args;
  if (action !== "request" && action !== "attach" && action !== "list") throw new PacketUsageError(usage);
  let parsed;
  try {
    parsed = parseArgs({
      args: rest, allowPositionals: true, tokens: true,
      options: { head: { type: "string" }, finding: { type: "string", multiple: true }, out: { type: "string" },
        reference: { type: "string" }, passage: { type: "string" } },
    });
  } catch { throw new PacketUsageError(usage); }
  const { values, positionals, tokens } = parsed;
  const allowed: readonly string[] = flagNames[action];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (!allowed.includes(token.name) || !token.value || (seen.has(token.name) && token.name !== "finding")) {
      throw new PacketUsageError(usage);
    }
    seen.add(token.name);
  }
  if ((action === "attach" ? positionals.length !== 1 || !values.reference : positionals.length !== 0) ||
      (action === "request" && !values.out)) throw new PacketUsageError(usage);
  if (values.head !== undefined && !/^[a-f0-9]{4,64}$/.test(values.head)) throw new PacketUsageError("Pass a hexadecimal head to --head.");
  const evaluate = () => {
    const target = values.head === undefined ? undefined : resolveHead(cwd, values.head);
    const view = ledgerEventsView(readLedger(cwd), target, undefined, { includeSettled: true });

    if (action === "list") {
      if (!view.evidenceStates?.length) console.log("No unsupported-claim findings.");
      else for (const { findingId, status } of view.evidenceStates) console.log(`${findingId} ${status}`);
      return;
    }
    if (!view.record || !view.packet || !view.head) {
      throw new Refusal("No recorded review matches the evidence request", "record the review first, then run arev evidence list");
    }
    const openClaims = view.findings.filter(finding => finding.kind === "unsupported-claim" && finding.disposition === "open");
    if (action === "request") {
      const selected = values.finding === undefined ? undefined : new Set(values.finding);
      const findings = selected === undefined ? openClaims : openClaims.filter(finding => selected.has(finding.id));
      if (!findings.length || (selected !== undefined && findings.length !== selected.size)) {
        throw new Refusal("No open unsupported-claim finding matches the requested selection", "run arev evidence list and choose open findings");
      }
      const requests = findings.map(({ id, text, path, anchor }) => {
        if (text === undefined) throw new Refusal("An unsupported-claim finding has no claim text", "record the claim text before requesting evidence");
        return { findingId: id, claim: frame(text), ...((path ?? anchor?.path) === undefined ? {} : { path: path ?? anchor?.path }) };
      });
      writeRequest(cwd, values.out!, { v: 1, kind: "arev.evidence.request", packetId: view.packet, head: view.head, requests });
      console.log(`Wrote an evidence request for ${requests.length} finding(s).`);
      return;
    }

    const finding = openClaims.find(item => item.id === positionals[0]);
    if (!finding) {
      throw new Refusal("The finding is not an open unsupported claim in the selected review", "run arev evidence list and choose an open finding");
    }
    const reference = evidenceInput(cwd, values.reference!, MAX_REPORT_BYTES, "reference");
    const identifier = verifiedIdentifier(reference);
    const passageSha256 = values.passage === undefined ? undefined : sha256(evidenceInput(cwd, values.passage, MAX_PASSAGE_BYTES, "passage"));
    appendEvent(cwd, { v: 1, type: "evidence.attached", at: new Date().toISOString(),
      findingId: finding.id, packetId: view.packet, head: view.head, referenceSha256: sha256(reference), identifier,
      ...(passageSha256 === undefined ? {} : { passageSha256 }),
    });
    console.log(`Attached evidence to ${finding.id}; next: review the support, then use arev resolve.`);
  };
  if (action === "attach") withLedgerLock(ledgerPath(cwd), evaluate);
  else evaluate();
}
