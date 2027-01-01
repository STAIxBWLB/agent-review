import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readLedgerAt, recordId, type LedgerEvent, type RecordFinding, type ReviewRecordV1 } from "../src/ledger.ts";
import { ledgerEventsView } from "../src/view.ts";
import { fixture } from "./packet-fixture.ts";

const at = "2026-01-01T00:00:00Z", head = "a".repeat(40), later = "b".repeat(40);
const project = "local/private-project", unit = "src/private.ts";
const bug: RecordFinding = { id: "bugs:first", term: "bugs", severity: "blocking", origin: "introduced",
  disposition: "open", text: "Private finding text", path: unit, evidence: ["Private evidence"] };
const nit: RecordFinding = { ...bug, severity: "advisory" };

function record(pr: number, model: string | undefined, findings: RecordFinding[] = [],
  change?: (r: ReviewRecordV1) => void): Extract<LedgerEvent, { type: "record" }> {
  const record: ReviewRecordV1 = {
    v: 1, packet: { profile: "code", id: "d".repeat(64), subject: { head, pr }, units: [{ path: unit }] },
    reviewer: { id: "codex", modelFamily: "gpt", model, started: "run", implementer: "claude-private", sameFamilyFallback: false },
    coverage: { reviewed: [unit], skipped: [] }, findings, call: { ok: true },
    verdict: findings.some(f => f.severity === "blocking" && f.disposition === "open") ? "changes_requested" : "approved",
  };
  change?.(record);
  return { v: 1, type: "record", id: recordId(record), at, record };
}

function ledgerFixture() {
  const { home, cli } = fixture();
  const file = (id: string) => join(home, "review", id, "ledger.jsonl");
  function write(id: string, ...events: unknown[]) {
    mkdirSync(dirname(file(id)), { recursive: true });
    writeFileSync(file(id), events.map(e => JSON.stringify(e) + "\n").join(""));
  }
  function run(...args: string[]) {
    const result = cli("reviewers", ...args);
    for (const raw of [home, project, unit, "claude-private", bug.id, bug.text, bug.evidence![0]!, head, "d".repeat(64)]) {
      expect(result.stdout + result.stderr).not.toContain(raw);
    }
    return result;
  }
  function json(...args: string[]) {
    const result = run(...args, "--json");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout);
  }
  return { home, file, write, run, json };
}

test("two first reviews, one change request and one PR with a fix, despite a repeat and a reused ID", () => {
  const f = ledgerFixture();
  const other = { ...bug, id: "bugs:other" };
  f.write(project, record(1, "alias", [bug, other]), record(2, "alias", [nit]),
    record(1, "alias-2", [bug]), { v: 1, type: "resolve", at, pr: 1, head, finding: bug.id, as: "fixed" },
    { v: 1, type: "resolve", at, pr: 1, head, finding: other.id, as: "false_positive" });
  const before = readFileSync(f.file(project));
  const report = f.json("--project", project);
  expect(report).toMatchObject({ scope: "project", partial: false, skippedProjects: 0, observed: { from: at, to: at },
    usage: [{ mode: "run", host: "codex", family: "openai", model: "alias", records: 2 },
      { mode: "run", model: "alias-2", records: 1 }], excluded: { repeat: 1 } });
  expect(report.outcomes).toMatchObject([
    { model: "alias", firstReviews: 2, changesRequested: { count: 1, total: 2, rate: 0.5 },
      prsWithFix: { count: 1, total: 2, rate: 0.5 }, implementers: { anthropic: 2 }, advisories: 1,
      blockers: { fixed: 1, false_positive: 1, accepted: 0, deferred: 0, open: 0 } },
    { model: "alias-2", firstReviews: 0, changesRequested: { count: 0, total: 0, rate: null } },
  ]);
  const text = f.run("--project", project);
  expect(text.status).toBe(0);
  for (const item of ["scope: project", at, "alias-2", "changes requested 1/2 (0.5)", "PRs with a fix 1/2 (0.5)",
    "fixed=1", "false_positive=1", "advisories 1", "anthropic=2", "repeat=1", "packet overlap 1/2 (0.5)"]) {
    expect(text.stdout).toContain(item);
  }
  expect(readFileSync(f.file(project))).toEqual(before);
  expect(readdirSync(dirname(f.file(project)))).toEqual(["ledger.jsonl"]);
});

