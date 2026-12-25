/**
 * The review ledger: one append-only JSONL file per project, never inside the reviewed worktree.
 *
 * `<project-id>` is the project key `@staix/agent-mem` derives from the origin remote (`memoryProjectKey`,
 * `src/memory/project.ts`), normalized to host and path, so every machine and every worktree of one repository
 * resolves to the same ledger. Without an origin, the key is the working root's name plus a short hash of its
 * path, the same shape amem falls back to.
 */
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeSync } from "node:fs";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { dlopen, FFIType, read } from "bun:ffi";
import { sanitize } from "./frame.ts";
import { reviewEnv, reviewGit, reviewSessionCwd } from "./review-git.ts";

/** A refusal a person or agent can act on: the cause, and the command, setting or file that fixes it. */
export class Refusal extends Error {
  constructor(message: string, readonly next: string) {
    super(message);
    this.name = "Refusal";
  }
}

/**
 * The bytes from `fd`'s current position to the end of the file, at most `length`. Pass one byte more than you accept:
 * a file that grew after `fstat` then comes back over the limit instead of cut to it.
 */
export function readUpTo(fd: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let size = 0;
  while (size < length) {
    const count = readSync(fd, buffer, size, length - size, null);
    if (count === 0) break;
    size += count;
  }
  return buffer.subarray(0, size);
}

/** Events a review writes. `gate` and `post` are the merge-time gate of `arev gate` (V1 T4); they share the file. */
export interface ReviewSource {
  format: "ocr" | "brief" | "hub";
  report: Record<string, unknown>;
}

export const REVIEW_DECISIONS = ["redesign", "narrow", "split", "continue"] as const;
export type ReviewDecision = typeof REVIEW_DECISIONS[number];

/** A receipt for one host-confirmed action. The instruction is an opaque reference, never the person's message. */
export interface Delegation {
  instruction: string;
  digest: string;
  project: string;
  revision: string;
  record: string | null;
  base?: string;
  /** The earlier report is evidence only. The selected record above still scopes replay. */
  source?: { record: string; head: string };
  /** #332: the conductor reported the choice from the person's words. Absent means the host matched every operand. */
  basis?: DelegationBasis;
}

export const DELEGATION_BASES = ["matched", "reported"] as const;
export type DelegationBasis = typeof DELEGATION_BASES[number];

export type LedgerEvent =
  | { v: 1; type: "packet"; at: string; packet: PacketBlock; review?: { advisory_cap?: number; hardcoded_tunable?: "on" | "off" }; copy?: { manifestSha256: string } }
  | { v: 1; type: "record"; at: string; id: string; record: ReviewRecordV1; source?: ReviewSource }
  | { v: 1; type: "resolve"; at: string; head: string; finding: string; as: "fixed" | "false_positive" | "accepted" | "deferred"; pr?: number; evidence?: string[]; rationale?: string; issue?: string; actor?: string; by?: "person" | "agent"; delegation?: Delegation }
  | { v: 1; type: "evidence.attached"; at: string; findingId: string; packetId: string; head: string; referenceSha256: string; identifier: string; passageSha256?: string }
  | { v: 1; type: "decision"; at: string; pr: number; as: ReviewDecision; rationale: string; head?: string; by?: "agent"; actor?: string; delegation?: Delegation }
  | { v: 1; type: "gate"; at: string; head: string; base?: string; ok: boolean; record?: string; open?: string[] }
  | { v: 1; type: "post"; at: string; head: string; record: string; status: "success" };

// A record ID hashes the report, so even a later approval can have the same ID and timestamp.
// Recover the exact preceding record occurrence from ledger order on every read, without
// changing the serialized events. An isolated carried receipt cannot establish this link.
const carriedTargets = new WeakMap<LedgerEvent, LedgerEvent>();

/** Legacy resolutions follow each reader's thread rules. A delegation also pins the exact selected record. */
export function delegationMatchesRecord(event: Extract<LedgerEvent, { type: "resolve" }>, selected: LedgerEvent | undefined): boolean {
  if (!event.delegation) return true;
  if (selected?.type !== "record" || typeof event.delegation.record !== "string" || event.delegation.record !== selected.id) return false;
  if (event.delegation.source && carriedTargets.get(event) !== selected) return false;
  const { head, pr } = selected.record.packet.subject;
  return event.head === head && event.pr === pr;
}

/**
 * `ReviewRecordV1.packet`: the packet the report was written against, as `arev packet` built it. `src/packet.ts` owns
 * the full shape, so this names only the fields a record reads (`id`, `subject.head`, the unit paths) and stores the
 * packet byte for byte rather than re-validating it. It is deliberately narrow rather than index-signed: an index
 * signature here would refuse the builder's own interfaces, and the extra fields travel in the record untouched
 * whatever this type says.
 */
