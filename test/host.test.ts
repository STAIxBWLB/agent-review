import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { HOST_ORDER, KNOWN_HOSTS, activeCooldowns, availableHosts, cooldownAdvice, cooldownUntil, hostConfigPath, chooseHost, modelOf, onPath,
  quotaExhausted, setCooldown } from "../src/host.ts";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const BLOCKED = "blocked: no review host can run";

// The six cases the ported script's `--self-test` asserted, in its order: rotation, implementer skip, fallback when a
// host is unavailable, same-family fallback, and no host (spec #24 AC1).
test("selects a host by rotation, skipping the implementer and an unavailable host", () => {
  const all = new Set(HOST_ORDER);
  // 448 % 3 = 1, so the rotation starts at codex: the implementer, skipped, then kimi - which is only reached past the
  // first host because the implementer was the first.
  expect(chooseHost(448, "codex", all, HOST_ORDER)).toMatchObject({ host: "kimi", reason: "implementer skip" });
  // 450 % 3 = 0: claude first, the implementer, so codex follows it.
  expect(chooseHost(450, "claude", all, HOST_ORDER)).toMatchObject({ host: "codex", reason: "implementer skip" });
  expect(chooseHost(449, "codex", all, HOST_ORDER)).toEqual({ host: "kimi", reason: "rotation", considered: [] });
  expect(chooseHost(449, "codex", new Set(["claude", "codex"]), HOST_ORDER)).toEqual({
    host: "claude", reason: "fallback", considered: [{ host: "kimi", skipped: "unavailable" }] });
  // The port printed "same-ai fallback: no other AI available"; spec #24 names this reason itself.
  expect(chooseHost(448, "codex", new Set(["codex"]), HOST_ORDER)).toMatchObject({ host: "codex", reason: "same-family fallback" });
  expect(chooseHost(448, "codex", new Set(), HOST_ORDER)).toEqual({ reason: BLOCKED, considered: [
    { host: "codex", skipped: "implementer" }, { host: "kimi", skipped: "unavailable" }, { host: "claude", skipped: "unavailable" }] });
  // A given order rotates over itself, and an implementer that is no host never matches one.
  expect(chooseHost(450, "qwen", new Set(["codex", "claude"]), ["codex", "claude"])).toMatchObject({ host: "codex", reason: "rotation" });
  expect(chooseHost(1, "claude", new Set(), [])).toEqual({ reason: BLOCKED, considered: [] });
});

