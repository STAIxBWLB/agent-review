import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recordId, type LedgerEvent, type ReviewRecordV1 } from "../src/ledger.ts";
import { fixture } from "./packet-fixture.ts";

const at = "2026-01-01T00:00:00Z";
const packetId = "d".repeat(64);
const head = (n: number) => String(n).repeat(40).slice(0, 40);

function record(pr: number, ids: string[], disposition: "open" | "accepted" | "fixed" = "open"): LedgerEvent {
  const value: ReviewRecordV1 = {
    v: 1, packet: { id: packetId, subject: { head: head(pr % 10), pr } },
    reviewer: { id: "r", modelFamily: "f", started: "self", sameFamilyFallback: false },
    findings: ids.map(id => ({ id, term: "bugs" as const, severity: "blocking" as const, disposition, origin: "introduced" as const, text: `It's ${id}` })),
    coverage: { reviewed: [], skipped: [] }, verdict: "changes_requested", call: { ok: true },
  };
  return { v: 1, type: "record", at, id: recordId(value), record: value };
}

function setup() {
  const repo = fixture(), outside = fixture();
  const write = (project: string, ...events: LedgerEvent[]) => {
    const path = join(repo.home, "review", project, "ledger.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, events.map(event => JSON.stringify(event) + "\n").join(""));
  };
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/arev.js"), "recurrence", ...args],
    { cwd: outside.home, env: { ...process.env, AGENTHUB_HOME: repo.home } });
  return { repo, write, run };
}

test("lists a semantic id seen in three PRs and omits positional and below-threshold ids", () => {
  const { write, run } = setup();
  write("github.com/o/a", record(1, ["bugs:shared", "N1", "bugs:rare"]), record(2, ["bugs:shared", "N1"]), record(3, ["bugs:shared", "N1"]),
    record(4, ["bugs:fixed-on-record"], "fixed"));
  const result = run("--json");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const { recurring } = JSON.parse(result.stdout.toString());
  expect(recurring.map((item: { id: string }) => item.id)).toEqual(["bugs:shared"]);
  expect(recurring[0].prs.map((row: { pr: number }) => row.pr)).toEqual([1, 2, 3]);
});

test("issue #231: the last text is the description, not a record that only repeats the id", () => {
  const { write, run } = setup();
  const repeated = record(3, ["bugs:shared"]);
  if (repeated.type === "record") repeated.record.findings[0]!.text = "bugs finding bugs:shared";
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]), repeated);
  expect(JSON.parse(run("--json").stdout.toString()).recurring[0].text).toContain("It's bugs:shared");
  // --since limits the counted records, not where the description is read from.
  repeated.at = "2026-06-01T00:00:00Z";
  write("github.com/o/b", record(3, ["bugs:shared"]), repeated);
  const windowed = JSON.parse(run("--json", "--min", "1", "--since", "2026-05-01").stdout.toString()).recurring;
  expect(windowed).toHaveLength(1);
  expect(windowed[0].prs).toHaveLength(1);
  expect(windowed[0].text).toContain("It's bugs:shared");
});

test("a false_positive resolution removes that PR from the count", () => {
  const { write, run } = setup();
  const fp: LedgerEvent = { v: 1, type: "resolve", at, head: head(3), pr: 3, finding: "bugs:shared", as: "false_positive", rationale: "no" };
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]), fp);
  expect(JSON.parse(run("--json").stdout.toString()).recurring).toEqual([]);
  expect(JSON.parse(run("--json", "--min", "2").stdout.toString()).recurring).toHaveLength(1);
});

test("accepted resolutions are shown and fixed resolutions leave the count", () => {
  const { write, run } = setup();
  const res = (n: number, as: "accepted" | "fixed", finding = "bugs:shared"): LedgerEvent =>
    ({ v: 1, type: "resolve", at, head: head(n), pr: n, finding, as, rationale: "ok" });
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]), res(1, "accepted"));
  const { recurring } = JSON.parse(run("--json").stdout.toString());
  expect(recurring[0].prs.find((row: { pr: number }) => row.pr === 1).dispositions).toEqual(["accepted"]);
  write("github.com/o/b", record(1, ["bugs:other"]), record(2, ["bugs:other"]), record(3, ["bugs:other"]), res(3, "fixed", "bugs:other"));
  expect(JSON.parse(run("--json", "--min", "3").stdout.toString()).recurring.map((i: { id: string }) => i.id)).toEqual(["bugs:shared"]);
});

test("the last event wins: a false_positive later accepted counts again", () => {
  const { write, run } = setup();
  const res = (as: "false_positive" | "accepted"): LedgerEvent =>
    ({ v: 1, type: "resolve", at, head: head(3), pr: 3, finding: "bugs:shared", as, rationale: "r" });
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]), res("false_positive"));
  expect(JSON.parse(run("--json").stdout.toString()).recurring).toEqual([]);
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]), res("false_positive"), res("accepted"));
  expect(JSON.parse(run("--json").stdout.toString()).recurring).toHaveLength(1);
});

