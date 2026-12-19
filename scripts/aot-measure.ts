// Measure the original #317 build, or check the release build against the JIT entry (#320).
//
// The compiled stage is built under a temporary directory outside the package, moved away from its build tree, and
// removed at the end unless --keep-stage is given. Nothing here is committed, published or reachable from `files`.
// Every call runs against a synthetic fixture repository with its own HOME and AGENTHUB_HOME, and a PATH of the
// fixture bin plus the system directories, so no real ledger, host config or network is touched.
//
//   bun scripts/aot-measure.ts [--runs N] [--warmup N] [--out FILE.json] [--keep-stage]
//   bun scripts/aot-measure.ts --check
//
// Prints the receipt tables as Markdown on stdout; --out also writes the raw samples as JSON.
import { spawn, spawnSync } from "bun";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const CHECK = argv.includes("--check");
if (CHECK && argv.length !== 1) throw new Error("--check runs alone, without measurement options");
const KNOWN = new Set(["--runs", "--warmup", "--out", "--keep-stage", "--check"]);
for (const arg of argv) if (arg.startsWith("--") && !KNOWN.has(arg)) throw new Error(`unknown option ${arg}`);
for (const name of KNOWN) if (argv.filter(arg => arg === name).length > 1) throw new Error(`${name} is given more than once`);
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(name);
  if (at < 0) return fallback;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--") || value.trim() === "") throw new Error(`${name} needs a non-empty value`);
  return value;
};
const integer = (text: string) => /^\d+$/.test(text) ? Number(text) : Number.NaN;
const RUNS = integer(flag("--runs", "15")), WARMUP = integer(flag("--warmup", "2"));
if (!Number.isSafeInteger(RUNS) || RUNS < 1 || !Number.isSafeInteger(WARMUP) || WARMUP < 0) {
  throw new Error("--runs takes a positive integer and --warmup a non-negative integer");
}
const OUT = argv.includes("--out") ? resolve(flag("--out", "")) : undefined;
const KEEP = argv.includes("--keep-stage");
const ROOT = resolve(import.meta.dir, "..");
const BUN = process.execPath;
const SYSTEM_PATH = "/usr/bin:/bin";
const FIXED_DATE = "2026-01-01T00:00:00Z";

type Variant = "jit" | "aot";
const VARIANTS: readonly Variant[] = ["jit", "aot"];
// The stage must sit outside the package, so an executable or fixture can never land under `files`.
const tempRoot = realpathSync(tmpdir());
if (tempRoot === realpathSync(ROOT) || tempRoot.startsWith(realpathSync(ROOT) + "/")) {
  throw new Error(`TMPDIR (${tempRoot}) is inside the package; point TMPDIR outside ${ROOT} and run again`);
}
const stage = mkdtempSync(join(tempRoot, "arev-aot-stage-"));
// The stage holds the executable and fixtures: removed on every exit, a failed one included, unless --keep-stage.
process.on("exit", () => {
  if (KEEP) console.error(`stage kept at ${stage}`);
  else rmSync(stage, { recursive: true, force: true });
});

