import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { usage } from "../src/commands-table.ts";

function run(...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "arev-cli-"));
  try {
    const result = Bun.spawnSync(
      [process.execPath, resolve(import.meta.dir, "../bin/arev.js"), ...args],
      { cwd: dir, env: { ...process.env, AGENTHUB_HOME: join(dir, "agenthub") } },
    );
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("bootstraps outside the checkout and renders the command table", () => {
  for (const args of [[], ["--help"], ["-h"]]) {
    expect(run(...args)).toEqual({ code: 0, stdout: `${usage()}\n`, stderr: "" });
  }
  expect(run("--version").stdout.trim()).toBe(version);
  expect(run("status").stdout).toContain("Packet and rules commands are available");
});

test("rejects unavailable commands and extra arguments", () => {
  for (const args of [["fixture-unknown-command"], ["status", "--post"]]) {
    const result = run(...args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(args[0] === "fixture-unknown-command" ? "unknown command" : "status takes no arguments");
    expect(result.stderr).toContain("arev --help");
  }
});

test("show outside any repository answers with its no-ledger line and exits 0", () => {
  // The other side of the containment check's fail-closed arm: an unreadable checkout is refused, but a plain directory
  // with no `.git` at or above it is not one, so there is simply no ledger yet and that is not an error.
  const result = run("show");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("no review ledger for");
  expect(result.stderr).toBe("");
});

test("a record, resolve or show argument error refuses as usage and names that command's help", () => {
  for (const [args, message] of [
    [["record"], "arev: record takes exactly one report file (got 0)"],
    [["resolve"], "arev: resolve takes exactly one finding id (got 0)"],
    [["show", "--bogus"], "arev: show takes --head <sha>, --pr <n|none> and --json"],
    [["show", "--head", "0".repeat(40), "--pr", "0"], "arev: Invalid PR number. Pass a positive integer to --pr, or none for a review with no PR."],
    [["resolve", "bugs:one", "--as", "fixed", "--pr", "seven"], "arev: Invalid PR number. Pass a positive integer to --pr, or none for a review with no PR."],
    // `--head` reaches a refusal only as a commit id, so a value that is not one is refused as usage here.
    [["show", "--head", "HEAD~1"], "arev: --head must be a commit SHA: 4 to 64 hexadecimal characters"],
  ] as const) {
    const result = run(...args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain(`→ arev ${args[0]} --help`);
  }
});

test("reviewers requires one scope and a real UTC date, and never echoes invalid input", () => {
  expect(run("reviewers", "--help").stdout.trim()).toBe("Usage: arev reviewers (--all | --project ID) [--since YYYY-MM-DD] [--json]");
  for (const args of [[], ["--all", "--project", "private"], ["--project", "--json"], ["--project", ""],
    ["--project=--all"], ["--project", "a", "--project", "b"], ["--all", "--since", "2026-02-29"],
    ["--all", "--since", ""], ["--all", "--since", "--json"], ["--all", "/private/file"]]) {
    const result = run("reviewers", ...args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("arev reviewers --help");
    expect(result.stderr).not.toContain("private");
  }
});

function diagnosticDir(files: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "arev-cli-attempts-"));
  chmodSync(dir, 0o700);
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), JSON.stringify(value) + "\n", { mode: 0o600 });
  }
  return dir;
}

function runIn(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, resolve(import.meta.dir, "../bin/arev.js"), ...args],
    { cwd, env: { ...process.env, AGENTHUB_HOME: join(cwd, "agenthub") } },
  );
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("attempts through the real CLI: a good directory exits 0, a malformed observation is partial in text mode", () => {
  const good = diagnosticDir({
    [`${"a".repeat(32)}.start.json`]: { v: 1, attempt: "a".repeat(32), stage: "start", at: "2026-12-15T00:00:00.000Z" },
    [`${"a".repeat(32)}.launch.json`]: { v: 1, attempt: "a".repeat(32), stage: "launch", at: "2026-12-15T00:00:01.000Z" },
    [`${"a".repeat(32)}.result.json`]: { v: 1, attempt: "a".repeat(32), stage: "result", host: "codex", outcome: "recorded", recorded: true, launched: true, elapsedMs: 100 },
  });
  try {
    const result = runIn(good, "attempts", good);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("attempts: 1");
    expect(result.stdout).toContain("completion: 100%");
    expect(result.stderr).toBe("");
  } finally { rmSync(good, { recursive: true, force: true }); }

  const bad = diagnosticDir({
    [`${"b".repeat(32)}.result.json`]: { v: 1, attempt: "b".repeat(32), stage: "result", host: "codex", outcome: "recorded", recorded: false, launched: true, elapsedMs: 5 },
  });
  try {
    const result = runIn(bad, "attempts", bad);
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain("partial: 1");
    expect(result.stdout).not.toContain("b".repeat(32));
    expect(result.stdout).not.toContain(bad);
    expect(result.stderr).not.toContain(bad);
  } finally { rmSync(bad, { recursive: true, force: true }); }
});

test("attempts through the real CLI: bad usage and a non-private directory refuse", () => {
  const dir = mkdtempSync(join(tmpdir(), "arev-cli-attempts-"));
  try {
    expect(runIn(dir, "attempts").code).toBe(2);
    expect(runIn(dir, "attempts").stderr).toContain("Use arev attempts DIR");
    // A flag or an empty string is never taken as the directory.
    expect(runIn(dir, "attempts", "--json").code).toBe(2);
    expect(runIn(dir, "attempts", "--json").stderr).toContain("Use arev attempts DIR");
    expect(runIn(dir, "attempts", "").code).toBe(2);
    expect(runIn(dir, "attempts", "").stderr).toContain("Use arev attempts DIR");
    // A path below a regular file refuses without naming the path.
    const file = join(dir, "a-file");
    writeFileSync(file, "", { mode: 0o600 });
    const belowFile = runIn(dir, "attempts", join(file, "child"));
    expect(belowFile.code).toBe(1);
    expect(belowFile.stderr).toContain("not a directory");
    expect(belowFile.stderr).not.toContain(file);
    // A parent that cannot be searched refuses with its own true message, path-free.
    const parent = join(dir, "parent");
    mkdirSync(parent);
    chmodSync(parent, 0o000);
    const inaccessible = runIn(dir, "attempts", join(parent, "diag"));
    expect(inaccessible.code).toBe(1);
    expect(inaccessible.stderr).toContain("cannot be inspected");
    expect(inaccessible.stderr).not.toContain(parent);
    chmodSync(parent, 0o700);
    chmodSync(dir, 0o755);
    const refused = runIn(dir, "attempts", dir);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("not private");
    expect(refused.stderr).not.toContain(dir);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
