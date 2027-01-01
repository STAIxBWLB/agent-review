import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { memoryGitArgv, memoryGitEnv } from "@staix/agent-mem/platform";
import { frame, safeCopyText } from "./frame.ts";
import { hostExecutable } from "./host.ts";
import { secretShaped, stringsIn } from "./ledger.ts";
import { insideWorktree } from "./packet-cli.ts";
import type { ReviewPacket } from "./packet.ts";
import { reviewEnv } from "./review-git.ts";

const STREAM_BYTES = 256 * 1024;
const SECTION_BYTES = 4096;
const SKIPS = ["unsupported_language", "unsupported_kind", "size", "encoding", "python_indentation"];
// alean 0.10.0 adds this count only when it is not zero.
const NESTING = "nesting";
const SOURCE = /\.(?:rs|ts|mts|cts|tsx|js|mjs|cjs|jsx|py|go)$/;

interface Hints { status: string; section: string }
interface Span { unit: number; start: number; end: number }
interface HeadFile { unit: number; blob: string; lines?: number }

function unavailable(reason: string): Hints {
  const status = `unavailable (${reason})`;
  return { status, section: frame(`alean ${status}. Review the full packet.`) };
}

// Only fixed text and validated integers reach the prompt. Count prefixes and separators too.
function render(spans: Span[], partial: boolean): Hints {
  spans.sort((a, b) => a.unit - b.unit || a.start - b.start || a.end - b.end);
  const lines = [...new Set(spans.map(s => frame(`unit ${s.unit} lines ${s.start}-${s.end}`)))];
  const header = frame("alean hints (incomplete) for one-based units in packet.json and inclusive head lines. " +
    "Review every unit. Do not infer the kind of edit, absence of changes or coverage from these locations." +
    (partial ? " Some inputs were skipped or ambiguous." : "") +
    (!partial && !lines.length ? " Lookup complete (no spans observed)." : "") +
    (partial && !lines.length ? " No locations are listed." : ""));
  const status = "available" +
    (!partial && !lines.length ? " (no spans observed)" : "") +
    (partial && !lines.length ? " (incomplete, no locations listed)" : "");
  const section = [header, ...lines].join("\n");
  if (Buffer.byteLength(section) <= SECTION_BYTES) return { status, section };
  const marker = "\n" + frame("Display truncated.");
  // All rendered text is ASCII, so a newline index is also its byte offset.
  const cut = section.lastIndexOf("\n", SECTION_BYTES - marker.length);
  return { status, section: section.slice(0, cut) + marker };
}

