import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { readLedger } from "../src/ledger.ts";
import type { ReviewPacket } from "../src/packet.ts";
import { fixture } from "./packet-fixture.ts";

const candidates = "literature/candidates.json";
const cards = ["literature/cards/a.json", "literature/cards/z.json"];
const manuscript = "paper/build/manuscript.md";
const evidence = "paper/build/evidence.json";
const candidateFixture = readFileSync(new URL(`./fixtures/ares-study/${candidates}`, import.meta.url), "utf8");
const material = ["--profile", "material", "--files"];

function studyFixture() {
  const f = fixture();
  const study = join(f.dir, "study");
  for (const path of [...cards, candidates, manuscript, evidence]) {
    f.write(join("study", path), readFileSync(new URL(`./fixtures/ares-study/${path}`, import.meta.url)));
  }
  const inStudy = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/arev.js"), ...args], {
      cwd: study, env: { ...process.env, AGENTHUB_HOME: f.home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const packet = (out: string): ReviewPacket =>
    JSON.parse(readFileSync(join(f.dir, out, "packet.json"), "utf8")) as ReviewPacket;
  return { ...f, study, inStudy, packet };
}

test("material import matches direct build, frames screening data and cards, and exports finding kinds", () => {
  const f = studyFixture();
  const candidatesWithProse = candidateFixture.replace("Included abstract fixture.",
    "Included abstract fixture. .env files are common under credentials/ in this example.");
  f.write(join("study", candidates), candidatesWithProse);
  const direct = f.inStudy("packet", ...material, candidates, ...[...cards].reverse(), "--out", "../direct");
  expect(direct.stderr).toBe("");
  expect(direct.status).toBe(0);
  const imported = f.cli("import", "--from", "ares", "study", "--profile", "material", "--out", "imported");
  expect(imported.stderr).toBe("");
  expect(imported.status).toBe(0);
  expect(f.packet("imported").id).toBe(f.packet("direct").id);
  const packet = f.packet("imported");
  expect(packet.profile).toBe("material");
  expect(packet.units.map(unit => unit.path)).toEqual([candidates, ...cards].map(path => "study/" + path));
  expect(packet.subjectHashes?.find(item => item.path.endsWith(candidates))?.sha256)
    .toBe(createHash("sha256").update(candidatesWithProse).digest("hex"));
  const brief = readFileSync(join(f.dir, "imported", "brief.md"), "utf8");
  expect(brief).toContain('> {"id":"doi:10.1234/included","title":"Included fixture study","year":2024');
  expect(brief).toContain('"verify":{"syntax":"ok","exists":"yes","match":"yes","via":"crossref"');
  for (const fragment of ['"arxivId":"2501.12345"', '"reason":"Outside the scope"', '"exclusionCode":"scope"',
    "Included abstract fixture.", "Excluded abstract fixture.", "Included extraction fixture.", "Excluded extraction fixture."]) {
    expect(brief).toContain(fragment);
  }
  expect(brief).toContain(".env files are common under credentials/");
  expect(brief).not.toContain("Unscreened abstract fixture.");
  expect(brief.indexOf("Candidates:")).toBeLessThan(brief.indexOf("Extraction card:"));
  expect(brief.indexOf("Included extraction fixture.")).toBeLessThan(brief.indexOf("Excluded extraction fixture."));

  f.write("report.json", JSON.stringify({
    v: 1, packet,
    reviewer: { id: "fixture-reviewer", modelFamily: "fixture", started: "manual", sameFamilyFallback: false },
    coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] },
    findings: [{ id: "compliance:screening", kind: "screening-disagreement", term: "compliance",
      severity: "advisory", origin: "indeterminate", disposition: "open", text: "Recheck the exclusion." }],
    verdict: "approved", call: { ok: true },
  }));
  expect(f.cli("record", "report.json").status).toBe(0);
  const exported = f.cli("export", "--to", "ares", "--head", packet.subject.head);
  expect(exported.stderr).toBe("");
  expect(exported.status).toBe(0);
  expect(JSON.parse(exported.stdout)).toMatchObject({
    profile: "material", packetId: packet.id, findings: [{ kind: "screening-disagreement" }],
  });
});

test("paper import matches direct build and guides callers to rebuild missing outputs", () => {
  const f = studyFixture();
  expect(f.inStudy("packet", "--profile", "paper", "--files", manuscript, "--evidence", evidence, "--out", "../direct").status).toBe(0);
  const imported = f.cli("import", "--from", "ares", "study", "--profile", "paper", "--out", "imported");
  expect(imported.stderr).toBe("");
  expect(imported.status).toBe(0);
  expect(f.packet("imported").id).toBe(f.packet("direct").id);

  f.write(join("study", evidence), '{"v":99}');
  const badVersion = f.cli("import", "--from", "ares", "study", "--profile", "paper", "--out", "missing");
  expect(badVersion.status).not.toBe(0);
  expect(badVersion.stderr).toContain("evidence.json has an unsupported version");
  rmSync(join(f.study, evidence));
  const missingPaper = f.cli("import", "--from", "ares", "study", "--profile", "paper", "--out", "missing");
  expect(missingPaper.status).not.toBe(0);
  expect(missingPaper.stderr).toContain(evidence);
  expect(missingPaper.stderr).toContain("ares paper build");
  expect(existsSync(join(f.dir, "missing"))).toBe(false);
  rmSync(join(f.study, candidates));
  const missingCandidates = f.cli("import", "--from", "ares", "study", "--profile", "material", "--out", "missing");
  expect(missingCandidates.status).not.toBe(0);
  expect(missingCandidates.stderr).toContain(candidates);
  expect(missingCandidates.stderr).toContain("ares lit search");
});

