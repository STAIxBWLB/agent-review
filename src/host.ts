/**
 * `arev host` (spec #24 AC1, AC2): which reviewer to run for a pull request, and the model it will use.
 *
 * Ported from ai-workspace `_meta/scripts/ocr_review_host.py` (`choose`, `available_hosts`, `model_of`) at
 * ai-workspace@dd8997e215be170fb14fced7aa97ea8eec17ff70, the script the OCR gate used for this decision before arev
 * took that role. Three deliberate differences, each from spec #24 rather than from the port:
 *
 * - the same-family reason is spelled `same-family fallback`, where the script printed `same-ai fallback: ...`;
 * - a host is available when its CLI is on PATH, so `claude` is resolved like the other two (the script counted it as
 *   always available because OCR ran it as a subagent);
 * - `--implementer` is any identity, not only a review host: an implementer can be a peer that is never a host (`qwen`),
 *   and the script's `choices=ORDER` would have refused to name it.
 */
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, existsSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { EXIT } from "@staix/cli-output";
import { comparablePath, Refusal, refuseInsideWorktree, reviewHome, secretShaped, shown } from "./ledger.ts";
import { PacketUsageError } from "./packet.ts";
import { PR_NUMBER } from "./record.ts";
import { repositoryRoot } from "./review-git.ts";

/** The default rotation order and the only ids `--hosts`, `--unavailable` and a host config accept. */
export const HOST_ORDER: readonly string[] = ["claude", "codex", "kimi"];
/** Every id `--host`, `--hosts` and `--unavailable` accept: the rotation plus opt-in hosts such as Pi (issue #207). */
export const KNOWN_HOSTS: readonly string[] = [...HOST_ORDER, "pi"];

/** A chosen host with what it skipped to reach and, when nothing could run, no host at all. */
export interface HostChoice {
  host?: string;
  reason: string;
  considered: { host: string; skipped: "implementer" | "unavailable" }[];
}

const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_CONFIG_BYTES = 64 * 1024, MAX_MODEL_BYTES = 128;
const MAX_CLAUDE_CONFIG_BYTES = 1024 * 1024;
const BLOCKED = "blocked: no review host can run";
/**
 * The variables that relocate host configuration directories, and the files and top-level keys that supply models
 * (spec #24 AC2 and #37 AC1).
 */
const CONFIG_HOME_VARIABLES: Record<string, string | undefined> = {
  claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", kimi: "KIMI_CODE_HOME",
  pi: "PI_CODING_AGENT_DIR",
};
const HOST_CONFIG: Record<string, { directory: string; file: string; key: string } | undefined> = {
  claude: { directory: ".claude", file: "settings.json", key: "model" },
  codex: { directory: ".codex", file: "config.toml", key: "model" },
  kimi: { directory: ".kimi-code", file: "config.toml", key: "default_model" },
};

export const KIMI_CONFIG_DIRECTORY = HOST_CONFIG.kimi!.directory;

/** The variable that relocates a host's own config home, or undefined for an id arev does not know. */
export function hostConfigVariable(host: string): string | undefined {
  return CONFIG_HOME_VARIABLES[host];
}

/**
 * A config home value as the host reads it. Pi 1.8.0 expands a leading `~` or `~/` in PI_CODING_AGENT_DIR to the home
 * directory (issue #207); every other host's value is a path as given. arev reads no Pi config: this only decides which
 * directory is passed to Pi and checked against the reviewed worktree.
 */
export function hostConfigPath(host: string, value: string, home: string): string | undefined {
  if (host !== "pi") return value;
  if (value === "~") return home;
  if (value.startsWith("~/")) return join(home, value.slice(2));
  // Pi decodes only a literal file:// URL (normalizePath); any other file: spelling is a path to it, so to arev too
  // (issue #211). A malformed file:// URL names no directory.
  if (value.startsWith("file://")) {
    try { return fileURLToPath(value); } catch { return undefined; }
  }
  return value;
}

/** Pi's agent directory when PI_CODING_AGENT_DIR is unset or empty. */
export const PI_DEFAULT_AGENT_DIRECTORY = join(".pi", "agent");
/**
 * The only flag value a refusal echoes: an identity in that charset that also matches no secret pattern. A flag value is
 * the caller's untrusted text and stderr is output, so anything else is named as withheld - and composing both screens
 * here is deliberate, because the secret screen alone still passes control characters through.
 */
