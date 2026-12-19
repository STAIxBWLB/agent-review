import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { launcherWarning, setupCommand, setupHosts } from "../src/setup.ts";
import { fixture } from "./packet-fixture.ts";

const HOST_VARS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIMI_CODE_HOME", "PI_CODING_AGENT_DIR", "QWEN_HOME", "JCODE_HOME", "AGENTHUB_HOME", "AGENT_SUITE_HOME", "ORCA_USER_DATA_PATH", "HOME"];
const cleanup: string[] = [];
const saved = new Map<string, string | undefined>();
let home = "", state = "";

beforeEach(() => {
  for (const key of HOST_VARS) saved.set(key, process.env[key]);
  home = mkdtempSync(join(tmpdir(), "arev-setup-home-"));
  state = mkdtempSync(join(tmpdir(), "arev-setup-state-"));
  cleanup.push(home, state);
  for (const key of HOST_VARS) delete process.env[key];
  process.env.HOME = home;
  process.env.AGENTHUB_HOME = state;
});

afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

const write = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

/** The receipts this run left, under the temporary state directory rather than the real one. */
const receipts = (): string[] => {
  const dir = join(state, "setup");
  return existsSync(dir) ? readdirSync(dir) : [];
};

test("a preview writes nothing at all", () => {
  expect(setupCommand(home, ["claude"])).toBe(0);
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
  expect(existsSync(join(home, ".claude"))).toBe(false);
  expect(receipts()).toEqual([]);
});

test("--apply registers the server beside what the file already had, and --undo restores its bytes", () => {
  const config = join(home, ".claude.json");
  const before = `{\n  "theme": "dark",\n  "mcpServers": { "other": { "command": "other" } }\n}\n`;
  write(config, before);
  expect(setupCommand(home, ["claude", "--apply"])).toBe(0);
  const applied = JSON.parse(readFileSync(config, "utf8")) as { theme: string; mcpServers: Record<string, { command?: string; args?: string[] }> };
  expect(applied.theme).toBe("dark");
  expect(applied.mcpServers.other).toEqual({ command: "other" });
  expect(applied.mcpServers.arev).toMatchObject({ command: "arev", args: ["mcp"] });
  expect(existsSync(join(home, ".claude", "skills", "arev-review", "SKILL.md"))).toBe(true);
  expect(receipts()).toHaveLength(1);

  expect(setupCommand(home, ["claude", "--undo"])).toBe(0);
  expect(readFileSync(config, "utf8")).toBe(before);
  expect(existsSync(join(home, ".claude", "skills", "arev-review"))).toBe(false);
  expect(receipts()).toEqual([]);
});

test("a host created from nothing is removed by --undo, not left as an empty file", () => {
  expect(setupCommand(home, ["kimi", "--apply"])).toBe(0);
  const config = join(home, ".kimi-code", "mcp.json");
  expect(existsSync(config)).toBe(true);
  expect((JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers.arev).toBeDefined();
  expect(setupCommand(home, ["kimi", "--undo"])).toBe(0);
  expect(existsSync(config)).toBe(false);
  expect(existsSync(join(home, ".kimi-code"))).toBe(false);
});

test("codex is TOML under mcp_servers, and jcode keys its servers under `servers`", () => {
  expect(setupCommand(home, ["codex", "--apply"])).toBe(0);
  const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
  expect(toml).toContain("[mcp_servers.arev]");
  expect(toml).toContain("args = [");

  expect(setupCommand(home, ["jcode", "--apply"])).toBe(0);
  const jcode = JSON.parse(readFileSync(join(home, ".jcode", "mcp.json"), "utf8")) as Record<string, unknown>;
  expect(Object.keys(jcode)).toEqual(["servers"]);
  expect((jcode.servers as Record<string, unknown>).arev).toBeDefined();
});

test("agy registers into the workspace, and the table follows each host's own directory variable", () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "arev-setup-qwen-"));
  cleanup.push(elsewhere);
  process.env.QWEN_HOME = elsewhere;
  expect(setupHosts(home).qwen.config).toBe(join(elsewhere, "settings.json"));
  expect(setupHosts(home).agy.config).toBe(join(home, ".agents", "mcp_config.json"));
});

