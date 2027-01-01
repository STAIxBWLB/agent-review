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
    // AC2: the overall cause maps equal the sums of the per-host maps, and their
    // totals equal failed and afterRecordErrors (every such result has a cause here).
    type CauseRow = { failureCauses: Record<string, number>; afterRecord: Record<string, number> };
    const overall = report as unknown as { failureCauses: Record<string, number>; afterRecord: Record<string, number> };
    const sum = (pick: (h: CauseRow) => Record<string, number>) => {
      const out: Record<string, number> = {};
      for (const h of hosts as CauseRow[]) for (const [k, n] of Object.entries(pick(h))) out[k] = (out[k] ?? 0) + n;
      return out;
    };
    expect(overall.failureCauses).toEqual(sum(h => h.failureCauses));
    expect(overall.afterRecord).toEqual(sum(h => h.afterRecord));
    expect(Object.values(overall.failureCauses).reduce((a, b) => a + b, 0)).toBe((report.counts as Record<string, number>).failed!);
    expect(Object.values(overall.afterRecord).reduce((a, b) => a + b, 0)).toBe((report.counts as Record<string, number>).afterRecordErrors!);
    expect(overall.failureCauses).toEqual({ timeout: 1 });
    expect(overall.afterRecord).toEqual({ "cleanup-failure": 1 });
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
    // AC1: a missing DIR says it does not exist, names no path; a file keeps the present message.
    expect(() => attemptsCommand(dir, [join(dir, "missing")])).toThrowError("does not exist");
    expect(() => attemptsCommand(dir, [join(dir, "missing")])).not.toThrowError(dir);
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