export interface RubricBinding {
  sha256: string;
  criteria: { id: string; scale: "binary" | "ordinal-1-5"; blocking?: boolean }[];
}

export interface RubricScore { id: string; score: boolean | number }

export type DocumentSourceLabel = "material" | "vault" | "instructions";

export interface PacketBlock {
  id: string;
  profile?: string;
  subject: { kind?: string; base?: string; head: string; mergeBase?: string; pr?: number; baseRef?: string; commit?: string };
  subjectHashes?: { path: string; role: "artifact" | "evidence" | "contract" | `source:${DocumentSourceLabel}`; sha256: string }[];
  rubric?: RubricBinding;
  checklistItems?: number[];
  units?: { path: string; status?: string; insertions?: number; deletions?: number }[];
  excluded?: { path: string; reason?: string }[];
  rules?: { name: string; sha256?: string; appliesTo?: string[] }[];
  contract?: { kind: string; ref: string; sha256: string };
}

/** `deferred` (#195) is written only by a resolve event; a report never states it. */
export type FindingDisposition = "open" | "fixed" | "false_positive" | "accepted" | "deferred";
export type FindingOrigin = "introduced" | "pre_existing" | "indeterminate";

/**
 * Issue #232: the kinds of defect a finding may name, so recurrence can be counted when every PR names its own ids.
 * This list is closed for the stored `category`: arev up to 0.35.0 leaves a whole ledger out of `arev recurrence` when
 * one finding holds any other value there. A new category goes in ADDED_CATEGORIES (#325).
 */
const STORED_CATEGORIES = {
  changelog: "a user-visible change without its changelog entry, or a wrong entry",
  "stale-docs": "documentation, help or a comment that no longer matches the code",
  "unmet-criterion": "an acceptance criterion the change claims but does not meet",
  "missing-test": "changed behaviour with no test, or a test that cannot fail",
  "unclear-message": "an error or status text that is wrong or gives no usable next step",
  "error-handling": "a failure that is swallowed, misreported or leaves partial state",
  "input-validation": "input accepted or rejected wrongly",
  "option-interaction": "options, states or branches that are wrong in combination",
  concurrency: "a race, stale state or ordering defect",
  "path-safety": "symlink, traversal or wrong-root handling",
  "secret-exposure": "a secret or private value written or shown",
  unbounded: "no limit on size, time, memory or retries",
  encoding: "Unicode, escaping or quoting",
  compatibility: "a platform, version or schema that stops working",
} as const;
/** Categories added after 0.35.0, stored as `addedCategory`, which every released reader ignores. A report still names them in `category`. */
const ADDED_CATEGORIES = {
  "hardcoded-tunable": "an operator-tunable value compiled in as a constant, with no configuration and no stated reason",
} as const;
export const FINDING_CATEGORIES = { ...STORED_CATEGORIES, ...ADDED_CATEGORIES } as const;
export type FindingCategory = keyof typeof FINDING_CATEGORIES;

/** The ledger field that holds `category`: one released readers accept, or the one they ignore. */
export const storedCategory = (category: FindingCategory): Pick<RecordFinding, "category" | "addedCategory"> =>
  Object.hasOwn(ADDED_CATEGORIES, category) ? { addedCategory: category as keyof typeof ADDED_CATEGORIES }
    : { category: category as keyof typeof STORED_CATEGORIES };

/** A stored finding's category. An `addedCategory` this version does not know comes from a newer arev and counts as none. */
export const findingCategory = (finding: RecordFinding): FindingCategory | undefined =>
  finding.category ?? (typeof finding.addedCategory === "string" && Object.hasOwn(ADDED_CATEGORIES, finding.addedCategory) ? finding.addedCategory : undefined);

/** One finding of a `ReviewRecordV1`. `blocking`/`advisory` are the hub's `important`/`nit` in this vocabulary. */
export interface RecordFinding {
  id: string;
  kind?: string;
  term: "bugs" | "security" | "compliance";
  severity: "blocking" | "advisory";
  path?: string;
  anchor?: unknown;
  text: string;
  disposition: FindingDisposition;
  rationale?: string;
  origin: FindingOrigin;
  evidence?: string[];
  category?: keyof typeof STORED_CATEGORIES;
  addedCategory?: keyof typeof ADDED_CATEGORIES;
}

/**
 * Issue #231: agent-hub records a finding it was given no words for as `<term> finding <id>`. Such a record keeps the
 * text an earlier record of the same thread gave that id, and its path and anchor unless the new one names its own place.
 */
