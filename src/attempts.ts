import { EXIT } from "@staix/cli-output";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { PacketUsageError } from "./packet-cli.ts";
import { Refusal } from "./ledger.ts";
import { KNOWN_HOSTS } from "./host.ts";
import { countAttempts, DIAGNOSTIC_STAGES, RUN_FAILURE_CAUSES, type AttemptCounts, type DiagnosticObservation, type DiagnosticStage } from "./run.ts";

/** Read only this much of a diagnostic file; the writer's largest result is a few hundred bytes. */
const MAX_BYTES = 64 * 1024;

const FILE_NAME = /^([0-9a-f]{32})\.(start|launch|result)\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTimestamp(value: unknown): boolean {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value));
}

/** Validate one parsed v1 observation against its filename. Nothing raw is carried into the report. */
function decodeObservation(name: string, value: unknown): DiagnosticObservation | undefined {
  const match = FILE_NAME.exec(name);
  if (match === null || !isRecord(value)) return undefined;
  const [attempt, stage] = match.slice(1) as [string, DiagnosticStage];
  if (value.v !== 1 || value.attempt !== attempt || value.stage !== stage) return undefined;
  if (Object.keys(value).some(key => !["v", "attempt", "stage", "at", "host", "outcome", "recorded", "afterRecord", "launched", "elapsedMs"].includes(key))) return undefined;
  if (stage === "result") {
    if (typeof value.recorded !== "boolean") return undefined;
    // The writer (diagnosticResult) pairs outcome "recorded" with recorded true exactly, and
    // writes afterRecord only when recorded. A result breaking either rule is not one it wrote.
    if ((value.outcome === "recorded") !== value.recorded) return undefined;
    if (value.afterRecord !== undefined && !value.recorded) return undefined;
    if (typeof value.outcome !== "string" || !["preflight-refusal", "recorded", ...RUN_FAILURE_CAUSES].includes(value.outcome)) return undefined;
    // The writer only ever records a KNOWN_HOSTS member or "unknown"; anything else is untrusted input, not a host.
    if (value.host !== undefined && (typeof value.host !== "string" || (value.host !== "unknown" && !KNOWN_HOSTS.includes(value.host)))) return undefined;
    if (value.afterRecord !== undefined && !RUN_FAILURE_CAUSES.includes(value.afterRecord as typeof RUN_FAILURE_CAUSES[number])) return undefined;
    if (value.launched !== undefined && typeof value.launched !== "boolean") return undefined;
    if (value.elapsedMs !== undefined && (typeof value.elapsedMs !== "number" || !Number.isFinite(value.elapsedMs) || value.elapsedMs < 0)) return undefined;
  } else {
    if (value.at !== undefined && !validTimestamp(value.at)) return undefined;
    if (["host", "outcome", "recorded", "afterRecord", "launched", "elapsedMs"].some(key => key in value)) return undefined;
  }
  return value as unknown as DiagnosticObservation;
}

// Open once with O_NOFOLLOW so a symlink swapped in after any stat check is never followed, and
// fstat the descriptor, not the path: the checks below and the bytes read describe the same file.
// O_NONBLOCK keeps a FIFO from blocking the open; the fstat rejects anything not a regular file.
function readObservation(path: string, name: string): DiagnosticObservation | undefined {
  // An unreadable observation is partial, never an abort: the OS error names the path, so swallow it here.
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return undefined; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || (typeof process.getuid === "function" && stat.uid !== process.getuid())) return undefined;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, null) !== bytes.length) return undefined;
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); } catch { return undefined; }
    return decodeObservation(name, value);
  } catch { return undefined; }
  finally { closeSync(fd); }
}

interface ReadResult {
  observations: DiagnosticObservation[];
  partial: number;
}

/** Read direct diagnostic files only. Unrelated entries are skipped; malformed observations count as partial. */
function readDirectory(directory: string): ReadResult {
  const observations: DiagnosticObservation[] = [];
  let partial = 0;
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); }
  catch {
    // A directory that cannot be listed is a refusal, not an empty sample with an invented partial.
    throw new Refusal("The attempts directory cannot be read", "restore the diagnostic directory to mode 0700 and pass it to arev attempts");
  }
  for (const entry of entries) {
    if (!FILE_NAME.test(entry.name)) continue;
    const path = join(directory, entry.name);
    const observation = readObservation(path, entry.name);
    if (observation === undefined) partial++;
    else observations.push(observation);
  }
  return { observations, partial };
}