function sh(command: string[], cwd: string, env: Record<string, string> = process.env as Record<string, string>) {
  const result = spawnSync(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}
function must(command: string[], cwd: string, env?: Record<string, string>): string {
  const result = sh(command, cwd, env);
  if (result.status !== 0) throw new Error(`${command.join(" ")} exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}
function hostGit(): string {
  const found = sh(["/bin/sh", "-c", "command -v git"], ROOT).stdout.trim();
  if (!found.startsWith("/")) throw new Error("git is not on PATH");
  return found;
}

// T1: what `bun check --aot` says about the entry point.
const check = sh([BUN, "check", "--aot", "--no-pretty", "bin/arev.js"], ROOT);
if (CHECK && check.status !== 0) throw new Error(`bun check --aot failed:\n${check.stdout}\n${check.stderr}`);

// T2: build in the stage, then move the executable away from the build tree.
const buildDir = join(stage, "build"), runDir = join(stage, "run");
mkdirSync(buildDir); mkdirSync(runDir);
const now = () => CHECK ? 0 : performance.now();
const buildStart = now();
const assets = CHECK ? ["--asset", "skills/arev-review"] : [];
const build = sh([BUN, "compile", "bin/arev.js", ...assets, "--outfile", join(buildDir, "arev")], ROOT);
const buildMs = now() - buildStart;
if (build.status !== 0) throw new Error(`bun compile failed:\n${build.stdout}\n${build.stderr}`);
const exe = join(runDir, "arev");
renameSync(join(buildDir, "arev"), exe);
rmSync(buildDir, { recursive: true, force: true });
const exeBytes = statSync(exe).size;

function command(variant: Variant): string[] {
  return variant === "aot" ? [exe] : [BUN, "--no-env-file", join(ROOT, "bin", "arev.js")];
}

interface Fixture { root: string; repo: string; bin: string; env: Record<string, string>; base: string; head: string }

// One fixture per variant, built identically, so the files a call writes can be compared after masking the root.
function fixture(variant: Variant): Fixture {
  const root = join(stage, `fx-${variant}`);
  const repo = join(root, "repo"), bin = join(root, "bin"), home = join(root, "home"), hub = join(root, "hub");
  const tmp = join(root, "tmp");
  for (const dir of [repo, bin, home, hub, tmp, join(home, ".codex")]) mkdirSync(dir, { recursive: true });
  symlinkSync(hostGit(), join(bin, "git"));
  const env: Record<string, string> = {
    HOME: home, AGENTHUB_HOME: hub, TMPDIR: tmp, PATH: `${bin}:${SYSTEM_PATH}`, LANG: "C", NO_COLOR: "1",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", KIMI_CODE_HOME: "", PI_CODING_AGENT_DIR: "",
  };
  const git = (...args: string[]) => must(["git", ...args], repo, env);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  writeFileSync(join(repo, "REVIEW.md"), "# Review\n");
  writeFileSync(join(repo, "AGENTS.md"), "# Fixture rules\n\n- Keep it small.\n");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "file.txt"), "before\n");
  git("add", "."); git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  git("update-ref", "refs/remotes/origin/main", base);
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "file.txt"), "after\n");
  git("add", "."); git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD").trim();
  // A fake gh answering PR 7, and a fake reviewer host that writes an approved report for the packet it is handed.
  writeFileSync(join(bin, "gh"), `#!/bin/sh\ntest "$1:$3" = pr:7 || exit 1\n` +
    `printf '%s\\n' '{"baseRefOid":"${base}","headRefOid":"${head}","title":"Fixture","body":"Fixture body"}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "ahub"), `#!/bin/sh\necho '{"verdict":"unavailable"}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "codex"), `#!${BUN}
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("--version")) { console.log("codex fixture 0.0.0"); process.exit(0); }
const o = args.lastIndexOf("-o");
const out = o >= 0 ? args[o + 1].slice(0, args[o + 1].lastIndexOf("/")) : process.exit(3);
const packet = JSON.parse(readFileSync(out + "/packet.json", "utf8"));
const reviewer = { id: "fixture", modelFamily: "fixture", started: "self", sameFamilyFallback: false };
writeFileSync(out + "/report.json", JSON.stringify({ v: 1, packet, reviewer,
  coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] }, call: { ok: true },
  verdict: "approved", findings: [] }, null, 2));
`, { mode: 0o755 });
  // The reviewer starts `arev mcp` through PATH, so PATH names this variant.
  writeFileSync(join(bin, "arev"), `#!/bin/sh\nexec ${command(variant).map(part => `'${part}'`).join(" ")} "$@"\n`, { mode: 0o755 });
  return { root, repo, bin, env, base, head };
}

// Masking covers paths and times only: the fixture root, the stage, both entry paths, temp names, timestamps, durations.
function mask(text: string, fx: Fixture): string {
  const masked = text
    .split(fx.root).join("<FX>")
    .split(stage).join("<STAGE>")
    .split(ROOT).join("<ROOT>")
    .split(BUN).join("<BUN>")
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, "<TIME>")
    .replace(/arev-[a-z-]+-[A-Za-z0-9]{6}/g, "<TMPNAME>")
    .replace(/\b\d+(?:\.\d+)? ?(?:ms|s)\b/g, "<DUR>");
  // Match only the receipt for this fixture's absolute config path. A stray receipt must still differ.
  if (!CHECK || !masked.includes("<FX>/hub/setup/")) return masked;
  return masked.replace(/<FX>\/hub\/setup\/(console|codex)-([a-f0-9]{16})\.json/g, (path, host, hash) => {
    const config = host === "console" ? "hub/console/plugins/arev.json" : "home/.codex/config.toml";
    const expected = createHash("sha256").update(join(fx.root, config)).digest("hex").slice(0, 16);
    return hash === expected ? `<FX>/hub/setup/${host}-<PATHHASH>.json` : path;
  });
}