const echoIdentity = (value: string): string => IDENTITY.test(value) && !secretShaped(value) ? value : "<withheld>";

/**
 * Rotation from the pull request number, the implementer skipped, an unavailable host skipped, and the implementer
 * chosen only when it is the last one left (spec #24 AC1).
 */
export function chooseHost(pr: number, implementer: string, available: ReadonlySet<string>, order: readonly string[]): HostChoice {
  if (order.length === 0) return { reason: BLOCKED, considered: [] };
  const start = pr % order.length;
  const rotation = order.map((_, index) => order[(start + index) % order.length]!);
  const considered: HostChoice["considered"] = [];
  for (const host of rotation) {
    if (host === implementer) {
      considered.push({ host, skipped: "implementer" });
      continue;
    }
    if (!available.has(host)) {
      considered.push({ host, skipped: "unavailable" });
      continue;
    }
    // The first host in the rotation is the rotation's own answer; anything reached past it is a fallback, and the
    // implementer is skipped before the first host can be, so reaching past it with the implementer first is that skip.
    const reason = rotation[0] === host ? "rotation" : implementer === rotation[0] ? "implementer skip" : "fallback";
    return { host, reason, considered };
  }
  return available.has(implementer) ? { host: implementer, reason: "same-family fallback", considered } : { reason: BLOCKED, considered };
}

/** Find the executable once so a later cwd change cannot select a different program. */
export function hostExecutable(cli: string, pathEnv: string, allowed = (_path: string) => true): string | undefined {
  for (const directory of pathEnv.split(delimiter)) {
    // An empty component means the current directory to a shell and to `which`, and this process runs inside the
    // reviewed checkout: a `codex` planted there would be resolved and started. So an empty component is skipped,
    // which is a deliberate difference from the shell rather than an oversight.
    if (!directory) continue;
    const candidate = join(directory, cli);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      const path = realpathSync(candidate);
      if (allowed(path)) return resolve(candidate);
    } catch {
      continue;
    }
  }
  return undefined;
}

export function onPath(cli: string, pathEnv: string): boolean {
  return hostExecutable(cli, pathEnv) !== undefined;
}

/** The hosts of `order` whose CLI is on PATH and that `--unavailable` does not name. */
export function availableHosts(unavailable: ReadonlySet<string>, pathEnv: string, order: readonly string[] = HOST_ORDER): Set<string> {
  return new Set(order.filter(host => !unavailable.has(host) && onPath(host, pathEnv)));
}

/**
 * The runner's safe executable lookup (issue #241), shared by `arev run` and `arev host --worktree`: PATH entries are
 * resolved against cwd, entries inside the reviewed worktree are dropped, and an executable whose real path is inside it
 * is refused, so a host planted in the checkout is never found. Nothing is started.
 */
export function runnerExecutables(cwd: string, root: string, pathValue: string, hosts: readonly string[] = KNOWN_HOSTS):
  { pathEnv: string; executables: Map<string, string> } {
  // The same comparison as packet-cli's insideWorktree, which a core module may not import.
  const base = comparablePath(root);
  const outside = (path: string) => {
    const candidate = comparablePath(path);
    return candidate !== base && !candidate.startsWith(base + sep);
  };
  const pathEnv = pathValue.split(delimiter).filter(Boolean).map(path => resolve(cwd, path)).filter(outside).join(delimiter);
  const executables = new Map<string, string>();
  for (const host of hosts) {
    const executable = hostExecutable(host, pathEnv, outside);
    if (executable !== undefined) executables.set(host, executable);
  }
  return { pathEnv, executables };
}

/** What `arev host --worktree` did not test, and so labels unknown: it starts no reviewer and no probe. */
export const PREVIEW_UNKNOWN = ["login", "quota", "kimi MCP flag", "host config home", "review completion"] as const;

type PreviewExecutable = "found" | "worktree only" | "missing";
type PreviewReporting = "mcp" | "printed report" | "mcp or printed report (unknown)" | "missing arev for mcp"
  | "printed report, or refused if kimi has an MCP flag (unknown)";

