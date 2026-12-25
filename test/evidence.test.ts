import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_REPORT_BYTES, ledgerPath, readLedger, withLedgerLock } from "../src/ledger.ts";
import type { ReviewPacket } from "../src/packet.ts";
import { fixture } from "./packet-fixture.ts";

const findingId = "compliance:unsupported-result";
const secondaryId = "compliance:unsupported-method";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const verified = { syntax: "ok", exists: "yes", match: "yes" };

function reviewFixture(twoClaims = false) {
  const f = fixture();
  f.git("commit", "--allow-empty", "-qm", "context");
  f.write("draft.md", "# Draft\n");
  const built = f.cli("packet", "--profile", "document", "--files", "draft.md", "--out", "bundle");
  expect(built.stderr).toBe("");
  expect(built.status).toBe(0);
  const packet = JSON.parse(readFileSync(join(f.dir, "bundle", "packet.json"), "utf8")) as ReviewPacket;
  const finding = { id: findingId, kind: "unsupported-claim", term: "compliance", severity: "advisory",
    disposition: "open", origin: "introduced", path: "draft.md", text: "This result lacks a citation.\nVerify it against primary evidence." };
  f.write("report.json", JSON.stringify({
    v: 1, packet,
    reviewer: { id: "fixture-reviewer", modelFamily: "anthropic", started: "manual",
      implementer: "fixture-author", sameFamilyFallback: false },
    coverage: { reviewed: ["draft.md"], skipped: [] },
    findings: [finding, ...(twoClaims ? [{ ...finding, id: secondaryId, text: "Verify the method." }] : [])],
    verdict: "approved", call: { ok: true },
  }));
  const recorded = f.cli("record", "report.json", "--light");
  expect(recorded.stderr).toBe("");
  expect(recorded.status).toBe(0);
  return { ...f, packet, head: packet.subject.head };
}

test("request, attach and show use the packet snapshot, and attachment alone leaves an advisory claim blocking", () => {
  const f = reviewFixture();
  const head = ["--head", f.head];
  const list = () => f.cli("evidence", "list", ...head).stdout;
  const gate = () => f.cli("gate", ...head, "--json");
  expect(list()).toBe(findingId + " needs_evidence\n");
  expect(JSON.parse(f.cli("show", ...head, "--json").stdout).evidenceStates)
    .toEqual([{ findingId, status: "needs_evidence" }]);
  expect(f.cli("show", ...head).stdout).toContain(findingId + " needs_evidence");

  const pending = gate();
  expect(pending.status).not.toBe(0);
  expect(JSON.parse(pending.stdout).open).toEqual([expect.stringContaining(findingId + " is open (needs_evidence); run arev evidence list")]);

  expect(f.cli("evidence", "request", ...head, "--out", "request.json").status).toBe(0);
  const requestFile = join(f.dir, "request.json");
  const request = readFileSync(requestFile, "utf8");
  expect(JSON.parse(request)).toEqual({
    v: 1, kind: "arev.evidence.request", packetId: f.packet.id, head: f.head,
    requests: [{ findingId, claim: "> This result lacks a citation.\n> Verify it against primary evidence.", path: "draft.md" }],
  });
  expect(f.cli("evidence", "request", "--out", "request.json").status).not.toBe(0);
  expect(readFileSync(requestFile, "utf8")).toBe(request);

  const passage = "Private passage excerpt that must stay off the ledger.";
  const reference = JSON.stringify({ id: "doi:10.1234/fixture", doi: "10.1234/fixture",
    title: "Reference fixture", verify: verified });
  f.write("reference.json", reference);
  f.write("passage.md", passage);
  const attach = (...extra: string[]) => f.cli("evidence", "attach", findingId, "--reference", "reference.json", ...extra);
  expect(attach("--passage", "passage.md").status).toBe(0);
  expect(attach().status).toBe(0);
  expect(list()).toBe(findingId + " evidence_attached\n");
  expect(JSON.parse(f.cli("show", ...head, "--json").stdout).evidenceStates)
    .toEqual([{ findingId, status: "evidence_attached" }]);
  const attached = readLedger(f.dir, { home: f.home }).filter(event => event.type === "evidence.attached");
  const fields = { v: 1, type: "evidence.attached", findingId, head: f.head, packetId: f.packet.id,
    referenceSha256: digest(reference), identifier: "doi:10.1234/fixture" } as const;
  expect(attached.map(({ at: _at, ...event }) => event)).toEqual([{ ...fields, passageSha256: digest(passage) }, fields]);
  expect(readFileSync(ledgerPath(f.dir, { home: f.home }), "utf8")).not.toContain(passage);
  const stillOpen = gate();
  expect(stillOpen.status).not.toBe(0);
  expect(JSON.parse(stillOpen.stdout).open).toEqual([expect.stringContaining("evidence_attached")]);

  expect(f.cli("resolve", findingId, "--as", "fixed", "--evidence", "src/a.ts:1", ...head).status).toBe(0);
  expect(list()).toBe(findingId + " fixed\n");
  expect(JSON.parse(f.cli("show", ...head, "--json").stdout).evidenceStates)
    .toEqual([{ findingId, status: "fixed" }]);
  expect(gate().status).toBe(0);
  expect(attach().status).not.toBe(0);
  const refusedPost = f.cli("gate", ...head, "--post");
  expect(refusedPost.status).not.toBe(0);
  expect(refusedPost.stderr).toContain("cannot post a GitHub commit status");
  expect(readLedger(f.dir, { home: f.home }).some(event => event.type === "post")).toBe(false);
});

