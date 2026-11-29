import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { readLedger } from "../src/ledger.ts";
import { RUN_REPORT_FILE, RUN_STATE_FILE } from "../src/mcp.ts";
import type { ReviewPacket } from "../src/packet.ts";
import { parseReviewRecord } from "../src/record.ts";
import { fixture } from "./packet-fixture.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function documentFixture() {
  const repo = fixture();
  const { dir, write, cli } = repo;
  write("draft.md", "# Draft\n");
  write("second.md", "# Second draft\n");
  write("checklist.md", "1. Check the source\n   9. Nested item\n\n~~~md\n8. Example only\n~~~\n\n3. Verify the citation\n");
  const build = (out: string, ...options: string[]): ReviewPacket => {
    const result = cli("packet", "--profile", "document", "--files", "draft.md", "second.md", ...options, "--out", out);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return JSON.parse(readFileSync(join(dir, out, "packet.json"), "utf8")) as ReviewPacket;
  };
  return { ...repo, build };
}

function reportFor(packet: ReviewPacket, kind?: string) {
  return {
    v: 1,
    packet: { id: packet.id, subject: { head: packet.subject.head } },
    reviewer: { id: "fixture", modelFamily: "fixture", started: "self", sameFamilyFallback: false },
    coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] },
    findings: [{ id: "bugs:source", term: "bugs", severity: "blocking", origin: "introduced", disposition: "open",
      text: "Verify the claim.", ...(kind === undefined ? {} : { kind }) }],
    verdict: "changes_requested",
    call: { ok: true },
  };
}

test("document binds and frames every labelled source, including repeated labels", () => {
  const f = documentFixture();
  const sources = [
    ["material", "source.md", "First material\n"],
    ["material", "source-two.md", "Second material\n"],
    ["vault", "summary.md", "Vault summary\n"],
    ["instructions", "feedback.md", "Reviewer instructions\n"],
  ] as const;
  for (const [, path, text] of sources) f.write(path, text);
  const options = ["--sources", ...sources.map(([label, path]) => `${label}=${path}`), "--contract", "checklist.md"];
  const first = f.build("original", ...options);
  expect(first.profile).toBe("document");
  expect(first.checklistItems).toEqual([1, 3]);
  expect(first.units.map(unit => unit.path)).toEqual(["draft.md", "second.md"]);
  const brief = readFileSync(join(f.dir, "original", "brief.md"), "utf8");
  expect(brief).toContain("> # Draft");
  for (const [label, path, text] of sources) {
    expect(first.subjectHashes).toContainEqual({ path, role: `source:${label}`, sha256: sha256(text) });
    expect(brief).toContain(`Source (${label}):\n\n> ${path}\n\n> ${text.trimEnd()}`);
  }
  f.write("summary.md", "Updated vault summary\n");
  const changed = f.build("changed", ...options);
  expect(changed.subject.head).not.toBe(first.subject.head);
  expect(changed.id).not.toBe(first.id);
});

test("document packets accept prose about a special token", () => {
  const f = fixture();
  f.write("draft.md", "For each special token: representations, embeddings and predictions are recorded.\n");
  const built = f.cli("packet", "--profile", "document", "--files", "draft.md", "--out", "bundle");
  expect(built.status, built.stderr).toBe(0);
  expect(readFileSync(join(f.dir, "bundle", "brief.md"), "utf8")).toContain("special token: representations,");
});

test("document refuses denied or secret-bearing sources before writing a bundle or event", () => {
  const f = documentFixture();
  const canary = "sk-" + "z".repeat(32);
  f.write(".ENV", canary);
  symlinkSync(".ENV", join(f.dir, "alias.md"));
  f.write("public.md", "# Note\n" + canary);
  for (const [source, reason] of [[".ENV", "denied"], ["alias.md", "denied"], ["public.md", "secret pattern"]]) {
    const result = f.cli("packet", "--profile", "document", "--files", "draft.md",
      "--sources", "vault=" + source, "--out", "refused");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(reason!);
    expect(result.stdout + result.stderr).not.toContain(source!);
    expect(result.stdout + result.stderr).not.toContain(canary);
    expect(existsSync(join(f.dir, "refused"))).toBe(false);
  }
  expect(f.cli("packet", "--profile", "document", "--files", "draft.md", "--sources",
    "other=public.md", "--out", "refused").status).not.toBe(0);
  expect(readLedger(f.dir, { home: f.home })).toEqual([]);
});