test("an Orca Claude profile previews the personal MCP config and skill directory", () => {
  process.env.CLAUDE_CONFIG_DIR = join(home, "Library", "Application Support", "orca", "claude-profiles", "example", "home");
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(setupCommand(home, ["claude"])).toBe(0);
    expect(log.mock.calls[0]?.[0]).toContain(join(home, ".claude.json"));
    const preview = log.mock.calls.flat().join("\n");
    expect(preview).toContain(join(home, ".claude", "skills"));
    expect(preview).not.toContain(process.env.CLAUDE_CONFIG_DIR);
  } finally {
    log.mockRestore();
  }
});

test.each(["codex-accounts/example/home", "codex-runtime-home/home"])(
  "Orca Codex profile %s uses the personal MCP config and skill directory", profile => {
    const orca = join(home, "custom-orca");
    process.env.ORCA_USER_DATA_PATH = orca;
    process.env.CODEX_HOME = join(orca, profile);
    const target = setupHosts(home).codex;
    expect(target.config).toBe(join(home, ".codex", "config.toml"));
    expect(target.skills).toBe(join(home, ".codex", "skills"));
  },
);

test("managed Claude apply and undo use the personal config and skill directory", () => {
  const orca = join(home, "custom-orca");
  const profile = join(orca, "claude-profiles", "example", "home");
  process.env.ORCA_USER_DATA_PATH = orca;
  process.env.CLAUDE_CONFIG_DIR = profile;
  const source = join(home, ".claude", "skills", "arev-review", "SKILL.md");
  expect(setupCommand(home, ["claude", "--apply"])).toBe(0);
  expect(existsSync(source)).toBe(true);
  expect(existsSync(profile)).toBe(false);
  expect(setupCommand(home, ["claude", "--undo"])).toBe(0);
  expect(existsSync(source)).toBe(false);
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
});

test("undo can still find a receipt for a Claude profile configured before the redirect", () => {
  const orca = join(home, "custom-orca");
  const profile = join(orca, "claude-profiles", "example", "home");
  const config = join(profile, ".claude.json");
  process.env.CLAUDE_CONFIG_DIR = profile;
  write(config, "{}");
  expect(setupCommand(home, ["claude", "--apply"])).toBe(0);
  process.env.ORCA_USER_DATA_PATH = orca;
  expect(setupCommand(home, ["claude", "--undo"])).toBe(0);
  expect(readFileSync(config, "utf8")).toBe("{}");
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
});

test("a suite-owned Claude entry refuses apply without writing any files", () => {
  const suite = join(state, "custom-suite");
  process.env.AGENT_SUITE_HOME = suite;
  const file = join(fs.realpathSync(home), ".claude.json");
  const key = createHash("sha256").update(JSON.stringify([file, "arev"])).digest("hex");
  const image = { bytes: null, mode: null };
  write(join(suite, "receipts", `entry-${key}.json`), JSON.stringify({
    version: 1, host: "claude", file, name: "arev", owner: "asuite", intent: "0".repeat(64), before: image, after: image,
  }));
  const before = snapshot(state);
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(setupCommand(home, ["claude", "--apply"])).not.toBe(0);
    expect(error.mock.calls.flat().join(" ")).toContain("run asuite sync");
    expect(readdirSync(home)).toEqual([]);
    expect(snapshot(state)).toEqual(before);
  } finally {
    error.mockRestore();
  }
});

test("an unknown host, two modes at once, and an undo with no receipt are refused by name", () => {
  expect(setupCommand(home, ["cursor", "--apply"])).toBe(1);
  expect(setupCommand(home, ["claude", "--apply", "--undo"])).toBe(1);
  expect(setupCommand(home, ["qwen", "--undo"])).toBe(1);
  expect(setupCommand(home, [])).toBe(1);
});

test("a config this command cannot read is never rewritten", () => {
  const config = join(home, ".pi", "agent", "mcp.json");
  write(config, "{ not json");
  expect(setupCommand(home, ["pi", "--apply"])).toBe(1);
  expect(readFileSync(config, "utf8")).toBe("{ not json");
});

test("a second --apply is refused, so the later --undo still restores the original bytes", () => {
  const config = join(home, ".claude.json");
  const before = `{\n  "theme": "dark"\n}\n`;
  write(config, before);
  expect(setupCommand(home, ["claude", "--apply"])).toBe(0);
  // Re-applying would record the applied bytes as the original, and the undo would then restore the registration.
  expect(setupCommand(home, ["claude", "--apply"])).toBe(1);
  expect(setupCommand(home, ["claude", "--undo"])).toBe(0);
  expect(readFileSync(config, "utf8")).toBe(before);
});

