import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, existsSync, statSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { canonicalJson, comparablePath, flockResult, ledgerPath, lineShaped, loadLedgerFlock, readLedger, readUpTo, recordId, Refusal, reviewProjectId, secretShaped, appendEvent, appendEventAt, withLedgerLock, type LedgerEvent, type PacketBlock, type ReviewRecordV1 } from "../src/ledger.ts";

test("readUpTo reads to the end of the file or to its length, whichever comes first (#343)", () => {
  const dir = mkdtempSync(join(tmpdir(), "arev-read-up-to-")), file = join(dir, "file");
  const read = (length: number) => {
    const fd = fs.openSync(file, "r");
    try { return readUpTo(fd, length).toString(); } finally { fs.closeSync(fd); }
  };
  try {
    writeFileSync(file, "abcdef");
    expect([read(10), read(6), read(4)]).toEqual(["abcdef", "abcdef", "abcd"]);
    const readSync = fs.readSync;
    const spy = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: Buffer, offset: number, _length: number, position: null) =>
      readSync(fd, buffer, offset, 1, position)) as typeof fs.readSync);
    try {
      expect([read(10), read(4)]).toEqual(["abcdef", "abcd"]);
      expect(spy.mock.calls.length).toBe(7 + 4);
    } finally { spy.mockRestore(); }
    writeFileSync(file, "");
    expect(read(4)).toBe("");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("keyword screening exempts only a whole lowercase word with one closing mark", () => {
  for (const mark of ".,;:)") {
    expect(lineShaped("special TOKEN: representations" + mark)).toBe(false);
  }
  for (const text of [
    "token: abcdefgh12", "password = hunter2hunter2", "api_key: Zx9_aaaaaaaa",
    "token: abcdefghij", "secret: correct-horse-battery.", "token: fixture-secret-value",
    "token: Representations,", "token: representations,,", 'token: "representations,"',
    "special token: representations, then password: abcdefgh12",
  ]) {
    expect(lineShaped(text)).toBe(true);
    expect(secretShaped(text)).toBe(true);
  }
});

test("serialized keyword screening recognizes JSON prose boundaries", () => {
  for (const suffix of ["", "\nNext", "\rNext", "\tNext"]) {
    const text = "special token: representations." + suffix;
    expect(lineShaped(JSON.stringify({ text }))).toBe(false);
  }
  for (const text of [
    "token: abcdefgh12", "token: abcdefghij", "token: fixture-secret-value",
    "secret: correct-horse-battery.", "token: representations,,",
    "token: Representations,", "token: abcdefgh,1234",
  ]) {
    expect(lineShaped(text)).toBe(true);
    expect(lineShaped(JSON.stringify({ text }))).toBe(true);
  }
  for (const text of ['token: representations,"quoted"', "token: representations.\\nNext"]) {
    expect(lineShaped(JSON.stringify({ text }))).toBe(true);
    expect(secretShaped(text)).toBe(true);
  }
});

test("serialized keyword screening accepts escaped ECMAScript whitespace only", () => {
  for (const encoded of [String.raw`special token: representations.\fNext`, String.raw`special token: representations.\u0020Next`]) {
    const rawReport = `{"text":"${encoded}"}`;
    const { text } = JSON.parse(rawReport);
    expect(lineShaped(encoded)).toBe(false);
    expect(lineShaped(rawReport)).toBe(false);
    expect(lineShaped(text)).toBe(false);
    expect(lineShaped(JSON.stringify({ text }))).toBe(false);
    expect(secretShaped(encoded)).toBe(true);
    expect(secretShaped(text)).toBe(false);
  }
  const encoded = String.raw`token: abcdefgh,\u0031234`;
  const rawReport = `{"text":"${encoded}"}`;
  const { text } = JSON.parse(rawReport);
  expect(lineShaped(encoded)).toBe(true);
  expect(lineShaped(rawReport)).toBe(true);
  expect(lineShaped(JSON.stringify({ text }))).toBe(true);
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function fixture(): { repo: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "arev-ledger-"));
  roots.push(root);
  const repo = join(root, "repo"), home = join(root, "agenthub");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  return { repo, home };
}