function nearestRank(sorted: readonly number[], percentile: number): number {
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[rank - 1]!;
}

interface HostReport {
  host: string;
  counts: AttemptCounts;
  completionRate: number | null;
  failureCauses: Record<string, number>;
  afterRecord: Record<string, number>;
  timing: { n: number; p50Ms: number | null; p95Ms: number | null };
}

interface Report {
  counts: AttemptCounts;
  completionRate: number | null;
  partial: number;
  failureCauses: Record<string, number>;
  afterRecord: Record<string, number>;
  hosts: HostReport[];
  timing: { n: number; p50Ms: number | null; p95Ms: number | null };
}

function timingOf(durations: readonly number[]) {
  const sorted = [...durations].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50Ms: sorted.length === 0 ? null : nearestRank(sorted, 50),
    p95Ms: sorted.length === 0 ? null : nearestRank(sorted, 95),
  };
}

function buildReport(observations: readonly DiagnosticObservation[], partial: number): Report {
  const byAttempt = new Map<string, Map<DiagnosticStage, DiagnosticObservation>>();
  for (const observation of observations) {
    if (observation.stage === undefined || !(DIAGNOSTIC_STAGES as readonly string[]).includes(observation.stage)) continue;
    const stages = byAttempt.get(observation.attempt) ?? new Map<DiagnosticStage, DiagnosticObservation>();
    if (!stages.has(observation.stage)) stages.set(observation.stage, observation);
    byAttempt.set(observation.attempt, stages);
  }
  const hosts = new Map<string, { observations: DiagnosticObservation[]; durations: number[]; failureCauses: Record<string, number>; afterRecord: Record<string, number> }>();
  const durations: number[] = [];
  for (const stages of byAttempt.values()) {
    const result = stages.get("result");
    const host = result?.host ?? "unknown";
    const group = hosts.get(host) ?? { observations: [], durations: [], failureCauses: {}, afterRecord: {} };
    // Timing and cause counts cover exactly the attempts countAttempts counts: an attempt's
    // duration enters only when it counts as completed, its cause only when it counts as failed.
    const attemptCounts = countAttempts([...stages.values()]);
    for (const observation of stages.values()) group.observations.push(observation);
    if (attemptCounts.completed === 1 && typeof result?.elapsedMs === "number") {
      group.durations.push(result.elapsedMs);
      durations.push(result.elapsedMs);
    }
    if (attemptCounts.failed === 1 && result?.outcome !== undefined) {
      group.failureCauses[result.outcome] = (group.failureCauses[result.outcome] ?? 0) + 1;
    }
    if (attemptCounts.afterRecordErrors === 1 && result?.afterRecord !== undefined) {
      group.afterRecord[result.afterRecord] = (group.afterRecord[result.afterRecord] ?? 0) + 1;
    }
    hosts.set(host, group);
  }
  const hostReports: HostReport[] = [...hosts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([host, group]) => {
    const counts = countAttempts(group.observations);
    return {
      host,
      counts,
      completionRate: counts.started === 0 ? null : counts.completed / counts.started,
      failureCauses: group.failureCauses,
      afterRecord: group.afterRecord,
      timing: timingOf(group.durations),
    };
  });
  const counts = countAttempts(observations);
  // The overall cause maps are the sums of the per-host ones, over the same attempts.
  const sumCauses = (pick: (h: HostReport) => Record<string, number>) => {
    const out: Record<string, number> = {};
    for (const host of hostReports) for (const [cause, n] of Object.entries(pick(host))) out[cause] = (out[cause] ?? 0) + n;
    return out;
  };
  return {
    counts,
    completionRate: counts.started === 0 ? null : counts.completed / counts.started,
    partial,
    failureCauses: sumCauses(h => h.failureCauses),
    afterRecord: sumCauses(h => h.afterRecord),
    hosts: hostReports,
    timing: timingOf(durations),
  };
}

// Print a rate as a percentage without rounding a near value into 100% or 0%:
// exact values print whole, others keep one decimal held within 99.9 and 0.1.
// JSON keeps the raw number.
function percent(rate: number | null): string {
  if (rate === null) return "n/a";
  if (rate === 1) return "100%";
  if (rate === 0) return "0%";
  return `${Math.min(99.9, Math.max(0.1, rate * 100)).toFixed(1)}%`;
}