// Files written: every regular file and symlink under the fixture root, keyed by masked path, valued by masked hash.
function snapshot(fx: Fixture): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      // Git's own store, and Bun's runtime transpiler cache (written by the JIT entry under HOME), are not arev output.
      if (path === join(fx.repo, ".git") || /\/(?:Library\/Caches\/bun|\.cache\/bun|\.bun\/install\/cache)$/.test(path)) continue;
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path);
      else if (info.isSymbolicLink()) files.set(mask(path, fx), "link:" + mask(readlinkSync(path), fx));
      else {
        const body = info.size > 4 * 1024 * 1024 ? `size:${info.size}` : mask(readFileSync(path, "utf8"), fx);
        files.set(mask(path, fx), createHash("sha256").update(body).digest("hex").slice(0, 16));
      }
    }
  };
  walk(fx.root);
  return files;
}
function changes(before: Map<string, string>, after: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [path, hash] of after) if (before.get(path) !== hash) out.push(`${path}=${hash}`);
  for (const path of before.keys()) if (!after.has(path)) out.push(`${path}=removed`);
  return out.sort();
}

interface Sample { wallMs: number; cpuMs: number; rssMb: number }
interface Observation { status: number | null; stdout: string; stderr: string; written: string[] }

function maxRssMb(bytesOrKb: bigint | number): number {
  // Bun reports maxRSS in bytes on every platform.
  return Number(bytesOrKb) / (1024 * 1024);
}

// Each CLI call runs under a fresh probe process that starts it once and reports its wall time, CPU and peak RSS. On
// Linux, Bun's per-child maxRSS is the high-water mark of every child the parent has waited for, so measuring from this
// long-lived process would report the largest call so far. The probe's own start is outside the timed span.
const probe = join(stage, "probe.ts");
if (!CHECK) writeFileSync(probe, `
const { cmd, cwd, env } = JSON.parse(await Bun.stdin.text());
const start = performance.now();
const result = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
const wallMs = performance.now() - start;
const usage = result.resourceUsage;
process.stdout.write(JSON.stringify({ wallMs, cpuMs: Number(usage.cpuTime.user + usage.cpuTime.system) / 1000,
  rssMb: Number(usage.maxRSS) / (1024 * 1024), status: result.exitCode,
  stdout: result.stdout.toString("base64"), stderr: result.stderr.toString("base64") }));
`);

function runCli(fx: Fixture, variant: Variant, args: string[], watch = false): { sample: Sample; obs: Observation } {
  const before = watch ? snapshot(fx) : undefined;
  const result = spawnSync([BUN, "--no-env-file", probe], { cwd: stage, env: process.env, stdout: "pipe", stderr: "pipe",
    stdin: Buffer.from(JSON.stringify({ cmd: [...command(variant), ...args], cwd: fx.repo, env: fx.env })) });
  if (result.exitCode !== 0) throw new Error(`probe failed: ${result.stderr.toString()}`);
  const report = JSON.parse(result.stdout.toString()) as Sample & { status: number | null; stdout: string; stderr: string };
  const text = (value: string) => mask(Buffer.from(value, "base64").toString("utf8"), fx);
  return {
    sample: { wallMs: report.wallMs, cpuMs: report.cpuMs, rssMb: report.rssMb },
    obs: { status: report.status, stdout: text(report.stdout), stderr: text(report.stderr),
      written: before ? changes(before, snapshot(fx)) : [] },
  };
}

// Linux exposes a live process's high-water RSS; elsewhere the parent's per-child figure is used.
function highWaterMb(pid: number): number | undefined {
  try {
    const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find(row => row.startsWith("VmHWM:"));
    return line === undefined ? undefined : Number(line.replace(/\D+/g, "")) / 1024;
  } catch { return undefined; }
}

function peak(hwm: number | undefined, maxRss: bigint | number | undefined, variant: Variant): number {
  const value = hwm ?? (maxRss === undefined ? undefined : maxRssMb(maxRss));
  if (value === undefined || !(value > 0)) throw new Error(`no peak RSS reading for arev mcp (${variant})`);
  return value;
}