test("an edit made after --apply is not overwritten, by --undo or by another --apply", () => {
  expect(setupCommand(home, ["kimi", "--apply"])).toBe(0);
  const config = join(home, ".kimi-code", "mcp.json");
  const edited = `${readFileSync(config, "utf8")}MINE\n`;
  write(config, edited);
  expect(setupCommand(home, ["kimi", "--undo"])).toBe(1);
  expect(readFileSync(config, "utf8")).toBe(edited);
  expect(receipts()).toHaveLength(1);
  expect(setupCommand(home, ["kimi", "--apply"])).toBe(1);
  expect(readFileSync(config, "utf8")).toBe(edited);
});

test("each workspace keeps its own agy registration, and undo takes out only its own", () => {
  const first = mkdtempSync(join(tmpdir(), "arev-setup-ws-a-"));
  const second = mkdtempSync(join(tmpdir(), "arev-setup-ws-b-"));
  cleanup.push(first, second);
  expect(setupCommand(first, ["agy", "--apply"])).toBe(0);
  expect(setupCommand(second, ["agy", "--apply"])).toBe(0);
  // One receipt per config path: a single receipt for both would undo only the last workspace.
  expect(receipts()).toHaveLength(2);

  expect(setupCommand(first, ["agy", "--undo"])).toBe(0);
  expect(existsSync(join(first, ".agents", "mcp_config.json"))).toBe(false);
  const kept = JSON.parse(readFileSync(join(second, ".agents", "mcp_config.json"), "utf8")) as { mcpServers: Record<string, unknown> };
  expect(kept.mcpServers.arev).toBeDefined();
  expect(receipts()).toHaveLength(1);
});

test("a skill file that is already there is refused before anything is written", () => {
  const installed = join(home, ".claude", "skills", "arev-review", "SKILL.md");
  write(installed, "my own skill\n");
  expect(setupCommand(home, ["claude", "--apply"])).toBe(1);
  // Nothing was replaced and nothing was registered: the refusal comes before the first write.
  expect(readFileSync(installed, "utf8")).toBe("my own skill\n");
  expect(existsSync(join(home, ".claude.json"))).toBe(false);
  expect(receipts()).toEqual([]);
});

test("an arev entry arev setup did not write is not adopted", () => {
  const config = join(home, ".qwen", "settings.json");
  const before = JSON.stringify({ mcpServers: { arev: { command: "theirs" } } });
  write(config, before);
  expect(setupCommand(home, ["qwen", "--apply"])).toBe(1);
  // Adoption would let a later undo restore or delete bytes this command never owned.
  expect(readFileSync(config, "utf8")).toBe(before);
  expect(receipts()).toEqual([]);
});

test("a receipt path that is not a directory is refused before anything is written", () => {
  write(join(state, "setup"), "not a directory\n");
  expect(setupCommand(home, ["kimi", "--apply"])).toBe(1);
  expect(existsSync(join(home, ".kimi-code"))).toBe(false);
});

test("a receipt that cannot be written takes the registration back", () => {
  const receiptDirectory = join(state, "setup");
  mkdirSync(receiptDirectory, { recursive: true });
  chmodSync(receiptDirectory, 0o500);
  const lines: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  const code = setupCommand(home, ["kimi", "--apply"]);
  stderr.mockRestore();
  chmodSync(receiptDirectory, 0o700);
  expect(code).toBe(1);
  // The receipt is this invocation's only record, so a config or skill it cannot record is taken back, not left behind.
  expect(existsSync(join(home, ".kimi-code", "mcp.json"))).toBe(false);
  expect(existsSync(join(home, ".kimi-code", "skills", "arev-review"))).toBe(false);
  expect(receipts()).toEqual([]);
  expect(lines.some(line => line.includes("EACCES"))).toBe(true);
});

test("a filesystem failure names the path, the errno code and the next step", () => {
  // A regular file where the host's directory has to be: the write fails, and Node's own error carries no next step.
  write(join(home, ".codex"), "not a directory\n");
  const lines: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  expect(setupCommand(home, ["codex", "--apply"])).toBe(1);
  stderr.mockRestore();
  expect(lines.some(line => line.includes(".codex") && line.includes("EEXIST"))).toBe(true);
  expect(lines.some(line => line.startsWith("next:") && line.includes("permissions"))).toBe(true);
  expect(receipts()).toEqual([]);
});

