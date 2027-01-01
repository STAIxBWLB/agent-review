import { expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptsCommand } from "../src/attempts.ts";
import { countAttempts, type DiagnosticObservation } from "../src/run.ts";

const at = "2026-12-15T00:00:00.000Z";
const id = (ch: string) => "0123456789abcdef"[Number.parseInt(ch, 36) % 16]!.repeat(32);

function sampleDir() {
  const dir = mkdtempSync(join(tmpdir(), "arev-attempts-"));
  chmodSync(dir, 0o700);
  return dir;
}

function write(dir: string, attempt: string, stage: string, value: Record<string, unknown>) {
  writeFileSync(join(dir, `${attempt}.${stage}.json`), JSON.stringify({ ...value, stage }) + "\n", { mode: 0o600 });
}

function start(dir: string, attempt: string) {
  write(dir, attempt, "start", { v: 1, attempt, at });
}

function launch(dir: string, attempt: string) {
  write(dir, attempt, "launch", { v: 1, attempt, at });
}

function result(dir: string, attempt: string, value: Record<string, unknown>) {
  write(dir, attempt, "result", { v: 1, attempt, ...value });
}

function capture(fn: () => number) {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...args: unknown[]) => { out.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { err.push(args.join(" ")); };
  try { return { code: fn(), stdout: out.join("\n"), stderr: err.join("\n") }; }
  finally { console.log = log; console.error = error; }
}

function jsonReport(dir: string) {
  const { code, stdout, stderr } = capture(() => attemptsCommand(dir, [dir, "--json"]));
  return { code, stderr, report: JSON.parse(stdout) as Record<string, unknown> };
}