/** A worktree-aware preview line per host: whether the runner would find it and the reporting path it would use. */
function previewHosts(cwd: string, root: string, pathValue: string, hosts: readonly string[]):
  { available: Set<string>; hosts: Record<string, { executable: PreviewExecutable; reporting?: PreviewReporting }> } {
  const { executables } = runnerExecutables(cwd, root, pathValue, hosts);
  const arev = runnerExecutables(cwd, root, pathValue, ["arev"]).executables.has("arev");
  const everyEntry = pathValue.split(delimiter).filter(Boolean).map(path => resolve(cwd, path)).join(delimiter);
  const result: Record<string, { executable: PreviewExecutable; reporting?: PreviewReporting }> = {};
  for (const host of hosts) {
    if (!executables.has(host)) {
      result[host] = { executable: hostExecutable(host, everyEntry) === undefined ? "missing" : "worktree only" };
      continue;
    }
    // Pi always prints its report. Kimi attaches MCP only when its --help names a config flag, which the preview does
    // not run, so without arev it may still print its report. Claude and Codex need arev for MCP.
    const reporting: PreviewReporting = host === "pi" ? "printed report"
      : host === "kimi" ? (arev ? "mcp or printed report (unknown)" : "printed report, or refused if kimi has an MCP flag (unknown)")
      : arev ? "mcp" : "missing arev for mcp";
    result[host] = { executable: "found", reporting };
  }
  // The runner chooses from executables alone and then checks the chosen host's prerequisites, never moving on to
  // another host, so the preview selects from the same set.
  const available = new Set(hosts.filter(host => result[host]?.executable === "found"));
  return { available, hosts: result };
}

/** Read Claude settings from a real config directory and a bounded regular file. */
function readClaudeSettings(directory: string, file: string): Record<string, unknown> | undefined {
  const configHome = resolve(directory);
  if (!lstatSync(configHome).isDirectory()) return undefined;
  const bytes = readSmallFile(join(configHome, file), MAX_CLAUDE_CONFIG_BYTES);
  if (bytes === undefined) return undefined;
  const document: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (document === null || typeof document !== "object" || Array.isArray(document)) return undefined;
  return document as Record<string, unknown>;
}

/**
 * A regular file's bytes, or undefined when it is not one or holds more than `max`. Opened without following a link or
 * waiting on a pipe, and checked and read through that one descriptor, so a file swapped after the check is never read in
 * its place. Throws when it cannot be opened.
 */
function readSmallFile(path: string, max: number): Buffer | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return undefined;
    // Reads at most one byte past the cap, so a file that grew after fstat is caught and discarded whole.
    const buffer = Buffer.alloc(max + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    return bytes > max ? undefined : buffer.subarray(0, bytes);
  } finally {
    closeSync(fd);
  }
}

/** The host's parsed user config document, or undefined when it is missing, unreadable, oversized or not a document. */
function hostConfigDocument(host: string, home: string, env: Readonly<Record<string, string | undefined>>): Record<string, unknown> | undefined {
  const config = HOST_CONFIG[host];
  if (!config) return undefined;
  const variable = hostConfigVariable(host);
  const relocated = variable === undefined ? undefined : env[variable];
  const directory = relocated === undefined || relocated === "" ? join(home, config.directory) : relocated;
  try {
    if (host === "claude") return readClaudeSettings(directory, config.file);
    const text = readFileSync(join(directory, config.file), "utf8");
    if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) return undefined;
    return Bun.TOML.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * The model named by the host's config, or `unknown`. Use the top-level key from the parsed document so a model-like
 * line inside a TOML comment or multiline string cannot supply the name. An empty relocation variable uses the
 * default config directory under the caller's HOME.
 */
export function modelOf(host: string, home: string, env: Readonly<Record<string, string | undefined>> = {}): string {
  const config = HOST_CONFIG[host];
  if (!config) return "unknown";
  const document = hostConfigDocument(host, home, env);
  const value = document && Object.hasOwn(document, config.key) ? document[config.key] : undefined;
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > MAX_MODEL_BYTES
    || /[\p{Cc}\p{Cf}]/u.test(value) || secretShaped(value)
    || (host === "claude" && !/^[A-Za-z0-9._:-]{1,128}$/.test(value))) return "unknown";
  return value;
}

/** Codex reasoning effort words arev carries onto the reviewer's command line; any other value is dropped. */
export const CODEX_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;

/**
 * The top-level `model_reasoning_effort` of the caller's Codex config, read from the same file and with the same limits
 * as modelOf, when it is one of CODEX_REASONING_EFFORTS. The reviewer ignores the user config (#240), so this is the one
 * setting carried over to keep the review at the depth the caller chose.
 */