test("a failed receipt write preserves a pre-existing empty skill directory", () => {
  const skillDirectory = join(home, ".kimi-code", "skills", "arev-review");
  const receiptDirectory = join(state, "setup");
  mkdirSync(skillDirectory, { recursive: true });
  mkdirSync(receiptDirectory, { recursive: true });
  chmodSync(receiptDirectory, 0o500);
  try {
    expect(setupCommand(home, ["kimi", "--apply"])).toBe(1);
    expect(existsSync(skillDirectory)).toBe(true);
    expect(readdirSync(skillDirectory)).toEqual([]);
    expect(existsSync(join(home, ".kimi-code", "mcp.json"))).toBe(false);
    expect(receipts()).toEqual([]);
  } finally {
    chmodSync(receiptDirectory, 0o700);
  }
});

test("undo retains its receipt when a skill file cannot be removed, then succeeds on retry", () => {
  const skillDirectory = join(home, ".kimi-code", "skills", "arev-review");
  const skill = join(skillDirectory, "SKILL.md");
  const config = join(home, ".kimi-code", "mcp.json");
  expect(setupCommand(home, ["kimi", "--apply"])).toBe(0);
  const originalReceipts = receipts();
  expect(originalReceipts).toHaveLength(1);
  chmodSync(skillDirectory, 0o500);
  const lines: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  try {
    expect(setupCommand(home, ["kimi", "--undo"])).toBe(1);
    expect(existsSync(skill)).toBe(true);
    expect(receipts()).toEqual(originalReceipts);
    expect(lines.some(line => line.includes("cannot remove the installed skill file"))).toBe(true);
    expect(lines.some(line => line.startsWith("next:") && line.includes("permissions"))).toBe(true);
  } finally {
    stderr.mockRestore();
    chmodSync(skillDirectory, 0o700);
  }
  expect(setupCommand(home, ["kimi", "--undo"])).toBe(0);
  expect(existsSync(skill)).toBe(false);
  expect(existsSync(config)).toBe(false);
  expect(receipts()).toEqual([]);
});

test("console preview, apply and undo write a hash-pinned plugin and its receipt", async () => {
  const dir = join(state, "console", "plugins");
  const file = join(dir, "arev.json");
  expect(setupCommand(home, ["console"])).toBe(0);
  expect(readdirSync(state)).toEqual([]);

  const priorMask = process.umask(0);
  try { expect(setupCommand(home, ["console", "--apply"])).toBe(0); }
  finally { process.umask(priorMask); }
  const module = fs.realpathSync(new URL("../src/ui/plugin.ts", import.meta.url));
  const sha256 = createHash("sha256").update(readFileSync(module)).digest("hex");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ api: 1, tool: "arev", module, sha256 });
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(receipts()).toHaveLength(1);
  expect(readdirSync(home)).toEqual([]);
  const { replaceableBy, scanPlugins } = await import(join(dirname(Bun.resolveSync("@staix/agent-console/contract", import.meta.dir)), "plugins.ts"));
  const scan = scanPlugins(state);
  expect(scan.error).toBeUndefined();
  // A shared checkout can fail the package trust check even when the registration and its permissions are correct.
  const trustProblem = replaceableBy(module);
  if (typeof trustProblem === "string" && / (?:is writable by others|is owned by another user)$/.test(trustProblem)) {
    expect(scan.entries).toMatchObject([{ tool: "arev", status: "invalid", module, reason: trustProblem }]);
  } else {
    expect(scan.entries).toMatchObject([{ tool: "arev", status: "verified", module, sha256 }]);
  }

  expect(setupCommand(home, ["console", "--undo"])).toBe(0);
  expect(readdirSync(state)).toEqual([]);
});

test("compiled console refuses preview and apply without writes and can undo a JIT registration (#320)", () => {
  const { dir, cli } = fixture({ AGENTHUB_HOME: state });
  const exe = join(dir, "arev");
  const build = Bun.spawnSync([process.execPath, "compile", "bin/arev.js", "--asset", "skills/arev-review", "--outfile", exe],
    { cwd: join(import.meta.dir, "..") });
  expect(build.exitCode, build.stderr.toString()).toBe(0);
  const consoleSetup = (...args: string[]) => Bun.spawnSync([exe, "setup", "console", ...args], {
    cwd: dir, env: { HOME: home, AGENTHUB_HOME: state, NO_COLOR: "1" },
  });
  for (const args of [[], ["--apply"]]) {
    const result = consoleSetup(...args);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    const message = result.stderr.toString();
    expect(message).toContain("agent-console needs the plugin on disk");
    expect(message).toContain("arev setup console --apply from the npm package");
    expect(message).toContain("asuite");
    expect(readdirSync(state)).toEqual([]);
  }
  expect(cli("setup", "console", "--apply").status).toBe(0);
  expect(existsSync(join(state, "console", "plugins", "arev.json"))).toBe(true);
  expect(receipts()).toHaveLength(1);
  expect(consoleSetup("--undo").exitCode).toBe(0);
  expect(readdirSync(state)).toEqual([]);
}, 30_000);