function render(report: Report): string {
  const lines: string[] = [];
  const { counts } = report;
  lines.push(`attempts: ${counts.attempts}`);
  lines.push(`started: ${counts.started}  completed: ${counts.completed}  failed: ${counts.failed}  unknown: ${counts.unknown}`);
  lines.push(`completion: ${percent(report.completionRate)}`);
  lines.push(`preflight: ${counts.preflight}  launchFailed: ${counts.launchFailed}  incomplete: ${counts.incomplete}  missingStart: ${counts.missingStart}  duplicates: ${counts.duplicates}`);
  lines.push(`afterRecordErrors: ${counts.afterRecordErrors}`);
  lines.push(`timing (total invocation time, completed only): n=${report.timing.n} p50=${report.timing.p50Ms ?? "n/a"} p95=${report.timing.p95Ms ?? "n/a"} ms`);
  if (Object.keys(report.failureCauses).length > 0) {
    lines.push(`failure causes: ${Object.entries(report.failureCauses).map(([cause, n]) => `${cause}=${n}`).join(", ")}`);
  }
  if (Object.keys(report.afterRecord).length > 0) {
    lines.push(`post-record: ${Object.entries(report.afterRecord).map(([cause, n]) => `${cause}=${n}`).join(", ")}`);
  }
  if (report.partial > 0) lines.push(`partial: ${report.partial} unreadable or malformed observation(s)`);
  for (const host of report.hosts) {
    lines.push(`host ${host.host}: started ${host.counts.started}, completed ${host.counts.completed}, failed ${host.counts.failed}, unknown ${host.counts.unknown}, completion ${percent(host.completionRate)}`);
    lines.push(`  preflight: ${host.counts.preflight}  launchFailed: ${host.counts.launchFailed}  incomplete: ${host.counts.incomplete}  missingStart: ${host.counts.missingStart}  duplicates: ${host.counts.duplicates}  afterRecordErrors: ${host.counts.afterRecordErrors}`);
    lines.push(`  timing (total invocation time, completed only): n=${host.timing.n} p50=${host.timing.p50Ms ?? "n/a"} p95=${host.timing.p95Ms ?? "n/a"} ms`);
    if (Object.keys(host.failureCauses).length > 0) {
      lines.push(`  failure causes: ${Object.entries(host.failureCauses).map(([cause, n]) => `${cause}=${n}`).join(", ")}`);
    }
    if (Object.keys(host.afterRecord).length > 0) {
      lines.push(`  post-record: ${Object.entries(host.afterRecord).map(([cause, n]) => `${cause}=${n}`).join(", ")}`);
    }
  }
  return lines.join("\n");
}

export function attemptsCommand(cwd: string, args: readonly string[]): number {
  if (args.length === 0 || args.length > 2 || (args.length === 2 && args[1] !== "--json")
    || args[0] === "" || args[0]!.startsWith("-")) {
    throw new PacketUsageError("Use arev attempts DIR [--json].");
  }
  const directory = resolve(cwd, args[0]!);
  let stat;
  try { stat = lstatSync(directory, { throwIfNoEntry: false }); }
  catch (error) {
    // The OS error names the absolute path; a path below a regular file is the same
    // "not a directory" case, a permission failure is its own true message.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") {
      throw new Refusal("The attempts path is not a directory", "pass a real diagnostic directory, not a symbolic link or a file, to arev attempts");
    }
    throw new Refusal("The attempts path cannot be inspected", "check the permissions of its parent directories and pass a diagnostic directory you can inspect to arev attempts");
  }
  if (stat === undefined) {
    throw new Refusal("The attempts directory does not exist", "pass an existing diagnostic directory to arev attempts");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Refusal("The attempts path is not a directory", "pass a real diagnostic directory, not a symbolic link or a file, to arev attempts");
  }
  if ((stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) {
    throw new Refusal("The attempts directory is not private", "use a directory you own with mode 0700 for arev attempts");
  }
  const { observations, partial } = readDirectory(directory);
  const report = buildReport(observations, partial);
  if (args[1] === "--json") console.log(JSON.stringify(report));
  else console.log(render(report));
  return partial > 0 ? EXIT.fail : EXIT.ok;
}