test("AC1: the mixed sample counts seven attempts, four started, two completed, 50%", () => {
  const dir = sampleDir();
  try {
    // Two recorded reviews, one with a post-record cleanup error.
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 100 });
    start(dir, id("b")); launch(dir, id("b"));
    result(dir, id("b"), { host: "codex", outcome: "recorded", recorded: true, afterRecord: "cleanup-failure", launched: true, elapsedMs: 400 });
    // One timeout.
    start(dir, id("c")); launch(dir, id("c"));
    result(dir, id("c"), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 9999 });
    // One launch without a result.
    start(dir, id("d")); launch(dir, id("d"));
    // One preflight refusal.
    start(dir, id("e"));
    result(dir, id("e"), { host: "unknown", outcome: "preflight-refusal", recorded: false, launched: false, elapsedMs: 5 });
    // One failed spawn.
    start(dir, id("f"));
    result(dir, id("f"), { host: "unknown", outcome: "spawn-failure", recorded: false, launched: false, elapsedMs: 3 });
    // One start-only attempt.
    start(dir, id("g"));

    const { code, report } = jsonReport(dir);
    expect(code).toBe(0);
    expect(report.counts).toEqual({ attempts: 7, started: 4, completed: 2, failed: 1, unknown: 1, preflight: 1,
      launchFailed: 1, incomplete: 1, missingStart: 0, duplicates: 0, afterRecordErrors: 1 });
    expect(report.completionRate).toBe(0.5);
    expect(report.partial).toBe(0);
    // The same totals come from countAttempts over the parsed files.
    const files: DiagnosticObservation[] = [];
    for (const name of ["a", "b", "c", "d", "e", "f", "g"]) {
      for (const stage of ["start", "launch", "result"]) {
        const path = join(dir, `${id(name)}.${stage}.json`);
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
          files.push(JSON.parse(readFileSync(path, "utf8")) as DiagnosticObservation);
        }
      }
    }
    expect(countAttempts(files)).toEqual(report.counts as never);
    type HostRow = { host: string; counts: Record<string, number>; failureCauses: Record<string, number>; afterRecord: Record<string, number> };
    const hosts = report.hosts as HostRow[];
    expect(hosts.map(h => h.host)).toEqual(["codex", "kimi", "unknown"]);
    expect(hosts.find(h => h.host === "codex")!.counts).toMatchObject({ attempts: 2, started: 2, completed: 2 });
    expect(hosts.find(h => h.host === "kimi")!.counts).toMatchObject({ attempts: 1, started: 1, failed: 1 });
    expect(hosts.find(h => h.host === "unknown")!.counts).toMatchObject({ attempts: 4, started: 1, unknown: 1, preflight: 1, launchFailed: 1, incomplete: 1 });
    for (const key of ["attempts", "started", "completed", "failed", "unknown", "preflight", "launchFailed", "incomplete", "afterRecordErrors"]) {
      expect(hosts.reduce((sum, h) => sum + (h.counts[key] ?? 0), 0)).toBe((report.counts as Record<string, number>)[key] ?? 0);
    }
    const kimi = hosts.find(h => h.host === "kimi")!;
    expect(kimi.failureCauses).toEqual({ timeout: 1 });
    const codex = hosts.find(h => h.host === "codex")!;
    expect(codex.afterRecord).toEqual({ "cleanup-failure": 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC3: completed durations 100 and 400 give n=2, p50=100, p95=400; timeout excluded", () => {
  const dir = sampleDir();
  try {
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 100 });
    start(dir, id("b")); launch(dir, id("b"));
    result(dir, id("b"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 400 });
    start(dir, id("c")); launch(dir, id("c"));
    result(dir, id("c"), { host: "codex", outcome: "timeout", recorded: false, launched: true, elapsedMs: 9999 });
    const { report } = jsonReport(dir);
    expect(report.timing).toEqual({ n: 2, p50Ms: 100, p95Ms: 400 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC3: missing durations, zero launches and an empty directory fabricate nothing", () => {
  const dir = sampleDir();
  try {
    const empty = jsonReport(dir);
    expect(empty.code).toBe(0);
    expect(empty.report.counts).toMatchObject({ attempts: 0, started: 0 });
    expect(empty.report.completionRate).toBeNull();
    expect(empty.report.timing).toEqual({ n: 0, p50Ms: null, p95Ms: null });
    expect(empty.report.hosts).toEqual([]);

    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true });
    const { report } = jsonReport(dir);
    expect(report.completionRate).toBe(1);
    expect(report.timing).toEqual({ n: 0, p50Ms: null, p95Ms: null });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC2: launch without result stays unknown; launched:false cleanup stays outside started; legacy results match", () => {
  const dir = sampleDir();
  try {
    start(dir, id("a")); launch(dir, id("a"));
    start(dir, id("b"));
    result(dir, id("b"), { host: "codex", outcome: "cleanup-failure", recorded: false, launched: false, elapsedMs: 2 });
    start(dir, id("c"));
    result(dir, id("c"), { host: "kimi", outcome: "timeout", recorded: false, elapsedMs: 2 });
    const { report } = jsonReport(dir);
    expect(report.counts).toMatchObject({ attempts: 3, started: 2, failed: 1, unknown: 1, launchFailed: 1 });
    const hosts = report.hosts as { host: string; counts: Record<string, number> }[];
    expect(hosts.find(h => h.host === "unknown")!.counts).toMatchObject({ attempts: 1, started: 1, unknown: 1 });
    expect(hosts.find(h => h.host === "codex")!.counts).toMatchObject({ attempts: 1, started: 0, launchFailed: 1 });
    expect(hosts.find(h => h.host === "kimi")!.counts).toMatchObject({ attempts: 1, started: 1, failed: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC4: malformed, mismatched, oversized and symlinked observations are partial with nonzero exit", () => {
  const dir = sampleDir();
  const outside = mkdtempSync(join(tmpdir(), "arev-attempts-outside-"));
  try {
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 10 });
    write(dir, id("b"), "start", { v: 1, attempt: id("c"), at });
    writeFileSync(join(dir, `${id("d")}.result.json`), "{not json", { mode: 0o600 });
    writeFileSync(join(dir, `${id("e")}.start.json`), "x".repeat(70_000), { mode: 0o600 });
    writeFileSync(join(outside, "secret.txt"), "MARKER-SECRET", { mode: 0o600 });
    symlinkSync(join(outside, "secret.txt"), join(dir, `${id("f")}.start.json`));
    writeFileSync(join(dir, "unrelated.txt"), "ignore me", { mode: 0o600 });

    const { code, stdout, stderr } = capture(() => attemptsCommand(dir, [dir, "--json"]));
    expect(code).not.toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report.partial).toBe(4);
    expect(report.counts).toMatchObject({ attempts: 1, started: 1, completed: 1 });
    for (const leaked of [id("a"), id("b"), id("c"), id("d"), id("e"), id("f"), "MARKER-SECRET", dir, outside]) {
      expect(stdout).not.toContain(leaked);
      expect(stderr).not.toContain(leaked);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("AC4: invalid directories are refused, never created", () => {
  const dir = sampleDir();
  try {
    chmodSync(dir, 0o755);
    expect(() => attemptsCommand(dir, [dir])).toThrowError("not private");
    chmodSync(dir, 0o700);
    const file = join(dir, "a-file");
    writeFileSync(file, "", { mode: 0o600 });
    expect(() => attemptsCommand(dir, [file])).toThrowError("not a directory");
    expect(() => attemptsCommand(dir, [join(dir, "missing")])).toThrowError("not a directory");
    expect(() => attemptsCommand(dir, [])).toThrowError("Use arev attempts DIR");
    const link = join(dir, "link");
    symlinkSync(dir, link);
    expect(() => attemptsCommand(dir, [link])).toThrowError("not a directory");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("advisory 1: contradictory results are malformed; a missing launched flag stays valid", () => {
  const dir = sampleDir();
  try {
    // The writer never pairs outcome "recorded" with recorded false, nor afterRecord with recorded false.
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: false, launched: true, elapsedMs: 10 });
    start(dir, id("b")); launch(dir, id("b"));
    result(dir, id("b"), { host: "codex", outcome: "timeout", recorded: false, afterRecord: "cleanup-failure", launched: true, elapsedMs: 10 });
    start(dir, id("c"));
    result(dir, id("c"), { host: "codex", outcome: "preflight-refusal", recorded: true, launched: true, elapsedMs: 10 });
    // Legacy result without a launched flag: still valid (AC2).
    start(dir, id("d")); launch(dir, id("d"));
    result(dir, id("d"), { host: "kimi", outcome: "recorded", recorded: true, elapsedMs: 42 });
    const { code, stdout } = capture(() => attemptsCommand(dir, [dir, "--json"]));
    expect(code).not.toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report.partial).toBe(3);
    expect(report.counts).toMatchObject({ attempts: 4, started: 3, completed: 1, unknown: 2 });
    expect(report.timing).toEqual({ n: 1, p50Ms: 42, p95Ms: 42 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("advisory 2: an unlistable directory is refused, not an all-zero report", () => {
  const dir = sampleDir();
  try {
    chmodSync(dir, 0o300);
    expect(() => attemptsCommand(dir, [dir])).toThrowError("cannot be read");
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC4 review: an untrusted host string makes the observation partial and is never echoed", () => {
  const dir = sampleDir();
  try {
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 10 });
    start(dir, id("b")); launch(dir, id("b"));
    result(dir, id("b"), { host: "attacker-controlled-marker", outcome: "recorded", recorded: true, launched: true, elapsedMs: 20 });
    const { code, stdout, stderr } = capture(() => attemptsCommand(dir, [dir, "--json"]));
    expect(code).not.toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report.partial).toBe(1);
    // b's start and launch still count; only its untrusted result is dropped.
    expect(report.counts).toMatchObject({ attempts: 2, started: 2, completed: 1, unknown: 1 });
    expect(stdout).not.toContain("attacker-controlled-marker");
    expect(stderr).not.toContain("attacker-controlled-marker");
    // b falls back to "unknown" (host only ever comes from a result); the marker never becomes a host.
    expect((report.hosts as { host: string }[]).map(h => h.host)).toEqual(["codex", "unknown"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC4 review: an unreadable observation is partial, not an abort, and leaks no path", () => {
  const dir = sampleDir();
  try {
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 10 });
    write(dir, id("b"), "start", { v: 1, attempt: id("b"), at });
    chmodSync(join(dir, `${id("b")}.start.json`), 0o000);
    const { code, stdout, stderr } = capture(() => attemptsCommand(dir, [dir, "--json"]));
    expect(code).not.toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report.partial).toBe(1);
    expect(report.counts).toMatchObject({ attempts: 1, started: 1, completed: 1 });
    expect(stdout).not.toContain(dir);
    expect(stderr).not.toContain(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("text output names no attempt ids or paths", () => {
  const dir = sampleDir();
  try {
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 100 });
    const { code, stdout } = capture(() => attemptsCommand(dir, [dir]));
    expect(code).toBe(0);
    expect(stdout).toContain("attempts: 1");
    expect(stdout).toContain("completion: 100%");
    expect(stdout).toContain("p50=100");
    expect(stdout).not.toContain(id("a"));
    expect(stdout).not.toContain(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("advisory 1: a FIFO named like an observation is partial, not a hang", () => {
  const dir = sampleDir();
  try {
    expect(Bun.spawnSync(["mkfifo", join(dir, `${id("a")}.start.json`)]).exitCode).toBe(0);
    const { code, stdout } = capture(() => attemptsCommand(dir, [dir, "--json"]));
    expect(code).not.toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report.partial).toBe(1);
    expect(report.counts).toMatchObject({ attempts: 0, started: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("advisory 2: timing and cause sums never exceed what countAttempts counted", () => {
  const dir = sampleDir();
  try {
    // Recorded but never launched: counts as launchFailed, not completed.
    start(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: false, elapsedMs: 77 });
    // A genuine preflight refusal: outside the denominator, timing excluded.
    start(dir, id("b"));
    result(dir, id("b"), { host: "codex", outcome: "preflight-refusal", recorded: false, launched: false, elapsedMs: 99 });
    // One genuine completion and one genuine failure.
    start(dir, id("c")); launch(dir, id("c"));
    result(dir, id("c"), { host: "kimi", outcome: "recorded", recorded: true, launched: true, elapsedMs: 50 });
    start(dir, id("d")); launch(dir, id("d"));
    result(dir, id("d"), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 9999 });
    const { report } = jsonReport(dir);
    const counts = report.counts as Record<string, number>;
    expect(counts).toMatchObject({ attempts: 4, started: 2, completed: 1, failed: 1, launchFailed: 1, preflight: 1, afterRecordErrors: 0 });
    expect(report.timing).toEqual({ n: 1, p50Ms: 50, p95Ms: 50 });
    const hosts = report.hosts as { host: string; counts: Record<string, number>; failureCauses: Record<string, number>; afterRecord: Record<string, number>; timing: { n: number; p50Ms: number | null; p95Ms: number | null } }[];
    for (const host of hosts) {
      expect(host.timing.n).toBeLessThanOrEqual(host.counts.completed ?? 0);
      expect(Object.values(host.failureCauses).reduce((a, b) => a + b, 0)).toBe(host.counts.failed ?? 0);
      expect(Object.values(host.afterRecord).reduce((a, b) => a + b, 0)).toBe(host.counts.afterRecordErrors ?? 0);
    }
    expect(hosts.find(h => h.host === "codex")!.timing).toEqual({ n: 0, p50Ms: null, p95Ms: null });
    expect(hosts.find(h => h.host === "kimi")!.failureCauses).toEqual({ timeout: 1 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("advisory 3: text output shows per-host completion, timing and remaining counters", () => {
  const dir = sampleDir();
  try {
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 100 });
    start(dir, id("b")); launch(dir, id("b"));
    result(dir, id("b"), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 9999 });
    start(dir, id("c")); launch(dir, id("c"));
    const { code, stdout } = capture(() => attemptsCommand(dir, [dir]));
    expect(code).toBe(0);
    expect(stdout).toContain("host codex: started 1, completed 1, failed 0, unknown 0, completion 100%");
    expect(stdout).toContain("n=1 p50=100 p95=100 ms");
    expect(stdout).toContain("host kimi: started 1, completed 0, failed 1, unknown 0, completion 0%");
    expect(stdout).toContain("host unknown: started 1, completed 0, failed 0, unknown 1, completion 0%");
    expect(stdout).toContain("failure causes: timeout=1");
    expect(stdout).toContain("preflight: 0  launchFailed: 0  incomplete: 0  missingStart: 0  duplicates: 0  afterRecordErrors: 0");
    expect(stdout).not.toContain(id("a"));
    expect(stdout).not.toContain(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