test("console apply and undo preserve foreign or modified manifests", () => {
  const file = join(state, "console", "plugins", "arev.json");
  write(file, '{"tool":"custom"}\n');
  expect(setupCommand(home, ["console", "--apply"])).toBe(1);
  expect(readFileSync(file, "utf8")).toBe('{"tool":"custom"}\n');
  expect(receipts()).toEqual([]);
  fs.unlinkSync(file);

  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  const applied = readFileSync(file, "utf8");
  expect(setupCommand(home, ["console", "--apply"])).toBe(1);
  writeFileSync(file, applied + "\n");
  expect(setupCommand(home, ["console", "--undo"])).toBe(1);
  expect(readFileSync(file, "utf8")).toBe(applied + "\n");
  expect(receipts()).toHaveLength(1);
  writeFileSync(file, applied);
  expect(setupCommand(home, ["console", "--undo"])).toBe(0);
  expect(existsSync(dirname(file))).toBe(true);
});

test("console refuses an unsafe existing plugin directory and preserves its mode", () => {
  const dir = join(state, "console", "plugins");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o775);
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(setupCommand(home, ["console", "--apply"])).toBe(1);
    expect(stderr.mock.calls.flat().join("\n")).toContain("chmod 700");
    expect(fs.statSync(dir).mode & 0o777).toBe(0o775);
    expect(readdirSync(dir)).toEqual([]);
    expect(receipts()).toEqual([]);
  } finally { stderr.mockRestore(); }
  chmodSync(dir, 0o755);
  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
  expect(setupCommand(home, ["console", "--undo"])).toBe(0);
  expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
});

test("console rolls back its files and directories if writing the receipt fails", () => {
  const dir = join(state, "console", "plugins");
  const writeFile = fs.writeFileSync;
  let writes = 0;
  const write = spyOn(fs, "writeFileSync").mockImplementation((path, data, options) => {
    if (typeof path === "number" && ++writes === 2) {
      writeFile(path, "{");
      throw Object.assign(new Error("injected partial receipt write"), { code: "ENOSPC" });
    }
    writeFile(path, data, options);
  });
  try {
    expect(setupCommand(home, ["console", "--apply"])).toBe(1);
    expect(writes).toBe(2);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(state)).toEqual([]);
  } finally { write.mockRestore(); }
});

test("console undo preserves populated and replaced directories", () => {
  const dir = join(state, "console", "plugins");
  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  const old = dir + "-old";
  fs.renameSync(dir, old);
  mkdirSync(dir, { mode: 0o700 });
  const original = readFileSync(join(old, "arev.json"));
  expect(setupCommand(home, ["console", "--undo"])).toBe(0);
  expect(existsSync(dir)).toBe(true);
  expect(readdirSync(dir)).toEqual([]);
  expect(readFileSync(join(old, "arev.json"))).toEqual(original);
});

test("console refuses symlinked registration and receipt directories with guidance", () => {
  const elsewhere = join(home, "outside");
  mkdirSync(elsewhere);
  for (const name of ["console", "setup"]) {
    const target = join(state, name);
    fs.symlinkSync(elsewhere, target);
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(setupCommand(home, ["console", "--apply"])).toBe(1);
      const message = stderr.mock.calls.flat().join("\n");
      expect(message).toContain("real directory, not a symlink");
      expect(message).toContain("point AGENTHUB_HOME");
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally {
      stderr.mockRestore();
      fs.unlinkSync(target);
    }
  }
  expect(readdirSync(state)).toEqual([]);
});

/** Capture stderr lines for one call, restoring the spy afterwards. */
function refusal(run: () => number): { code: number; text: string } {
  const lines: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
  try { return { code: run(), text: lines.join("\n") }; }
  finally { stderr.mockRestore(); }
}

