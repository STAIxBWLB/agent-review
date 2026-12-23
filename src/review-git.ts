import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, join, resolve } from "node:path";
import { memoryGitEnv, memoryGitSync } from "@staix/agent-mem/platform";

// Shared by packet, rules, ledger and gate helpers so CLI and MCP calls use the same review logic.
export const MCP_ENV_KEYS = Object.freeze([
  "AGENTHUB_HOME", "HOME", "PATH", "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_SYSTEM",
  "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const);
type ReviewSession = { cwd: string; env: Readonly<NodeJS.ProcessEnv> };
const reviewSession = new AsyncLocalStorage<ReviewSession>();

export function inReviewSession<T>(session: ReviewSession, evaluate: () => T): T {
  const env = Object.fromEntries(MCP_ENV_KEYS.flatMap(key => {
    const value = session.env[key];
    return value === undefined ? [] : [[key, value]];
  }));
  return reviewSession.run({ cwd: session.cwd, env }, evaluate);
}

export const reviewSessionCwd = (): string | undefined => reviewSession.getStore()?.cwd;
export const reviewEnv = (): Readonly<NodeJS.ProcessEnv> => reviewSession.getStore()?.env ?? process.env;

const gitArgs = (cwd: string, args: string[], literalPathspecs = true) =>
  ["-C", cwd, "-c", "protocol.allow=never", "-c", "core.attributesFile=/dev/null", ...(literalPathspecs ? ["--literal-pathspecs"] : []), ...args];

const gitOptions = () => ({
  cwd: reviewSessionCwd(),
  env: {
    ...memoryGitEnv(reviewEnv(), { repositoryIsolation: true, readOnlyDiagnostic: true }),
    LC_ALL: "C",
    GIT_ATTR_NOSYSTEM: "1",
  },
  maxBuffer: 16 * 1024 * 1024,
  timeout: 15_000,
});

export function reviewGit(cwd: string, args: string[], options: {
  input?: string;
  maxBuffer?: number;
  timeout?: number;
  indexFile?: string;
  literalPathspecs?: boolean;
} = {}) {
  const { indexFile, literalPathspecs, ...limits } = options;
  const defaults = gitOptions();
  return memoryGitSync(gitArgs(cwd, args, literalPathspecs), {
    ...defaults, encoding: "utf8", ...limits,
    ...(indexFile === undefined ? {} : { env: { ...defaults.env, GIT_INDEX_FILE: indexFile } }),
  });
}

export function reviewBlob(cwd: string, object: string) {
  return memoryGitSync(gitArgs(cwd, ["cat-file", "blob", object]), { ...gitOptions(), encoding: "buffer" });
}

export function repositoryRoot(cwd: string): string {
  const result = reviewGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.status !== 0 && /dubious ownership/i.test(result.stderr)) {
    throw new Error("Git refused the worktree because its owner differs from the current user. Run arev as the worktree owner; review Git calls isolate global trust settings.");
  }
  if (result.status !== 0) throw new Error("No Git worktree found. Run arev from a repository.");
  return result.stdout.replace(/\r?\n$/, "");
}

/** Locate the main checkout for sibling-repository lookup, without changing the reviewed worktree. */
export function mainCheckout(root: string): string {
  const result = reviewGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"]);
  const [common, current] = result.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  if (result.status !== 0 || !common || !current || current === common) return root;
  const config = join(common, "config");
  const bare = reviewGit(root, ["config", "--file", config, "--bool", "--get", "core.bare"]);
  if (bare.stdout.trim() === "true" || (bare.status !== 0 && bare.status !== 1)) return root;

  const configured = reviewGit(root, ["config", "--file", config, "--path", "--null", "--get", "core.worktree"]);
  if (configured.status === 0 && configured.stdout.endsWith("\0") && configured.stdout.length > 1) {
    return resolve(common, configured.stdout.slice(0, -1));
  }
  return configured.status === 1 && basename(common) === ".git" ? dirname(common) : root;
}

export function commitOid(cwd: string, ref: string): string {
  const result = reviewGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
  if (ref === "HEAD" && result.status !== 0 && reviewGit(cwd, ["symbolic-ref", "-q", "HEAD"]).status === 0) {
    throw new Error("The current branch has no commits yet. Create an initial commit and retry.");
  }
  if (result.status !== 0) throw new Error("A specified commit is unavailable. Fetch the required refs or use a local commit.");
  return result.stdout.trim();
}

export function mergeBaseOid(cwd: string, base: string, head: string): string {
  const result = reviewGit(cwd, ["merge-base", base, head]);
  if (result.status !== 0) throw new Error("No merge base found. Fetch the missing history and retry.");
  return result.stdout.trim();
}

/** Resolve only the effective ignore file, without loading user config for the review commands. */
export function globalIgnoreOptions(cwd: string): string[] {
  const options = gitOptions();
  const env = reviewEnv();
  const result = memoryGitSync(gitArgs(cwd, ["config", "--includes", "--type=path", "--null", "--get", "core.excludesFile"]), {
    ...options,
    env: {
      ...options.env,
      GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_NOSYSTEM: env.GIT_CONFIG_NOSYSTEM,
      GIT_CONFIG_SYSTEM: env.GIT_CONFIG_SYSTEM,
    },
    encoding: "utf8",
  });
  if (result.status === 1) return [];
  if (result.status !== 0) throw new Error("Cannot read the effective Git ignore setting. Check git config --includes and retry.");
  return ["-c", `core.excludesFile=${result.stdout.replace(/\0$/, "")}`];
}