// MCP over stdio: start, initialize, tools/list; then idle RSS; then calls. Responses are matched by id.
interface McpRun { status: number | null; written: string[]; transcript: string; stderr: string; startMs: number; idleRssMb: number; callMs: number; peakRssMb: number; tools: string; results: Record<string, string> }
async function runMcp(fx: Fixture, variant: Variant, families: boolean): Promise<McpRun> {
  const before = snapshot(fx);
  const start = now();
  const proc = spawn([...command(variant), "mcp"], { cwd: fx.repo, env: fx.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderrText = new Response(proc.stderr).text();
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Every stdout line, masked, in arrival order: the initialize response and lines without an id included.
  const transcript: string[] = [];
  const waiters = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value);
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        transcript.push(mask(line, fx));
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number };
        if (typeof message.id === "number") waiters.get(message.id)?.resolve(message);
      }
    }
  })().finally(() => {
    for (const waiter of waiters.values()) waiter.reject(new Error(`arev mcp (${variant}) closed stdout with a request pending`));
  });
  const send = (message: object) => { proc.stdin.write(JSON.stringify(message) + "\n"); proc.stdin.flush(); };
  const request = (id: number, method: string, params: object) => {
    const answer = new Promise<unknown>((resolve, reject) => waiters.set(id, { resolve, reject }));
    send({ jsonrpc: "2.0", id, method, params });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { proc.kill(); reject(new Error(`arev mcp (${variant}) gave no answer to ${method} in 30 s`)); }, 30_000);
    });
    return Promise.race([answer, deadline]).finally(() => clearTimeout(timer));
  };
  try {
  const ok = (answer: unknown, what: string) => {
    const message = answer as { error?: unknown; result?: { isError?: boolean } };
    if (message.error !== undefined || message.result?.isError === true) throw new Error(`arev mcp (${variant}) failed ${what}`);
    return answer;
  };
  ok(await request(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "aot-measure", version: "1" } }), "initialize");
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const listed = ok(await request(2, "tools/list", {}), "tools/list") as { result: { tools: { name: string }[] } };
  const startMs = now() - start;
  let idleRssMb = 0;
  if (!CHECK) {
    await Bun.sleep(300);
    const ps = sh(["ps", "-o", "rss=", "-p", String(proc.pid)], fx.repo);
    if (ps.status !== 0 || !/^\d+$/.test(ps.stdout.trim())) throw new Error(`ps gave no RSS for arev mcp (${variant})`);
    idleRssMb = Number(ps.stdout.trim()) / 1024;
  }
  const callStart = now();
  // The timed call must succeed, so failure handling is never counted as work.
  const rules = ok(await request(3, "tools/call", { name: "arev_rules", arguments: { paths: ["src/a.ts"] } }), "arev_rules");
  const callMs = now() - callStart;
  const results: Record<string, string> = { arev_rules: mask(JSON.stringify(rules), fx) };
  if (families) {
    const calls: [string, object][] = [
      ["arev_packet", { subject: "commit", commit: "HEAD" }],
      ["arev_show", {}],
      ["arev_gate", {}],
      ["arev_record", { report: { v: 1 } }],
      ["arev_resolve", { finding: "bugs:none", as: "fixed", evidence: ["src/a.ts:1"] }],
    ];
    let id = 10;
    for (const [name, args] of calls) results[name] = mask(JSON.stringify(await request(id++, "tools/call", { name, arguments: args })), fx);
  }
  const hwm = CHECK ? undefined : highWaterMb(proc.pid);
  proc.stdin.end();
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  const status = await Promise.race([proc.exited, new Promise<never>((_, reject) => {
    exitTimer = setTimeout(() => reject(new Error(`arev mcp (${variant}) did not exit within 10 s of stdin closing`)), 10_000);
  })]).finally(() => clearTimeout(exitTimer));
  if (CHECK) {
    await pump;
    if (buffer) throw new Error(`arev mcp (${variant}) left an incomplete stdout line`);
  } else await pump.catch(() => undefined);
  if (status !== 0) throw new Error(`arev mcp (${variant}) exited ${status}`);
  return { status, written: changes(before, snapshot(fx)), transcript: transcript.join("\n"), stderr: mask(await stderrText, fx), startMs, idleRssMb, callMs, peakRssMb: CHECK ? 0 : peak(hwm, proc.resourceUsage()?.maxRSS, variant),
    tools: JSON.stringify(listed.result.tools), results };
  } finally {
    // Every path, a failed one included, reaps the child.
    if (proc.exitCode === null) { proc.kill(); await proc.exited; }
  }
}