/** Every file under `dir` with its bytes, so a refused command can be shown to change nothing. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name);
    out[name] = fs.statSync(path).isDirectory() ? "<dir>" : readFileSync(path, "utf8");
  }
  return out;
}

test("an existing console receipt refuses --apply with the upgrade steps, then --undo and --apply succeed (#85 AC1)", () => {
  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  const before = snapshot(state);
  const again = refusal(() => setupCommand(home, ["console", "--apply"]));
  expect(again.code).toBe(1);
  expect(again.text).toContain("arev setup console --undo and then arev setup console --apply");
  expect(again.text).toContain("inspect the existing receipt");
  expect(snapshot(state)).toEqual(before);
  expect(setupCommand(home, ["console", "--undo"])).toBe(0);
  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  expect(receipts()).toHaveLength(1);
  const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
  expect(readme).toContain("arev setup console --undo");
  expect(readme).toMatch(/after each upgrade/i);
});

/**
 * Stub `lstatSync` so chosen paths report an inode above 2^53 - 1: a bigint stat gets the exact value, a number stat
 * the rounded one. A real filesystem rarely has such inodes, so the stub is the only way to reach the case.
 */
function largeInodes(inodes: Map<string, bigint>) {
  const real = fs.lstatSync;
  return spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
    const stats = real(path, options as never) as fs.Stats | fs.BigIntStats | undefined;
    const ino = inodes.get(String(path));
    if (stats === undefined || ino === undefined) return stats;
    return Object.assign(stats, { ino: options?.bigint ? ino : Number(ino) });
  }) as typeof fs.lstatSync);
}

test("console undo accepts the receipt --apply wrote for an inode above 2^53 - 1 (#85 AC2)", () => {
  const consoleDir = join(state, "console"), plugins = join(consoleDir, "plugins"), setupDir = join(state, "setup");
  const big = 2n ** 60n;
  const stat = largeInodes(new Map([[consoleDir, big + 2n], [plugins, big + 4n], [setupDir, big + 6n]]));
  try {
    expect(setupCommand(home, ["console", "--apply"])).toBe(0);
    const [name] = receipts();
    const saved = JSON.parse(readFileSync(join(setupDir, name!), "utf8"));
    expect(saved.created.find((dir: { path: string }) => dir.path === plugins).ino).toBe(String(big + 4n));
    expect(setupCommand(home, ["console", "--undo"])).toBe(0);
    expect(readdirSync(state)).toEqual([]);
  } finally { stat.mockRestore(); }
});

test("console undo accepts the receipt --apply wrote for an inode of 2^63 or more that Bun reports as negative (#85 AC2)", () => {
  const consoleDir = join(state, "console"), plugins = join(consoleDir, "plugins"), setupDir = join(state, "setup");
  // Bun returns bigint stat values as signed 64-bit integers, so an inode of 2^63 + 5 comes back as this value.
  const negative = BigInt.asIntN(64, 2n ** 63n + 5n);
  expect(negative < 0n).toBe(true);
  const stat = largeInodes(new Map([[consoleDir, negative - 2n], [plugins, negative], [setupDir, negative - 4n]]));
  try {
    expect(setupCommand(home, ["console", "--apply"])).toBe(0);
    const saved = JSON.parse(readFileSync(join(setupDir, receipts()[0]!), "utf8"));
    expect(saved.created.find((dir: { path: string }) => dir.path === plugins).ino).toBe(String(negative));
    expect(setupCommand(home, ["console", "--undo"])).toBe(0);
    expect(readdirSync(state)).toEqual([]);
  } finally { stat.mockRestore(); }
});

test("two inodes that round to the same number are different, so a replaced directory is kept (#85 AC2)", () => {
  const plugins = join(state, "console", "plugins");
  const big = 2n ** 60n;
  expect(Number(big)).toBe(Number(big + 1n));
  const inodes = new Map([[plugins, big]]);
  const stat = largeInodes(inodes);
  try {
    expect(setupCommand(home, ["console", "--apply"])).toBe(0);
    fs.renameSync(plugins, plugins + "-old");
    mkdirSync(plugins, { mode: 0o700 });
    inodes.set(plugins, big + 1n);
    expect(setupCommand(home, ["console", "--undo"])).toBe(0);
    expect(existsSync(plugins)).toBe(true);
  } finally { stat.mockRestore(); }
});