test("record, import and both exports respect document finding kinds", () => {
  const f = documentFixture();
  const packet = f.build("bundle", "--contract", "checklist.md");
  const record = (target: ReviewPacket, kind: string) => {
    f.write("report.json", JSON.stringify(reportFor(target, kind)));
    return f.cli("record", "report.json");
  };
  for (const kind of ["checklist-2", "checklist-8", "checklist-9", "citation-support"]) {
    const rejected = record(packet, kind);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("findings[0].kind");
  }
  expect(record(f.build("no-checklist"), "checklist-1").status).not.toBe(0);
  expect(record(packet, "checklist-1").status).toBe(0);
  const base = reportFor(packet);
  const legacy = (kind: string) => ({
    ...base, head: packet.subject.head, base: packet.subject.base, packet_id: packet.id,
    hub_review: {
      coverage: base.coverage, verdict: base.verdict,
      findings: [{ id: "bugs:source", pass: "bugs", severity: "important", disposition: "open",
        rationale: "Verify the claim.", kind }],
    },
  });
  f.write("legacy.json", JSON.stringify(legacy("checklist-2")));
  expect(f.cli("import", "--from", "brief", "legacy.json").status).not.toBe(0);
  f.write("legacy.json", JSON.stringify(legacy("checklist-3")));
  const imported = f.cli("import", "--from", "brief", "legacy.json");
  expect(imported.stderr).toBe("");
  expect(imported.status).toBe(0);
  const args = ["--head", packet.subject.head];
  const importedRecord = readLedger(f.dir, { home: f.home }).findLast(event => event.type === "record")!;
  const ares = f.cli("export", "--to", "ares", ...args, "--record", importedRecord.id);
  expect(ares.status).toBe(0);
  expect(JSON.parse(ares.stdout).findings).toMatchObject([{ kind: "checklist-3", pass: "bugs" }]);
  const hub = f.cli("export", "--to", "hub", ...args);
  expect(hub.status).toBe(0);
  expect(JSON.parse(hub.stdout).findings[0]).not.toHaveProperty("kind");
});

test("MCP staging applies the same bound checklist as record", () => {
  const f = documentFixture();
  const packet = f.build("bundle", "--contract", "checklist.md");
  f.write(join("bundle", RUN_STATE_FILE), JSON.stringify({ packetId: packet.id, advisoryCap: 5 }));
  const messages = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} } },
    { method: "notifications/initialized" },
    ...["checklist-2", "unsupported-claim"].map((kind, index) => ({
      id: index + 2, method: "tools/call", params: { name: "arev_record", arguments: { report: reportFor(packet, kind) } },
    })),
  ];
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/arev.js"), "mcp", "--run", "bundle"], {
    cwd: f.dir, env: { ...process.env, AGENTHUB_HOME: f.home },
    stdin: Buffer.from(messages.map(message => JSON.stringify({ jsonrpc: "2.0", ...message })).join("\n") + "\n"),
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const replies = result.stdout.toString().trimEnd().split("\n").map(line => JSON.parse(line));
  expect(replies[1].result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("findings[0].kind") }] });
  expect(JSON.parse(replies[2].result.content[0].text)).toMatchObject({ staged: true });
  const staged = JSON.parse(readFileSync(join(f.dir, "bundle", RUN_REPORT_FILE), "utf8"));
  expect(staged.findings).toMatchObject([{ kind: "unsupported-claim" }]);
});

test("paper and future material kinds are validated and code and rubric reject kinds", () => {
  const f = documentFixture();
  const packet = f.build("bundle");
  const report = reportFor(packet, "unsupported-claim");
  for (const profile of ["document", "paper", "material"]) {
    expect(parseReviewRecord(report, { packet: { ...packet, profile } }).findings[0]?.kind).toBe("unsupported-claim");
  }
  for (const profile of ["code", "rubric"]) {
    expect(() => parseReviewRecord(report, { packet: { ...packet, profile } })).toThrow("findings[0].kind");
  }
  for (const kind of ["screening-disagreement", "card-fidelity", "citation-support"]) {
    expect(parseReviewRecord(reportFor(packet, kind), { packet: { ...packet, profile: "material" } }).findings[0]?.kind).toBe(kind);
    expect(() => parseReviewRecord(reportFor(packet, kind), { packet: { ...packet, profile: "paper" } })).toThrow("findings[0].kind");
  }
});