const HEAD = "a".repeat(40);
const resolveEvent = (rationale?: string): LedgerEvent => ({
  v: 1, type: "resolve", at: "2026-11-26T00:00:00.000Z", head: HEAD, finding: "bugs:one", as: "fixed",
  ...(rationale === undefined ? {} : { rationale }),
});

const ledgerModule = new URL("../src/ledger.ts", import.meta.url).href;

test("an unavailable native lock library gives a refusal with a next step", () => {
  const missing = join(tmpdir(), "arev-fixture-missing-libc.so");
  try {
    loadLedgerFlock(missing);
    throw new Error("expected native library refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Refusal).message).toContain("Cannot load the native flock library");
    expect((error as Refusal).next).toContain("platform C library");
  }
});

test("concurrent processes append intact newline-terminated ledger events", async () => {
  const { repo, home } = fixture();
  const programs = [1, 2].map(writer => Bun.spawn([process.execPath, "-e", `
    import { appendEvent } from ${JSON.stringify(ledgerModule)};
    for (let index = 0; index < 20; index++) {
      appendEvent(${JSON.stringify(repo)}, { ...${JSON.stringify(resolveEvent())}, rationale: "${writer}:" + index });
    }
  `], { cwd: repo, env: { ...process.env, AGENTHUB_HOME: home }, stderr: "pipe", stdout: "ignore" }));
  const results = await Promise.all(programs.map(async child => ({ code: await child.exited,
    stderr: await new Response(child.stderr).text() })));
  for (const result of results) expect(result.code, result.stderr).toBe(0);
  const text = readFileSync(ledgerPath(repo, { home }), "utf8");
  expect(text.endsWith("\n")).toBe(true);
  const lines = text.trimEnd().split("\n");
  expect(lines).toHaveLength(40);
  expect(new Set(lines.map(line => JSON.parse(line).rationale)).size).toBe(40);
}, 10_000);

test("a held ledger lock refuses after the bound and names its holder", () => {
  const { repo, home } = fixture();
  const path = ledgerPath(repo, { home });
  withLedgerLock(path, () => {
    const child = Bun.spawnSync([process.execPath, "-e", `
      import { appendEvent } from ${JSON.stringify(ledgerModule)};
      try { appendEvent(${JSON.stringify(repo)}, ${JSON.stringify(resolveEvent())}); }
      catch (error) { console.error(error.message, error.next); process.exit(1); }
    `], { cwd: repo, env: { ...process.env, AGENTHUB_HOME: home }, timeout: 4_000 });
    expect(child.exitCode).toBe(1);
    const stderr = child.stderr.toString();
    expect(stderr).toContain(comparablePath(path) + ".lock");
    expect(stderr).toContain(`holder PID ${process.pid}`);
    expect(stderr).toContain("wait for the holder to finish its ledger write, then retry");
    expect(readLedger(repo, { home })).toEqual([]);
  });
});

test("a terminated writer leaves metadata that the next writer reclaims with a note", () => {
  const { repo, home } = fixture();
  const path = ledgerPath(repo, { home });
  const env = { ...process.env, AGENTHUB_HOME: home };
  const stopped = Bun.spawnSync([process.execPath, "-e", `
    import { withLedgerLock } from ${JSON.stringify(ledgerModule)};
    withLedgerLock(${JSON.stringify(path)}, () => process.exit(0));
  `], { cwd: repo, env });
  expect(stopped.exitCode).toBe(0);
  const holder = JSON.parse(readFileSync(path + ".lock", "utf8"));
  expect(holder.startedAt).toBeGreaterThan(0);
  const reclaimed = Bun.spawnSync([process.execPath, "-e", `
    import { appendEvent } from ${JSON.stringify(ledgerModule)};
    appendEvent(${JSON.stringify(repo)}, ${JSON.stringify(resolveEvent())});
  `], { cwd: repo, env });
  expect(reclaimed.exitCode, reclaimed.stderr.toString()).toBe(0);
  expect(reclaimed.stderr.toString()).toContain(`reclaimed stale ledger lock ${comparablePath(path)}.lock from PID ${holder.pid}`);
  expect(readLedger(repo, { home })).toEqual([resolveEvent()]);
});

test("the project id is the origin URL normalized to host and path, as amem derives it", () => {
  const { repo } = fixture();
  for (const [origin, expected] of [
    ["https://github.com/STAIxBWLB/Agent-Review.git", "github.com/staixbwlb/agent-review"],
    ["https://github.com/STAIxBWLB/Agent-Review", "github.com/staixbwlb/agent-review"],
    ["git@github.com:STAIxBWLB/Agent-Review.git", "github.com/staixbwlb/agent-review"],
    ["ssh://git@github.com:22/STAIxBWLB/Agent-Review.git", "github.com/staixbwlb/agent-review"],
    ["ssh://git@example.com:2222/team/r.git", "example.com:2222/team/r"],
    ["https://example.com/team/r", "example.com/team/r"],
  ] as const) {
    if (git(repo, ["remote"]).split("\n").includes("origin")) git(repo, ["remote", "set-url", "origin", origin]);
    else git(repo, ["remote", "add", "origin", origin]);
    expect(reviewProjectId(repo), origin).toBe(expected);
  }
  git(repo, ["remote", "remove", "origin"]);
  expect(reviewProjectId(repo)).toMatch(/^repo@[a-f0-9]{8}$/);
});

test("the ledger lives under AGENTHUB_HOME/review/<project-id>/ and never in the worktree", () => {
  const { repo, home } = fixture();
  git(repo, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  expect(ledgerPath(repo, { home })).toBe(join(home, "review", "github.com/owner/repo", "ledger.jsonl"));
  expect(() => ledgerPath(repo, { home: join(repo, "ledger-home") })).toThrow(Refusal);
  expect(() => ledgerPath(repo, { home: join(repo, "ledger-home") })).toThrow("AGENTHUB_HOME resolves inside the reviewed worktree");
});

test("the containment refusal withholds a secret-shaped home or worktree root", () => {
  const { repo } = fixture();
  // Both paths are the caller's text: a directory named after a token is not arev's to print, and this refusal is the one
  // that names them.
  const secret = "ghp_" + "a".repeat(36);
  const inside = join(repo, secret);
  mkdirSync(inside);
  const refused = (() => {
    try {
      ledgerPath(repo, { home: inside });
      return undefined;
    } catch (error) {
      return error as Refusal;
    }
  })();
  expect(refused?.message).toBe("AGENTHUB_HOME resolves inside the reviewed worktree (<withheld>); the ledger is never kept there");
  expect(refused?.next).toBe(`set AGENTHUB_HOME to a directory outside ${comparablePath(repo)}`);
  expect(refused?.message).not.toContain(secret);

  // The worktree root is the other path in that message, and it is withheld on its own: a checkout named after a token
  // inside a plainly named home.
  const root = mkdtempSync(join(tmpdir(), "arev-ledger-secret-"));
  roots.push(root);
  const named = join(root, secret);
  mkdirSync(named);
  git(named, ["init", "-q", "-b", "main"]);
  const other = (() => {
    try {
      ledgerPath(named, { home: join(named, "ledger-home") });
      return undefined;
    } catch (error) {
      return error as Refusal;
    }
  })();
  expect(other?.next).toBe("set AGENTHUB_HOME to a directory outside <withheld>");
  expect(other?.next).not.toContain(secret);
});

test("a worktree whose path ends in a space is compared as it is, so a ledger inside it is still refused", () => {
  const root = mkdtempSync(join(tmpdir(), "arev-ledger-space-"));
  roots.push(root);
  // `rev-parse --show-toplevel` prints this path with its trailing space; stripping the whole output would compare
  // against a different, non-existent root and let the ledger sit inside the worktree it would then travel with.
  const repo = join(root, "repo ");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  expect(reviewProjectId(repo)).toMatch(/^repo @[a-f0-9]{8}$/);
  expect(ledgerPath(repo, { home: join(root, "agenthub") })).toBe(join(root, "agenthub", "review", reviewProjectId(repo), "ledger.jsonl"));
  expect(() => ledgerPath(repo, { home: join(repo, "ledger-home") })).toThrow("AGENTHUB_HOME resolves inside the reviewed worktree");
});

test("the project key and the worktree check follow the reviewed checkout, not an inherited GIT_DIR", () => {
  const { repo } = fixture();
  // A second repository, named by GIT_DIR/GIT_WORK_TREE as a submodule or a hook would: the ledger must still describe
  // the checkout `arev packet` describes, or the containment rule is checked against the wrong tree.
  const other = join(dirname(repo), "other");
  mkdirSync(other);
  git(other, ["init", "-q", "-b", "main"]);
  git(other, ["remote", "add", "origin", "https://github.com/other/repo.git"]);
  git(repo, ["remote", "add", "origin", "https://github.com/owner/repo.git"]);
  const previous = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  try {
    process.env.GIT_DIR = join(other, ".git");
    process.env.GIT_WORK_TREE = other;
    expect(reviewProjectId(repo)).toBe("github.com/owner/repo");
    expect(() => ledgerPath(repo, { home: join(repo, "ledger-home") })).toThrow("AGENTHUB_HOME resolves inside the reviewed worktree");
    expect(ledgerPath(repo, { home: join(dirname(repo), "agenthub") })).toContain(join("review", "github.com", "owner", "repo"));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("a packet event at the 500-file ceiling fits its own bound, and so does a record of the same packet", () => {
  const { repo, home } = fixture();
  // The largest packet a supported subject builds: 500 units with 160-byte paths, and three rules that each applied to
  // all of them (REVIEW.md plus two rule files under it), which is what `MAX_FILES` in src/packet.ts allows.
  const unitPath = (index: number) => `src/${String(index).padStart(3, "0")}/${"d".repeat(151)}.ts`;
  const units = Array.from({ length: 500 }, (_, index) => ({ path: unitPath(index), status: "M", insertions: 12, deletions: 3 }));
  const rules = ["REVIEW.md", "docs/review.md", ".github/review.md"].map(name => ({ name, sha256: "e".repeat(64), appliesTo: units.map(unit => unit.path) }));
  const packet: PacketBlock = { id: "d".repeat(64), subject: { kind: "range", base: HEAD, head: "b".repeat(40), mergeBase: HEAD }, units, rules };
  appendEvent(repo, { v: 1, type: "packet", at: "2026-11-26T00:00:00.000Z", review: { advisory_cap: 5 }, packet }, { home });
  // A record embeds the packet it was validated against beside a coverage list of the same paths, so it is the second
  // event that reaches this size. Full coverage, as a recorded review of that packet necessarily has.
  appendEvent(repo, {
    v: 1, type: "record", at: "2026-11-26T00:00:01.000Z", id: "f".repeat(64),
    record: {
      v: 1, packet,
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
      coverage: { reviewed: units.map(unit => unit.path), skipped: [] },
      findings: [], verdict: "approved", call: { ok: true },
    },
  }, { home });
  const [packetLine, recordLine] = readFileSync(ledgerPath(repo, { home }), "utf8").trim().split("\n");
  // Over the bound every other event keeps and under the one these two carry: this is the size a supported subject reaches.
  for (const [name, line] of [["packet", packetLine], ["record", recordLine]] as const) {
    expect(Buffer.byteLength(line!), name).toBeGreaterThan(256 * 1024);
    expect(Buffer.byteLength(line!), name).toBeLessThan(1024 * 1024);
  }
});

test("a record of the largest packet and the largest report is written, because its bound is read on its inputs", () => {
  const { repo, home } = fixture();
  // The issue's shape: the 500-unit ceiling with 400-byte paths, two rules covering all of them, and a report that
  // covers every unit while skipping half of them with a 600-byte reason. The embedded packet alone is under the packet
  // bound and the stored line is the sum of that packet and the report, over the 1 MiB a record used to be held to.
  const unitPath = (index: number) => `src/${String(index).padStart(3, "0")}/${"d".repeat(391)}.ts`;
  const units = Array.from({ length: 500 }, (_, index) => ({ path: unitPath(index), status: "M", insertions: 1, deletions: 1 }));
  const rules = ["REVIEW.md", "docs/review.md"].map(name => ({ name, sha256: "e".repeat(64), appliesTo: units.map(unit => unit.path) }));
  const packet: PacketBlock = { id: "d".repeat(64), subject: { kind: "range", base: HEAD, head: "b".repeat(40), mergeBase: HEAD }, units, rules };
  appendEvent(repo, {
    v: 1, type: "record", at: "2026-11-26T00:00:01.000Z", id: "f".repeat(64),
    record: {
      v: 1, packet,
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
      coverage: {
        reviewed: units.map(unit => unit.path),
        skipped: units.slice(0, 250).map(unit => ({ path: unit.path, reason: "s".repeat(600) })),
      },
      findings: [], verdict: "approved", call: { ok: true },
    },
  }, { home });
  const line = readFileSync(ledgerPath(repo, { home }), "utf8").trim();
  // Measured on the written line: over the packet event's 1 MiB (the bound a record was held to before #12) and stored
  // as written, because no fixed cap is compared with it.
  expect(Buffer.byteLength(line)).toBeGreaterThan(1024 * 1024);
  expect(Buffer.byteLength(line)).toBeLessThan(2 * 1024 * 1024);
});

test("an event over its own bound is refused, and the refusal names the event type", () => {
  const { repo, home } = fixture();
  expect(() => appendEvent(repo, resolveEvent("x".repeat(300 * 1024)), { home })).toThrow("the resolve event exceeds 262144 bytes");
  // Each of the two larger bounds belongs to its own event, and each refusal names itself.
  expect(() => appendEvent(repo, {
    v: 1, type: "packet", at: "2026-11-26T00:00:00.000Z",
    packet: { id: "d".repeat(64), subject: { kind: "range", base: HEAD, head: HEAD, mergeBase: HEAD }, units: [{ path: "x".repeat(1024 * 1024) }] },
  }, { home })).toThrow("the packet event exceeds 1048576 bytes");
  // A record is not compared with a cap of its own: the packet block it embeds is, because that block is a packet event's
  // payload. The report half is bounded where `arev record` reads its file, which no ledger call can see.
  expect(() => appendEvent(repo, {
    v: 1, type: "record", at: "2026-11-26T00:00:00.000Z", id: "f".repeat(64),
    record: {
      v: 1,
      packet: { id: "d".repeat(64), subject: { kind: "range", base: HEAD, head: HEAD, mergeBase: HEAD }, units: [{ path: "x".repeat(1024 * 1024) }] },
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
      coverage: { reviewed: [], skipped: [{ path: "src/a.ts", reason: "x".repeat(2 * 1024 * 1024) }] },
      findings: [], verdict: "approved", call: { ok: true },
    },
  }, { home })).toThrow(/^the packet in this record event is \d+ bytes, over the 1048576 bytes a packet event may be; shorten it$/);
  expect(existsSync(ledgerPath(repo, { home }))).toBe(false);
});

test("a checkout whose worktree root cannot be read refuses the ledger rather than skipping the containment check", () => {
  const root = mkdtempSync(join(tmpdir(), "arev-ledger-broken-"));
  roots.push(root);
  // A `.git` entry git itself cannot read: `rev-parse --show-toplevel` fails, and the containment check would be skipped.
  // The marker is what separates that from the supported case of a plain directory outside any repository, which the
  // next assertion keeps readable - `arev show` exits 0 there with its no-ledger line.
  const broken = join(root, "broken");
  mkdirSync(broken);
  writeFileSync(join(broken, ".git"), "gitdir: /nonexistent/gitdir\n");
  expect(() => ledgerPath(broken, { home: join(root, "agenthub") }))
    .toThrow("so where the ledger lives cannot be checked");
  // A marker that exists but cannot be followed is the same checkout: a `.git` symlink whose target is gone reads as
  // absent to a stat that follows links, and skipping the check there is the fail-open this signal exists to close.
  const unlinked = join(root, "unlinked");
  mkdirSync(unlinked);
  symlinkSync(join(root, "gone"), join(unlinked, ".git"));
  expect(() => ledgerPath(unlinked, { home: join(root, "agenthub") }))
    .toThrow("so where the ledger lives cannot be checked");
  // The search runs to the filesystem root, so distance does not turn the same checkout into "no marker": a fixed
  // ancestor count would stop short of the marker here and skip the check, one level further away from the same hole.
  const deep = join(unlinked, ...Array.from({ length: 70 }, (_, index) => `d${index}`));
  mkdirSync(deep, { recursive: true });
  expect(() => ledgerPath(deep, { home: join(root, "agenthub") }))
    .toThrow("so where the ledger lives cannot be checked");
  // The refusal names that directory only when it may be shown: a secret-shaped segment makes it `<withheld>`, the same
  // screen every other refusal value goes through.
  const secret = join(root, "sk-abcdefghijklmnopqrstuvwx");
  mkdirSync(secret);
  writeFileSync(join(secret, ".git"), "gitdir: /nonexistent/gitdir\n");
  let refusal = "";
  try {
    ledgerPath(secret, { home: join(root, "agenthub") });
  } catch (error) {
    refusal = (error as Refusal).message;
  }
  expect(refusal).toContain("arev cannot read the worktree root of <withheld>");
  expect(refusal).not.toContain("abcdefghijklmnopqrstuvwx");
  const outside = join(root, "plain");
  mkdirSync(outside);
  expect(ledgerPath(outside, { home: join(root, "agenthub") })).toContain(join("review"));
});

test("a missing path below a symlinked ancestor is resolved however deep it is", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "arev-ledger-deep-")));
  roots.push(base);
  const real = join(base, "real"), alias = join(base, "alias");
  mkdirSync(real);
  symlinkSync(real, alias);
  // Nothing below the alias exists yet - a ledger file's own path is the usual case - so the walk has to reach the alias
  // itself. A fixed step count stops short and answers with the unresolved spelling, which is the mismatch between a
  // path spelled through a link and the worktree root this resolution exists to prevent.
  const below = Array.from({ length: 70 }, (_, index) => `d${index}`);
  expect(comparablePath(join(alias, ...below))).toBe(join(real, ...below));
});

test("a repository without an origin keeps one ledger across its linked worktrees", () => {
  const { repo } = fixture();
  git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
  const linked = join(dirname(repo), "linked");
  git(repo, ["worktree", "add", "-q", linked]);
  expect(git(repo, ["remote"])).toBe("");
  // The common git dir is the same in every worktree, so both checkouts key the same ledger; the worktree root alone
  // would give each its own.
  expect(reviewProjectId(linked)).toBe(reviewProjectId(repo));
  expect(reviewProjectId(repo)).toMatch(/^repo@[a-f0-9]{8}$/);
});

test("events are appended one JSON line each and an earlier line is never rewritten", () => {
  const { repo, home } = fixture();
  const path = ledgerPath(repo, { home });
  expect(readLedger(repo, { home })).toEqual([]);
  appendEvent(repo, resolveEvent(), { home });
  const first = readFileSync(path, "utf8");
  appendEvent(repo, resolveEvent("settled by the follow-up commit"), { home });
  const second = readFileSync(path, "utf8");
  expect(second.startsWith(first)).toBe(true);
  expect(second.slice(first.length)).toBe(JSON.stringify(resolveEvent("settled by the follow-up commit")) + "\n");
  expect(readLedger(repo, { home })).toEqual([resolveEvent(), resolveEvent("settled by the follow-up commit")]);
});

test("a malformed ledger line is reported with its number and the file is left as it was", () => {
  const { repo, home } = fixture();
  const path = ledgerPath(repo, { home });
  appendEvent(repo, resolveEvent(), { home });
  appendFileSync(path, "{not json}\n");
  const before = readFileSync(path, "utf8");
  expect(() => readLedger(repo, { home })).toThrow("ledger line 2 is not valid JSON");
  expect(readFileSync(path, "utf8")).toBe(before);
});

test("a secret-shaped value is refused before it reaches the ledger", () => {
  const { repo, home } = fixture();
  const path = ledgerPath(repo, { home });
  expect(secretShaped("token = abcdefgh1234")).toBe(true);
  expect(secretShaped("fixed in src/ledger.ts:12")).toBe(false);
  expect(() => appendEvent(repo, resolveEvent("token = abcdefgh1234"), { home })).toThrow(Refusal);
  expect(() => appendEvent(repo, resolveEvent("token = abcdefgh1234"), { home })).toThrow("matches a secret pattern");
  expect(readLedger(repo, { home })).toEqual([]);
  expect(() => readFileSync(path, "utf8")).toThrow();
});

test("a secret separated from its key by a tab or a newline is refused, in a nested string too", () => {
  const { repo, home } = fixture();
  // The line-level screen runs on the serialized JSON, where one tab or newline is the two characters `\t` / `\n`. An
  // assignment that separates its key from `:` or `=` with one of them needs that whitespace as whitespace, so the
  // serialized line no longer matches it - and the write would put the value in the ledger and in `show --json`.
  expect(secretShaped(JSON.stringify({ text: "token\t: abcdefgh1" }))).toBe(false);
  for (const text of ["token\t: abcdefgh1", "token\n= abcdefgh1", "password\t: hunter2hunter2", "api_key\n= abcdefgh1"]) {
    expect(() => appendEvent(repo, resolveEvent(text), { home }), JSON.stringify(text)).toThrow("matches a secret pattern");
  }
  // A tab or a newline straight after the colon, and a string nested inside the event, are refused the same way.
  for (const text of ["token:\tabcdefgh1", "token:\nabcdefgh1"]) {
    expect(() => appendEvent(repo, resolveEvent(text), { home }), JSON.stringify(text)).toThrow("matches a secret pattern");
  }
  // A string nested inside the event is screened the same way: here a finding's text.
  const nested: LedgerEvent = {
    v: 1, type: "record", at: "2026-11-26T00:00:00.000Z", id: "e".repeat(64),
    record: {
      v: 1,
      packet: { id: "c".repeat(64), subject: { kind: "range", head: HEAD } },
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
      coverage: { reviewed: [], skipped: [] },
      findings: [{ id: "bugs:one", term: "bugs", severity: "blocking", text: "token\t: abcdefgh1", disposition: "open", origin: "introduced" }],
      verdict: "changes_requested",
      call: { ok: true },
    },
  };
  expect(() => appendEvent(repo, nested, { home })).toThrow("matches a secret pattern");
  expect(readLedger(repo, { home })).toEqual([]);
});

test("a finding whose text is a bare host:port and whose rationale is an email records, because the line carries no credential", () => {
  const { repo, home } = fixture();
  // The two fields sit side by side in the serialized event: `...host:443","rationale":"a@b.example` is a colon, then
  // the delimiters between the fields, then an `@`. The URL class may not span those delimiters, so the line is screened
  // without it and each string with it - a real review finding over `https://example.org:443` with a rationale naming
  // its author is the shape that hits it.
  const event: LedgerEvent = {
    v: 1, type: "record", at: "2026-11-26T00:00:00.000Z", id: "b".repeat(64),
    record: {
      v: 1,
      packet: { id: "c".repeat(64), subject: { kind: "range", head: HEAD } },
      reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
      coverage: { reviewed: ["src/gate.ts"], skipped: [] },
      findings: [{ id: "bugs:one", term: "bugs", severity: "blocking", path: "src/gate.ts", text: "https://example.org:443",
        disposition: "fixed", rationale: "a@b.example", origin: "introduced" }],
      verdict: "approved", call: { ok: true },
    },
  };
  appendEvent(repo, event, { home });
  // The written line is what the screen reads, so the case pins it rather than the event object: the line's screen holds
  // the shapes that need a key beside its value and leaves the URL class out, which is what keeps two fields apart.
  expect(lineShaped(readFileSync(ledgerPath(repo, { home }), "utf8").trim())).toBe(false);
  expect(readLedger(repo, { home })).toEqual([event]);
});

test("userinfo with a sub-delim is a credential in one string, and the line's screen is what keeps two fields apart", () => {
  const { repo, home } = fixture();
  // RFC 3986 allows every sub-delim in userinfo, so `,` and `'` are as valid in a password as a letter is. A class that
  // excluded them to make the line's screen safe missed both, and a credential URL could then be stored or printed.
  for (const credential of ["https://u:pa,ss@host", "https://u:it's@host", "https://u:p!$&()*+;w@host"]) {
    expect(secretShaped(credential), credential).toBe(true);
    expect(() => appendEvent(repo, resolveEvent(`could not fetch ${credential}`), { home }), credential)
      .toThrow("matches a secret pattern");
  }
  expect(readLedger(repo, { home })).toEqual([]);
  // One string is where a URL can live, and the line is where two unrelated fields sit side by side. The line's screen
  // therefore does not look for a URL at all - that is the string screen's job - and it keeps the shapes only the line
  // can see: an assignment whose key ends one value and whose secret starts the next is neither string's, and the line
  // is the one place both halves meet. Merging the two lists would either miss a `,` credential or join two fields.
  expect(lineShaped("could not fetch https://u:pa,ss@host"), "no URL detection on the line").toBe(false);
  const line = JSON.stringify({ text: "https://example.org:443", rationale: "a@b.example" });
  expect(secretShaped(line), "the string's screen alone").toBe(false);
  expect(lineShaped(line)).toBe(false);
  const split = { a: "token:", b: "abcdefgh1" };
  expect(secretShaped(split.a) || secretShaped(split.b), "neither value alone").toBe(false);
  expect(lineShaped(JSON.stringify(split))).toBe(true);
});

test("an origin that does not name a plain repository path is refused, and nothing is written outside review", () => {
  const { repo, home } = fixture();
  git(repo, ["remote", "add", "origin", "https://github.com/../evil.git"]);
  expect(reviewProjectId(repo)).toBe("github.com/../evil");
  expect(() => ledgerPath(repo, { home })).toThrow("does not name a plain repository path");
  expect(() => appendEvent(repo, resolveEvent(), { home })).toThrow(Refusal);
  // An empty segment is refused by the component check alone, and the read path is closed too.
  git(repo, ["remote", "set-url", "origin", "ssh://git@example.com//team/r.git"]);
  expect(reviewProjectId(repo)).toBe("example.com//team/r");
  expect(() => ledgerPath(repo, { home })).toThrow("does not name a plain repository path");
  expect(() => readLedger(repo, { home })).toThrow("does not name a plain repository path");
  expect(existsSync(join(home, "review"))).toBe(false);
});

test("the record id is the sha256 of the canonical JSON, so key order does not change it", () => {
  const record = (findings: ReviewRecordV1["findings"]): ReviewRecordV1 => ({
    v: 1,
    packet: { id: "c".repeat(64), subject: { kind: "range", head: HEAD } },
    reviewer: { id: "claude", modelFamily: "anthropic", started: "self", sameFamilyFallback: false },
    coverage: { reviewed: ["src/a.ts"], skipped: [] },
    findings,
    verdict: "approved",
    call: { ok: true },
  });
  const reordered: ReviewRecordV1 = {
    call: { ok: true },
    verdict: "approved",
    findings: [],
    coverage: { skipped: [], reviewed: ["src/a.ts"] },
    reviewer: { sameFamilyFallback: false, started: "self", modelFamily: "anthropic", id: "claude" },
    packet: { subject: { head: HEAD, kind: "range" }, id: "c".repeat(64) },
    v: 1,
  };
  expect(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
  expect(recordId(record([]))).toBe(recordId(reordered));
  expect(recordId(record([]))).toMatch(/^[a-f0-9]{64}$/);
});

test("both append paths refuse a missing final newline without changing bytes or mode", () => {
  const { repo, home } = fixture();
  const file = ledgerPath(repo, { home });
  const event = resolveEvent();
  expect(existsSync(file)).toBe(false);
  appendEvent(repo, event, { home });
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify(event) + "\n");

  const incomplete = JSON.stringify(event);
  writeFileSync(file, incomplete);
  const mode = statSync(file).mode;
  for (const [append, location] of [
    [() => appendEvent(repo, event, { home }), file],
    [() => appendEventAt(file, event, { home }), "this project's ledger.jsonl under AGENTHUB_HOME/review"],
  ] as const) {
    let refusal: unknown;
    try { append(); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Refusal);
    expect((refusal as Refusal).message).toContain("missing its final newline");
    expect((refusal as Refusal).next).toBe(`Inspect ${location} and restore an intact copy before retrying.`);
    expect(readFileSync(file, "utf8")).toBe(incomplete);
    expect(statSync(file).mode).toBe(mode);
  }

  writeFileSync(file, "");
  appendEventAt(file, event, { home });
  expect(readFileSync(file, "utf8")).toBe(incomplete + "\n");
  expect(statSync(file).mode).toBe(mode);
});

test("a failed lock attempt whose errno reads 0 is busy, so the writer retries until the bound (#270)", () => {
  const { errno } = require("node:os").constants as typeof import("node:os").constants;
  expect(flockResult(0, () => { throw new Error("errno is not read on success"); })).toBe(0);
  expect(flockResult(-1, () => 0)).toBe(errno.EAGAIN);
  expect(flockResult(-1, () => errno.EWOULDBLOCK)).toBe(errno.EWOULDBLOCK);
  expect(flockResult(-1, () => errno.EBADF)).toBe(errno.EBADF);
});