test("a host is available only when its CLI is an executable file on PATH", () => {
  const bin = temp("arev-host-bin-");
  try {
    writeFileSync(join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
    // A CLI that is not executable, and one that is a directory: neither runs.
    writeFileSync(join(bin, "kimi"), "#!/bin/sh\n", { mode: 0o644 });
    mkdirSync(join(bin, "claude"));
    expect(availableHosts(new Set(), bin, HOST_ORDER)).toEqual(new Set(["codex"]));
    expect(availableHosts(new Set(["codex"]), bin, HOST_ORDER)).toEqual(new Set());
    expect(onPath("codex", `${bin}:/nonexistent-arev-host`)).toBe(true);
    expect(onPath("kimi", bin)).toBe(false);
    expect(onPath("claude", bin)).toBe(false);
    expect(onPath("codex", ":/nonexistent-arev-host")).toBe(false);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test("the model comes from the host's own config file, top level only", () => {
  const home = temp("arev-host-home-");
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"), [
      'model = "gpt-5-codex"',
      'approval_policy = "never"',
      "",
      "[profiles.side]",
      'model = "not-the-model"',
      "",
    ].join("\n"));
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    writeFileSync(join(home, ".kimi-code/config.toml"), 'default_model = \'kimi-k2\'\n[tools]\ndefault_model = "not-it"\n');
    expect(modelOf("codex", home)).toBe("gpt-5-codex");
    expect(modelOf("kimi", home)).toBe("kimi-k2");
    // A model named only inside a table is not the model the host runs, so a config that has one only there reads unknown.
    writeFileSync(join(home, ".kimi-code/config.toml"), '[profiles.deep]\ndefault_model = "not-it"\n');
    expect(modelOf("kimi", home)).toBe("unknown");
    // A missing Claude settings file yields an unknown model.
    expect(modelOf("claude", home)).toBe("unknown");
    expect(modelOf("codex", join(home, "no-such-home"))).toBe("unknown");
    writeFileSync(join(home, ".codex/config.toml"), "approval_policy = \"never\"\n");
    expect(modelOf("codex", home)).toBe("unknown");
    // A key TOML lets the host quote is still that key, in either quoting style.
    writeFileSync(join(home, ".codex/config.toml"), '"model" = "gpt-5-codex"\n');
    expect(modelOf("codex", home)).toBe("gpt-5-codex");
    writeFileSync(join(home, ".kimi-code/config.toml"), `'default_model' = 'kimi-k2'\n`);
    expect(modelOf("kimi", home)).toBe("kimi-k2");
    // And a model written with TOML's escapes attests as the name it decodes to, not as the escapes.
    writeFileSync(join(home, ".codex/config.toml"), 'model = "gpt\\u002D5-codex" # the dash is escaped\n');
    expect(modelOf("codex", home)).toBe("gpt-5-codex");
    writeFileSync(join(home, ".codex/config.toml"), 'model = "gpt-5-codex"');
    expect(modelOf("codex", home)).toBe("gpt-5-codex");
    // A model-looking line inside multiline text is not the model: the body of a multiline string, basic or literal, is
    // text, and the real key after it is what attests.
    writeFileSync(join(home, ".codex/config.toml"), 'description = """\nmodel = "not-the-model"\n"""\nmodel = "gpt-5-codex"\n');
    expect(modelOf("codex", home)).toBe("gpt-5-codex");
    writeFileSync(join(home, ".kimi-code/config.toml"), "notes = '''\ndefault_model = 'not-it'\n'''\ndefault_model = 'kimi-k2'\n");
    expect(modelOf("kimi", home)).toBe("kimi-k2");
    // With no real key at all, a model named only inside that text reads unknown, the way a table's does.
    writeFileSync(join(home, ".codex/config.toml"), 'description = """\nmodel = "not-the-model"\n"""\n');
    expect(modelOf("codex", home)).toBe("unknown");
    // A config over the 64 KiB bound is not parsed at all, even with its model key at the end.
    writeFileSync(join(home, ".codex/config.toml"), `${"# filler\n".repeat(8000)}model = "gpt-5-codex"\n`);
    expect(modelOf("codex", home)).toBe("unknown");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a config value that is not a plain model name reads as unknown", () => {
  const home = temp("arev-host-unsafe-");
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    // The last two are what TOML makes of an escape it does not define (`\q` is a parse error) and of one it does
    // (`\u0000` decodes to NUL, which no model name may carry).
    for (const value of ["", "gpt-\u001b[31mbad", "sk-abcdefghijklmnopqrstuvwx", "m".repeat(129),
      "gpt\\q5", "gpt\\u00005"]) {
      writeFileSync(join(home, ".codex/config.toml"), `model = "${value}"\n`);
      expect(modelOf("codex", home)).toBe("unknown");
    }
    // A key whose value is not a string is not a model name either.
    writeFileSync(join(home, ".codex/config.toml"), "model = 5\n");
    expect(modelOf("codex", home)).toBe("unknown");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function run(env: Record<string, string>, ...args: string[]) {
  const cwd = temp("arev-host-cli-");
  try {
    const result = Bun.spawnSync(
      [process.execPath, resolve(import.meta.dir, "../bin/arev.js"), ...args],
      // The host config homes are the caller's own shell state, and arev reads the model out of them. A case that wants
      // a relocated home passes one; every other case pins them empty and HOME to its temporary cwd, so what this machine
      // exports or keeps in its home cannot answer instead.
      { cwd, env: { ...process.env, AGENTHUB_HOME: join(cwd, "agenthub"), HOME: cwd,
        CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", KIMI_CODE_HOME: "", ...env } },
    );
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// AC2: the model reaches the answer, and no other value from that file does.
test("arev host answers with the host, its model and the reason, and prints no other config value", () => {
  const home = temp("arev-host-attest-"), bin = temp("arev-host-attest-bin-");
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"), 'model = "gpt-5-codex"\napi_key = "k3y-not-for-output"\n');
    writeFileSync(join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
    const env = { HOME: home, PATH: bin };
    const json = run(env, "host", "--pr", "448", "--implementer", "claude", "--json");
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({ host: "codex", reason: "rotation", considered: [], model: "gpt-5-codex" });
    expect(json.stdout).not.toContain("k3y-not-for-output");
    expect(json.stdout).not.toContain("api_key");
    const lines = run(env, "host", "--pr", "448", "--implementer", "claude");
    expect(lines.code).toBe(0);
    expect(lines.stdout).toBe("host: codex\nmodel: gpt-5-codex\nreason: rotation\n");
    // A host taken out by --unavailable falls back, and the answer says which one it skipped.
    const skipped = run(env, "host", "--pr", "448", "--implementer", "claude", "--unavailable", "codex");
    expect(skipped.code).toBe(1);
    expect(skipped.stdout).toContain("reason: blocked: no review host can run");
    expect(skipped.stdout).toContain("codex: unavailable");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("arev host without --implementer or --pr is refused, and an unknown host id names the known ones", () => {
  const bin = temp("arev-host-refuse-bin-");
  try {
    for (const [args, message] of [
      [["host", "--pr", "448"], "Pass the implementer's identity to --implementer"],
      [["host", "--implementer", "claude"], "Pass the pull request number to --pr"],
      [["host", "--pr", "448", "--implementer", "claude", "--hosts", "qwen"], "arev does not know the host qwen"],
      [["host", "--pr", "448", "--implementer", "claude", "--unavailable", "gpt"], "arev does not know the host gpt"],
      [["host", "--pr", "seven", "--implementer", "claude"], "Pass the pull request number to --pr"],
      [["host", "--pr", "448", "--implementer", "claude", "--bogus"], "Choose arev host --pr N"],
    ] as const) {
      const result = run({ PATH: bin }, ...args);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain("→ arev host --help");
    }
    expect(run({ PATH: bin }, "host", "--pr", "448", "--implementer", "claude", "--hosts", "qwen").stderr)
      .toContain("claude, codex, kimi, pi");
    // An unknown id is caller text, so it is echoed only when it is an identity that is not secret-shaped.
    const echoed = run({ PATH: bin }, "host", "--pr", "448", "--implementer", "claude", "--hosts", "sk-abcdefghijklmnopqrstuvwx");
    expect(echoed.code).toBe(2);
    expect(echoed.stderr).toContain("arev does not know the host <withheld>");
    expect(echoed.stderr).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    const control = run({ PATH: bin }, "host", "--pr", "448", "--implementer", "claude", "--unavailable", "gpt\u001b[31m");
    expect(control.stderr).toContain("arev does not know the host <withheld>");
    expect(control.stderr).not.toContain("\u001b");
    // `--unavailable kimi claude` is not a list: the second id is a positional, so the usage it prints says how to spell
    // the repeat instead of leaving the reader to guess.
    const bare = run({ PATH: bin }, "host", "--pr", "448", "--implementer", "claude", "--unavailable", "kimi", "claude");
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain("[--unavailable ID]...");
    expect(bare.stderr).toContain("Repeat --unavailable once per host, or comma-separate its ids");
    expect(bare.stderr).toContain("→ arev host --help");
    // The table row is what `arev host --help` prints, so the help text spells the repeatable flag the same way.
    const help = run({ PATH: bin }, "host", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toBe("Usage: arev host --pr N --implementer ID [--hosts LIST] [--unavailable ID]... [--worktree] [--json] | host cooldown HOST (--until TIME|DURATION | --clear)\n");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

// `--unavailable` and `--hosts` take a list, so the flag itself may be given again: each value has to land, which is what
// the duplicate-flag guard would have refused while it screened every flag the same way.
test("a repeated --unavailable or --hosts excludes or orders each host it names", () => {
  const home = temp("arev-host-repeat-"), bin = temp("arev-host-repeat-bin-");
  try {
    for (const host of HOST_ORDER) writeFileSync(join(bin, host), "#!/bin/sh\n", { mode: 0o755 });
    const env = { HOME: home, PATH: bin };
    // 449 % 3 = 2, so the rotation is kimi, claude, codex: excluding the first two by a repeated flag leaves codex.
    const excluded = run(env, "host", "--pr", "449", "--implementer", "qwen", "--unavailable", "kimi", "--unavailable", "claude", "--json");
    expect(excluded.code).toBe(0);
    expect(JSON.parse(excluded.stdout)).toEqual({ host: "codex", reason: "fallback", considered: [
      { host: "kimi", skipped: "unavailable" }, { host: "claude", skipped: "unavailable" }], model: "unknown" });
    // And a repeated --hosts is one order built from both values, which keeps the rotation arithmetic on the list given.
    const ordered = run(env, "host", "--pr", "449", "--implementer", "qwen", "--hosts", "claude", "--hosts", "kimi", "--json");
    expect(ordered.code).toBe(0);
    expect(JSON.parse(ordered.stdout)).toEqual({ host: "kimi", reason: "rotation", considered: [], model: "unknown" });
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("arev host reports no host and the next step when none can run", () => {
  const home = temp("arev-host-none-"), bin = temp("arev-host-none-bin-");
  try {
    const result = run({ HOME: home, PATH: bin }, "host", "--pr", "448", "--implementer", "codex");
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("host: none");
    expect(result.stdout).toContain(`reason: ${BLOCKED}`);
    expect(result.stdout).toContain("next: put one of claude, codex, kimi on PATH");
    expect(result.stdout).not.toContain("model:");
    // Issue #32: the JSON answer carries that same instruction as `next`, so an agent reading it does not have to parse
    // the lines. One string serves both surfaces, which is what comparing the two here pins.
    const json = run({ HOME: home, PATH: bin }, "host", "--pr", "448", "--implementer", "codex", "--json");
    expect(json.code).toBe(1);
    const answer = JSON.parse(json.stdout);
    expect(answer.next).toBe("put one of claude, codex, kimi on PATH and drop it from --unavailable, then run arev host again");
    expect(result.stdout).toContain(`next: ${answer.next}`);
    // And a run that does find a host has no next step to name.
    const found = temp("arev-host-none-found-");
    try {
      writeFileSync(join(found, "codex"), "#!/bin/sh\n", { mode: 0o755 });
      const ok = run({ HOME: home, PATH: found }, "host", "--pr", "448", "--implementer", "claude", "--json");
      expect(ok.code).toBe(0);
      expect(JSON.parse(ok.stdout)).toEqual({ host: "codex", reason: "rotation", considered: [], model: "unknown" });
    } finally {
      rmSync(found, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

// Issue #42: a config home relocated with the host's own variable is the file that host reads, so it is the file the model
// comes from - reading the default home instead attested a model the reviewer never ran with.
test("the model comes from the relocated config home when the host variable is set", () => {
  const home = temp("arev-host-relocated-"), relocated = temp("arev-host-relocated-codex-");
  const kimi = temp("arev-host-relocated-kimi-");
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"), 'model = "default-home"\n');
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    writeFileSync(join(home, ".kimi-code/config.toml"), 'default_model = "default-kimi"\n');
    writeFileSync(join(relocated, "config.toml"), 'model = "relocated-codex"\n');
    writeFileSync(join(kimi, "config.toml"), 'default_model = "relocated-kimi"\n');
    expect(modelOf("codex", home, { CODEX_HOME: relocated })).toBe("relocated-codex");
    expect(modelOf("kimi", home, { KIMI_CODE_HOME: kimi })).toBe("relocated-kimi");
    // One host's variable does not relocate another host's config.
    expect(modelOf("kimi", home, { CODEX_HOME: relocated })).toBe("default-kimi");
    // An empty value is not a relocation, and a relocated home with no config there is unknown rather than the default.
    expect(modelOf("codex", home, { CODEX_HOME: "" })).toBe("default-home");
    expect(modelOf("codex", home, { CODEX_HOME: join(relocated, "missing") })).toBe("unknown");
  } finally {
    for (const directory of [home, relocated, kimi]) rmSync(directory, { recursive: true, force: true });
  }
});

test("arev host answers with the model from CODEX_HOME", () => {
  const home = temp("arev-host-codexhome-"), relocated = temp("arev-host-codexhome-relocated-");
  const bin = temp("arev-host-codexhome-bin-");
  try {
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/config.toml"), 'model = "default-home"\n');
    writeFileSync(join(relocated, "config.toml"), 'model = "relocated-codex"\n');
    writeFileSync(join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
    const env = { HOME: home, PATH: bin };
    const answer = run({ ...env, CODEX_HOME: relocated }, "host", "--pr", "448", "--implementer", "claude", "--json");
    expect(answer.code).toBe(0);
    expect(JSON.parse(answer.stdout)).toEqual({ host: "codex", reason: "rotation", considered: [], model: "relocated-codex" });
    // An empty value is the default home again, which is what the host itself would read.
    const fallback = run({ ...env, CODEX_HOME: "" }, "host", "--pr", "448", "--implementer", "claude", "--json");
    expect(JSON.parse(fallback.stdout)).toMatchObject({ model: "default-home" });
  } finally {
    for (const directory of [home, relocated, bin]) rmSync(directory, { recursive: true, force: true });
  }
});

// Issue #207: Pi is a known host that --hosts accepts, but it stays out of the default rotation.
test("pi is accepted by --hosts, arev reads no Pi config, and the default rotation is unchanged", () => {
  expect(HOST_ORDER).toEqual(["claude", "codex", "kimi"]);
  expect(KNOWN_HOSTS).toEqual(["claude", "codex", "kimi", "pi"]);
  expect(chooseHost(448, "claude", new Set([...KNOWN_HOSTS]), HOST_ORDER).host).not.toBe("pi");
  const home = mkdtempSync(join(tmpdir(), "arev-host-pi-"));
  try {
    // Issue #207, narrowed: a Pi settings file is never read for a model.
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ defaultModel: "qwen-coder" }));
    expect(modelOf("pi", home)).toBe("unknown");
    expect(hostConfigPath("pi", "~", home)).toBe(home);
    expect(hostConfigPath("pi", "~/agent", home)).toBe(join(home, "agent"));
    expect(hostConfigPath("pi", "~other/agent", home)).toBe("~other/agent");
    expect(hostConfigPath("codex", "~/x", home)).toBe("~/x");
    // Issue #211: only a literal file:// URL is decoded, as Pi's normalizePath does.
    expect(hostConfigPath("pi", "file:/var/tmp/pi-agent", home)).toBe("file:/var/tmp/pi-agent");
    expect(hostConfigPath("pi", "file:///var/tmp/pi-agent", home)).toBe("/var/tmp/pi-agent");
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "pi"), "#!/bin/sh\n", { mode: 0o755 });
    const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/arev.js"), "host", "--pr", "1", "--implementer", "claude", "--hosts", "pi", "--json"],
      { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ host: "pi", model: "unknown" });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// Issue #241 AC2: the worktree-aware preview shares the runner's lookup, starts nothing and labels what it did not test.
function previewRepo() {
  const root = temp("arev-host-preview-");
  const repo = join(root, "repo"), bin = join(root, "bin"), planted = join(repo, "tools");
  mkdirSync(planted, { recursive: true });
  mkdirSync(bin);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  const started = join(root, "started");
  // Every executable records a start, so "no reviewer and no probe started" is observed, not assumed.
  const tool = (dir: string, name: string) =>
    writeFileSync(join(dir, name), `#!/bin/sh\necho ${name} >> ${JSON.stringify(started)}\n`, { mode: 0o755 });
  const host = (path: string, cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/arev.js"), "host", "--implementer", "qwen", ...args],
      { cwd, env: { ...process.env, PATH: path, HOME: join(root, "home"), AGENTHUB_HOME: join(root, "agenthub"),
        CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", KIMI_CODE_HOME: "" } });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  return { root, repo, bin, planted, started, tool, host };
}

test("arev host --worktree drops a host planted in the worktree, which the default preview still counts (#241 AC2)", () => {
  const { root, repo, bin, planted, started, tool, host } = previewRepo();
  try {
    tool(bin, "arev");
    tool(bin, "codex");
    tool(planted, "claude");
    // A relative entry resolves against the worktree, as the runner resolves it.
    const path = `${bin}:tools:/usr/bin:/bin`;
    // 3 % 3 = 0: claude is the rotation's own answer when it counts.
    const first = host(path, repo, "--pr", "3", "--json");
    expect(first.stderr).toBe("");
    const plain = JSON.parse(first.stdout);
    expect(plain).toEqual({ host: "claude", reason: "rotation", considered: [], model: "unknown" });
    const aware = host(path, repo, "--pr", "3", "--worktree", "--json");
    expect(aware.code, aware.stderr).toBe(0);
    expect(JSON.parse(aware.stdout)).toEqual({ host: "codex", reason: "fallback", model: "unknown",
      considered: [{ host: "claude", skipped: "unavailable" }],
      preview: { started: "none", unknown: ["login", "quota", "kimi MCP flag", "host config home", "review completion"],
        hosts: { claude: { executable: "worktree only" }, codex: { executable: "found", reporting: "mcp" },
          kimi: { executable: "missing" } } } });
    const text = host(path, repo, "--pr", "3", "--worktree");
    expect(text.stdout).toBe([
      "host: codex", "model: unknown", "reason: fallback", "  claude: unavailable",
      "preview: worktree-aware, no reviewer started",
      "  claude: executable worktree only", "  codex: executable found, reporting mcp", "  kimi: executable missing",
      "unknown: login, quota, kimi MCP flag, host config home, review completion", ""].join("\n"));
    expect(text.stdout + aware.stdout).not.toMatch(/complete[ds]? review|review (?:will )?complete[ds]?|completed/);
    expect(existsSync(started)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("arev host --worktree names a missing MCP prerequisite on the chosen host without switching, and Kimi's fallback (#241 AC2)", () => {
  const { root, repo, bin, started, tool, host } = previewRepo();
  try {
    tool(bin, "claude");
    tool(bin, "codex");
    tool(bin, "kimi");
    const path = `${bin}:/usr/bin:/bin`;
    for (const [pr, chosen] of [["1", "codex"], ["3", "claude"]] as const) {
      const plain = JSON.parse(host(path, repo, "--pr", pr, "--json").stdout);
      const aware = host(path, repo, "--pr", pr, "--worktree", "--json");
      // The runner's own choice, refused on that host, never moved to kimi.
      expect(aware.code).toBe(1);
      const json = JSON.parse(aware.stdout);
      expect(json.host).toBe(plain.host);
      expect(json.host).toBe(chosen);
      expect(json.preview.run).toBe("refused");
      expect(json.next).toContain("put the installed arev command on PATH outside this worktree");
    }
    const json = JSON.parse(host(path, repo, "--pr", "2", "--worktree", "--json").stdout);
    expect(json.host).toBe("kimi");
    expect(json.preview.hosts).toEqual({ claude: { executable: "found", reporting: "missing arev for mcp" },
      codex: { executable: "found", reporting: "missing arev for mcp" },
      kimi: { executable: "found", reporting: "printed report, or refused if kimi has an MCP flag (unknown)" } });
    expect(json.preview.run).toBeUndefined();
    tool(bin, "arev");
    expect(JSON.parse(host(path, repo, "--pr", "2", "--worktree", "--json").stdout).preview.hosts.kimi)
      .toEqual({ executable: "found", reporting: "mcp or printed report (unknown)" });
    // Nothing eligible: exit 1 and a next step, still with nothing started.
    const none = host("/usr/bin:/bin", repo, "--pr", "3", "--worktree");
    expect(none.code).toBe(1);
    expect(none.stdout).toContain("host: none");
    expect(none.stdout).toContain("next: put one of claude, codex, kimi and arev on PATH outside this worktree");
    expect(existsSync(started)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("arev host keeps its default output outside Git, and --worktree needs a repository (#241 AC2)", () => {
  const { root, bin, tool, host } = previewRepo();
  try {
    tool(bin, "codex");
    const outside = join(root, "outside");
    mkdirSync(outside);
    const plain = host(`${bin}:/usr/bin:/bin`, outside, "--pr", "1", "--json");
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.stdout)).toEqual({ host: "codex", reason: "rotation", considered: [], model: "unknown" });
    const aware = host(`${bin}:/usr/bin:/bin`, outside, "--pr", "1", "--worktree");
    expect(aware.code).not.toBe(0);
    expect(aware.stdout).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Issue #247: the refused preview in text, and --json with no eligible host, on the same fake-PATH fixture.
test("arev host --worktree text output names the refused run, its next step and exits 1 (#247)", () => {
  const { root, repo, bin, started, tool, host } = previewRepo();
  try {
    tool(bin, "claude");
    tool(bin, "codex");
    tool(bin, "kimi");
    const text = host(`${bin}:/usr/bin:/bin`, repo, "--pr", "1", "--worktree");
    expect(text.code).toBe(1);
    const lines = text.stdout.split("\n");
    expect(lines[0]).toBe("host: codex");
    expect(lines).toContain("run: refused for codex, missing arev for mcp");
    expect(lines).toContain("next: put the installed arev command on PATH outside this worktree: arev run would refuse codex, never switch hosts");
    expect(lines.indexOf("run: refused for codex, missing arev for mcp")).toBeLessThan(lines.findIndex(line => line.startsWith("next: ")));
    expect(existsSync(started)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("arev host --worktree --json with no eligible host names none, the next step and exits 1 (#247)", () => {
  const { root, repo, started, host } = previewRepo();
  try {
    const result = host("/usr/bin:/bin", repo, "--pr", "3", "--worktree", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      reason: "blocked: no review host can run",
      considered: [{ host: "claude", skipped: "unavailable" }, { host: "codex", skipped: "unavailable" }, { host: "kimi", skipped: "unavailable" }],
      next: "put one of claude, codex, kimi and arev on PATH outside this worktree and drop it from --unavailable, then run arev host --worktree again",
      preview: { started: "none", unknown: ["login", "quota", "kimi MCP flag", "host config home", "review completion"],
        hosts: { claude: { executable: "missing" }, codex: { executable: "missing" }, kimi: { executable: "missing" } } },
    });
    expect(existsSync(started)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Issue #286: a host whose quota ran out stays out of default rotation until its cooldown ends.
test("cooldownUntil takes a future duration or an ISO time and nothing else (#286 AC3)", () => {
  const now = Date.parse("2026-12-17T00:00:00Z");
  expect(cooldownUntil("30m", now)).toBe(now + 30 * 60_000);
  expect(cooldownUntil("5h", now)).toBe(now + 5 * 3_600_000);
  expect(cooldownUntil("7d", now)).toBe(now + 7 * 86_400_000);
  expect(cooldownUntil("2026-12-24T09:00:00Z", now)).toBe(Date.parse("2026-12-24T09:00:00Z"));
  expect(cooldownUntil("2026-12-24T18:00+09:00", now)).toBe(Date.parse("2026-12-24T09:00:00Z"));
  // A real calendar day with a zone, nothing Date.parse would roll over or read loosely.
  for (const bad of ["0h", "5", "h", "-1h", "5w", "1.5h", "tomorrow", "1734000000", "2026-13-45", "2027-02-31T09:00:00Z",
    "2026-12-24", "2026-12-24T09:00:00", "2026-12-24T09:00:00Z (note)", "9999-12-31T23:59:59-05:00"]) {
    expect(cooldownUntil(bad, now)).toBeUndefined();
  }
});

test("quotaExhausted reads only the last Kimi turn in a real session wire log (#286 AC1)", () => {
  const home = temp("arev-kimi-quota-");
  try {
    const event = readFileSync(join(import.meta.dir, "fixtures", "kimi-quota", "wire.jsonl"), "utf8");
    const wire = join(home, "sessions", "wd_x", "session_y", "agents", "main");
    mkdirSync(wire, { recursive: true });
    expect(quotaExhausted("kimi", home)).toBe(false);
    writeFileSync(join(wire, "wire.jsonl"), '{"type":"turn.begin"}\n' + event);
    expect(quotaExhausted("kimi", home)).toBe(true);
    // The marker belongs to Kimi alone, and a later turn that ended normally supersedes it.
    expect(quotaExhausted("codex", home)).toBe(false);
    expect(quotaExhausted("kimi", undefined)).toBe(false);
    writeFileSync(join(wire, "wire.jsonl"), event + '{"type":"turn.ended","reason":"completed"}\n');
    expect(quotaExhausted("kimi", home)).toBe(false);
    // Key order and spacing do not matter: the parsed record decides, in either direction.
    writeFileSync(join(wire, "wire.jsonl"), event + '{"agentId":"main", "type": "turn.ended","reason":"completed"}\n');
    expect(quotaExhausted("kimi", home)).toBe(false);
    writeFileSync(join(wire, "wire.jsonl"), event.replace('{"type":"turn.ended"', '{ "type": "turn.ended"'));
    expect(quotaExhausted("kimi", home)).toBe(true);
    // A failed turn for any other error is not a quota marker.
    writeFileSync(join(wire, "wire.jsonl"), event.replace("APIProviderQuotaExhaustedError", "APIConnectionError"));
    expect(quotaExhausted("kimi", home)).toBe(false);
    // A second session in the same home makes the run ambiguous: nothing is attributed.
    const other = join(home, "sessions", "wd_x", "session_z", "agents", "main");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "wire.jsonl"), event.replace("APIProviderQuotaExhaustedError", "APIConnectionError"));
    writeFileSync(join(wire, "wire.jsonl"), event);
    expect(quotaExhausted("kimi", home)).toBe(false);
    // So does one whose log is empty or has not ended a turn: the session count decides, not what each log holds.
    writeFileSync(join(other, "wire.jsonl"), '{"type":"turn.begin"}\n');
    expect(quotaExhausted("kimi", home)).toBe(false);
    rmSync(join(other, "wire.jsonl"));
    expect(quotaExhausted("kimi", home)).toBe(false);
    rmSync(join(home, "sessions", "wd_x", "session_z"), { recursive: true });
    expect(quotaExhausted("kimi", home)).toBe(true);
    // A listing that cannot be read could hide a session: nothing is attributed then either.
    const hidden = join(home, "sessions", "wd_y");
    mkdirSync(join(hidden, "session_w"), { recursive: true });
    chmodSync(hidden, 0o000);
    try { expect(quotaExhausted("kimi", home)).toBe(false); }
    finally { chmodSync(hidden, 0o755); }
    rmSync(hidden, { recursive: true });
    expect(quotaExhausted("kimi", home)).toBe(true);
    // Earlier traffic past the read limit cannot hide the last turn: only the tail is read.
    writeFileSync(join(wire, "wire.jsonl"), `{"type":"turn.begin","pad":"${"x".repeat(2 * 1024 * 1024)}"}\n` + event);
    expect(quotaExhausted("kimi", home)).toBe(true);
    // Nor is a home that is itself a link to another home.
    const linkedHome = temp("arev-kimi-linked-");
    try {
      rmSync(linkedHome, { recursive: true });
      symlinkSync(home, linkedHome);
      expect(quotaExhausted("kimi", linkedHome)).toBe(false);
    } finally { rmSync(linkedHome, { force: true }); }
    // A linked `main` inside a real session is not followed either.
    const elsewhere = temp("arev-kimi-elsewhere-");
    try {
      writeFileSync(join(elsewhere, "wire.jsonl"), event);
      rmSync(wire, { recursive: true });
      symlinkSync(elsewhere, wire);
      expect(quotaExhausted("kimi", home)).toBe(false);
    } finally { rmSync(elsewhere, { recursive: true, force: true }); }
    // A session reached through a symlink is not read: the reviewer could point it anywhere.
    rmSync(join(home, "sessions"), { recursive: true });
    const outside = temp("arev-kimi-outside-");
    try {
      mkdirSync(join(outside, "session_z", "agents", "main"), { recursive: true });
      writeFileSync(join(outside, "session_z", "agents", "main", "wire.jsonl"), event);
      mkdirSync(join(home, "sessions"));
      symlinkSync(outside, join(home, "sessions", "wd_link"));
      expect(quotaExhausted("kimi", home)).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("arev host cooldown sets and clears a cooldown that arev host then skips (#286 AC2, AC3)", () => {
  const hub = temp("arev-cooldown-hub-"), bin = temp("arev-cooldown-bin-");
  try {
    for (const host of HOST_ORDER) writeFileSync(join(bin, host), "#!/bin/sh\n", { mode: 0o755 });
    const env = { AGENTHUB_HOME: hub, PATH: bin };
    const set = run(env, "host", "cooldown", "kimi", "--until", "2h");
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toMatch(/^cooldown: kimi until \d{4}-\d{2}-\d{2}T/);
    // 449 % 3 = 2: kimi first, under cooldown, so the rotation falls through to claude.
    const json = JSON.parse(run(env, "host", "--pr", "449", "--implementer", "codex", "--json").stdout);
    expect(json).toMatchObject({ host: "claude", reason: "fallback",
      considered: [{ host: "kimi", skipped: "cooldown", until: expect.any(String) }],
      cooldowns: [{ host: "kimi", source: "manual", since: expect.any(String), until: expect.any(String) }] });
    const text = run(env, "host", "--pr", "449", "--implementer", "codex").stdout;
    expect(text).toContain("  kimi: cooldown until ");
    expect(text).toContain("cooldown: kimi until ");
    // A selection the cooled host is not part of is not told to clear it.
    const unrelated = run(env, "host", "--pr", "449", "--implementer", "qwen", "--hosts", "claude", "--unavailable", "claude", "--json");
    expect(JSON.parse(unrelated.stdout).next).not.toContain("cooldown");
    // With every other host gone too, the blocked answer says how to end the cooldown.
    const blocked = run(env, "host", "--pr", "449", "--implementer", "codex", "--unavailable", "claude,codex", "--json");
    expect(blocked.code).not.toBe(0);
    expect(JSON.parse(blocked.stdout).next).toContain("arev host cooldown kimi --clear");
    expect(run(env, "host", "cooldown", "kimi", "--clear")).toMatchObject({ code: 0, stdout: "cooldown: kimi cleared\n" });
    const cleared = JSON.parse(run(env, "host", "--pr", "449", "--implementer", "codex", "--json").stdout);
    expect(cleared).toMatchObject({ host: "kimi", reason: "rotation" });
    expect(cleared.cooldowns).toBeUndefined();
  } finally {
    rmSync(hub, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("an expired cooldown is ignored, left in place by a read, and dropped by the next write (#286 AC2)", () => {
  const hub = temp("arev-cooldown-hub-"), bin = temp("arev-cooldown-bin-");
  try {
    for (const host of HOST_ORDER) writeFileSync(join(bin, host), "#!/bin/sh\n", { mode: 0o755 });
    const file = join(hub, "review", "host-cooldown.json");
    mkdirSync(join(hub, "review"), { recursive: true });
    const expired = { host: "kimi", since: "2026-01-01T00:00:00.000Z", until: "2026-01-01T05:00:00.000Z", source: "observed" };
    const active = { host: "claude", since: "2026-01-01T00:00:00.000Z", until: "2999-01-01T00:00:00.000Z", source: "manual" };
    // A hand edit that is not arev's own ISO form is dropped, never echoed: here a parenthesized line break.
    const edited = { host: "codex", since: "2026-01-01T00:00:00.000Z", until: "2999-01-01T00:00:00Z (x\ny)", source: "manual" };
    writeFileSync(file, JSON.stringify([expired, active, edited]));
    const json = JSON.parse(run({ AGENTHUB_HOME: hub, PATH: bin }, "host", "--pr", "449", "--implementer", "codex", "--json").stdout);
    expect(json).toMatchObject({ host: "kimi", reason: "rotation", cooldowns: [{ host: "claude" }] });
    // The preview never writes: the file is as it was.
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([expired, active, edited]);
    expect(run({ AGENTHUB_HOME: hub }, "host", "cooldown", "codex", "--until", "1h").code).toBe(0);
    expect((JSON.parse(readFileSync(file, "utf8")) as { host: string }[]).map(entry => entry.host)).toEqual(["claude", "codex"]);
    // An unreadable or malformed file is treated as no cooldown.
    writeFileSync(file, "not json");
    expect(JSON.parse(run({ AGENTHUB_HOME: hub, PATH: bin }, "host", "--pr", "449", "--implementer", "codex", "--json").stdout))
      .toMatchObject({ host: "kimi", reason: "rotation" });
  } finally {
    rmSync(hub, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("arev host cooldown refuses an unknown host, a past time and a missing or doubled choice (#286 AC3)", () => {
  const hub = temp("arev-cooldown-hub-");
  try {
    const env = { AGENTHUB_HOME: hub };
    for (const args of [["qwen", "--until", "2h"], ["pi", "--until", "1h"], ["kimi", "--until", "2020-01-01T00:00:00Z"], ["kimi", "--until", "soon"],
      ["kimi"], ["kimi", "--until", "2h", "--clear"], ["--until", "2h"], ["kimi", "codex", "--clear"],
      ["kimi", "--until", "7d", "--until", "30m"], ["kimi", "--clear", "--clear"]]) {
      const result = run(env, "host", "cooldown", ...args);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.stdout).toBe("");
    }
    expect(existsSync(join(hub, "review", "host-cooldown.json"))).toBe(false);
  } finally { rmSync(hub, { recursive: true, force: true }); }
});

test("concurrent cooldown writes always leave a parseable file (#286 AC5)", async () => {
  const hub = temp("arev-cooldown-hub-");
  try {
    const env = { ...process.env, AGENTHUB_HOME: hub };
    const writers = Array.from({ length: 8 }, (_, i) => Bun.spawn([process.execPath, resolve(import.meta.dir, "../bin/arev.js"),
      "host", "cooldown", HOST_ORDER[i % 3]!, ...(i % 4 === 3 ? ["--clear"] : ["--until", `${i + 1}h`])], { cwd: hub, env, stdout: "ignore", stderr: "ignore" }));
    expect(await Promise.all(writers.map(writer => writer.exited))).toEqual(Array(8).fill(0));
    const entries = JSON.parse(readFileSync(join(hub, "review", "host-cooldown.json"), "utf8")) as { host: string }[];
    expect(Array.isArray(entries)).toBe(true);
    expect(entries.every(entry => HOST_ORDER.includes(entry.host))).toBe(true);
    expect(readdirSync(join(hub, "review")).filter(name => name.endsWith(".tmp"))).toEqual([]);
  } finally { rmSync(hub, { recursive: true, force: true }); }
});

test("a cooldown is never written inside the current worktree (#286)", () => {
  const repo = temp("arev-cooldown-repo-");
  try {
    expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
    const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/arev.js"), "host", "cooldown", "kimi", "--until", "2h"],
      { cwd: repo, env: { ...process.env, AGENTHUB_HOME: join(repo, "hub"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("the host cooldown is never kept there");
    expect(existsSync(join(repo, "hub"))).toBe(false);
    // A home linked into a checkout git cannot read is checked where it really is: only there is its `.git` found.
    const broken = temp("arev-cooldown-broken-"), link = join(tmpdir(), `arev-cooldown-link-${process.pid}`);
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent/gitdir\n");
    mkdirSync(join(broken, "sub"));
    symlinkSync(join(broken, "sub"), link);
    try {
      const linked = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/arev.js"), "host", "cooldown", "kimi", "--until", "2h"],
        { cwd: tmpdir(), env: { ...process.env, AGENTHUB_HOME: link } });
      expect(linked.exitCode).toBe(1);
      expect(linked.stderr.toString()).toContain("so where the host cooldown lives cannot be checked");
      expect(existsSync(join(broken, "sub", "review"))).toBe(false);
    } finally {
      rmSync(link, { force: true });
      rmSync(broken, { recursive: true, force: true });
    }
    // Run from outside the checkout, the file's own place is still checked.
    const outside = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/arev.js"), "host", "cooldown", "kimi", "--until", "2h"],
      { cwd: tmpdir(), env: { ...process.env, AGENTHUB_HOME: join(repo, "hub"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    expect(outside.exitCode).toBe(1);
    expect(outside.stderr.toString()).toContain("the host cooldown is never kept there");
    expect(existsSync(join(repo, "hub"))).toBe(false);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a cooldown write fails closed in a checkout git cannot read, and its I/O errors name no raw path (#286)", () => {
  const repo = temp("arev-cooldown-repo-"), hub = temp("arev-cooldown-hub-");
  try {
    // A `.git` git cannot follow: the containment check cannot be answered, so nothing is written.
    writeFileSync(join(repo, ".git"), "gitdir: /nonexistent/gitdir\n");
    const noGit = Bun.spawnSync([process.execPath, resolve(import.meta.dir, "../bin/arev.js"), "host", "cooldown", "kimi", "--until", "2h"],
      { cwd: repo, env: { ...process.env, AGENTHUB_HOME: join(repo, "hub") } });
    expect(noGit.exitCode).toBe(1);
    expect(noGit.stderr.toString()).toContain("so where the host cooldown lives cannot be checked");
    expect(existsSync(join(repo, "hub"))).toBe(false);
    // A review directory that cannot be created is a refusal with a screened path, not the system error.
    writeFileSync(join(hub, "review"), "a file where the directory goes");
    const blocked = run({ AGENTHUB_HOME: hub }, "host", "cooldown", "kimi", "--until", "2h");
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("Cannot write the host cooldown file");
    expect(blocked.stderr).not.toContain("ENOTDIR");
    // A directory where the file goes: the refusal, and no temporary file left behind.
    rmSync(join(hub, "review"));
    mkdirSync(join(hub, "review", "host-cooldown.json"), { recursive: true });
    expect(run({ AGENTHUB_HOME: hub }, "host", "cooldown", "kimi", "--until", "2h").code).toBe(1);
    expect(readdirSync(join(hub, "review"))).toEqual(["host-cooldown.json"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(hub, { recursive: true, force: true });
  }
});

test("a cooldown that blocks the same-family fallback is named with its end (#286)", () => {
  const hub = temp("arev-cooldown-hub-"), bin = temp("arev-cooldown-bin-");
  try {
    writeFileSync(join(bin, "kimi"), "#!/bin/sh\n", { mode: 0o755 });
    const env = { AGENTHUB_HOME: hub, PATH: bin };
    expect(run(env, "host", "--pr", "449", "--implementer", "kimi", "--json").stdout).toContain('"same-family fallback"');
    expect(run(env, "host", "cooldown", "kimi", "--until", "2h").code).toBe(0);
    const json = JSON.parse(run(env, "host", "--pr", "449", "--implementer", "kimi", "--json").stdout);
    expect(json.host).toBeUndefined();
    expect(json.considered.at(-1)).toEqual({ host: "kimi", skipped: "cooldown", until: json.cooldowns[0].until });
    expect(json.next).toContain("arev host cooldown kimi --clear");
    // Named in --unavailable, the cooled host keeps that reason, and the advice says the list alone will not free it.
    const listed = JSON.parse(run(env, "host", "--pr", "449", "--implementer", "qwen", "--hosts", "kimi", "--unavailable", "kimi", "--json").stdout);
    expect(listed.considered).toEqual([{ host: "kimi", skipped: "unavailable" }]);
    expect(listed.next).toContain(`kimi is also under a quota cooldown until ${listed.cooldowns[0].until}, so once available it waits that out or needs arev host cooldown kimi --clear`);
    // So does the implementer named in --unavailable, whose same-family fallback the list blocks first.
    const own = JSON.parse(run(env, "host", "--pr", "449", "--implementer", "kimi", "--hosts", "kimi", "--unavailable", "kimi", "--json").stdout);
    expect(own.next).toContain("kimi is also under a quota cooldown until ");
  } finally {
    rmSync(hub, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a selection blocked only by cooldowns names waiting, not PATH (#288)", () => {
  const hub = temp("arev-cooldown-only-hub-"), bin = temp("arev-cooldown-only-bin-");
  try {
    writeFileSync(join(bin, "kimi"), "#!/bin/sh\n", { mode: 0o755 });
    const env = { AGENTHUB_HOME: hub, PATH: bin };
    expect(run(env, "host", "cooldown", "kimi", "--until", "2h").code).toBe(0);
    const json = run(env, "host", "--pr", "449", "--implementer", "codex", "--hosts", "kimi", "--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout).next)
      .toBe("wait for the quota cooldown to end, or end a cooldown early with arev host cooldown kimi --clear, then run arev host again");
    // A host that is missing as well still gets the PATH step first.
    const missing = JSON.parse(run(env, "host", "--pr", "449", "--implementer", "qwen", "--hosts", "kimi,claude", "--json").stdout);
    expect(missing.next).toStartWith("put one of kimi, claude on PATH");
  } finally {
    rmSync(hub, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("a link or a pipe at the cooldown path reads as no cooldown, without blocking (#288)", () => {
  const hub = temp("arev-cooldown-read-"), saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = hub;
  try {
    const file = join(hub, "review", "host-cooldown.json"), outside = join(hub, "outside.json");
    mkdirSync(dirname(file), { recursive: true });
    const until = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(outside, JSON.stringify([{ host: "kimi", since: new Date().toISOString(), until, source: "manual" }]));
    symlinkSync(outside, file);
    expect(activeCooldowns().size).toBe(0);
    rmSync(file);
    expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0);
    expect(activeCooldowns().size).toBe(0);
    rmSync(file);
    renameSync(outside, file);
    expect([...activeCooldowns().keys()]).toEqual(["kimi"]);
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
    rmSync(hub, { recursive: true, force: true });
  }
});

test("a cooldown file over its limit reads as no cooldown, also when it grows after the check (#343)", () => {
  const hub = temp("arev-cooldown-size-"), saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = hub;
  const realFstat = fs.fstatSync;
  try {
    const file = join(hub, "review", "host-cooldown.json"), limit = 64 * 1024;
    mkdirSync(dirname(file), { recursive: true });
    const text = JSON.stringify([{ host: "kimi", since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString(), source: "manual" }]);
    writeFileSync(file, text.padEnd(limit));
    expect([...activeCooldowns().keys()]).toEqual(["kimi"]);
    writeFileSync(file, text.padEnd(limit + 1));
    expect(activeCooldowns().size).toBe(0);
    writeFileSync(file, text);
    let grown = 0;
    const spy = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      const stat = realFstat(fd);
      if (grown === 0) { writeFileSync(file, text.padEnd(limit + 1)); grown += 1; }
      return stat;
    }) as typeof fs.fstatSync);
    try { expect(activeCooldowns().size).toBe(0); } finally { spy.mockRestore(); }
    expect(grown).toBe(1);
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
    rmSync(hub, { recursive: true, force: true });
  }
});

test("a cooldown file swapped after its descriptor is checked is read as it was (#290)", () => {
  const hub = temp("arev-cooldown-swap-"), saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = hub;
  const realFstat = fs.fstatSync;
  try {
    const file = join(hub, "review", "host-cooldown.json"), replacement = join(hub, "replacement.json");
    mkdirSync(dirname(file), { recursive: true });
    const entry = (host: string) => [{ host, since: new Date().toISOString(), until: new Date(Date.now() + 3_600_000).toISOString(), source: "manual" }];
    writeFileSync(file, JSON.stringify(entry("kimi")));
    writeFileSync(replacement, JSON.stringify(entry("codex")));
    let swapped = 0;
    // The path changes right after the check: a reader that reopens the path would see codex, one that keeps the checked
    // descriptor still sees kimi.
    const spy = spyOn(fs, "fstatSync").mockImplementation(((fd: number) => {
      const stat = realFstat(fd);
      if (swapped === 0) { renameSync(replacement, file); swapped += 1; }
      return stat;
    }) as typeof fs.fstatSync);
    try { expect([...activeCooldowns().keys()]).toEqual(["kimi"]); } finally { spy.mockRestore(); }
    expect(swapped).toBe(1);
    expect([...activeCooldowns().keys()]).toEqual(["codex"]);
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
    rmSync(hub, { recursive: true, force: true });
  }
});

test("issue 286: a clear tied to the entry seen keeps one set since, and the advice names arev where it is needed", () => {
  const hub = mkdtempSync(join(tmpdir(), "arev-cooldown-seen-")), saved = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = hub;
  try {
    const now = Date.parse("2027-01-01T00:00:00.000Z"), since = new Date(now).toISOString();
    const seen = setCooldown(tmpdir(), "codex", { since, until: new Date(now + 2 * 3_600_000).toISOString(), source: "manual" }, now)!;
    const later = setCooldown(tmpdir(), "codex", { since, until: new Date(now + 7 * 86_400_000).toISOString(), source: "manual" }, now)!;
    expect(setCooldown(tmpdir(), "codex", undefined, now, seen)).toEqual(later);
    expect(activeCooldowns(now).get("codex")).toEqual(later);
    expect(setCooldown(tmpdir(), "codex", undefined, now, later)).toBeUndefined();
    expect(activeCooldowns(now).has("codex")).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved;
    rmSync(hub, { recursive: true, force: true });
  }
  expect(cooldownAdvice([], HOST_ORDER, new Map())).toBe("");
  expect(cooldownAdvice([{ host: "kimi", needsArev: false }, { host: "codex", needsArev: true }], HOST_ORDER, new Map())).toBe(
    ", or end a cooldown early with arev host cooldown kimi --clear or arev host cooldown codex --clear together with the installed arev command on PATH outside this worktree");
});