test("--propose counts across project ledgers, prints one amem command per id and writes nothing", () => {
  const { repo, write, run } = setup();
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]));
  write("github.com/o/b", record(9, ["bugs:shared"]));
  const before = readdirSync(repo.home, { recursive: true }).sort();
  const ledgers = ["github.com/o/a", "github.com/o/b"].map(project => join(repo.home, "review", project, "ledger.jsonl"));
  const bytes = ledgers.map(path => readFileSync(path));
  const result = run("--propose");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const lines = result.stdout.toString().trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("amem note add --kind finding --title 'Recurring review finding bugs:shared'");
  expect(lines[0]).toContain("github.com/o/a#1");
  expect(lines[0]).toContain("github.com/o/b#9");
  expect(lines[0]).toContain("'\\''");
  expect(readdirSync(repo.home, { recursive: true }).sort()).toEqual(before);
  // AC4 (#269): the bytes of every existing ledger are unchanged, not only the directory listing.
  expect(ledgers.map(path => readFileSync(path))).toEqual(bytes);
});

test("--propose keeps the note body within 3,000 characters and still states the PR count (#183)", () => {
  const { write, run } = setup();
  write("github.com/o/a", ...Array.from({ length: 250 }, (_, index) => record(index + 1, ["bugs:shared"])));
  const result = run("--propose");
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const title = "amem note add --kind finding --title 'Recurring review finding bugs:shared' ";
  const line = result.stdout.toString().trim();
  expect(line).toStartWith(title);
  const body = line.slice(title.length + 1, -1).replaceAll("'\\''", "'");
  expect(body.length).toBeLessThanOrEqual(3000);
  expect(body.length).toBeGreaterThan(2900);
  expect(body).toStartWith("bugs:shared recurred in 250 PRs (github.com/o/a#1, github.com/o/a#2, ");
  const more = /, and (\d+) more\)\. Last text: > It's bugs:shared$/.exec(body);
  expect(more).not.toBeNull();
  expect(body.split("github.com/o/a#").length - 1 + Number(more![1])).toBe(250);
});

test("a later record that reclassifies an id moves its PR to the latest pass", () => {
  const { write, run } = setup();
  const security = (pr: number): LedgerEvent => {
    const event = record(pr, ["bugs:shared"]);
    if (event.type === "record") event.record.findings[0]!.term = "security";
    return { ...event, id: event.type === "record" ? recordId(event.record) : "" } as LedgerEvent;
  };
  write("github.com/o/a", record(1, ["bugs:shared"]), security(1), security(2), security(3));
  const { recurring } = JSON.parse(run("--json").stdout.toString());
  expect(recurring.map((item: { pass: string; prs: unknown[] }) => [item.pass, item.prs.length])).toEqual([["security", 3]]);
});

test("refuses bad flags", () => {
  const { run } = setup();
  expect(run("--json", "--propose").exitCode).not.toBe(0);
  expect(run("--min", "0").exitCode).not.toBe(0);
  expect(run("--since", "yesterday").exitCode).not.toBe(0);
  expect(run("--since", "2026-02-30").exitCode).not.toBe(0);
  expect(run("--since", "2026-13-01").exitCode).toBe(2);
});

test("issue #232: a category recurs over distinct PRs whose findings have different ids", () => {
  const { write, run } = setup();
  const recurring = (...args: string[]) => JSON.parse(run("--json", ...args).stdout.toString()).recurring;
  const categorized = (event: LedgerEvent, category: "missing-test" | "changelog" = "missing-test") => {
    if (event.type === "record") for (const finding of event.record.findings) finding.category = category;
    return event;
  };
  // AC2, AC3: PR 1 counts once for two findings, and PR 2's fixed finding counts.
  const events = [categorized(record(1, ["bugs:a", "bugs:b"])), categorized(record(2, ["bugs:c"], "fixed")), categorized(record(3, ["bugs:d"])),
    categorized(record(1, ["bugs:e"]), "changelog")];
  write("github.com/o/a", ...events);
  expect(recurring()).toEqual([{ id: "category:missing-test", pass: "category", text: expect.stringContaining("It's bugs:d"), prs: [
    { project: "github.com/o/a", pr: 1, heads: [head(1)], dispositions: ["open"] },
    { project: "github.com/o/a", pr: 2, heads: [head(2)], dispositions: ["fixed"] },
    { project: "github.com/o/a", pr: 3, heads: [head(3)], dispositions: ["open"] },
  ] }]);
  expect(run().stdout.toString()).toContain("category:missing-test  3 PRs");
  expect(run("--propose").stdout.toString()).toContain("Recurring review finding category:missing-test");
  // A later record that omits the category keeps it.
  write("github.com/o/a", ...events, record(3, ["bugs:d"]));
  expect(recurring()).toHaveLength(1);
  // A false_positive finding does not count.
  write("github.com/o/a", ...events, { v: 1, type: "resolve", at, head: head(3), pr: 3, finding: "bugs:d", as: "false_positive", evidence: ["a:1"], person: false } as LedgerEvent);
  expect(recurring()).toEqual([]);
});

