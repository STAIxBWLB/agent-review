import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recordId, secretShaped, type LedgerEvent, type ReviewRecordV1 } from "../src/ledger.ts";
import { frame } from "../src/frame.ts";
import { recurrences } from "../src/recurrence.ts";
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

test("#283 a delegated no-PR resolution stays local while historical head-only resolutions replay", () => {
  const event = record(1, ["bugs:shared"]);
  const resolution = { v: 1, type: "resolve", at, head: head(1), finding: "bugs:shared", as: "fixed" } as const;
  const local = { ...resolution, by: "agent", actor: "pilot", delegation: {
    project: "a", instruction: "local", revision: "a".repeat(64), digest: "b".repeat(64), record: "c".repeat(64),
  } } as const;
  const replay = (last: LedgerEvent) => recurrences([{ project: "a", events: [event, last] }], 1);
  expect(replay(local)).toHaveLength(1);
  expect(replay(resolution)).toEqual([]);
});

test("#283 recurrence scopes a delegated resolution to the latest record even on the same head", () => {
  const first = record(1, ["bugs:shared"]) as Extract<LedgerEvent, { type: "record" }>;
  first.record.findings[0]!.category = "encoding";
  first.id = recordId(first.record);
  const resolution = { v: 1, type: "resolve", at, head: head(1), pr: 1, finding: "bugs:shared", as: "false_positive" } as const;
  const delegated = { ...resolution, by: "agent", actor: "pilot", delegation: {
    project: "a", instruction: "review-1", revision: "a".repeat(64), digest: "b".repeat(64), record: first.id,
  } } as const;
  const replay = (...later: LedgerEvent[]) => recurrences([{ project: "a", events: [first, ...later] }], 1);
  expect(replay(delegated, record(2, []))).toEqual([]);
  const replacement = record(1, []);
  const carried = replay(delegated, replacement);
  expect(carried).toEqual(replay());
  expect(carried.map(item => item.id)).toEqual(["bugs:shared", "category:encoding"]);
  expect(replay(resolution, replacement)).toEqual([]);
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

test("recurrence compares UTC instants across whole and fractional seconds for latest text and --since (#277)", () => {
  const { write, run } = setup();
  const described = (pr: number, time: string) => {
    const event = record(pr, ["bugs:shared"]) as Extract<LedgerEvent, { type: "record" }>;
    event.at = time;
    event.record.findings[0]!.text = `seen at ${time}`;
    return event;
  };
  const latest = "2026-01-01T00:00:00.5001Z";
  const events = [described(1, at), described(2, latest), described(3, "2026-01-01T00:00:00.5Z")];
  write("github.com/o/a", ...events, described(4, "2025-12-31T23:59:59.999Z"));
  const { recurring } = JSON.parse(run("--json", "--since", "2026-01-01").stdout.toString());
  expect(recurring[0].text).toBe(`> seen at ${latest}`);
  expect(recurring[0].prs.map((row: { pr: number }) => row.pr)).toEqual([1, 2, 3]);
  // The CLI accepts dates. Exercise the replay cutoff at fractional precision too.
  const window = recurrences([{ project: "a", events }], 1, "2026-01-01T00:00:00.500Z");
  expect(window[0]!.prs.map(row => row.pr)).toEqual([2, 3]);
});

test("recurrence accepts a full-length finding id and a path-based coverage resolution (#277)", () => {
  const { write, run } = setup();
  const id = "bugs:" + "a".repeat(91);
  write("github.com/o/a", record(1, [id]), { v: 1, type: "resolve", at, head: head(1), pr: 1,
    finding: "coverage:src/file with spaces.ts", as: "accepted", rationale: "reviewed separately" });
  const result = run("--json", "--min", "1");
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ unread: [], recurring: [{ id }] });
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

test("each malformed record names its own ledger unread with the event, a cause and a next step, never a TypeError (#269)", () => {
  const { repo, write, run } = setup();
  write("github.com/o/a", record(1, ["bugs:shared"]), record(2, ["bugs:shared"]), record(3, ["bugs:shared"]));
  const valid = record(4, ["bugs:shared"]) as Extract<LedgerEvent, { type: "record" }>;
  const withRecord = (change: (value: Record<string, unknown>) => unknown) =>
    ({ ...valid, record: change(structuredClone(valid.record) as unknown as Record<string, unknown>) });
  const withFinding = (change: Record<string, string>) =>
    withRecord(value => ({ ...value, findings: [{ ...valid.record.findings[0], ...change }] }));
  const cases: Record<string, unknown> = {
    "empty-id": withFinding({ id: "" }),
    "long-id": withFinding({ id: "a".repeat(97) }),
    "control-id": withFinding({ id: "bugs:bad\nline" }),
    "invalid-id": withFinding({ id: "bugs:bad/id" }),
    "long-category": withFinding({ category: "a".repeat(97) }),
    "control-category": withFinding({ category: "missing-test\t" }),
    "unknown-category": withFinding({ category: "constructor" }),
    "bad-resolve-id": { v: 1, type: "resolve", at, head: head(4), pr: 4, finding: "bugs:bad\nline", as: "fixed" },
    "bad-coverage-id": { v: 1, type: "resolve", at, head: head(4), pr: 4, finding: "coverage:src/bad\tpath", as: "accepted" },
    "missing-packet": withRecord(({ packet: _packet, ...rest }) => rest),
    "number-head": withRecord(value => ({ ...value, packet: { id: packetId, subject: { head: 7, pr: 4 } } })),
    "missing-text": withRecord(value => ({ ...value, findings: (value.findings as Record<string, unknown>[]).map(({ text: _text, ...rest }) => rest) })),
    "zero-pr": withRecord(value => ({ ...value, packet: { id: packetId, subject: { head: head(4), pr: 0 } } })),
    "fraction-pr": withRecord(value => ({ ...value, packet: { id: packetId, subject: { head: head(4), pr: 1.5 } } })),
    "bad-at": { ...valid, at: "not a time" },
    "invalid-day": { ...valid, at: "2026-02-29T01:02:03Z" },
    "invalid-hour": { ...valid, at: "2026-01-01T24:00:00Z" },
    "rfc-at": { ...valid, at: "Wed, 01 Jan 2020 00:00:00 GMT" },
    "offset-at": { ...valid, at: "2026-01-01T00:10:00+01:00" },
    "no-type": (({ type: _type, ...rest }) => rest)({ v: 1, type: "resolve", at, head: head(4), pr: 4, finding: "bugs:shared", as: "fixed" }),
  };
  for (const [name, event] of Object.entries(cases)) {
    const path = join(repo.home, "review", "github.com/bad", name, "ledger.jsonl");
    mkdirSync(dirname(path), { recursive: true });
    // A valid first event, so the event number the warning names is the second.
    writeFileSync(path, JSON.stringify(record(5, ["bugs:other"])) + "\n" + JSON.stringify(event) + "\n");
  }
  const names = Object.keys(cases).map(name => `github.com/bad/${name}`).sort();
  for (const args of [["--json"], [], ["--propose"]]) {
    const result = run(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const stderr = result.stderr.toString();
    expect(stderr).not.toContain("TypeError");
    expect(stderr).toContain(`${names.length} ledger(s) could not be read`);
    for (const name of names) {
      expect(stderr).toContain(`${name}: event 2 lacks the fields recurrence reads`);
      expect(stderr).toContain(`Next: inspect event 2 of the ledger read-only and report it; recurrence leaves this ledger out while it holds that event (ledger ${join(repo.home, "review", name, "ledger.jsonl")}).`);
    }
  }
  const { recurring, unread } = JSON.parse(run("--json").stdout.toString());
  expect(recurring.map((item: { id: string }) => item.id)).toEqual(["bugs:shared"]);
  expect([...unread].sort()).toEqual(names);
});

test("a secret-shaped finding text is withheld before framing in --json and --propose (#269)", () => {
  const { write, run } = setup();
  // Framing quotes a line start, which can split a value only the raw decoded-string screen recognises.
  const secretText = `token:\n${"q".repeat(32)}`;
  expect(secretShaped(secretText)).toBe(true);
  expect(secretShaped(frame(secretText))).toBe(false);
  const texted = (pr: number): LedgerEvent => {
    const event = record(pr, ["bugs:shared"]) as Extract<LedgerEvent, { type: "record" }>;
    return { ...event, record: { ...event.record, findings: event.record.findings.map(finding => ({ ...finding, text: secretText })) } };
  };
  write("github.com/o/a", texted(1), texted(2), texted(3));
  for (const args of [["--json"], ["--propose"], []]) {
    const result = run(...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).not.toContain("q".repeat(32));
  }
  expect(JSON.parse(run("--json").stdout.toString()).recurring[0].text).toBe("<withheld>");
  expect(run("--propose").stdout.toString()).toContain("Last text: <withheld>");
});

test("only the 300-character cut creates a secret match in --json and --propose (#277)", () => {
  const { write, run } = setup();
  // The final letter keeps the sample inside a word until the cut removes it.
  const text = "a".repeat(300 - frame(" " + secretHead).length) + " " + secretHead + "x";
  const framed = frame(text);
  expect(secretShaped(text)).toBe(false);
  expect(secretShaped(framed)).toBe(false);
  expect(framed.replace(/\s+/g, " ")).toBe(framed);
  expect(secretShaped(framed.slice(0, 300))).toBe(true);
  const event = record(1, ["bugs:shared"]) as Extract<LedgerEvent, { type: "record" }>;
  event.record.findings[0]!.text = text;
  write("github.com/o/a", event);
  const json = run("--json", "--min", "1"), proposal = run("--propose", "--min", "1");
  expect(JSON.parse(json.stdout.toString()).recurring[0].text).toBe("<withheld>");
  expect(proposal.stdout.toString()).toContain("Last text: <withheld>");
  expect(json.stdout.toString() + proposal.stdout.toString()).not.toContain(secretHead);
});

test("a counted finding with a secret-shaped term is withheld while a clean item stays (#269)", () => {
  const { write, run } = setup();
  const termed = (pr: number): LedgerEvent => {
    const event = record(pr, ["bugs:clean-id", "bugs:control"]) as Extract<LedgerEvent, { type: "record" }>;
    return { ...event, record: { ...event.record, findings: event.record.findings.map(finding =>
      finding.id === "bugs:clean-id" ? { ...finding, term: secretHead } as unknown as typeof finding : finding) } };
  };
  write("github.com/o/a", termed(1), termed(2), termed(3));
  const json = run("--json");
  expect(JSON.parse(json.stdout.toString()).recurring.map((item: { id: string }) => item.id)).toEqual(["bugs:control"]);
  for (const args of [["--json"], [], ["--propose"]]) {
    const out = run(...args).stdout.toString();
    expect(out).not.toContain(secretHead);
    expect(out).not.toContain("bugs:clean-id");
    expect(out).toContain("bugs:control");
  }
});

test("an unknown disposition in an unread ledger's cause is screened and kept to one terminal line (#269)", () => {
  const { write, run } = setup();
  write("github.com/o/a", record(1, ["bugs:shared"]));
  const odd = (as: string): LedgerEvent => ({ v: 1, type: "resolve", at, head: head(1), pr: 1, finding: "bugs:shared", as } as unknown as LedgerEvent);
  write("github.com/o/secret", odd(`token=${"z".repeat(24)}`));
  write("github.com/o/escape", odd("bad\u001b[31mred\nnext"));
  const stderr = run("--json").stderr.toString();
  expect(stderr).not.toContain("z".repeat(24));
  expect(stderr).not.toContain("\u001b");
  const lines = stderr.trimEnd().split("\n");
  expect(lines).toHaveLength(3);
  expect(lines.find(line => line.includes("github.com/o/escape"))).toContain("bad [31mred next");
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

test("a nested project whose directory cannot be read stays unread beside its parent's ledger (#269)", () => {
  // chmod does not stop root from reading, so this case only runs as an ordinary user; export covers a nested known id
  // without chmod through its cursor test.
  if (process.getuid?.() === 0) return;
  const { repo, write, run } = setup();
  write("github.com/o/app", record(1, ["bugs:shared"]));
  write("github.com/o/app/lib", record(2, ["bugs:shared"]));
  const child = join(repo.home, "review", "github.com/o/app/lib");
  chmodSync(child, 0o000);
  try {
    const result = run("--json");
    expect(JSON.parse(result.stdout.toString()).unread).toEqual(["github.com/o/app/lib"]);
    expect(result.stderr.toString()).toContain("github.com/o/app/lib: The review directory could not be read.");
  } finally { chmodSync(child, 0o755); }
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

test("a screened ledger path is withheld on its own and the recovery step stays readable (#269)", () => {
  const { repo, write, run } = setup();
  const screened = "sk-" + "x".repeat(32);
  write(`github.com/${screened}`, record(1, ["bugs:shared"]), { ...record(2, ["bugs:shared"]), at: "nope" } as LedgerEvent);
  const garbled = join(repo.home, "review", `github.com/${screened}-b`, "ledger.jsonl");
  mkdirSync(dirname(garbled), { recursive: true });
  writeFileSync(garbled, "not json\n");
  const stderr = run("--json").stderr.toString();
  expect(stderr).not.toContain(screened);
  expect(stderr).toContain("Next: inspect event 2 of the ledger read-only and report it; recurrence leaves this ledger out while it holds that event (ledger <withheld>).");
  expect(stderr).toMatch(/Next: [^<\n]+ \(ledger <withheld>\)\.\n/);
});

test("#325: hardcoded-tunable recurs over distinct PRs, and a category from a newer arev leaves the ledger readable", () => {
  const { write, run } = setup();
  const added = (event: LedgerEvent, addedCategory: string) => {
    if (event.type === "record") for (const finding of event.record.findings) Object.assign(finding, { addedCategory });
    return event;
  };
  const events = [added(record(1, ["compliance:a", "compliance:b"]), "hardcoded-tunable"),
    added(record(2, ["compliance:c"], "fixed"), "hardcoded-tunable"), added(record(3, ["compliance:d"]), "hardcoded-tunable")];
  const recurring = () => {
    const result = run("--json");
    expect(result.stderr.toString()).toBe("");
    return JSON.parse(result.stdout.toString()).recurring.map((item: { id: string; prs: { pr: number }[] }) => [item.id, item.prs.map(row => row.pr)]);
  };
  // A later record that omits the category keeps it, and an unknown one counts as none.
  write("github.com/o/a", ...events, record(3, ["compliance:d"]), ...[4, 5, 6].map(pr => added(record(pr, [`compliance:n${pr}`]), "from-a-newer-arev")));
  expect(recurring()).toEqual([["category:hardcoded-tunable", [1, 2, 3]]]);
  // A later record that names another category replaces it, also when that category is unknown here.
  const renamed = record(3, ["compliance:d"]);
  if (renamed.type === "record") renamed.record.findings[0]!.category = "unbounded";
  for (const later of [renamed, added(record(3, ["compliance:d"]), "from-a-newer-arev")]) {
    write("github.com/o/a", ...events, later);
    expect(recurring()).toEqual([]);
  }
});