export function keepDescription(earlier: RecordFinding | undefined, finding: RecordFinding): RecordFinding {
  if (earlier === undefined || finding.text !== `${finding.term} finding ${finding.id}`) return finding;
  const place = earlier.path ?? (earlier.anchor as { path?: string } | undefined)?.path;
  const samePlace = finding.anchor === undefined && (finding.path === undefined || finding.path === place);
  return {
    ...finding, text: earlier.text,
    ...(samePlace && earlier.path !== undefined ? { path: earlier.path } : {}),
    ...(samePlace && earlier.anchor !== undefined ? { anchor: earlier.anchor } : {}),
  };
}

/** The report a reviewer records for one packet: `v: 1`, as the spec's Contract section states it. */
export interface ReviewRecordV1 {
  v: 1;
  packet: PacketBlock;
  reviewer: { id: string; modelFamily: string; model?: string; started: "self" | "manual" | "run"; implementer?: string; sameFamilyFallback: boolean };
  coverage: { reviewed: string[]; skipped: { path: string; reason: string }[] };
  findings: RecordFinding[];
  rubricScores?: RubricScore[];
  verdict: "approved" | "changes_requested";
  call: { ok: boolean; error?: string };
  /** The review was made without a REVIEW.md (`arev record --light` only), which `arev gate` accepts (spec AC2). */
  light?: boolean;
  /** #197: the record reviewed no path although its packet has units. Kept for its verdict text; never a round or a pass. */
  incomplete?: "no coverage";
}

/**
 * #197: a record that reviewed no path while its packet has units. The stored flag decides for new records; a record
 * written before the flag existed is judged the same way from its coverage, read-only.
 */
export function recordIncomplete(record: ReviewRecordV1): boolean {
  if (record.incomplete === "no coverage") return true;
  const { reviewable, reviewed } = reviewedUnits(record);
  return reviewable > 0 && reviewed === 0;
}

/**
 * The reviewable units (packet units not excluded) and how many of them the record reviewed, counted exactly as
 * `coverageState` counts them, so a reviewed entry outside the units does not make a record complete.
 */
export function reviewedUnits(record: Pick<ReviewRecordV1, "packet" | "coverage">): { reviewable: number; reviewed: number } {
  const excluded = new Set(record.packet.excluded?.map(({ path }) => path));
  const reviewable = new Set(record.packet.units?.filter(({ path }) => !excluded.has(path)).map(({ path }) => sanitize(path.trim())));
  return { reviewable: reviewable.size, reviewed: new Set(record.coverage.reviewed.filter(path => reviewable.has(path))).size };
}

/**
 * Ported from `@staix/agent-mem` `src/memory/screen.ts` at 0.40.0. A secret-looking string is refused before it is
 * written: the ledger outlives the session that wrote it. The local keyword rule exempts a whole lowercase
 * ASCII word followed by a single prose punctuation mark.
 *
 * These are the shapes that hold wherever they sit, so each is applied to every decoded string and to the serialized
 * line as well: in a JSON line a key and its value are separate strings, and only the line holds both - `{"token":"x",
 * "v":1}` is a secret the per-string screen never sees whole.
 */
const COMMON_SECRET_SHAPES = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bAKIA[0-9A-Z]{16}\b/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{40,}/, /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/, /\bAIza[0-9A-Za-z_-]{35}\b/, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/];

function keywordSecretPattern(boundary: string): RegExp {
  return new RegExp(String.raw`\b(?i:password|passwd|secret|api[_-]?key|token)\s*[:=]\s*(?![a-z]+[.,;:)](?=${boundary}))\S{8,}`);
}

const PROSE_BOUNDARY = String.raw`\s|$`;
const SHAPE_SECRETS = [...COMMON_SECRET_SHAPES, keywordSecretPattern(PROSE_BOUNDARY)];
// Every JSON escape for a character matched by ECMAScript \s. Only the hex digits ignore case.
const JSON_WHITESPACE_ESCAPE = /\\(?:[fnrt]|u(?i:000[9a-d]|0020|00a0|1680|200[0-9a]|202[89f]|205f|3000|feff))/;
// A closing JSON quote or an escaped whitespace character marks a decoded prose boundary.
const LINE_SHAPE_SECRETS = [
  ...COMMON_SECRET_SHAPES,
  keywordSecretPattern(String.raw`${PROSE_BOUNDARY}|"|${JSON_WHITESPACE_ESCAPE.source}`),
];