test("AC3: percentages print 100% and 0% only for exact values, overall and per host", () => {
  // 199 of 200 completed (host codex) plus 1 of 300 (host kimi): no rounding to 100% or 0%.
  const dir = sampleDir();
  try {
    const attempt = (n: number) => n.toString(16).padStart(32, "0");
    for (let i = 0; i < 200; i++) {
      start(dir, attempt(i)); launch(dir, attempt(i));
      if (i < 199) result(dir, attempt(i), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 1 });
      else result(dir, attempt(i), { host: "codex", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    }
    for (let i = 0; i < 300; i++) {
      start(dir, attempt(1000 + i)); launch(dir, attempt(1000 + i));
      if (i === 0) result(dir, attempt(1000 + i), { host: "kimi", outcome: "recorded", recorded: true, launched: true, elapsedMs: 1 });
      else result(dir, attempt(1000 + i), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    }
    const { code, stdout } = capture(() => attemptsCommand(dir, [dir]));
    expect(code).toBe(0);
    expect(stdout).not.toContain("completion: 100%");
    expect(stdout).not.toContain("completion: 0%");
    expect(stdout).toContain("completion: 40.0%");
    expect(stdout).toContain("host codex: started 200, completed 199, failed 1, unknown 0, completion 99.5%");
    expect(stdout).toContain("host kimi: started 300, completed 1, failed 299, unknown 0, completion 0.3%");
    // Exact values still print 100% and 0%: the JSON rate is the raw number.
    const { report } = jsonReport(dir);
    expect(report.completionRate).toBe(200 / 500);
    const hosts = report.hosts as { host: string; completionRate: number }[];
    expect(hosts.find(h => h.host === "codex")!.completionRate).toBe(199 / 200);
    expect(hosts.find(h => h.host === "kimi")!.completionRate).toBe(1 / 300);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // 2 of 2 and 0 of 2 print 100% and 0%.
  const dir2 = sampleDir();
  try {
    start(dir2, id("a")); launch(dir2, id("a"));
    result(dir2, id("a"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 1 });
    start(dir2, id("b")); launch(dir2, id("b"));
    result(dir2, id("b"), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 1 });
    start(dir2, id("c")); launch(dir2, id("c"));
    result(dir2, id("c"), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    start(dir2, id("d")); launch(dir2, id("d"));
    result(dir2, id("d"), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    const { code, stdout } = capture(() => attemptsCommand(dir2, [dir2]));
    expect(code).toBe(0);
    expect(stdout).toContain("host codex: started 2, completed 2, failed 0, unknown 0, completion 100%");
    expect(stdout).toContain("host kimi: started 2, completed 0, failed 2, unknown 0, completion 0%");
  } finally { rmSync(dir2, { recursive: true, force: true }); }
  // Near values that a bare toFixed(1) would round into 100.0% and 0.0% stay held:
  // 1999 of 2000 prints 99.9%, 1 of 3000 prints 0.1%, overall and per host.
  // Each extreme sample runs alone, so the overall line carries the bound too.
  const attempt = (n: number) => n.toString(16).padStart(32, "0");
  const dir3 = sampleDir();
  try {
    for (let i = 0; i < 2000; i++) {
      start(dir3, attempt(i)); launch(dir3, attempt(i));
      if (i < 1999) result(dir3, attempt(i), { host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 1 });
      else result(dir3, attempt(i), { host: "codex", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    }
    const { code, stdout } = capture(() => attemptsCommand(dir3, [dir3]));
    expect(code).toBe(0);
    expect(stdout).not.toContain("100.0%");
    expect(stdout).toContain("completion: 99.9%");
    expect(stdout).toContain("host codex: started 2000, completed 1999, failed 1, unknown 0, completion 99.9%");
  } finally { rmSync(dir3, { recursive: true, force: true }); }
  const dir4 = sampleDir();
  try {
    for (let i = 0; i < 3000; i++) {
      start(dir4, attempt(10000 + i)); launch(dir4, attempt(10000 + i));
      if (i === 0) result(dir4, attempt(10000 + i), { host: "kimi", outcome: "recorded", recorded: true, launched: true, elapsedMs: 1 });
      else result(dir4, attempt(10000 + i), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    }
    const { code, stdout } = capture(() => attemptsCommand(dir4, [dir4]));
    expect(code).toBe(0);
    expect(stdout).not.toContain("completion 0.0%");
    expect(stdout).toContain("completion: 0.1%");
    expect(stdout).toContain("host kimi: started 3000, completed 1, failed 2999, unknown 0, completion 0.1%");
  } finally { rmSync(dir4, { recursive: true, force: true }); }
});

test("AC4: legacy spawn-failure result without launched is counted by countAttempts, not started", () => {
  const dir = sampleDir();
  try {
    // Legacy (pre-#249) results with no launch and no `launched` flag: a spawn failure
    // (launchFailed either way) and a recorded review (started only via the fallback).
    start(dir, id("a"));
    result(dir, id("a"), { host: "unknown", outcome: "spawn-failure", recorded: false, elapsedMs: 3 });
    start(dir, id("b"));
    result(dir, id("b"), { host: "kimi", outcome: "recorded", recorded: true, elapsedMs: 42 });
    const { report } = jsonReport(dir);
    expect(report.counts).toMatchObject({ attempts: 2, started: 1, completed: 1, launchFailed: 1, failed: 0 });
    // The same input through countAttempts gives the same counts. Removing the
    // no-`launched` fallback makes the recorded one incomplete, not started.
    const legacy: DiagnosticObservation[] = [
      { v: 1, attempt: id("a"), stage: "start", at },
      { v: 1, attempt: id("a"), stage: "result", host: "unknown", outcome: "spawn-failure", recorded: false, elapsedMs: 3 },
      { v: 1, attempt: id("b"), stage: "start", at },
      { v: 1, attempt: id("b"), stage: "result", host: "kimi", outcome: "recorded", recorded: true, elapsedMs: 42 },
    ];
    expect(countAttempts(legacy)).toEqual(report.counts as never);
    expect(countAttempts(legacy).started).toBe(1);
    expect(countAttempts(legacy).incomplete).toBe(0);
    // The per-host counts sum to the overall ones for this legacy input too.
    const hosts = report.hosts as { host: string; counts: Record<string, number> }[];
    for (const key of ["attempts", "started", "completed", "failed", "unknown", "preflight", "launchFailed", "incomplete", "afterRecordErrors"]) {
      expect(hosts.reduce((sum, h) => sum + (h.counts[key] ?? 0), 0)).toBe((report.counts as Record<string, number>)[key]!);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC2: two hosts with the same failure and post-record cause sum into the overall maps and lines", () => {
  const dir = sampleDir();
  try {
    // Both hosts fail with timeout and record with the same cleanup-failure.
    start(dir, id("a")); launch(dir, id("a"));
    result(dir, id("a"), { host: "codex", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    start(dir, id("b")); launch(dir, id("b"));
    result(dir, id("b"), { host: "codex", outcome: "recorded", recorded: true, afterRecord: "cleanup-failure", launched: true, elapsedMs: 1 });
    start(dir, id("c")); launch(dir, id("c"));
    result(dir, id("c"), { host: "kimi", outcome: "timeout", recorded: false, launched: true, elapsedMs: 1 });
    start(dir, id("d")); launch(dir, id("d"));
    result(dir, id("d"), { host: "kimi", outcome: "recorded", recorded: true, afterRecord: "cleanup-failure", launched: true, elapsedMs: 1 });
    const { report } = jsonReport(dir);
    const overall = report as unknown as { failureCauses: Record<string, number>; afterRecord: Record<string, number> };
    expect(overall.failureCauses).toEqual({ timeout: 2 });
    expect(overall.afterRecord).toEqual({ "cleanup-failure": 2 });
    const { code, stdout } = capture(() => attemptsCommand(dir, [dir]));
    expect(code).toBe(0);
    const lines = stdout.split("\n");
    const causes = lines.indexOf("failure causes: timeout=2");
    const post = lines.indexOf("post-record: cleanup-failure=2");
    expect(causes).toBeGreaterThan(-1);
    expect(post).toBeGreaterThan(causes);
    const firstHost = lines.findIndex(line => line.startsWith("host "));
    expect(firstHost).toBeGreaterThan(post);
    expect(firstHost).toBeGreaterThan(causes);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("AC1: the CLI refuses a missing DIR with exit 1, empty stdout and a path-free stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "arev-attempts-cli-"));
  try {
    const missing = join(dir, "missing");
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../bin/arev.js"), "attempts", missing],
      { cwd: dir, env: { ...process.env, AGENTHUB_HOME: join(dir, "agenthub") } },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    const stderr = result.stderr.toString();
    expect(stderr).toContain("does not exist");
    expect(stderr).toContain("pass an existing diagnostic directory");
    expect(stderr).not.toContain(missing);
    expect(stderr).not.toContain(dir);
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