export function codexReasoningEffort(home: string, env: Readonly<Record<string, string | undefined>> = {}): string | undefined {
  const document = hostConfigDocument("codex", home, env);
  const value = document && Object.hasOwn(document, "model_reasoning_effort") ? document.model_reasoning_effort : undefined;
  return (CODEX_REASONING_EFFORTS as readonly unknown[]).includes(value) ? value as string : undefined;
}

/**
 * How long a host whose quota ran out stays out of default rotation when it names no reset time (issue #286). Kimi's
 * weekly window can outlast it, which costs one failed run per period; `arev host cooldown --until` sets a longer one.
 */
export const DEFAULT_COOLDOWN_MS = 5 * 60 * 60 * 1000;
const MAX_COOLDOWN_BYTES = 64 * 1024, MAX_WIRE_BYTES = 1024 * 1024;

/** One host kept out of default rotation until `until` (issue #286): seen out of quota by arev run, or set by a person. */
export interface Cooldown { host: string; since: string; until: string; source: "observed" | "manual" }

/** The per-user cooldown file, beside the ledgers and outside every repository, so every worktree and caller sees it. */
export function cooldownPath(): string {
  return join(reviewHome(), "review", "host-cooldown.json");
}

function readCooldowns(path: string): Cooldown[] {
  let text: string;
  try {
    const bytes = readSmallFile(path, MAX_COOLDOWN_BYTES);
    if (bytes === undefined) return [];
    text = bytes.toString("utf8");
  } catch { return []; }
  let document: unknown;
  // ponytail: an unreadable file counts as no cooldown, so rotation can cost one failed run; the next write replaces it.
  try { document = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(document)) return [];
  // arev writes only toISOString values, so a hand edit that is not one exactly is dropped rather than echoed.
  const time = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
    && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
  return document.filter((entry): entry is Cooldown => entry !== null && typeof entry === "object"
    && HOST_ORDER.includes(entry.host) && time(entry.since) && time(entry.until)
    && (entry.source === "observed" || entry.source === "manual"))
    .map(({ host, since, until, source }) => ({ host, since, until, source }));
}

/**
 * Replace the file whole: a temp file renamed over it, so a concurrent reader or writer never sees a partial one.
 * Like the ledger, it is never written inside the current worktree (an AGENTHUB_HOME pointed there is refused).
 */
function writeCooldowns(cwd: string, path: string, entries: readonly Cooldown[]): void {
  // The directory, not the file: a final link to an outside file would pass while rename replaces the link in place.
  // Asked from cwd and from the file's own place too, so a run from outside a checkout cannot write into one.
  let existing = dirname(path);
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  // Resolved, so a linked home is checked where it really is, even when git cannot answer and only `.git` is looked for.
  try { existing = realpathSync(existing); }
  catch { throw new Refusal(`Cannot resolve where the host cooldown file ${shown(path)} lives`, `check that ${shown(existing)} can be read`); }
  for (const from of [cwd, existing]) refuseInsideWorktree(from, reviewHome(), [dirname(path)], "the host cooldown");
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temp, JSON.stringify(entries, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* the refusal below still names the place to repair */ }
    // The system error names the path unscreened; the refusal names it through shown().
    throw new Refusal(`Cannot write the host cooldown file ${shown(path)}`,
      `check that ${shown(dirname(path))} is a writable directory and ${shown(path)} is a regular file or absent`);
  }
}

/** The hosts under an active cooldown. Reading never writes: an expired entry is ignored here and dropped by the next write. */
export function activeCooldowns(now = Date.now()): Map<string, Cooldown> {
  return new Map(readCooldowns(cooldownPath()).filter(entry => Date.parse(entry.until) > now).map(entry => [entry.host, entry]));
}

/**
 * Set a host's cooldown, or clear it with undefined. Other hosts' active entries are kept; expired ones are dropped.
 * Returns the entry in effect. An observed cooldown never shortens an active one: a person's `--until 7d` outlasts it.
 */
export function setCooldown(cwd: string, host: string, entry: Omit<Cooldown, "host"> | undefined, now = Date.now(),
  seen?: Cooldown): Cooldown | undefined {
  const path = cooldownPath(), active = readCooldowns(path).filter(item => Date.parse(item.until) > now);
  const current = active.find(item => item.host === host);
  // A clear tied to the entry `seen` earlier leaves one set since then in place.
  const changed = seen !== undefined && current !== undefined
    && (current.since !== seen.since || current.until !== seen.until || current.source !== seen.source);
  const next = entry === undefined ? (changed ? current : undefined)
    : entry.source === "observed" && current !== undefined && Date.parse(current.until) >= Date.parse(entry.until) ? current
    : { host, ...entry };
  writeCooldowns(cwd, path, [...active.filter(item => item.host !== host), ...(next === undefined ? [] : [next])]);
  return next;
}