/**
 * The URL pattern is the local addition: a remote or a diagnostic can carry `scheme://user:password@host`, which no
 * token-shaped pattern catches. The colon before the `@` is what makes it a credential, so `ssh://git@host` (no
 * password) and `https://host:443/path` (no userinfo) stay clean. The user name may be empty - `https://:pw@host` is a
 * credential - and the authority ends at `/`, `?` or `#`, so `https://host:443?to=a@b` is a query, not userinfo.
 *
 * Userinfo may carry every sub-delim RFC 3986 allows, `,` and `'` among them, so both classes admit them: a password can
 * be `pa,ss` or `it's`, and excluding those characters let such a credential through the screen. Only the two characters
 * a URL cannot carry unencoded - a quote and an angle bracket - end the classes.
 *
 * That width is why this class is applied to one decoded string at a time and never to a serialized line: a JSON line
 * puts two fields side by side, so `"text":"https://example.org:443","rationale":"a@b.example"` reads as
 * `...host:443","rationale":"a@b...` - a colon, then the delimiters between the fields, then an `@`. `secretShaped`
 * screens the strings and `lineShaped` screens the line, and a field delimiter therefore can never join two values.
 */
const URL_USERINFO = /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/?#:@\"<>]*:[^\s\/?#@\"<>]+@/i;
/** Every pattern one decoded string is screened with, the URL class included. */
const SECRETS = [...SHAPE_SECRETS, URL_USERINFO];
export const secretShaped = (text: string): boolean => SECRETS.some(re => re.test(text));
/**
 * The text with every match of the decoded-string screen replaced by `<withheld>`, and the number of replacements.
 * It is built from `SECRETS`, the list `secretShaped` tests, so the two cannot drift apart.
 */
export function withholdSecrets(text: string): { text: string; count: number } {
  let count = 0;
  for (const re of SECRETS) {
    text = text.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), () => { count++; return "<withheld>"; });
  }
  return { text, count };
}
/**
 * The screen of a serialized event line: the shape patterns only. The URL class belongs to a single decoded string,
 * because a line is where two unrelated fields sit side by side.
 */
export const lineShaped = (line: string): boolean => LINE_SHAPE_SECRETS.some(re => re.test(line));

/**
 * A validated string a refusal may print: the value itself, or `<withheld>` when it is secret-shaped. A `\u` escape
 * decodes into a secret the raw-text screen cannot see, so this guard is what keeps the decoded value out of the message
 * whichever field carried it.
 */
export const shown = (value: string): string => secretShaped(value) ? "<withheld>" : value;

const MAX_EVENT_BYTES = 256 * 1024;
/**
 * A packet event is larger than any other by construction: one unit per changed file plus, per rule, the paths that
 * rule applied to. The 500-file ceiling (`MAX_FILES` in `src/packet.ts`) with 160-byte paths and three rules covering
 * them measures about 360 KB. A record embeds the packet it was validated against, so this bounds that block too.
 */
const MAX_PACKET_EVENT_BYTES = 1024 * 1024;
/** The report bound: `arev record` refuses a report file over this many bytes, measured before the file is parsed. */
export const MAX_REPORT_BYTES = 1024 * 1024;
/**
 * A record's stored line carries no cap of its own, because it is built from two bounded inputs and `sanitize`
 * (`src/frame.ts`) inflates the larger of them by more than any fixed ratio: it prefixes `> ` to every line of a run
 * that ends in a header-looking line, and its `\s*` lookahead crosses line breaks, so one blank line goes in and three
 * bytes come out. A cap below that worst case refused a report that fits (issue #15); a cap at it is the same growth
 * guess with a bigger number. So the bound is read where each input is: the packet block below, the report in
 * `src/record.ts` before it is parsed, and each text the report carries after framing where that text is validated.
 */
const eventCap = (type: LedgerEvent["type"]): number | undefined =>
  type === "record" ? undefined : type === "packet" ? MAX_PACKET_EVENT_BYTES : MAX_EVENT_BYTES;

/** The packet a record embeds is held to its own event's bound: a packet that can be written can be recorded. */
function checkRecordPacket(record: ReviewRecordV1): void {
  const packet = Buffer.byteLength(JSON.stringify(record.packet));
  if (packet > MAX_PACKET_EVENT_BYTES) {
    throw new Refusal(`the packet in this record event is ${packet} bytes, over the ${MAX_PACKET_EVENT_BYTES} bytes a packet event may be; shorten it`,
      "build the packet with arev packet and record the report it wrote");
  }
}
/**
 * Ledger reads go through `reviewGit`, so they describe the same checkout the packet does: an inherited `GIT_DIR` or
 * `GIT_WORK_TREE` would key the ledger to one repository while `arev packet` built a packet for another.
 */
const git = (cwd: string, args: string[]): string | undefined => {
  const result = reviewGit(cwd, args, { literalPathspecs: false });
  // Only the line ending git appends is stripped: `trim()` would also eat spaces that belong to the value, and
  // `rev-parse --show-toplevel` prints the worktree root that the containment check compares against.
  return result.status === 0 ? result.stdout.replace(/\r?\n$/, "") : undefined;
};