test("file order selects across modes and dates before the window, counting identical occurrences", () => {
  const f = ledgerFixture();
  const before = { ...record(2, "earlier"), at: "2025-12-31T23:59:59.999Z" };
  const first = record(3, "version", [bug]);
  f.write(project, { ...record(1, "manual", [], r => r.reviewer.started = "manual"), at: "2026-01-02T00:00:00Z" },
    record(1, "version"), before, record(2, "version"), record(3, "version", [], r => r.call.ok = false),
    record(3, "version", [], r => r.coverage.reviewed = ["outside"]), record(3, "version", [], r => r.incomplete = "no coverage"),
    record(3, "version", [], r => r.packet.profile = "paper"), record(3, "version", [], r => delete r.packet.subject.pr),
    first, first, record(4, "self", [], r => r.reviewer.started = "self"), record(4, "version"));
  const report = f.json("--all", "--since", "2026-01-01");
  expect(report.observed).toEqual({ from: at, to: "2026-01-02T00:00:00Z" });
  expect(report.usage).toHaveLength(3);
  expect(report.usage).toContainEqual({ mode: "run", host: "codex", family: "openai", model: "version", records: 10 });
  expect(report.outcomes).toMatchObject([{ model: "version", firstReviews: 1, blockers: { open: 1 } }]);
  expect(report.excluded).toEqual({ beforeSince: 1, noPr: 1, nonCode: 1, failed: 1, noUnits: 1, incomplete: 1,
    manualFirst: 1, selfFirst: 1, repeat: 4 });
  expect(report.overlap).toEqual({ count: 0, total: 4, rate: 0 });
});

test("the original head keeps a settlement across a later advisory and ignores a differently bound resolution", () => {
  const f = ledgerFixture();
  const items = ["fixed", "deferred", "accepted", "open"].map(name => ({ ...bug, id: "bugs:" + name }));
  const first = record(1, "model", items);
  const second = record(1, "next", [{ ...nit, id: items[0]!.id }], r => r.packet.subject.head = later);
  const resolve = { v: 1, type: "resolve", head, at, pr: 1 };
  f.write(project, first, { ...resolve, finding: items[0]!.id, as: "fixed" },
    { ...resolve, finding: items[1]!.id, as: "deferred", issue: "#8" },
    { ...resolve, finding: items[2]!.id, as: "accepted" }, second,
    { ...resolve, head: later, finding: items[3]!.id, as: "fixed",
      delegation: { instruction: "instruction", digest: "d".repeat(64), project, revision: "r", record: second.id } });
  const events = readLedgerAt(f.file(project), { home: f.home });
  const effective = ledgerEventsView(events, head, 1, { includeSettled: true }).findings;
  const { blockers } = f.json("--all").outcomes[0];
  expect(blockers).toEqual({ fixed: 1, deferred: 1, accepted: 1, open: 1, false_positive: 0 });
  for (const disposition of Object.keys(blockers)) {
    expect(blockers[disposition]).toBe(effective.filter(item => item.disposition === disposition).length);
  }
});

test("overlap counts packet groups across all eligible runs, with distinct known model labels only", () => {
  const f = ledgerFixture();
  const same = record(1, "alias");
  f.write(project, same, same, record(1, "alias-2"), record(1, "alias-3"),
    record(2, "alias"), record(2, "alias", [], r => r.reviewer.id = "other-host"), record(2, undefined),
    record(2, "unknown"), record(2, "alias-2", [], r => r.packet.id = "e".repeat(64)),
    record(3, "alias"), record(3, "alias-2", [], r => r.packet.excluded = [{ path: unit }]),
    record(3, "alias-3", [], r => r.call.ok = false), record(3, "alias-4", [], r => r.reviewer.started = "manual"),
    record(4, "alias"), record(4, "alias-2", [], r => r.reviewer.started = "self"));
  f.write("another", record(4, "alias-2"));
  const report = f.json("--all");
  expect(report.overlap).toEqual({ count: 1, total: 6, rate: 1 / 6 });
  expect(report.usage).toContainEqual({ mode: "run", host: "codex", family: "openai", model: null, records: 1 });
  expect(report.usage).toContainEqual({ mode: "run", host: "codex", family: "openai", model: "unknown", records: 1 });
  expect(report.outcomes).toContainEqual(expect.objectContaining({ model: "alias", firstReviews: 4 }));
  expect(report.outcomes).toContainEqual(expect.objectContaining({ model: "alias-2", firstReviews: 1 }));
  const text = f.run("--all").stdout;
  expect(text).toContain("packet overlap 1/6 (" + report.overlap.rate + ")");
  expect(text).toContain("<absent>");
  expect(text).toContain("0/0 (n/a)");
});

