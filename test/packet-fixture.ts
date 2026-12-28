import { afterEach, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPacket, type PacketBundle, type PacketRequest } from "../src/packet.ts";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A packet carrying a PR number reads that PR's previous rounds from the review ledger (`previousRounds`), and that
 * read resolves `AGENTHUB_HOME` from the environment, so such a build runs with the fixture's home: a test never
 * touches the real one. The overload refuses a PR build that names no home, and the build refuses it again at run time,
 * because a request typed as the second overload can still carry a PR number (#311).
 */
export function isolatedPacket(cwd: string, request: PacketRequest & { pr: number }, home: string): PacketBundle;
export function isolatedPacket(cwd: string, request: PacketRequest, home?: string): PacketBundle;
export function isolatedPacket(cwd: string, request: PacketRequest, home?: string): PacketBundle {
  // The type says the second overload has no PR, but a request built as a `PacketRequest` can carry one: the run-time
  // check is what keeps such a build off the ambient home.
  if (home === undefined && (request.kind === "pr" || (request.kind === "range" && request.pr !== undefined))) {
    throw new Error("isolatedPacket needs the fixture's home for a packet carrying a PR number");
  }
  const previous = Object.fromEntries(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME", "AGENTHUB_HOME"]
    .map(key => [key, process.env[key]]));
  const config = mkdtempSync(join(tmpdir(), "arev-config-"));
  try {
    process.env.GIT_CONFIG_GLOBAL = join(config, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.XDG_CONFIG_HOME = config;
    if (home !== undefined) process.env.AGENTHUB_HOME = home;
    return buildPacket(cwd, request);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(config, { recursive: true, force: true });
  }
}

export function fixture(overrides: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arev-packet-"));
  // The review ledger lives under AGENTHUB_HOME and is refused inside the reviewed worktree, so the fixture's home is
  // a sibling temp directory rather than a path under `dir`.
  const home = mkdtempSync(join(tmpdir(), "arev-hub-"));
  cleanup.push(dir, home);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: dir,
    AGENTHUB_HOME: home, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...overrides };
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], {
      encoding: "utf8", env,
    });
    expect(result.stderr).not.toContain("fatal:");
    expect(result.status).toBe(0);
    return result.stdout;
  };
  const write = (path: string, content: string | Buffer) => {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const cli = (...args: string[]) => spawnSync(process.execPath,
    [join(import.meta.dir, "../bin/arev.js"), ...args], { cwd: dir, encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  return { dir, home, git, write, cli };
}

/**
 * Wait until every PID in the space-separated list is gone, and return the ones that are not after two seconds. A killed
 * grandchild is an orphan: it answers a signal probe until the system reaps it, which can be just after its parent exits.
 */
export async function survivors(list: string): Promise<number[]> {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const deadline = performance.now() + 2000;
  let left = list.trim().split(" ").map(Number);
  while ((left = left.filter(alive)).length > 0 && performance.now() < deadline) await Bun.sleep(10);
  return left;
}