/** `host/owner/repo`, lowercased on GitHub; a non-default port stays part of the host. */
function normalizeOrigin(url: string): string | undefined {
  const scheme = /^([a-z+]+):\/\/(?:[^@/]+@)?(\[[^\]/]+\]|[^/:]+)(?::(\d*))?\/(.+?)(?:\.git)?\/?$/i.exec(url);
  const defaults: Record<string, string> = { ssh: "22", "git+ssh": "22", "ssh+git": "22", https: "443", http: "80", git: "9418" };
  const scp = scheme || url.includes("://") ? undefined : /^(?:[^@/]+@)?(\[[^\]/]+\]|[^/:]+):(.+?)(?:\.git)?\/?$/.exec(url);
  const parts = scheme
    ? [!scheme[3] || scheme[3] === defaults[scheme[1]!.toLowerCase()] ? scheme[2]! : `${scheme[2]}:${scheme[3]}`, scheme[4]!] as const
    : scp ? [scp[1]!, scp[2]!.startsWith("/") ? scp[2]!.replace(/^\/+/, "") : scp[2]!.startsWith("~") ? scp[2]! : `~/${scp[2]}`] as const : undefined;
  if (!parts || !parts[1]) return undefined;
  const host = parts[0].toLowerCase();
  return host === "github.com" ? `${host}/${parts[1].replace(/^~\/?/, "").toLowerCase()}` : `${host}/${parts[1]}`;
}

/**
 * Origin, normalized to the `host/owner/repo` the ledger's key is built from. It is the one repository name arev may
 * act on: what gh resolves for itself (`GH_REPO`, the working directory) is not this.
 */
export function reviewOrigin(cwd: string): string | undefined {
  const origin = git(cwd, ["remote", "get-url", "origin"]);
  // Whitespace around a URL is not part of it, so the one value that is trimmed is this one; a path is never trimmed.
  return origin ? normalizeOrigin(origin.trim()) : undefined;
}

/**
 * `owner/repo` of the GitHub repository origin names, or undefined when origin names no GitHub repository. Both GitHub
 * calls that name a repository read it here: `arev packet --pr` reads a pull request and `arev gate --post` writes a
 * status, and gh's own resolution (`GH_REPO`, the working directory) may name another repository - a fork's PR N is not
 * the PR the ledger keyed and reviewed.
 */
export function githubRepository(cwd: string): string | undefined {
  const [host, owner, repo, extra] = (reviewOrigin(cwd) ?? "").split("/");
  return host === "github.com" && owner && repo && extra === undefined ? `${owner}/${repo}` : undefined;
}