/**
 * Whether a host's own record of this run says its quota ran out (issue #286 T1). Only a captured marker counts:
 *
 * - Kimi 2.10.1 (captured 2026-12-17) exits 1 with no quota text on stdout or stderr. Its session wire log in the
 *   temporary KIMI_CODE_HOME arev created ends the turn with `turn.ended`, `reason: "failed"` and
 *   `error.name: "APIProviderQuotaExhaustedError"` (status 429). It names no reset time.
 * - Claude and Codex are manual-only: their quota output was not captured, so `arev host cooldown` marks them.
 *
 * Read after the reviewer exits and before that home is removed. Symlinks are not followed: the host writes the tree.
 */
export function quotaExhausted(host: string, configHome: string | undefined): boolean {
  if (host !== "kimi" || configHome === undefined) return false;
  // A listing that fails could hide a session, so the count below would be wrong: nothing is attributed then.
  let unlisted = false;
  const directories = (path: string) => {
    try { return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(path, entry.name)); }
    catch { unlisted = true; return []; }
  };
  // Every component is checked as a real directory, so a link the reviewer leaves cannot point at another session.
  const real = (path: string) => { try { return lstatSync(path).isDirectory(); } catch { return false; } };
  const sessions = join(configHome, "sessions");
  if (!real(configHome) || !real(sessions)) return false;
  // The home is fresh for this run, so it holds one session; with more, which one is the review is unknown, whatever
  // each log holds, and nothing is attributed.
  const candidates = directories(sessions).flatMap(directories);
  if (unlisted || candidates.length !== 1) return false;
  for (const session of candidates) {
    const main = join(session, "agents", "main"), wire = join(main, "wire.jsonl");
    if (!real(join(session, "agents")) || !real(main)) continue;
    let text: string;
    try {
      // Opened without following a link or waiting on a pipe, and checked on the open file, so a log swapped after a
      // look cannot be read in its place.
      const fd = openSync(wire, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) return false;
        // Only the tail: the last turn ends the log, and earlier traffic of any size cannot hide it.
        const length = Math.min(stat.size, MAX_WIRE_BYTES), buffer = Buffer.alloc(length);
        let size = 0;
        while (size < length) {
          const read = readSync(fd, buffer, size, length - size, stat.size - length + size);
          if (read === 0) break;
          size += read;
        }
        // A tail read short may miss the last turn, so it decides nothing.
        if (size < length) return false;
        text = buffer.toString("utf8");
      } finally { closeSync(fd); }
    } catch { return false; }
    // The last whole turn.ended record decides, whatever its key order or spacing; a cut line is no record.
    for (const line of text.split("\n").reverse()) {
      if (!line.includes("turn.ended")) continue;
      let event: { type?: unknown; reason?: unknown; error?: { name?: unknown } | null };
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.type !== "turn.ended") continue;
      return event.reason === "failed" && event.error?.name === "APIProviderQuotaExhaustedError";
    }
  }
  return false;
}

/**
 * The cooldown part of a refusal's next step. A host that also needs the arev command for its MCP report is named with
 * it, since clearing alone would not let that host run.
 */
export function cooldownAdvice(hosts: readonly { host: string; needsArev: boolean | "if mcp flag" }[], order: readonly string[],
  cooldowns: ReadonlyMap<string, Cooldown>): string {
  const named = new Set(hosts.map(item => item.host));
  // A cooled host kept out for another reason (--unavailable, no executable, the implementer) keeps that reason, but once
  // that is fixed it still meets its cooldown.
  const others = order.filter(host => cooldowns.has(host) && !named.has(host)).map(host => `; ${host} is also under a quota`
    + ` cooldown until ${cooldowns.get(host)?.until}, so once available it waits that out or needs arev host cooldown ${host} --clear`);
  return (hosts.length === 0 ? "" : `, or end a cooldown early with ${hosts.map(({ host, needsArev }) => `arev host cooldown ${host} --clear`
    + (needsArev === "if mcp flag" ? ` together with the installed arev command on PATH outside this worktree if ${host} has an MCP flag`
      : needsArev ? " together with the installed arev command on PATH outside this worktree" : "")).join(" or ")}`) + others.join("");
}