// One deadline covers the provider and our independent checks of the pinned Git objects.
// Drain stderr separately without saving it. A child of the launcher can keep either pipe open.
function capture(argv: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, limit = STREAM_BYTES) {
  return new Promise<Buffer | undefined>((done, reject) => {
    signal.throwIfAborted();
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let out = 0, err = 0, stopped = false;
    function stop() {
      if (stopped) return;
      stopped = true;
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
    }
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.length;
      if (out > limit) stop();
      else if (!stopped) chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { if ((err += chunk.length) > STREAM_BYTES) stop(); });
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.on("error", error => {
      signal.removeEventListener("abort", stop);
      reject(error);
    });
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      done(!stopped && code === 0 ? Buffer.concat(chunks) : undefined);
    });
  });
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function supportedEngine(engine: unknown): boolean {
  return typeof engine === "string" && /^native 0\.(?:[4-9]|[1-9]\d+)\.(?:0|[1-9]\d*)$/.test(engine);
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
type GitRead = (args: string[], limit: number) => Promise<Buffer | undefined>;

async function decodeHints(raw: Buffer, root: string, { head, mergeBase }: ReviewPacket["subject"],
  files: Map<string, HeadFile>, packetFiles: ReadonlySet<string>, git: GitRead): Promise<Hints | undefined> {
  const source = utf8.decode(raw);
  const facts: unknown = JSON.parse(source);
  if (!fields(facts, ["kind", "v", "status", "root", "head", "base", "query", "floor", "engine", "skipped", "symbols"]) ||
      facts.kind !== "lean.facts" || facts.v !== 1 || facts.status !== "known" || facts.root !== root ||
      facts.head !== head || facts.base !== mergeBase || facts.floor !== true || !supportedEngine(facts.engine) ||
      !fields(facts.query, ["verb", "arg", "scope"]) || facts.query.verb !== "pr-context" ||
      facts.query.arg !== mergeBase || facts.query.scope !== "changed-lines" ||
      !(fields(facts.skipped, SKIPS) || fields(facts.skipped, [...SKIPS, NESTING]) && facts.skipped[NESTING] !== 0) ||
      !Object.values(facts.skipped).every(count) ||
      !Array.isArray(facts.symbols) || facts.symbols.length > 256) return;
  // JSON.parse keeps the last of conflicting keys. Count members outside string literals
  // on both sides of parsing so a second root, scope or span cannot hide the first.
  const members = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length;
  if (members(source) !== members(JSON.stringify(facts))) return;
  for (const value of stringsIn(facts)) {
    if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) || !safeCopyText(value) || secretShaped(value)) return;
  }
  const seen = new Set<string>(), spans: Span[] = [];
  let partial = Object.values(facts.skipped).some(n => n !== 0);
  for (const row of facts.symbols) {
    if (!fields(row, ["path", "name", "kind", "line", "end_line", "ambiguous"]) ||
        typeof row.path !== "string" || typeof row.name !== "string" || !row.name.trim() ||
        typeof row.kind !== "string" || !/^[a-z]+$/.test(row.kind) || typeof row.ambiguous !== "boolean" ||
        !count(row.line) || !row.line || !count(row.end_line) || row.end_line < row.line) return;
    const file = files.get(row.path);
    // A duplicate refuses before the drop, for a supported or unsupported file alike.
    // Key on row.path rather than file.unit so the check also covers rows without a HeadFile.
    const key = JSON.stringify([row.path, row.line, row.name, row.kind, row.end_line]);
    if (seen.has(key)) return;
    seen.add(key);
    // A well-formed row for a packet unit arev does not read (a shell file, for
    // instance) is dropped and marks the hints partial; anything else refuses.
    // The end_line range check below is skipped here too: arev does not read
    // those files' blobs, so there is no pinned line count to check against.
    if (!file) {
      if (!packetFiles.has(row.path)) return;
      partial = true;
      continue;
    }
    if (file.lines === undefined) {
      // Match the producer's 8 MiB source limit. A final newline terminates the last line.
      const blob = await git(["cat-file", "blob", file.blob], 8 * 1024 * 1024);
      if (!blob) return;
      let lines = blob.length && blob.at(-1) !== 10 ? 1 : 0;
      for (const byte of blob) if (byte === 10) lines++;
      file.lines = lines;
    }
    if (row.end_line > file.lines) return;
    if (row.ambiguous) partial = true;
    else spans.push({ unit: file.unit, start: row.line, end: row.end_line });
  }
  return render(spans, partial);
}