function pct(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}
const f1 = (value: number) => value.toFixed(1);

const fixtures = { jit: fixture("jit"), aot: fixture("aot") } as const;

// Equivalence-only calls, once per variant on its own fixture, in order: they read and write the ledger.
const equivalenceCalls: string[][] = [
  ["--version"], ["--help"], ["manifest", "--json"], ["rules", "src/a.ts"], ["rules", "check", "src/a.ts"], ["status"],
  ["packet", "--commit", "HEAD", "--json"], ["show"], ["gate"], ["checkouts", "list", "--json"],
  ["host", "--pr", "7", "--implementer", "fixture", "--json"],
  ["run", "--pr", "7", "--host", "codex", "--implementer", "fixture", "--out", "../tmp/run-out"],
  ["show", "--pr", "7"], ["gate", "--pr", "7", "--json"], ["export", "--to", "markdown", "--pr", "7"],
  ["setup", "codex"], ["setup", "codex", "--apply"], ["setup", "console"], ["setup", "console", "--apply"],
];
function observe(variant: Variant, args: string[]): Observation {
  const fx = fixtures[variant];
  if (!CHECK) return runCli(fx, variant, args, true).obs;
  const before = snapshot(fx);
  const result = sh([...command(variant), ...args], fx.repo, fx.env);
  return { status: result.status, stdout: mask(result.stdout, fx), stderr: mask(result.stderr, fx),
    written: changes(before, snapshot(fx)) };
}

function differences(jit: Observation, aot: Observation): string[] {
  const parts: string[] = [];
  if (jit.status !== aot.status) parts.push(`exit ${jit.status} vs ${aot.status}`);
  if (jit.stdout !== aot.stdout) parts.push("stdout differs");
  if (jit.stderr !== aot.stderr) parts.push("stderr differs");
  if (JSON.stringify(jit.written) !== JSON.stringify(aot.written)) parts.push(`files written differ: ${[...new Set([...jit.written, ...aot.written])]
    .filter(item => !(jit.written.includes(item) && aot.written.includes(item))).slice(0, 3).join(", ")}`);
  return parts;
}

const equivalence: { call: string; same: boolean; detail?: string; jit: Observation; aot: Observation }[] = [];
for (const args of equivalenceCalls) {
  const jit = observe("jit", args), aot = observe("aot", args);
  const parts = differences(jit, aot);
  equivalence.push({ call: args.join(" "), same: parts.length === 0, ...(parts.length ? { detail: parts.join("; ") } : {}), jit, aot });
}
function checkCli(): boolean {
  let failed = false;
  for (const { call, same, detail, jit, aot } of equivalence) {
    // Require the specific refusal. A crash, a write or accidental success must break the release.
    if (call === "setup console" || call === "setup console --apply") {
      const refused = jit.status === 0 && aot.status === 1 && !aot.stdout && !aot.written.length &&
        aot.stderr.includes("agent-console needs the plugin on disk") &&
        aot.stderr.includes("arev setup console --apply from the npm package") && aot.stderr.includes("asuite");
      console.log(`arev ${call}: ${refused ? "expected refusal" : "unexpected result"} (${detail ?? "same"})`);
      if (!refused) failed = true;
    } else {
      const badSetup = call === "setup codex --apply" && jit.status !== 0;
      if (!same || badSetup) failed = true;
      console.log(`arev ${call}: ${detail ?? (badSetup ? "setup failed" : "same")}`);
    }
  }
  return !failed;
}

const cliPassed = CHECK && checkCli();
const mcpEquivalence = { jit: await runMcp(fixtures.jit, "jit", true), aot: await runMcp(fixtures.aot, "aot", true) };
if (CHECK) {
  const { jit, aot } = mcpEquivalence;
  const parts = differences({ ...jit, stdout: jit.transcript }, { ...aot, stdout: aot.transcript });
  for (const name of Object.keys(jit.results)) {
    if (jit.results[name] !== aot.results[name]) parts.push(`${name} differs`);
  }
  console.log(`MCP family session: ${parts.join("; ") || "same"}`);
  process.exit(cliPassed && !parts.length ? 0 : 1);
}