/** The project's ledger key. */
export function reviewProjectId(cwd: string): string {
  const normalized = reviewOrigin(cwd);
  if (normalized) return normalized;
  // Linked worktrees of one repository share `--git-common-dir`, and a key hashed from the worktree root gave each of
  // them its own ledger, so one repository reviewed from two worktrees had two halves of one history. A common dir named
  // `.git` makes its parent the working root, which every worktree of that repository agrees on - the resolution
  // agent-mem's own project key uses. The common dir is printed relative to `cwd`, so it is resolved before it is read.
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  const shared = common === undefined ? undefined : comparablePath(resolve(cwd, common));
  const root = shared === undefined ? comparablePath(cwd) : basename(shared) === ".git" ? dirname(shared) : shared;
  return `${basename(root)}@${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;
}

/** `$AGENTHUB_HOME` (default `~/.agenthub`), resolved. */
export function reviewHome(home?: string): string {
  const cwd = reviewSessionCwd();
  const env = reviewEnv();
  const directory = home ?? (env.AGENTHUB_HOME?.trim() || join(
    cwd === undefined ? homedir() : env.HOME?.trim() || userInfo().homedir, ".agenthub"));
  return cwd === undefined ? resolve(directory) : resolve(cwd, directory);
}

/** A path with its existing ancestors resolved, so a symlinked temp root compares as the worktree does. */
export function comparablePath(path: string): string {
  let current = resolve(path), suffix = "";
  for (;;) {
    try {
      return join(realpathSync(current), suffix);
    } catch { /* not there yet: compare its nearest existing parent */ }
    const parent = dirname(current);
    // The filesystem root ends the walk. A fixed step count would stop mid-path, and the caller would then compare a
    // path spelled through a symlink with the resolved one - the mismatch this resolution exists to prevent.
    if (parent === current) break;
    suffix = suffix ? join(basename(current), suffix) : basename(current);
    current = parent;
  }
  return resolve(path);
}

/**
 * `<home>/review/<project-id>/ledger.jsonl`. A ledger inside the reviewed worktree is refused: it would travel with
 * the branch and let a change rewrite the review it is judged by.
 */
export function ledgerPath(cwd: string, options: { home?: string } = {}): string {
  const home = reviewHome(options.home), review = join(home, "review");
  const segments = reviewProjectId(cwd).split("/");
  const path = join(review, ...segments, "ledger.jsonl");
  // The project key comes from the origin URL, which is not arev's to trust: a `..` or an empty segment would put the
  // ledger outside `<home>/review`, beside another project's.
  if (segments.some(segment => !segment || segment === "." || segment === "..") || !path.startsWith(review + sep)) {
    throw new Refusal("the origin remote does not name a plain repository path, so the ledger directory is refused",
      "set origin to a plain host/owner/repo URL, or remove it to key the ledger by the working tree");
  }
  refuseInsideWorktree(cwd, home, [path], "the ledger");
  return path;
}

/**
 * Refuse when `home` or any of `paths` resolves inside the worktree around `cwd`: what is kept under `home` (the ledger,
 * the host cooldown file) would travel with the branch. `what` names it in the refusal.
 */
export function refuseInsideWorktree(cwd: string, home: string, paths: readonly string[], what: string): void {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top) {
    const root = comparablePath(top), inside = (candidate: string) => candidate === root || candidate.startsWith(root + sep);
    if ([...paths, home].some(candidate => inside(comparablePath(candidate)))) {
      throw new Refusal(`AGENTHUB_HOME resolves inside the reviewed worktree (${shown(home)}); ${what} is never kept there`,
        `set AGENTHUB_HOME to a directory outside ${shown(top)}`);
    }
  } else if (gitMarkerAtOrAbove(cwd)) {
    // The probe failed where a `.git` exists, so this is a checkout whose root arev cannot read (dubious ownership, an
    // unreadable gitdir, no git on PATH) and the containment check would be skipped rather than answered. A refusal
    // there is the only fail-closed read; the same empty probe outside any repository is the supported case.
    throw new Refusal(`arev cannot read the worktree root of ${shown(cwd)}, so where ${what} lives cannot be checked`,
      "run arev from inside the checkout and make sure git can read it (git status)");
  }
}

/**
 * Whether a `.git` entry sits at or above `cwd`: the signal that separates a broken checkout from no repository at all.
 * `lstat` rather than `exists`, because a marker that exists but cannot be followed - a symlink to a target that is gone,
 * a directory this process may not search - is exactly the checkout the refusal above is for. Reading it as absence
 * would skip the containment check, which is the fail-open this signal was added to close.
 */
function gitMarkerAtOrAbove(cwd: string): boolean {
  let current = resolve(cwd);
  for (;;) {
    // A `.git` directory, and the `.git` file a linked worktree or a submodule carries, both count.
    try {
      lstatSync(join(current, ".git"));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Only "there is no such entry" continues upward; a read that was refused is a marker arev cannot rule out.
      if (code !== "ENOENT" && code !== "ENOTDIR") return true;
    }
    const parent = dirname(current);
    // The filesystem root ends the search, and only the root does: a fixed ancestor count would report "no marker" for
    // a checkout deeper than the count, which is the fail-open this probe exists to close.
    if (parent === current) return false;
    current = parent;
  }
}

/** Every string an event carries, keys included, as it was written: `JSON.stringify` escapes whitespace first. */
export function* stringsIn(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (Array.isArray(value)) for (const item of value) yield* stringsIn(item);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* stringsIn(item);
    }
  }
}

/**
 * The ledger's secret screen for an event or any value an event carries: every decoded string with `secretShaped`, and
 * the serialized line with `lineShaped`. Shared so a packet can be refused before it is written anywhere.
 */
export function eventShaped(value: unknown, line: string = JSON.stringify(value)): boolean {
  return [...stringsIn(value)].some(secretShaped) || lineShaped(line);
}

function ledgerEventLine(event: LedgerEvent): string {
  const line = JSON.stringify(event);
  const cap = eventCap(event.type);
  if (cap !== undefined && Buffer.byteLength(line) > cap) throw new Refusal(`the ${event.type} event exceeds ${cap} bytes; shorten its text`, "arev show");
  if (event.type === "record") checkRecordPacket(event.record);
  // A tab or newline inside a string becomes the two characters `\t` / `\n` in the line, so an assignment the pattern
  // needs whitespace for (`token<TAB>: <value>`) stops matching there. Every string is screened as it was written with
  // the full list, and the line with `lineShaped`: the line is where a key and its value sit together, and also where
  // two unrelated fields sit together, so the URL class - which a decoded string may need in full - is left out of it.
  if (eventShaped(event, line)) {
    throw new Refusal(`the ${event.type} event matches a secret pattern and was not written`,
      "remove the secret value from the report or rationale and retry");
  }
  return line + "\n";
}

function requireFinalNewline(fd: number, location: string): void {
  const { size } = fstatSync(fd);
  if (size === 0) return;
  const last = Buffer.alloc(1);
  if (readSync(fd, last, 0, 1, size - 1) !== 1 || last[0] !== 10) {
    throw new Refusal("The ledger is missing its final newline, so no event was appended.",
      `Inspect ${location} and restore an intact copy before retrying.`);
  }
}

const LOCK_WAIT_MS = 1_000;
const LOCK_POLL_MS = 20;
const LOCK_EX = 2, LOCK_NB = 4;
const heldLedgerLocks = new Set<string>();
type TryLedgerLock = (fd: number) => number;
let tryLedgerLock: TryLedgerLock | undefined;

/**
 * The lock attempt's result: zero on success, else the errno. A failed call whose errno reads 0 (the read is a second
 * FFI call, so it can miss the value) is taken as busy, so the caller keeps retrying until its bound instead of failing.
 */
export function flockResult(returned: number, errno: () => number): number {
  return returned === 0 ? 0 : (errno() || osConstants.errno.EAGAIN);
}

/** Load the native primitive once. Its result is zero on success or the captured errno. */
export function loadLedgerFlock(library: string): TryLedgerLock {
  const errnoSymbol = process.platform === "darwin" ? "__error" : "__errno_location";
  try {
    const native = dlopen(library, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      [errnoSymbol]: { args: [], returns: FFIType.ptr },
    });
    const errno = native.symbols[errnoSymbol]!;
    return fd => flockResult(native.symbols.flock(fd, LOCK_EX | LOCK_NB), () => read.i32(errno()!));
  } catch {
    throw new Refusal("Cannot load the native flock library for ledger locking",
      "use Bun with the platform C library available, then retry");
  }
}

function holderPid(fd: number): number | undefined {
  const bytes = Buffer.alloc(256);
  try {
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const holder = JSON.parse(bytes.toString("utf8", 0, size)) as { pid?: number } | null;
    const pid = holder?.pid;
    return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch { return undefined; }
}

/**
 * Hold the per-ledger lock for a synchronous read/append transaction. A stable lock inode avoids
 * unlink/reclaim races. The kernel releases it when a process dies; retained holder metadata
 * identifies an interrupted writer. Nested calls in this process reuse the outer lock.
 */
export function withLedgerLock<T>(file: string, use: () => T): T {
  const path = comparablePath(file) + ".lock";
  if (heldLedgerLocks.has(path)) return use();
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Refusal("Ledger locking is unavailable on this platform", "write the review ledger on macOS or Linux");
  }
  const lock = tryLedgerLock ??= loadLedgerFlock(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const visible = shown(path);
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1) throw new Refusal(`The ledger lock ${visible} is not a private regular file`,
      "inspect the lock path before retrying");
    const deadline = performance.now() + LOCK_WAIT_MS;
    let errno: number;
    while ((errno = lock(fd)) !== 0) {
      const known = osConstants.errno;
      if (errno !== known.EWOULDBLOCK && errno !== known.EAGAIN && errno !== known.EINTR) {
        const cause = Object.entries(known).find(([, code]) => code === errno)?.[0] ?? `errno ${errno}`;
        throw new Refusal(`Cannot lock the review ledger at ${visible}: flock returned ${cause}`,
          "check AGENTHUB_HOME permissions and use a local filesystem that supports flock");
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const pid = holderPid(fd);
        throw new Refusal(`The ledger lock ${visible} is busy (holder PID ${pid ?? "unknown"})`,
          "wait for the holder to finish its ledger write, then retry");
      }
      Bun.sleepSync(Math.min(LOCK_POLL_MS, remaining));
    }
    const named = lstatSync(path);
    if (actual.dev !== named.dev || actual.ino !== named.ino) {
      throw new Refusal(`The ledger lock ${visible} changed during acquisition`, "retry without removing the lock file");
    }
    const previous = holderPid(fd);
    if (previous !== undefined) console.error(`arev: warning: reclaimed stale ledger lock ${visible} from PID ${previous}`);
    const metadata = JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n";
    ftruncateSync(fd, 0);
    writeSync(fd, metadata, 0, "utf8");
    heldLedgerLocks.add(path);
    try { return use(); }
    finally {
      heldLedgerLocks.delete(path);
      ftruncateSync(fd, 0);
    }
  } finally { closeSync(fd); }
}

/** Appends one line per event under the ledger lock. Existing ledger bytes are never changed. */
export function appendEvent(cwd: string, event: LedgerEvent, options: { home?: string } = {}): void {
  const line = ledgerEventLine(event);
  const path = ledgerPath(cwd, options);
  withLedgerLock(path, () => {
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try { requireFinalNewline(fd, shown(path)); }
      finally { closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    appendFileSync(path, line, { mode: 0o600 });
  });
}

/** Every disposition a resolve event may carry at this contract (1.3.0). */
export const RESOLVE_DISPOSITIONS = ["fixed", "false_positive", "accepted", "deferred"] as const;

function ledgerEvents(text: string, next: string): LedgerEvent[] {
  const latest = new Map<number, LedgerEvent>();
  const events: LedgerEvent[] = [];
  text.split("\n").forEach((line, index) => {
    if (!line.trim()) return;
    let event: LedgerEvent;
    try {
      event = JSON.parse(line) as LedgerEvent;
    } catch {
      throw new Refusal(`ledger line ${index + 1} is not valid JSON; the ledger is append-only and is not repaired`,
        next);
    }
    // #195 Design 4: a resolve disposition this version does not know was written by a newer arev. Replaying it as any
    // known state would misread it, so the reader refuses it and names the upgrade.
    const row = event as { type?: unknown; as?: unknown } | null;
    const as: unknown = row?.type === "resolve" ? row.as : undefined;
    if (as !== undefined && !RESOLVE_DISPOSITIONS.includes(as as never)) {
      throw new Refusal(`ledger line ${index + 1} resolves a finding as ${typeof as === "string" ? shown(as) : "<invalid>"}, which this arev does not know`,
        "upgrade arev (and agent-hub's pinned core) to the version that wrote this ledger, then retry");
    }
    if (event?.type === "record") {
      const pr = event.record?.packet?.subject?.pr;
      if (pr !== undefined) latest.set(pr, event);
    } else if (event?.type === "resolve" && event.delegation?.source && event.pr !== undefined) {
      const target = latest.get(event.pr);
      if (target) carriedTargets.set(event, target);
    }
    events.push(event);
  });
  return events;
}

/** Every event in file order. A malformed line is reported, never skipped or repaired. */
export function readLedger(cwd: string, options: { home?: string } = {}): LedgerEvent[] {
  const file = ledgerPath(cwd, options);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return ledgerEvents(text, `inspect ${file}`);
}

function withReviewLedger<T>(file: string, home: string, flags: number, use: (fd: number) => T): T {
  const review = join(reviewHome(home), "review");
  const path = resolve(file);
  const refusePath = () => new Refusal("The ledger must be a regular file inside review home.",
    "Select an existing project ledger under AGENTHUB_HOME/review.");
  if (path !== file || !path.startsWith(review + sep) || basename(path) !== "ledger.jsonl") throw refusePath();
  const segments = path.slice(review.length + 1).split(sep);
  if (segments.length < 2 || segments.some(segment => !segment || segment === "." || segment === "..")) throw refusePath();
  const root = join(realpathSync(reviewHome(home)), "review");
  const target = join(root, ...segments);
  const contained = () => {
    if (realpathSync(root) !== root || realpathSync(target) !== target || !lstatSync(target).isFile()) throw refusePath();
  };
  contained();
  const fd = openSync(target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd);
    contained();
    const named = lstatSync(target);
    if (!actual.isFile() || named.dev !== actual.dev || named.ino !== actual.ino) throw refusePath();
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

/** Open a contained ledger for a read without acquiring the write lock. */
export function withLedgerReaderAt<T>(file: string, home: string, use: (fd: number) => T): T {
  return withReviewLedger(file, home, constants.O_RDONLY, use);
}

const ledgerRevision = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export function readLedgerSnapshotAt(file: string, { home }: { home: string }) {
  return withLedgerReaderAt(file, home, fd => {
    const bytes = readFileSync(fd);
    return { events: ledgerEvents(bytes.toString("utf8"), "Inspect the selected project ledger."),
      revision: ledgerRevision(bytes) };
  });
}

export function readLedgerAt(file: string, options: { home: string }): LedgerEvent[] {
  return readLedgerSnapshotAt(file, options).events;
}

/** Validate a console-selected ledger path before locking it. */
export function withLedgerLockAt<T>(file: string, { home }: { home: string }, use: () => T): T {
  return withReviewLedger(file, home, constants.O_RDONLY, () => withLedgerLock(file, use));
}

/** Compare the supplied revision and append under the same lock. */
export function appendEventAt(file: string, event: LedgerEvent, options: { home: string; revision?: string }): void {
  const line = ledgerEventLine(event);
  withLedgerLockAt(file, options, () => withReviewLedger(file, options.home, constants.O_RDWR | constants.O_APPEND, fd => {
    if (options.revision !== undefined && ledgerRevision(readFileSync(fd)) !== options.revision) {
      throw new Refusal("The ledger changed after preview.", "Refresh the review and preview the disposition again.");
    }
    requireFinalNewline(fd, "this project's ledger.jsonl under AGENTHUB_HOME/review");
    appendFileSync(fd, line);
  }));
}

/** Sorted-key JSON, so two spellings of one value hash the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(row[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The record's id: the sha256 of its canonical JSON, the same rule the packet id follows. */
export const recordId = (record: ReviewRecordV1): string => createHash("sha256").update(canonicalJson(record)).digest("hex");