/** A `--until` value: a duration such as 30m, 5h or 7d from now, or an ISO time with a zone. Undefined when neither. */
export function cooldownUntil(value: string, now = Date.now()): number | undefined {
  const duration = /^([1-9][0-9]{0,5})([mhd])$/.exec(value);
  if (duration) return now + Number(duration[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[duration[2] as "m" | "h" | "d"];
  // An ISO time with a zone, on a real calendar day: Date.parse alone rolls 02-31 over to March.
  const iso = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!iso) return undefined;
  const [year, month, day] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  const time = Date.parse(value);
  // The stored form is a four-digit-year toISOString, so a zone that carries the time past 9999 is refused here.
  return Number.isNaN(time) || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day
    || new Date(time).getUTCFullYear() > 9999 ? undefined : time;
}

/** `arev host cooldown HOST (--until TIME|DURATION | --clear)`: a person's mark, for a host with no captured marker. */
function cooldownCommand(cwd: string, args: readonly string[]): number {
  const usage = "Run arev host cooldown HOST --until TIME|DURATION, or arev host cooldown HOST --clear.";
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, tokens: true,
      options: { until: { type: "string" }, clear: { type: "boolean" } } });
  } catch {
    throw new PacketUsageError(usage);
  }
  const { values, positionals, tokens } = parsed;
  // parseArgs keeps the last of a repeated option; a second --until or --clear is a usage error, not a silent override.
  const names = tokens.filter(token => token.kind === "option").map(token => token.name);
  if (new Set(names).size !== names.length) throw new PacketUsageError(usage);
  const host = positionals[0];
  if (positionals.length !== 1 || host === undefined || (values.until === undefined) === (values.clear !== true)) throw new PacketUsageError(usage);
  // Pi is opt-in, chosen only by --host, so it never enters rotation and has no cooldown (#286 out of scope).
  if (!HOST_ORDER.includes(host)) throw new PacketUsageError(`arev has no cooldown for the host ${echoIdentity(host)}: cooldown takes ${HOST_ORDER.join(", ")}.`);
  if (values.clear) {
    setCooldown(cwd, host, undefined);
    console.log(`cooldown: ${host} cleared`);
    return EXIT.ok;
  }
  const now = Date.now(), until = cooldownUntil(values.until!, now);
  if (until === undefined || until <= now) {
    throw new PacketUsageError("--until takes a duration such as 30m, 5h or 7d, or a future time such as 2026-12-24T09:00:00Z.");
  }
  const entry = { since: new Date(now).toISOString(), until: new Date(until).toISOString(), source: "manual" as const };
  setCooldown(cwd, host, entry, now);
  console.log(`cooldown: ${host} until ${entry.until}`);
  return EXIT.ok;
}

/**
 * Choose from `eligible` minus the hosts under cooldown, and name each host skipped for its cooldown, with its end
 * (issue #286). chooseHost and the core HostChoice are unchanged: this is the caller filter around them.
 */
export function chooseOutsideCooldown(pr: number, implementer: string, eligible: ReadonlySet<string>, order: readonly string[],
  cooldowns: ReadonlyMap<string, Cooldown>) {
  const choice = chooseHost(pr, implementer, new Set([...eligible].filter(host => !cooldowns.has(host))), order);
  const considered: (HostChoice["considered"][number] | { host: string; skipped: "cooldown"; until: string })[] = choice.considered.map(item => {
    const cooldown = item.skipped === "unavailable" && eligible.has(item.host) ? cooldowns.get(item.host) : undefined;
    return cooldown === undefined ? item : { host: item.host, skipped: "cooldown" as const, until: cooldown.until };
  });
  // The implementer was skipped as the implementer, and its same-family fallback is what the cooldown took away.
  const fallback = choice.host === undefined && eligible.has(implementer) ? cooldowns.get(implementer) : undefined;
  if (fallback !== undefined) considered.push({ host: implementer, skipped: "cooldown", until: fallback.until });
  return { ...choice, considered };
}

/**
 * The host default rotation takes once the earliest cooldown ends, the others still running: the one whose reporting
 * prerequisites matter while every host waits only on a cooldown (issue #291). Undefined when none of them is cooled.
 */