test.each([
  ["anthropic", "fixture/anthropic/claude-sonnet-4", "fixture/anthropic/claude-opus-4"],
  ["openai", "cloudflare-ai-gateway/workers-ai/@cf/openai/gpt-oss-120b", "cloudflare-ai-gateway/workers-ai/@cf/openai/gpt-oss-20b"],
] as const)("Pi's namespaced %s models keep separate usage and first reviews and share one packet", (family, a, b) => {
  const f = ledgerFixture();
  const pi = (r: ReviewRecordV1) => {
    r.reviewer.id = "pi";
    r.reviewer.modelFamily = family;
  };
  f.write(project, record(1, a, [bug], pi), record(1, b, [], pi), record(2, b, [], pi));
  const report = f.json("--all");
  expect(report.usage).toEqual([
    { mode: "run", host: "pi", family, model: a, records: 1 },
    { mode: "run", host: "pi", family, model: b, records: 2 },
  ]);
  expect(report.outcomes).toMatchObject([
    { model: a, firstReviews: 1, changesRequested: { rate: 1 } },
    { model: b, firstReviews: 1, changesRequested: { rate: 0 } },
  ]);
  expect(report.overlap).toEqual({ count: 1, total: 2, rate: 0.5 });
  const text = f.run("--all").stdout;
  expect(text).toContain(a);
  expect(text).toContain(b);
  expect(text).toContain("packet overlap 1/2 (0.5)");
});

test("Pi can join two independently bounded IDs, including a namespaced family fallback", () => {
  const f = ledgerFixture();
  const namespaced = "fixture/vendor/glm-5";
  const model = "p".repeat(128) + "/vendor/team/" + "m".repeat(116);
  const pi = (id: string) => record(1, id, [], r => {
    r.reviewer.id = "pi";
    r.reviewer.modelFamily = id;
  });
  f.write(project, pi(namespaced), pi(model), pi(model + "x"), pi("m".repeat(129)));
  expect(f.json("--all").usage).toEqual([
    { mode: "run", host: "pi", family: namespaced, model: namespaced, records: 1 },
    { mode: "run", host: "pi", family: model, model, records: 1 },
    { mode: "run", host: "pi", family: "<withheld>", model: "<withheld>", records: 2 },
  ]);
});

test.each([
  ["a/_b", true], ["a/-b", true], ["a/@b", true], ["a/:b", true], ["a/@/b", true],
  ["@a/b", false], ["a//b", false], ["a/", false], ["a/./b", false], ["a/../b", false],
  ["a/.env", false], ["a:/b", false], ["https://x/y", false],
] as const)("Pi label %s is visible: %s", (model, visible) => {
  const f = ledgerFixture();
  f.write(project, record(1, model, [], r => r.reviewer.id = "pi"));
  const { usage, outcomes } = f.json("--all");
  const expected = visible ? model : "<withheld>";
  expect(usage[0].model).toBe(expected);
  expect(outcomes[0].model).toBe(expected);
});