async function lookup(root: string, packet: ReviewPacket, executable: string, cwd: string, signal: AbortSignal) {
  const { head, mergeBase } = packet.subject;
  const env = memoryGitEnv({ HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin", LC_ALL: "C" },
    { repositoryIsolation: true, readOnlyDiagnostic: true });
  env.GIT_ALLOW_PROTOCOL = "";
  const git: GitRead = (args, limit) => capture(memoryGitArgv(["-C", root, "--literal-pathspecs", ...args]), cwd, env, signal, limit);
  const allUnits = new Map(packet.units.map(({ path }, i) => [path, i + 1] as const));
  if (![...allUnits.keys()].some(path => SOURCE.test(path))) return unavailable("no supported source");
  const tree = await git(["ls-tree", "-z", head, "--", ...allUnits.keys()], 1024 * 1024);
  if (!tree) return unavailable("cannot verify head files");
  // packetFiles: every unit verified as a regular blob at head, supported or not.
  // files: the supported subset, whose blobs decodeHints may read.
  const files = new Map<string, HeadFile>();
  const packetFiles = new Set<string>();
  for (const entry of utf8.decode(tree).split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/s.exec(entry);
    if (!match) continue;
    const unit = allUnits.get(match[2]!);
    if (!unit) continue;
    packetFiles.add(match[2]!);
    if (SOURCE.test(match[2]!)) files.set(match[2]!, { unit, blob: match[1]! });
  }
  if (!files.size) return unavailable("no supported regular source at head");
  const raw = await capture([executable, "facts", "pr-context", mergeBase, "--rev", head, "--root", root, "--changed-lines"],
    cwd, env, signal);
  if (!raw) return unavailable("command failed or exceeded output limit");
  return await decodeHints(raw, root, packet.subject, files, packetFiles, git) ?? unavailable("invalid or incompatible response");
}

/** hostExecutable's checks for one directory: a regular, executable file whose real path is allowed. */
function executableIn(directory: string, cli: string, allowed: (path: string) => boolean): string | undefined {
  const candidate = join(directory, cli);
  try {
    if (!statSync(candidate).isFile()) return undefined;
    accessSync(candidate, constants.X_OK);
    return allowed(realpathSync(candidate)) ? resolve(candidate) : undefined;
  } catch { return undefined; }
}

// The 0.4.0 plugin launcher looks for another alean under the data home, then on PATH.
// Expose just that executable in the private home, never the caller's home or search path.
function linkNative(cwd: string, launcher: string, path: string, outside: (path: string) => boolean,
  { HOME, XDG_DATA_HOME }: Readonly<NodeJS.ProcessEnv>) {
  const data = XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME
    : HOME && isAbsolute(HOME) ? join(HOME, ".local", "share") : undefined;
  const bin = data && join(data, "alean", "bin");
  const launcherDir = dirname(realpathSync(launcher));
  const allowed = (target: string) => outside(target) && dirname(target) !== launcherDir;
  // The data-home bin is checked on its own rather than joined into a search path, so a directory whose path holds the
  // PATH delimiter is still found instead of being split apart or skipped.
  const native = (bin && outside(bin) ? executableIn(bin, "alean", allowed) : undefined) ??
    hostExecutable("alean", path, allowed);
  if (!native) return;
  const privateBin = join(cwd, ".local", "share", "alean", "bin");
  mkdirSync(privateBin, { recursive: true, mode: 0o700 });
  symlinkSync(native, join(privateBin, "alean"));
}

/** Run-only context. Caller cancellation must escape the optional-provider fallback. */
export async function leanHints(root: string, checkout: string, packet: ReviewPacket, pathEnv: string,
  main = root, caller = reviewEnv()): Promise<Hints | { cancelled: number }> {
  if (packet.profile !== "code" || packet.subject.kind !== "range" || packet.excluded.length) {
    return unavailable("ineligible packet");
  }
  const controller = new AbortController();
  let cancelled: number | undefined;
  const cancel = (code: number) => () => { cancelled ??= code; controller.abort(); };
  const interrupt = cancel(130), terminate = cancel(143), hangup = cancel(129);
  process.on("SIGINT", interrupt).on("SIGTERM", terminate).on("SIGHUP", hangup);
  const timer = setTimeout(() => controller.abort(), 5000);
  let cwd: string | undefined;
  try {
    root = realpathSync(root);
    const trees = [root, main, checkout].map(tree => resolve(tree));
    const outside = (path: string) => isAbsolute(path) && trees.every(tree =>
      path !== tree && !path.startsWith(tree + sep) && !insideWorktree(tree, path));
    const search = pathEnv.split(delimiter).filter(outside).join(delimiter);
    const executable = hostExecutable("alean", search, outside);
    if (!executable) return unavailable("no safe executable");
    cwd = mkdtempSync(join(dirname(checkout), "lean-"));
    linkNative(cwd, executable, search, outside, caller);
    const result = await lookup(root, packet, executable, cwd, controller.signal)
      .catch(() => unavailable("cannot run or decode response"));
    if (cancelled) return { cancelled };
    return controller.signal.aborted ? unavailable("timed out") : result;
  } catch {
    return unavailable("cannot prepare lookup");
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", interrupt).off("SIGTERM", terminate).off("SIGHUP", hangup);
    // The run also removes the enclosing temporary directory after checking the worktree.
    if (cwd) {
      try { rmSync(cwd, { recursive: true, force: true }); }
      catch { /* Leave cleanup to the enclosing run. */ }
    }
  }
}