export function firstBack(pr: number, implementer: string, eligible: ReadonlySet<string>, order: readonly string[],
  cooldowns: ReadonlyMap<string, Cooldown>): string | undefined {
  // Only a cooldown on a host this rotation could take counts: one ending on another host changes nothing.
  const ends = [...cooldowns].filter(([host]) => eligible.has(host) && order.includes(host)).map(([, cooldown]) => cooldown.until).sort();
  if (ends.length === 0) return undefined;
  const remaining = new Map([...cooldowns].filter(([, cooldown]) => cooldown.until !== ends[0]));
  return chooseOutsideCooldown(pr, implementer, eligible, order, remaining).host;
}

/**
 * The wait step while only cooldowns block every host, given the host back first and whether arev is missing: Claude
 * and Codex need arev first, and Kimi needs it only if its CLI has an MCP flag, which is not probed while it cools.
 */
export function cooldownWait(back: string | undefined, arevMissing: boolean): string {
  const wait = "wait for the quota cooldown to end";
  if (!arevMissing) return wait;
  if (back === "claude" || back === "codex") return `put the installed arev command on PATH outside this worktree and ${wait}`;
  return back === "kimi" ? `${wait} (kimi then needs the installed arev command on PATH outside this worktree if it has an MCP flag)` : wait;
}

/** A comma-separated or repeated flag's ids, in the order given. */
function ids(values: readonly string[] | undefined): string[] {
  return (values ?? []).flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
}

/**
 * `arev host --pr N --implementer ID [--hosts LIST] [--unavailable ID...] [--worktree] [--json]`, and
 * `arev host cooldown HOST (--until TIME|DURATION | --clear)`.
 *
 * Writes no ledger and starts no reviewer: the answer is the choice and the model, and `--json` prints them for an agent
 * that would otherwise parse the lines. Without `--worktree` it reads no repository; with it, it reads only the worktree
 * root, to apply the runner's executable lookup (issue #241).
 */
