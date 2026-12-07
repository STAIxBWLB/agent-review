import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appendEvent, ledgerPath, readLedger } from "../src/ledger.ts";
import type { ReviewPacket } from "../src/packet.ts";
import { recordReview } from "../src/record.ts";
import { fixture } from "./packet-fixture.ts";

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function reportFor(packet: ReviewPacket) {
  return {
    v: 1,
    packet: { id: packet.id, subject: { head: packet.subject.head } },
    reviewer: { id: "fixture-author", modelFamily: "fixture-family", started: "self",
      implementer: "fixture-author", sameFamilyFallback: false },
    coverage: { reviewed: [packet.units[0]!.path], skipped: [] },
    findings: [{ id: "bugs:clarity", term: "bugs", severity: "blocking", disposition: "open",
      origin: "introduced", text: "Clarify the claim.\nUse the supporting evidence." }],
    verdict: "changes_requested",
    call: { ok: true },
  };
}

test("ares receipts bind the packet and ledger bytes, carry rubric scores and replay dispositions", () => {
  const { dir, home, cli, git, write } = fixture();
  git("commit", "--allow-empty", "-qm", "context");
  const rubric = JSON.stringify({ v: 1, criteria: [
    { id: "supported", description: "The claims cite evidence.", scale: "binary" },
    { id: "clear", description: "The text is clear.", scale: "ordinal-1-5" },
  ] });
  write("rubric.json", rubric);
  write("artifact.md", "# Reviewed claim\n");
  const built = cli("packet", "--profile", "rubric", "--files", "artifact.md", "--contract", "rubric.json", "--out", "bundle");
  expect(built.stderr).toBe("");
  expect(built.status).toBe(0);
  const bytes = readFileSync(join(dir, "bundle", "packet.json"));
  const packet = JSON.parse(bytes.toString("utf8")) as ReviewPacket;
  const rubricScores = [{ id: "supported", score: true }, { id: "clear", score: 4 }];
  const anchor = { path: "artifact.md", side: "head", selectors: [
    { kind: "textQuote", exact: "Reviewed claim", prefix: "# ", suffix: "\n" },
    { kind: "diffHunk", hunkHeader: "@@ -1 +1 @@" },
  ] };
  const report = reportFor(packet);
  const scoredReport = { ...report, rubricSha256: sha256(rubric), rubricScores,
    findings: report.findings.map(finding => ({ ...finding, anchor })) };
  // Use the recorder entry point used by the runner after the reviewer exits and the checkout is verified.
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  try {
    recordReview(dir, scoredReport, { label: "fixture", run: {
      packetId: packet.id, host: "codex", model: "fixture-model", implementer: "fixture-author",
      sameFamilyFallback: false,
    } });
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
  }

  const recordLine = readFileSync(ledgerPath(dir, { home }), "utf8").trimEnd().split("\n").at(-1)!;
  expect(JSON.parse(recordLine).type).toBe("record");
  const exportReceipt = () => {
    const result = cli("export", "--to", "ares", "--head", packet.subject.head);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const before = JSON.parse(exportReceipt());
  expect(before).toMatchObject({
    v: 1,
    packetId: packet.id,
    profile: "rubric",
    subjectHashes: packet.subjectHashes!,
    reviewer: { id: "codex", modelFamily: "openai", model: "fixture-model", started: "run", sameFamilyFallback: false },
    attestation: { packetSha256: sha256(bytes), host: "codex", model: "fixture-model", started: "run" },
    findings: [{ id: "bugs:clarity", disposition: "open", text: "> Clarify the claim.\n> Use the supporting evidence." }],
    rubricScores,
    ledgerEntrySha256: sha256(recordLine),
  });
  expect(Object.keys(before).sort()).toEqual([
    "attestation", "findings", "ledgerEntrySha256", "packetId", "profile", "reviewer", "rubricScores", "subjectHashes", "v",
  ]);
  expect(before.reviewer).not.toHaveProperty("implementer");
  expect(JSON.stringify(before.findings[0].anchor.selectors)).toBe(JSON.stringify(anchor.selectors));

  const resolved = cli("resolve", "bugs:clarity", "--as", "false_positive", "--head", packet.subject.head,
    "--evidence", "artifact.md:1", "--rationale", "The citation is present.");
  expect(resolved.stderr).toBe("");
  expect(resolved.status).toBe(0);
  write("artifact.md", "# Later artifact\n");
  const exported = exportReceipt();
  const after = JSON.parse(exported);
  expect(after.findings).toMatchObject([{ disposition: "false_positive",
    rationale: "> The citation is present.", evidence: ["> artifact.md:1"] }]);
  expect(after.attestation).toEqual(before.attestation);
  expect(after.subjectHashes).toEqual(before.subjectHashes);
  expect(after.ledgerEntrySha256).toBe(before.ledgerEntrySha256);
  expect(exportReceipt()).toBe(exported);
});

test("a self-recorded paper receipt omits runner attestation", () => {
  const { dir, cli, write } = fixture();
  write("paper.md", "# Paper\n");
  const built = cli("packet", "--profile", "paper", "--files", "paper.md", "--out", "bundle");
  expect(built.status).toBe(0);
  const packet = JSON.parse(readFileSync(join(dir, "bundle", "packet.json"), "utf8")) as ReviewPacket;
  write("report.json", JSON.stringify(reportFor(packet)));
  expect(cli("record", "report.json").status).toBe(0);
  const result = cli("export", "--to", "ares");
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const receipt = JSON.parse(result.stdout);
  expect(receipt).toMatchObject({ packetId: packet.id, profile: "paper", subjectHashes: packet.subjectHashes!,
    reviewer: { id: "fixture-author", modelFamily: "fixture-family", started: "self", sameFamilyFallback: false } });
  expect(receipt).not.toHaveProperty("attestation");
  expect(receipt).not.toHaveProperty("rubricScores");
  expect(receipt.reviewer).not.toHaveProperty("model");
  expect(cli("export", "--to", "ares").stdout).toBe(result.stdout);
});

test("ares exports a single selected record and applies only its later dispositions", () => {
  const { dir, home, cli, write } = fixture();
  write("paper.md", "# Paper\n");
  const built = cli("packet", "--profile", "paper", "--files", "paper.md", "--out", "bundle");
  expect(built.status, built.stderr).toBe(0);
  const packet = JSON.parse(readFileSync(join(dir, "bundle", "packet.json"), "utf8")) as ReviewPacket;
  const head = packet.subject.head;
  const exportArgs = ["export", "--to", "ares", "--head", head];
  const report = reportFor(packet);
  write("report.json", JSON.stringify(report));
  expect(cli("record", "report.json").status).toBe(0);
  const first = readLedger(dir, { home }).findLast(event => event.type === "record")!;
  const automatic = cli(...exportArgs);
  expect(automatic.status, automatic.stderr).toBe(0);
  expect(cli(...exportArgs, "--record", first.id).stdout).toBe(automatic.stdout);

  write("report.json", JSON.stringify({
    ...report,
    reviewer: { id: "other-reviewer", modelFamily: "other-family", started: "manual", sameFamilyFallback: false },
    findings: [{ ...report.findings[0]!, id: "bugs:methods", text: "Explain the methods." }],
  }));
  expect(cli("record", "report.json").status).toBe(0);
  const second = readLedger(dir, { home }).findLast(event => event.type === "record")!;
  const resolved = cli("resolve", "bugs:clarity", "--as", "fixed", "--evidence", head, "--head", head, "--rationale", "The claim was clarified.");
  expect(resolved.status, resolved.stderr).toBe(0);

  const refusal = cli(...exportArgs);
  expect(refusal.status).toBe(1);
  expect(refusal.stdout).toBe("");
  for (const { id, record } of [first, second]) {
    expect(refusal.stderr).toContain(`${id} (${record.reviewer.id}, ${record.reviewer.modelFamily})`);
    expect(refusal.stderr).toContain(`arev export --to ares --head ${head} --record ${id}`);
  }

  const firstReceipt = cli(...exportArgs, "--record", first.id);
  expect(firstReceipt.status, firstReceipt.stderr).toBe(0);
  expect(JSON.parse(firstReceipt.stdout)).toMatchObject({
    packetId: packet.id, profile: "paper", subjectHashes: packet.subjectHashes!,
    reviewer: { id: report.reviewer.id, modelFamily: report.reviewer.modelFamily },
    ledgerEntrySha256: sha256(JSON.stringify(first)),
    findings: [{ id: "bugs:clarity", disposition: "fixed", rationale: "> The claim was clarified." }],
  });
  const secondReceipt = cli("export", "--to", "ares", "--record", second.id.slice(0, 8));
  expect(secondReceipt.status, secondReceipt.stderr).toBe(0);
  expect(JSON.parse(secondReceipt.stdout)).toMatchObject({
    reviewer: { id: "other-reviewer", modelFamily: "other-family" },
    ledgerEntrySha256: sha256(JSON.stringify(second)),
    findings: [{ id: "bugs:methods", disposition: "open" }],
  });

  const unknown = cli(...exportArgs, "--record", "0".repeat(64));
  expect(unknown.status).toBe(1);
  expect(unknown.stdout).toBe("");
  expect(unknown.stderr).toContain("No review record matches --record");

  // Simulate a hash-prefix collision without changing either report's contents.
  const prefix = first.id.slice(0, 8);
  const otherId = prefix + (first.id[8] === "0" ? "1" : "0").repeat(56);
  appendEvent(dir, { ...second, id: otherId }, { home });
  const ambiguous = cli(...exportArgs, "--record", prefix);
  expect(ambiguous.status).toBe(1);
  expect(ambiguous.stdout).toBe("");
  expect(ambiguous.stderr).toContain("The record prefix is ambiguous");
  expect(cli(...exportArgs, "--record", first.id).stdout).toBe(firstReceipt.stdout);

  for (const target of ["hub", "markdown"]) {
    const options = ["export", "--to", target, "--head", head];
    for (const [selector, message] of [["0".repeat(64), "No review record matches --record"],
      [prefix, "The record prefix is ambiguous"]]) {
      const refusal = cli(...options, "--record", selector!);
      expect(refusal.status).toBe(1);
      expect(refusal.stdout).toBe("");
      expect(refusal.stderr).toContain(message!);
    }
  }
});