// Timed CLI ops, interleaved, after warm-up, each variant on its own fixture with the same state.
const OPS: Record<string, string[]> = {
  "--version": ["--version"], "--help": ["--help"], "rules src/a.ts": ["rules", "src/a.ts"], "status": ["status"],
};
const samples: Record<string, Record<Variant, Sample[]>> = {};
const timedMismatch: string[] = [];
for (const [op, args] of Object.entries(OPS)) {
  samples[op] = { jit: [], aot: [] };
  const reference: Partial<Record<Variant, string>> = {};
  for (let index = 0; index < WARMUP + RUNS; index++) {
    for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
      // Files are snapshotted outside the timed span: the probe times only the call itself.
      const { sample, obs } = runCli(fixtures[variant], variant, args, true);
      const key = `${obs.status}\n${obs.stdout}\n${obs.stderr}\n${obs.written.join("\n")}`;
      reference[variant] ??= key;
      if (reference[variant] !== key) timedMismatch.push(`${op} ${variant} run ${index} drifted`);
      // Only a successful call is timed work; a shared failure would otherwise pass as equivalent.
      if (obs.status !== 0) throw new Error(`timed op ${op} (${variant}) exited ${obs.status}`);
      if (index >= WARMUP) samples[op]![variant].push(sample);
    }
  }
  if (reference.jit !== reference.aot) timedMismatch.push(`${op}: jit and aot differ`);
}
// Timed MCP sessions all send the same requests in the same order, so each session's whole masked stdout is compared:
// with its own variant's first timed session (drift), and per round with the other variant's session (JIT vs AOT).
const mcp: Record<Variant, McpRun[]> = { jit: [], aot: [] };
const mcpReference: Partial<Record<Variant, McpRun>> = {};
const sessionKey = (run: McpRun) => `${run.status}\n${run.transcript}\n${run.stderr}\n${run.written.join("\n")}`;
for (let index = 0; index < WARMUP + RUNS; index++) {
  const round: Partial<Record<Variant, McpRun>> = {};
  for (const variant of index % 2 === 0 ? VARIANTS : [...VARIANTS].reverse()) {
    const run = await runMcp(fixtures[variant], variant, false);
    round[variant] = run;
    mcpReference[variant] ??= run;
    if (sessionKey(run) !== sessionKey(mcpReference[variant]!) || run.written.length !== 0) {
      timedMismatch.push(`mcp ${variant} run ${index} drifted`);
    }
    if (index >= WARMUP) mcp[variant].push(run);
  }
  if (sessionKey(round.jit!) !== sessionKey(round.aot!)) timedMismatch.push(`mcp run ${index}: jit and aot stdout differ`);
}
// The family sessions (one per variant) are compared in full the same way.
const familySame = sessionKey(mcpEquivalence.jit) === sessionKey(mcpEquivalence.aot);

// Report.
const bunVersion = sh([BUN, "--version"], ROOT).stdout.trim();
// A remote mirror carries no .git, so the caller names the commit there.
const commit = process.env.AREV_MEASURE_COMMIT ?? sh(["git", "rev-parse", "HEAD"], ROOT).stdout.trim();
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
const lines: string[] = [];
lines.push(`### ${platform()} ${arch()}`, "",
  `- commit \`${commit}\` (agent-review ${pkg.version}), Bun ${bunVersion} for both variants, ${cpus().length} CPUs, kernel ${release()}`,
  `- JIT: \`bun --no-env-file bin/arev.js\` (the shebang's command); AOT: \`bun compile bin/arev.js\`, moved out of its build tree`,
  `- executable ${(exeBytes / 1e6).toFixed(1)} MB, built in ${(buildMs / 1000).toFixed(1)} s`,
  `- ${RUNS} timed runs per op and variant after ${WARMUP} warm-ups, variants interleaved, cwd the fixture repository`, "",
  "| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MiB | AOT peak RSS MiB | p50 wall change | >=25% lower |",
  "|---|---|---|---|---|---|---|---|---|");