test("paper import identifies oversized manuscripts without exposing the input path", () => {
  const f = studyFixture();
  const importPaper = () => f.cli("import", "--from", "ares", "study", "--profile", "paper", "--out", "bad");
  f.write(join("study", manuscript), "a".repeat(256 * 1024 + 1));
  const oversized = importPaper();
  expect(oversized.status).not.toBe(0);
  expect(oversized.stderr).toContain("The manuscript exceeds the 256 KiB profile input limit. Shorten it and run ares paper build.");
  expect(oversized.stderr).not.toContain(manuscript);
  expect(existsSync(join(f.dir, "bad"))).toBe(false);

  f.write(join("study", manuscript), "A manuscript.");
  f.write(join("study", evidence), "{");
  const invalidEvidence = importPaper();
  expect(invalidEvidence.status).not.toBe(0);
  expect(invalidEvidence.stderr).toContain("must contain valid JSON. Regenerate it with ares paper build.");
});

test("a material input that is not a regular file is refused without naming its path (#343)", () => {
  const f = studyFixture();
  rmSync(join(f.study, cards[0]!));
  mkdirSync(join(f.study, cards[0]!));
  const result = f.inStudy("packet", ...material, candidates, cards[0]!, "--out", "../bad");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("A selected profile input is unreadable or is not a regular file.");
  expect(result.stderr).not.toContain(cards[0]!);
  expect(existsSync(join(f.dir, "bad"))).toBe(false);
});

test("material refuses malformed or unsupported files without writing a packet", () => {
  const f = studyFixture();
  for (const [text, diagnostic] of [
    ["[", "must contain valid JSON. Regenerate it with ares lit search."],
    ["{}", "must contain a JSON array. Regenerate it with ares lit search."],
    ["[null]", "must contain JSON objects. Check that the file is ares 0.6.0 output."],
    ['[{"version":99}]', "has an unsupported format version. Check that the file is ares 0.6.0 output."],
  ] as const) {
    f.write(join("study", candidates), text);
    const result = f.inStudy("packet", ...material, candidates, "--out", "../bad");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(candidates);
    expect(result.stderr).toContain(diagnostic);
  }
  f.write(join("study", candidates), candidateFixture);
  f.write(join("study", cards[0]!), "{");
  const badCard = f.inStudy("packet", ...material, candidates, cards[0]!, "--out", "../bad");
  expect(badCard.status).not.toBe(0);
  expect(badCard.stderr).toContain(cards[0]!);
  expect(badCard.stderr).toContain("must contain valid JSON. Regenerate it with ares lit card.");
  f.write(join("study", cards[0]!), "{}");
  const missingFields = f.inStudy("packet", ...material, candidates, cards[0]!, "--out", "../bad");
  expect(missingFields.status).not.toBe(0);
  expect(missingFields.stderr).toContain("must name its candidate id and summary. Regenerate it with ares lit card.");

  const canary = "fixture-credential-value";
  f.write(join("study", cards[0]!), JSON.stringify({ id: "fixture", summary: "Card", reused: { token: canary } }));
  const secretCard = f.inStudy("packet", ...material, candidates, cards[0]!, "--out", "../bad");
  expect(secretCard.status).not.toBe(0);
  expect(secretCard.stdout + secretCard.stderr).not.toContain(canary);
  expect(secretCard.stderr).toContain(cards[0]!);
  expect(secretCard.stderr).toContain("regenerate the study input");

  symlinkSync("missing.json", join(f.study, "literature/cards/broken.json"));
  const missingCard = f.cli("import", "--from", "ares", "study", "--profile", "material", "--out", "bad");
  expect(missingCard.status).not.toBe(0);
  expect(missingCard.stderr).toContain("ares lit card");
  expect(existsSync(join(f.dir, "bad"))).toBe(false);
  expect(readLedger(f.dir, { home: f.home })).toEqual([]);
});

test("material permits an 8 MiB candidate file alongside a card and enforces both file limits", () => {
  const f = studyFixture();
  const size = 8 * 1024 * 1024;
  const atLimit = candidateFixture.padEnd(size, " ");
  f.write(join("study", candidates), atLimit);
  expect(f.inStudy("packet", ...material, candidates, cards[0]!, "--out", "../at-limit").status).toBe(0);
  f.write(join("study", candidates), atLimit + " ");
  expect(f.inStudy("packet", ...material, candidates, "--out", "../too-large").status).not.toBe(0);
  f.write(join("study", candidates), candidateFixture);
  const card = JSON.stringify({ id: "fixture", summary: "Card" });
  f.write(join("study", cards[0]!), card.padEnd(256 * 1024 + 1, " "));
  expect(f.inStudy("packet", ...material, candidates, cards[0]!, "--out", "../too-large").status).not.toBe(0);
});


test("ares import names the card limit and directs a direct build to the study directory", () => {
  const f = studyFixture();
  for (let index = 0; index < 499; index++) {
    f.write(`study/literature/cards/fixture-${index}.json`, "{}");
  }
  const imported = f.cli("import", "--from", "ares", "study", "--profile", "material", "--out", "too-many");
  expect(imported.status).not.toBe(0);
  expect(imported.stderr).toContain("500-card limit");
  expect(imported.stderr).toContain("smaller selection of cards");
  expect(existsSync(join(f.dir, "too-many"))).toBe(false);

  const wrongDirectory = f.cli("packet", ...material, "study/" + candidates, "--out", "wrong-directory");
  expect(wrongDirectory.status).not.toBe(0);
  expect(wrongDirectory.stderr).toContain("Run from the study directory");
  expect(wrongDirectory.stderr).toContain("arev import --from ares");
});