test("request filters by repeated IDs and refuses unknown findings without writing", () => {
  const f = reviewFixture(true);
  const selected = f.cli("evidence", "request", "--finding", secondaryId, "--out", "selected.json");
  expect(selected.status).toBe(0);
  const loadIds = (path: string) => JSON.parse(readFileSync(join(f.dir, path), "utf8")).requests
    .map(({ findingId: id }: { findingId: string }) => id);
  expect(loadIds("selected.json")).toEqual([secondaryId]);
  expect(f.cli("evidence", "request", "--finding", secondaryId, "--finding", findingId, "--out", "both.json").status).toBe(0);
  expect(loadIds("both.json")).toEqual([findingId, secondaryId]);
  expect(f.cli("evidence", "request", "--finding", findingId, "--finding", "unknown", "--out", "missing.json").status).not.toBe(0);
  expect(existsSync(join(f.dir, "missing.json"))).toBe(false);
});

test("attachment requires verified candidate metadata and screens credential values", () => {
  const f = reviewFixture();
  for (const invalid of [
    "[",
    JSON.stringify([{ doi: "10.1234/fixture", verify: verified }]),
    JSON.stringify({ verify: verified }),
    JSON.stringify({ doi: "10.1234/fixture", verify: { ...verified, match: "partial" } }),
  ]) {
    f.write("reference.json", invalid);
    const result = f.cli("evidence", "attach", findingId, "--reference", "reference.json");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ares lit verify");
  }
  const canary = "fixture-credential-value";
  f.write("reference.json", JSON.stringify({ doi: "10.1234/fixture", verify: verified, token: canary }));
  const screened = f.cli("evidence", "attach", findingId, "--reference", "reference.json");
  expect(screened.status).not.toBe(0);
  expect(screened.stdout + screened.stderr).not.toContain(canary);
  expect(readLedger(f.dir, { home: f.home }).some(event => event.type === "evidence.attached")).toBe(false);

  f.write("reference.json", JSON.stringify({ arxivId: "2601.12345", verify: verified }));
  expect(f.cli("evidence", "attach", findingId, "--reference", "reference.json").status).toBe(0);
  const event = readLedger(f.dir, { home: f.home }).at(-1);
  expect(event).toMatchObject({ type: "evidence.attached", identifier: "arxiv:2601.12345" });
});

test("an evidence input over its limit or not a regular file is refused without naming its path (#343)", () => {
  const f = reviewFixture();
  const reference = JSON.stringify({ id: "doi:10.1234/fixture", doi: "10.1234/fixture", verify: verified });
  const attach = (path: string) => f.cli("evidence", "attach", findingId, "--reference", path);
  f.write("oversized.json", reference.padEnd(MAX_REPORT_BYTES + 1));
  mkdirSync(join(f.dir, "folder.json"));
  for (const path of ["oversized.json", "folder.json"]) {
    const result = attach(path);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`The evidence reference is denied, unreadable, or over ${MAX_REPORT_BYTES} bytes`);
    expect(result.stderr).not.toContain(path);
  }
  expect(readLedger(f.dir, { home: f.home }).some(event => event.type === "evidence.attached")).toBe(false);
  f.write("largest.json", reference.padEnd(MAX_REPORT_BYTES));
  const largest = attach("largest.json");
  expect(largest.status, largest.stderr).toBe(0);
});

test("an evidence attachment refuses while another writer holds the review ledger", () => {
  const f = reviewFixture();
  f.write("reference.json", JSON.stringify({ id: "doi:10.1234/fixture", doi: "10.1234/fixture", verify: verified }));
  const attach = () => f.cli("evidence", "attach", findingId, "--reference", "reference.json");
  withLedgerLock(ledgerPath(f.dir, { home: f.home }), () => {
    const result = attach();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`holder PID ${process.pid}`);
    expect(readLedger(f.dir, { home: f.home }).some(event => event.type === "evidence.attached")).toBe(false);
  });
  expect(attach().status).toBe(0);
});
