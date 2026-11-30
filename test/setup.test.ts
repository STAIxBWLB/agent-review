import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setupCommand, setupHosts } from "../src/setup.ts";

const HOST_VARS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIMI_CODE_HOME", "PI_CODING_AGENT_DIR", "QWEN_HOME", "JCODE_HOME", "AGENTHUB_HOME", "HOME"];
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
  expect(applied.mcpServers.arev?.args?.at(-1)).toBe("mcp");
  expect(applied.mcpServers.arev?.args?.[0]).toContain("bin");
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