const secretHead = "AKIAIOSFODNN7EXAMPLQ";

test("a record without the expected shape names its ledger unread with a cause and next step, never a TypeError (#269)", () => {
  const { repo, write, run } = setup();
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]));
  const broken = join(repo.home, "review", "github.com/o/broken", "ledger.jsonl");
  mkdirSync(dirname(broken), { recursive: true });
  // Syntactically valid lines the ledger reader accepts, but without record.packet or with a non-string head.
  writeFileSync(broken, [
    { v: 1, type: "record", at, id: "e".repeat(64), record: { v: 1, findings: [] } },
    { v: 1, type: "record", at, id: "f".repeat(64), record: { v: 1, packet: { subject: { head: 7, pr: 1 } }, findings: [] } },
  ].map(event => JSON.stringify(event) + "\n").join(""));
  for (const args of [["--json"], [], ["--propose"]]) {
    const result = run(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const stderr = result.stderr.toString();
    expect(stderr).not.toContain("TypeError");
    expect(stderr).toContain("github.com/o/broken: an event lacks the fields recurrence reads. Next: inspect that ledger");
  }
  const { recurring, unread } = JSON.parse(run("--json").stdout.toString());
  expect(recurring.map((item: { id: string }) => item.id)).toEqual(["bugs:shared"]);
  expect(unread).toEqual(["github.com/o/broken"]);
});

test("a secret-shaped head or disposition in a malformed ledger is withheld from every output (#269)", () => {
  const { write, run } = setup();
  // A head and a record finding disposition the ledger reader does not validate, both secret-shaped.
  const tainted = (pr: number, disposition = "open"): LedgerEvent => {
    const event = record(pr, ["bugs:shared"]) as Extract<LedgerEvent, { type: "record" }>;
    return { ...event, record: { ...event.record, packet: { ...event.record.packet, subject: { head: secretHead, pr } },
      findings: event.record.findings.map(finding => ({ ...finding, disposition, category: "missing-test" })) } } as LedgerEvent;
  };
  write("github.com/o/a", tainted(1), tainted(2, `token=${"z".repeat(24)}`), record(3, ["bugs:shared"]));
  for (const args of [["--json"], [], ["--propose"], ["--json", "--min", "1"]]) {
    const result = run(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const out = result.stdout.toString() + result.stderr.toString();
    expect(out).not.toContain(secretHead);
    expect(out).not.toContain("z".repeat(24));
  }
  const { recurring } = JSON.parse(run("--json", "--min", "1").stdout.toString());
  type Row = { project: string; pr: number; heads: string[]; dispositions: string[] };
  const byId = (id: string) => (recurring.find((item: { id: string }) => item.id === id).prs as Row[]);
  expect(byId("bugs:shared").find(row => row.pr === 1)!.heads).toEqual([]);
  expect(byId("bugs:shared").find(row => row.pr === 3)!.heads).toEqual([head(3)]);
  expect(byId("category:missing-test").find(row => row.pr === 2)).toEqual({ project: "github.com/o/a", pr: 2, heads: [], dispositions: [] });
});

test("an unreadable or undiscoverable ledger is named with its cause and a next step (#269)", () => {
  const { repo, write, run } = setup();
  write("github.com/o/a", record(1, ["bugs:shared"]));
  const garbled = join(repo.home, "review", "github.com/o/garbled", "ledger.jsonl");
  mkdirSync(dirname(garbled), { recursive: true });
  writeFileSync(garbled, "not json\n");
  symlinkSync(repo.dir, join(repo.home, "review", "linked"));
  // A stray symlink inside a project whose ledger is read is not an unread ledger.
  symlinkSync(repo.dir, join(repo.home, "review", "github.com/o/a", "stray"));
  const result = run("--json");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString()).unread).toEqual(["linked", "github.com/o/garbled"]);
  const stderr = result.stderr.toString();
  expect(stderr).toContain("2 ledger(s) could not be read");
  expect(stderr).toMatch(/github\.com\/o\/garbled: .+\. Next: .+/);
  expect(stderr).toContain("linked: The review entry is a symlink.. Next: Remove it");
  expect(stderr).not.toContain("stray");
});