const BROKEN_RECEIPT = '{"config": {"after": "token: fixture-receipt-secret-value", ';

test("a console receipt that is not valid JSON is refused by its path and cause, with none of its contents (#85 AC3)", () => {
  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  const path = join(state, "setup", receipts()[0]!);
  writeFileSync(path, BROKEN_RECEIPT);
  const before = snapshot(state);
  const result = refusal(() => setupCommand(home, ["console", "--undo"]));
  expect(result.code).toBe(1);
  expect(result.text).toContain(`the arev setup receipt at ${path} is not valid JSON`);
  expect(result.text).toContain("restore an intact copy of the receipt, or inspect and remove the registration by hand and then remove the receipt");
  expect(result.text).not.toContain("fixture-receipt-secret-value");
  expect(result.text).not.toContain("permissions");
  expect(snapshot(state)).toEqual(before);
});

test("a host receipt that is not valid JSON is refused by host --undo and host --apply alike (#85 AC3)", () => {
  expect(setupCommand(home, ["kimi", "--apply"])).toBe(0);
  const path = join(state, "setup", receipts()[0]!);
  writeFileSync(path, BROKEN_RECEIPT);
  const before = { home: snapshot(home), state: snapshot(state) };
  for (const mode of ["--undo", "--apply"]) {
    const result = refusal(() => setupCommand(home, ["kimi", mode]));
    expect(result.code).toBe(1);
    expect(result.text).toContain(`the arev setup receipt at ${path} is not valid JSON`);
    expect(result.text).toContain("restore an intact copy of the receipt, or inspect and remove the registration by hand and then remove the receipt");
    expect(result.text).not.toContain("fixture-receipt-secret-value");
    expect(result.text).not.toContain("permissions");
    expect({ home: snapshot(home), state: snapshot(state) }).toEqual(before);
  }
});

test("a console receipt that cannot be read keeps the permissions message (#85 AC3)", () => {
  if (process.getuid?.() === 0) return;
  expect(setupCommand(home, ["console", "--apply"])).toBe(0);
  const path = join(state, "setup", receipts()[0]!);
  chmodSync(path, 0o000);
  try {
    const result = refusal(() => setupCommand(home, ["console", "--undo"]));
    expect(result.code).toBe(1);
    expect(result.text).toContain(`cannot read the receipt in ${path} (EACCES)`);
    expect(result.text).toContain("check that path's permissions");
  } finally { chmodSync(path, 0o600); }
});

test("a plugin directory another user owns names AGENTHUB_HOME in the next step (#85 AC4)", () => {
  if (typeof process.getuid !== "function") return;
  const plugins = join(state, "console", "plugins");
  mkdirSync(plugins, { recursive: true, mode: 0o700 });
  const uid = process.getuid();
  const getuid = spyOn(process, "getuid").mockReturnValue(uid + 1);
  try {
    const result = refusal(() => setupCommand(home, ["console", "--apply"]));
    expect(result.code).toBe(1);
    expect(result.text).toContain("is owned by another user");
    expect(result.text).toContain("point AGENTHUB_HOME to a home whose console plugin directory belongs to the current user");
    expect(readdirSync(plugins)).toEqual([]);
  } finally { getuid.mockRestore(); }
  expect(process.getuid()).toBe(uid);
});

test("setup warns with a next step when arev is not on PATH, in preview and after --apply (#270)", () => {
  const before = process.env.PATH;
  const empty = mkdtempSync(join(tmpdir(), "arev-setup-path-"));
  cleanup.push(empty);
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    process.env.PATH = empty;
    expect(setupCommand(home, ["claude"])).toBe(0);
    expect(errors.join("\n")).toContain("`arev` is not on PATH");
    expect(errors.join("\n")).toContain("next: install @staix/agent-review globally");
    errors.length = 0;
    expect(setupCommand(home, ["claude", "--apply"])).toBe(0);
    expect(errors.join("\n")).toContain("`arev` is not on PATH");
    // With an executable arev on PATH there is nothing to warn about.
    writeFileSync(join(empty, "arev"), "#!/bin/sh\n", { mode: 0o755 });
    expect(launcherWarning({ PATH: empty })).toBeUndefined();
    chmodSync(join(empty, "arev"), 0o644);
    expect(launcherWarning({ PATH: empty })).toContain("is not on PATH");
  } finally {
    spy.mockRestore();
    log.mockRestore();
    process.env.PATH = before;
  }
});