const gate: Record<string, boolean> = {};
for (const [op, byVariant] of Object.entries(samples)) {
  const j = byVariant.jit, a = byVariant.aot;
  const jw = pct(j.map(s => s.wallMs), 50), aw = pct(a.map(s => s.wallMs), 50);
  const change = (aw - jw) / jw * 100;
  const gated = op !== "--help";
  if (gated) gate[op] = change <= -25;
  lines.push(`| \`${op}\` | ${f1(jw)} / ${f1(pct(j.map(s => s.wallMs), 95))} | ${f1(aw)} / ${f1(pct(a.map(s => s.wallMs), 95))} | ` +
    `${f1(pct(j.map(s => s.cpuMs), 50))} | ${f1(pct(a.map(s => s.cpuMs), 50))} | ${f1(Math.max(...j.map(s => s.rssMb)))} | ` +
    `${f1(Math.max(...a.map(s => s.rssMb)))} | ${change.toFixed(0)}% | ${gated ? (gate[op] ? "met" : "not met") : "not gated"} |`);
}
const mj = mcp.jit, ma = mcp.aot;
const mcpRow = (label: string, pick: (run: McpRun) => number) =>
  `| ${label} | ${f1(pct(mj.map(pick), 50))} / ${f1(pct(mj.map(pick), 95))} | ${f1(pct(ma.map(pick), 50))} / ${f1(pct(ma.map(pick), 95))} |`;
const startChange = (pct(ma.map(r => r.startMs), 50) - pct(mj.map(r => r.startMs), 50)) / pct(mj.map(r => r.startMs), 50) * 100;
gate["mcp start to tools/list"] = startChange <= -25;
lines.push("", "| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |", "|---|---|---|",
  mcpRow("start to `tools/list` ms", r => r.startMs), mcpRow("idle RSS MiB (300 ms after `tools/list`)", r => r.idleRssMb),
  mcpRow("one call (`arev_rules src/a.ts`) ms", r => r.callMs), mcpRow("peak RSS MiB over the session", r => r.peakRssMb),
  "", `MCP start to \`tools/list\` p50 change ${startChange.toFixed(0)}%: ${gate["mcp start to tools/list"] ? "met" : "not met"}.`);
lines.push("", "Equivalence (exit status, masked stdout and stderr, files written):", "");
for (const row of equivalence) lines.push(`- \`arev ${row.call}\`: ${row.same ? "same" : `DIFFERS (${row.detail})`} (exit ${row.jit.status})`);
lines.push(`- MCP family session, whole masked stdout and stderr (initialize, tools/list, every call): ${familySame ? "same" : "DIFFERS"}`);
lines.push(`- MCP session exit status: ${mcpEquivalence.jit.status === mcpEquivalence.aot.status ? "same" : "DIFFERS"} (${mcpEquivalence.jit.status})`);
lines.push(`- MCP session files written: ${JSON.stringify(mcpEquivalence.jit.written) === JSON.stringify(mcpEquivalence.aot.written) ? "same" : "DIFFERS"}`);
lines.push(`- MCP tool list: ${mcpEquivalence.jit.tools === mcpEquivalence.aot.tools ? "same" : "DIFFERS"}`);
for (const name of Object.keys(mcpEquivalence.jit.results)) {
  lines.push(`- MCP \`${name}\` result: ${mcpEquivalence.jit.results[name] === mcpEquivalence.aot.results[name] ? "same" : "DIFFERS"}`);
}
lines.push(`- timed calls: ${timedMismatch.length === 0 ? "every timed call matched its variant's first run and the other variant" : timedMismatch.join("; ")}`);
console.log(lines.join("\n"));

if (OUT) {
  writeFileSync(OUT, JSON.stringify({ platform: platform(), arch: arch(), cpus: cpus().length, kernel: release(), commit,
    version: pkg.version, bun: bunVersion, exeBytes, buildMs, runs: RUNS, warmup: WARMUP,
    check: { status: check.status, output: (check.stdout + check.stderr).split(ROOT).join("<ROOT>") },
    build: (build.stdout + build.stderr).split(ROOT).join("<ROOT>").split(stage).join("<STAGE>"),
    samples, mcp, equivalence, mcpEquivalence, familySame, timedMismatch, gate }, null, 2));
}
if (existsSync(join(ROOT, "arev"))) throw new Error("a compiled executable appeared in the package root");