export function hostCommand(cwd: string, args: readonly string[]): number {
  if (args[0] === "cooldown") return cooldownCommand(cwd, args.slice(1));
  const usage = "Choose arev host --pr N --implementer ID [--hosts LIST] [--unavailable ID]... [--worktree] [--json], "
    + "or set a cooldown with arev host cooldown HOST --until TIME|DURATION or --clear. "
    + "Repeat --unavailable once per host, or comma-separate its ids; a bare second id is a positional and is refused.";
  const options = { pr: { type: "string" }, implementer: { type: "string" }, hosts: { type: "string", multiple: true },
    unavailable: { type: "string", multiple: true }, json: { type: "boolean" }, worktree: { type: "boolean" } } as const;
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, tokens: true, options });
  } catch {
    throw new PacketUsageError(usage);
  }
  const { values, positionals, tokens } = parsed;
  // A flag may repeat only where its own spec says so: `--unavailable codex --unavailable kimi` is two hosts to exclude,
  // while `--pr 1 --pr 2` is one question asked twice. Reading `multiple` off the spec keeps the two in step, and a token
  // carries the flag's name without its dashes, which is the form both sides of this comparison use.
  const repeatable = new Set(Object.entries(options)
    .filter(([, spec]) => "multiple" in spec).map(([name]) => name));
  const flags = tokens.filter(token => token.kind === "option").map(token => token.name).filter(name => !repeatable.has(name));
  if (positionals.length !== 0 || flags.length !== new Set(flags).size) throw new PacketUsageError(usage);

  const pr = values.pr;
  if (pr === undefined || !PR_NUMBER.test(pr) || !Number.isSafeInteger(Number(pr))) {
    throw new PacketUsageError("Pass the pull request number to --pr: arev host rotates the hosts by it.");
  }
  const implementer = values.implementer;
  if (implementer === undefined) throw new PacketUsageError("Pass the implementer's identity to --implementer, so arev can keep the review off its own AI.");
  if (!IDENTITY.test(implementer)) throw new PacketUsageError("--implementer takes an identity such as claude, codex or qwen: letters, digits, dots, dashes or underscores.");

  const given = ids(values.hosts);
  const order = given.length === 0 ? HOST_ORDER : given;
  const unavailable = new Set(ids(values.unavailable));
  const unknown = [...order, ...unavailable].find(host => !KNOWN_HOSTS.includes(host));
  if (unknown !== undefined) {
    throw new PacketUsageError(`arev does not know the host ${echoIdentity(unknown)}: --hosts and --unavailable take ${KNOWN_HOSTS.join(", ")}.`);
  }

  // `--worktree` (issue #241 AC2) answers from the runner's own lookup in this worktree, with each host's executable and
  // reporting path. It starts no reviewer and no probe and writes nothing, so what it cannot test is listed as unknown,
  // and it never says a review completed or will complete. Without it the output is byte-identical to before.
  const pathValue = process.env.PATH ?? "";
  const preview = values.worktree ? previewHosts(cwd, repositoryRoot(cwd), pathValue, order) : undefined;
  const available = preview === undefined ? availableHosts(unavailable, pathValue, order)
    : new Set([...preview.available].filter(host => !unavailable.has(host)));
  const cooldowns = activeCooldowns();
  const choice = chooseOutsideCooldown(Number(pr), implementer, available, order, cooldowns);
  const model = choice.host === undefined ? undefined : modelOf(choice.host, process.env.HOME ?? homedir(), process.env);
  const cooling = [...cooldowns.values()];
  // A host kept out by its quota cooldown comes back on its own at `until`; a person may end it early. Only a host this
  // selection would otherwise take is named, so the advice never lifts an exclusion that would not help.
  const cooled = choice.considered.filter(item => "until" in item)
    .map(({ host }) => { const reporting = preview?.hosts[host]?.reporting;
      return { host, needsArev: reporting === "missing arev for mcp" || (reporting?.includes("refused if kimi") ? "if mcp flag" as const : false) }; });
  const wait = cooldownAdvice(cooled, order, cooldowns);
  // One instruction, two surfaces: `--json` carries it as `next` and the text branch prints it, so an agent reading the
  // JSON learns the same step as a person reading the lines (issue #32).
  // A chosen host whose reporting prerequisite is missing would be refused by arev run, never replaced: exit 1 then.
  const refused = preview !== undefined && choice.host !== undefined && preview.hosts[choice.host]?.reporting === "missing arev for mcp";
  // When every host is present and only a cooldown keeps the selection empty, fixing PATH changes nothing (issue #288).
  const cooledOnly = order.every(host => available.has(host));
  const back = cooledOnly && choice.host === undefined ? firstBack(Number(pr), implementer, available, order, cooldowns) : undefined;
  const again = preview === undefined ? "arev host" : "arev host --worktree";
  const next = refused
    ? `put the installed arev command on PATH outside this worktree: arev run would refuse ${choice.host}, never switch hosts`
    : choice.host === undefined
    ? cooledOnly
      // Only the host back first decides whether arev is a step (issue #291).
      ? `${cooldownWait(back, back !== undefined && /missing arev|refused if kimi/.test(preview?.hosts[back]?.reporting ?? ""))}${wait}, then run ${again} again`
      : preview === undefined
      ? `put one of ${order.join(", ")} on PATH and drop it from --unavailable${wait}, then run ${again} again`
      : `put one of ${order.join(", ")} and arev on PATH outside this worktree and drop it from --unavailable${wait}, then run ${again} again`
    : undefined;
  const untested = [...PREVIEW_UNKNOWN];

  if (values.json) {
    console.log(JSON.stringify({ ...choice, ...(model === undefined ? {} : { model }), ...(next === undefined ? {} : { next }),
      ...(preview === undefined ? {} : { preview: { started: "none", hosts: preview.hosts, unknown: untested, ...(refused ? { run: "refused" } : {}) } }),
      ...(cooling.length === 0 ? {} : { cooldowns: cooling }) }, null, 2));
  } else {
    console.log(`host: ${choice.host ?? "none"}`);
    if (model !== undefined) console.log(`model: ${model}`);
    console.log(`reason: ${choice.reason}`);
    for (const item of choice.considered) console.log(`  ${item.host}: ${item.skipped}${"until" in item ? ` until ${item.until}` : ""}`);
    if (preview !== undefined) {
      console.log("preview: worktree-aware, no reviewer started");
      for (const host of order) {
        const entry = preview.hosts[host]!;
        console.log(`  ${host}: executable ${entry.executable}${entry.reporting === undefined ? "" : `, reporting ${entry.reporting}`}`);
      }
      console.log(`unknown: ${untested.join(", ")}`);
      if (refused) console.log(`run: refused for ${choice.host}, missing arev for mcp`);
    }
    for (const item of cooling) console.log(`cooldown: ${item.host} until ${item.until} (${item.source})`);
    if (next !== undefined) console.log(`next: ${next}`);
  }
  return choice.host === undefined || refused ? EXIT.fail : EXIT.ok;
}