test("labels are screened, unknown implementers are grouped, and private values never reach either format", () => {
  const f = ledgerFixture();
  const unsafe = ["sk-" + "x".repeat(30), "/private/data", "bad\nmodel", "../name", "C:/private", "model/.env", unit,
    "fixture/../private", "fixture//model", "fixture/team/.env", "fixture/team/sk-" + "x".repeat(30), "fixture/" + unit,
    "fixture/@cf/../private", "fixture/@cf//model", "fixture/@cf/.env", "fixture/@cf/" + unit];
  f.write(project, record(1, "provider/version-2", [], r => r.reviewer.implementer = "private-worker"),
    ...unsafe.map(value => record(1, value, [], r => {
      r.reviewer.id = value;
      r.reviewer.modelFamily = value;
      r.packet.excluded = [{ path: "fixture/" + unit }, { path: "fixture/@cf/" + unit }];
    })));
  const report = f.json("--all");
  const text = f.run("--all").stdout;
  for (const raw of [...unsafe, "private-worker"]) {
    expect(text).not.toContain(raw);
    expect(JSON.stringify(report)).not.toContain(raw);
  }
  expect(report.usage).toEqual([
    { mode: "run", host: "codex", family: "openai", model: "provider/version-2", records: 1 },
    { mode: "run", host: "<withheld>", family: "<withheld>", model: "<withheld>", records: unsafe.length },
  ]);
  expect(report.outcomes[0].implementers).toEqual({ unknown: 1 });
  expect(report.overlap).toEqual({ count: 0, total: 1, rate: 0 });
  expect(text).toContain("<withheld>");
});

test("empty input is explicit, and an unreadable, missing or malformed selection contributes no rows", () => {
  const f = ledgerFixture();
  expect(f.json("--all")).toMatchObject({ partial: false, observed: { from: null, to: null },
    usage: [], outcomes: [], overlap: { count: 0, total: 0, rate: null } });
  expect(readdirSync(f.home)).toEqual([]);
  f.write(project, record(1, "good"));
  const dropped = record(1, "discard-me");
  f.write("syntax", dropped);
  writeFileSync(f.file("syntax"), "{", { flag: "a" });
  f.write("invalid", dropped, { ...dropped, record: { ...dropped.record, call: {} } });
  f.write("bad-time", dropped, { ...dropped, at: "2026-02-30T00:00:00Z" });
  mkdirSync(dirname(f.file("link")), { recursive: true });
  symlinkSync(f.file(project), f.file("link"));
  for (const args of [["--all"], ["--project", "invalid"], ["--project", "link"], ["--project", "missing"]]) {
    const result = f.run(...args, "--json");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain("discard-me");
    const all = args[0] === "--all";
    expect(JSON.parse(result.stdout)).toMatchObject({ partial: true, skippedProjects: all ? 4 : 1,
      usage: all ? [{ model: "good", records: 1 }] : [] });
  }
  const text = f.run("--all");
  expect(text.status).toBe(1);
  expect(text.stdout).toContain("partial: true  skipped projects: 4");
  expect(text.stdout).not.toContain("discard-me");
  expect(f.json("--project", project).partial).toBe(false);
});

test("a review root below a regular file is a path-free partial read", () => {
  const { home } = fixture();
  const file = join(home, "private-file");
  writeFileSync(file, "no directory");
  const { cli } = fixture({ AGENTHUB_HOME: file });
  const result = cli("reviewers", "--all", "--json");
  expect(result.status).toBe(1);
  expect(result.stdout + result.stderr).not.toContain(home);
  expect(JSON.parse(result.stdout)).toMatchObject({ partial: true, usage: [] });
});

test("rates retain both extremes and count one PR even when two introduced blockers are fixed", () => {
  const f = ledgerFixture();
  const findings: RecordFinding[] = [bug, { ...bug, id: "bugs:second" }, { ...bug, id: "bugs:old", origin: "pre_existing" },
    { ...bug, id: "bugs:unclear", origin: "indeterminate" }, { ...bug, id: "bugs:closed", disposition: "fixed" }];
  f.write(project, ...Array.from({ length: 201 }, (_, i) => record(i + 1, "model", i === 0 ? findings : i < 200 ? [bug] : [])),
    ...findings.slice(0, 2).map(f => ({ v: 1, type: "resolve", at, pr: 1, head, finding: f.id, as: "fixed" })));
  const [result] = f.json("--all").outcomes;
  expect(result.changesRequested).toEqual({ count: 200, total: 201, rate: 200 / 201 });
  expect(result.prsWithFix).toEqual({ count: 1, total: 201, rate: 1 / 201 });
  expect(result.blockers).toEqual({ fixed: 2, open: 199, false_positive: 0, deferred: 0, accepted: 0 });
  const text = f.run("--all").stdout;
  expect(text).toContain(`changes requested 200/201 (${200 / 201})`);
  expect(text).toContain(`PRs with a fix 1/201 (${1 / 201})`);
});
