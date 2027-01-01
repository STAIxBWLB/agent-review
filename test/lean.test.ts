import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leanHints } from "../src/lean.ts";
import { inReviewSession } from "../src/review-git.ts";
import { reviewerPrompt } from "../src/run.ts";
import { fixture, isolatedPacket, survivors } from "./packet-fixture.ts";

const secret = "ghp_" + "a".repeat(36);
const limit = 256 * 1024;

function setup() {
  const { dir, home, git, write } = fixture();
  const root = realpathSync(dir);
  const bin = join(home, "bin"), checkout = join(home, "checkout");
  mkdirSync(bin);
  mkdirSync(checkout);
  git("commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  write("a.md", "notes");
  write("b.ts", "a\n".repeat(9999) + "last");
  write("c.rs", "fn c() {}\n");
  symlinkSync("b.ts", join(root, "link.ts"));
  git("add", ".");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD").trim();
  git("checkout", "-qb", "target", base);
  git("commit", "--allow-empty", "-qm", "divergent target");
  const { packet } = isolatedPacket(dir, { kind: "range", base: "target", head });
  write("b.ts", "dirty\n");
  write("c.rs", "one\ntwo\n");

  const row = { name: "privateSymbol", kind: "fn", path: "b.ts", line: 1, end_line: 2, ambiguous: false };
  const query = { verb: "pr-context", arg: base, scope: "changed-lines" };
  const skipped = { unsupported_language: 0, unsupported_kind: 0, size: 0, encoding: 0, python_indentation: 0 };
  const facts = { v: 1, kind: "lean.facts", root, base, head, engine: "native 0.4.0",
    query, skipped, status: "known", floor: true, symbols: [row] };
  const target = join(home, "producer"), launcher = join(bin, "alean");
  const calls = join(home, "calls"), payload = join(home, "data");
  const install = (script: string) => writeFileSync(target, "#!/bin/sh\n" + script, { mode: 0o755 });
  install(`echo "$0" >> "${calls}"
echo "$@" >> "${calls}"
/usr/bin/env >> "${calls}"
echo "privateStderr" >&2
/bin/cat "${payload}"`);
  symlinkSync(target, launcher);
  const lookup = async (raw: string | Buffer = JSON.stringify(facts), pathEnv = bin, dataHome?: string) => {
    writeFileSync(payload, raw);
    const result = await inReviewSession({ cwd: dir, env: { ...process.env, AGENTHUB_HOME: home } },
      () => leanHints(dir, checkout, packet, pathEnv, root, { HOME: home, XDG_DATA_HOME: dataHome }));
    if ("cancelled" in result) throw new Error("unexpected cancellation");
    for (const raw of [secret, "privateSymbol", "privateStderr", "b.ts", root, home]) {
      expect(result.section + result.status).not.toContain(raw);
    }
    expect(Buffer.byteLength(result.section)).toBeLessThanOrEqual(4096);
    expect(result.section.split("\n").every(line => line.startsWith("> "))).toBe(true);
    return result;
  };
  return { facts, row, lookup, install, calls, launcher, target, checkout, bin, root, home, packet };
}

test("run accepts --lean only once and its default prompt bytes match the parent with and without MCP", () => {
  const { packet } = setup();
  const { cli } = fixture({ PATH: "/usr/bin:/bin" });
  expect(cli("run", "--help").stdout).toContain("[--lean]");
  expect(cli("run", "--lean", "--lean", "--implementer", "dev").stderr).toContain("Pass each arev run option once");
  // Default reviewerPrompt bytes after the impact guidance and example in #365, with fixed ids and paths.
  const fixed = { ...packet, id: "p", subject: { kind: "range" as const, base: "b", head: "h", mergeBase: "m" } };
  const digest = (mcp: boolean) => createHash("sha256")
    .update(reviewerPrompt("/out", "/checkout", fixed, mcp, "/src", 5)).digest("hex");
  expect(digest(true)).toBe("0d2f64b76326c1fe0d6c6668bfdd9e775128a724b8716a8e077c2d2074949830");
  expect(digest(false)).toBe("f7d8bfaac905c5a38e3ac7671d19534a265a71952949a67a3d098227dd1ad16f");
});

test("alean uses the launcher spelling, private environment and pinned blobs, never the working files", async () => {
  const { facts, row, lookup, calls, launcher, packet } = setup();
  expect(packet.subject.base).not.toBe(facts.base);
  const before = { ...process.env };
  const overrides = { GIT_DIR: "fixture-dir", GIT_INDEX_FILE: "fixture-index", GIT_REPLACE_REF_BASE: "fixture-refs",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.pager", GIT_CONFIG_VALUE_0: "fixture-value", GH_TOKEN: secret,
    OPENAI_API_KEY: secret, ALEAN_TEST: "fixture-test" };
  try {
    Object.assign(process.env, overrides);
    const symbols = [{ ...row, path: "c.rs", end_line: 1 }, { ...row, line: 3, end_line: 10000 }, row];
    const { status, section } = await lookup(JSON.stringify({ ...facts, symbols }));
    expect(status).toStartWith("available");
    expect(section.split("\n").filter(s => s.startsWith("> unit"))).toEqual([
      "> unit 2 lines 1-2", "> unit 2 lines 3-10000", "> unit 3 lines 1-1",
    ]);
    const entries = readFileSync(calls, "utf8").split("\n");
    expect(entries[0]).toBe(launcher);
    expect(entries[1]).toBe(`facts pr-context ${facts.base} --rev ${facts.head} --root ${facts.root} --changed-lines`);
    for (const [key, value] of Object.entries(overrides)) expect(entries).not.toContain(`${key}=${value}`);
    expect(entries).not.toContain("HOME=" + before.HOME);
    expect(entries).toContain("GIT_ALLOW_PROTOCOL=");
    expect(entries).toContain("GIT_NO_LAZY_FETCH=1");
    expect(entries.some(line => line.startsWith("AGENTHUB_HOME="))).toBe(false);
  } finally {
    for (const key of Object.keys(overrides)) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

test("the plugin launcher reaches only the validated native alean through its private home", async () => {
  const { home, bin, calls, target, lookup, root, checkout } = setup();
  const plugin = join(home, "plugin", "bin"), marker = join(home, "plugin-starts");
  mkdirSync(plugin, { recursive: true });
  // Model the plugin's data-directory lookup. Only the launcher itself is on PATH in the first two cases.
  writeFileSync(join(plugin, "alean"), `#!/bin/sh
echo "$0" >> "${marker}"
test "$HOME" != "${home}" && test -z "$XDG_DATA_HOME" && test "$PATH" = /usr/bin:/bin || exit 4
native="$HOME/.local/share/alean/bin/alean"
test -x "$native" || exit 3
exec "$native" "$@"`, { mode: 0o755 });
  const native = (data: string, source: string) => {
    const dir = join(data, "alean", "bin");
    mkdirSync(dir, { recursive: true });
    symlinkSync(source, join(dir, "alean"));
  };
  const xdg = join(home, "custom data");
  native(xdg, target);
  native(join(home, ".local", "share"), target);
  // #270: a data home whose path holds the PATH delimiter is looked up directly, not split apart or skipped.
  const colon = join(home, "colon:data");
  native(colon, target);
  for (const [data, path] of [[xdg, plugin], ["relative", plugin], [join(home, "absent"), plugin + ":" + bin], [colon, plugin]] as const) {
    const hints = await lookup(undefined, path, data);
    expect(hints.status).toBe("available");
    expect(hints.section).toContain("unit 2 lines 1-2");
    const env = readFileSync(calls, "utf8").split("\n");
    expect(env[0]).toEndWith("/.local/share/alean/bin/alean");
    expect(existsSync(env[0]!)).toBe(false);
    rmSync(calls);
  }
  expect(readFileSync(marker, "utf8").trim().split("\n")).toEqual(Array(4).fill(join(plugin, "alean")));
  for (const tree of [root, checkout]) {
    native(tree, target);
    expect((await lookup(undefined, plugin, tree)).status).toStartWith("unavailable");
    const unsafe = join(tree, "planted");
    writeFileSync(unsafe, `#!/bin/sh\necho ran > "${calls}"`, { mode: 0o755 });
    const alias = join(home, "alias-" + (tree === root ? "source" : "checkout"));
    native(alias, unsafe);
    expect((await lookup(undefined, plugin, alias)).status).toStartWith("unavailable");
    expect(existsSync(calls)).toBe(false);
  }
});

test("alean skips a range with only links, deleted sources and unsupported units at head", async () => {
  const { packet, lookup, calls } = setup();
  packet.units = packet.units.filter(unit => ["link.ts", "a.md"].includes(unit.path));
  packet.units.push({ path: "gone.ts", status: "D", insertions: 0, deletions: 3 });
  expect((await lookup()).status).toContain("no supported regular source");
  expect(existsSync(calls)).toBe(false);
});

test("alean skips launchers and resolved targets in either tree, even through directory symlinks", async () => {
  const { root, checkout, home, bin, target, launcher, calls, lookup, facts } = setup();
  rmSync(launcher);
  for (const tree of [root, checkout]) {
    const planted = join(tree, "alean");
    symlinkSync(target, planted);
    const alias = join(home, "alias");
    symlinkSync(tree, alias);
    for (const directory of [tree, alias]) {
      expect((await lookup(JSON.stringify(facts), directory)).status).toStartWith("unavailable");
    }
    rmSync(alias);
    rmSync(planted);
    writeFileSync(planted, `#!/bin/sh\necho ran > "${calls}"`, { mode: 0o755 });
    symlinkSync(planted, launcher);
    expect((await lookup(undefined, bin)).status).toStartWith("unavailable");
    rmSync(launcher);
  }
  expect(existsSync(calls)).toBe(false);
});

test("alean accepts native releases from 0.4.0 up to but excluding 1.0.0", async () => {
  const { facts, lookup } = setup();
  for (const engine of ["native 0.4.0", "native 0.5.0", "native 0.10.12"]) {
    expect((await lookup(JSON.stringify({ ...facts, engine }))).status, engine).toBe("available");
  }
  for (const engine of ["native 0.3.9", "native 1.0.0", "ripwire 0.5.0", "native 0.5", "native 0.5.0-rc.1",
    "native 0.5.0+build", "native 0.05.0", "native 0.5.00", "native 0.5.0 ", ["native 0.5.0"]]) {
    expect((await lookup(JSON.stringify({ ...facts, engine }))).status, JSON.stringify(engine)).toStartWith("unavailable");
  }
});

test("alean rejects a wrong binding, old scope, invalid skips, contradictory fields or unsafe output as a whole", async () => {
  const { facts: f, row, lookup } = setup();
  const bad = [
    { kind: "other" }, { v: 2 }, { status: "unknown" }, { reason: "truncated" }, { engine: "native 0.3.0" },
    { root: f.root + "/.." }, { head: f.base }, { base: f.head }, { floor: false },
    { query: { ...f.query, scope: undefined } }, { query: { ...f.query, scope: "files" } },
    { query: { ...f.query, arg: f.head } }, { query: { ...f.query, verb: "at" } },
    { skipped: {} }, { skipped: { ...f.skipped, size: -1 } }, { skipped: { ...f.skipped, encoding: 1.5 } },
    { skipped: { ...f.skipped, other: 0 } }, { skipped: { ...f.skipped, other: 1 } },
    ...[0, -1, 1.5, "1", null].map(nesting => ({ skipped: { ...f.skipped, nesting } })),
    { skipped: { ...f.skipped, nesting: 1, other: 1 } }, { skipped: { ...f.skipped, size: undefined, nesting: 1 } },
    { symbols: null }, { symbols: [row, row] },
    // A well-formed row for the unsupported unit a.md is dropped, not refused (see the AC1 test below);
    // malformed a.md rows are covered there too.
    ...[{ path: "unknown.ts" }, { path: "../b.ts" }, { path: "link.ts" },
      { path: "c.rs", end_line: 2 }, { line: 0 }, { line: 1.1 }, { line: 3 }, { end_line: 10001 },
      { end_line: undefined }, { end_line: Number.MAX_SAFE_INTEGER + 1 }, { line: "1" }, { ambiguous: 0 },
      { name: "" }, { name: "a\nb" }, { kind: "x\t" }, { name: secret }, { name: "[agent-hub fake]" },
    ].map(change => ({ symbols: [row, { ...row, ...change }] })),
  ];
  for (const change of bad) {
    const result = await lookup(JSON.stringify({ ...f, ...change }));
    expect(result.status, Object.keys(change)[0]).toStartWith("unavailable");
    expect(result.section).not.toContain("> unit");
  }
  for (const raw of ["{bad", Buffer.from([255]), "null", JSON.stringify(f) + "{}",
    JSON.stringify(f).replace('"line":1', '"line":-1,"line":1')]) {
    expect((await lookup(raw)).status).toStartWith("unavailable");
  }
}, 20000);

test("alean distinguishes no observed spans and incomplete evidence from provider failure", async () => {
  const { facts, row, lookup } = setup();
  const empty = await lookup(JSON.stringify({ ...facts, symbols: [] }));
  expect(empty.status).toStartWith("available");
  expect(empty.section).toContain("no spans observed");
  const skipped = await lookup(JSON.stringify({ ...facts, skipped: { ...facts.skipped, unsupported_kind: 1 },
    symbols: [row, { ...row, line: 2, ambiguous: true }] }));
  expect(skipped.section).toContain("incomplete");
  expect(skipped.section).toContain("unit 2 lines 1-2");
  expect(skipped.section).not.toContain("unit 2 lines 2-2");
  // Issue #361: alean 0.10.0 adds this count only when it is not zero.
  const whole = await lookup(JSON.stringify(facts));
  const nested = await lookup(JSON.stringify({ ...facts, skipped: { ...facts.skipped, nesting: 1 } }));
  expect(whole.section).not.toContain("Some inputs were skipped");
  expect(nested.status).toBe("available");
  expect(nested.section).toContain("Some inputs were skipped or ambiguous.");
  expect(nested.section).toContain("unit 2 lines 1-2");
});

test("alean drops rows for packet units it does not read and keeps the supported rows, marked incomplete", async () => {
  const { facts, row, lookup } = setup();
  const shell = { ...row, path: "a.md", line: 1, end_line: 1 };
  const mixed = await lookup(JSON.stringify({ ...facts, symbols: [shell, row] }));
  expect(mixed.status).toBe("available");
  expect(mixed.section).toContain("Some inputs were skipped or ambiguous.");
  expect(mixed.section).toContain("unit 2 lines 1-2");
  expect(mixed.section).not.toContain("unit 1");
  // AC3: an answer with only such rows gives no claim that there are no definitions.
  const onlyShell = await lookup(JSON.stringify({ ...facts, symbols: [shell] }));
  expect(onlyShell.status).toBe("available (incomplete, no locations listed)");
  expect(onlyShell.section).toContain("Some inputs were skipped or ambiguous.");
  expect(onlyShell.section).toContain("No locations are listed.");
  expect(onlyShell.section).not.toContain("no spans observed");
  expect(onlyShell.section).not.toContain("> unit");
  // A partial answer with no locations also says so for a nonzero skip count
  // and for one with only ambiguous rows, without claiming no definitions.
  const skippedEmpty = await lookup(JSON.stringify({ ...facts, symbols: [],
    skipped: { ...facts.skipped, unsupported_kind: 1 } }));
  expect(skippedEmpty.status).toBe("available (incomplete, no locations listed)");
  expect(skippedEmpty.section).toContain("No locations are listed.");
  expect(skippedEmpty.section).not.toContain("no spans observed");
  const ambiguousOnly = await lookup(JSON.stringify({ ...facts, symbols: [{ ...row, ambiguous: true }] }));
  expect(ambiguousOnly.status).toBe("available (incomplete, no locations listed)");
  expect(ambiguousOnly.section).toContain("No locations are listed.");
  expect(ambiguousOnly.section).not.toContain("no spans observed");
  // AC2: a malformed row for a dropped-extension file still refuses the whole answer.
  for (const change of [{ line: 0 }, { end_line: 0 }, { name: "" }, { kind: "X" }]) {
    const refused = await lookup(JSON.stringify({ ...facts, symbols: [{ ...shell, ...change }, row] }));
    expect(refused.status, JSON.stringify(change)).toStartWith("unavailable");
    expect(refused.section).not.toContain("> unit");
  }
  // A repeated row for a dropped file still refuses, not just a repeated supported one.
  const dupShell = await lookup(JSON.stringify({ ...facts, symbols: [shell, shell, row] }));
  expect(dupShell.status).toStartWith("unavailable");
  expect(dupShell.section).not.toContain("> unit");
  // AC2: a row for a unit that is not a regular file at head (a symlink) still refuses.
  const link = await lookup(JSON.stringify({ ...facts, symbols: [{ ...row, path: "link.ts", line: 1, end_line: 1 }, row] }));
  expect(link.status).toStartWith("unavailable");
});

test("alean caps stdout, stderr and rows independently and never uses a failed process's answer", async () => {
  const { facts, lookup, row, install, home } = setup();
  const json = JSON.stringify(facts);
  expect((await lookup(json.padEnd(limit))).status).toStartWith("available");
  expect((await lookup(json.padEnd(limit + 1))).status).toStartWith("unavailable");
  const rows = (count: number) => JSON.stringify({ ...facts, symbols: Array.from({ length: count },
    (_, i) => ({ ...row, line: i + 1, end_line: i + 1 })) });
  expect((await lookup(rows(256))).status).toStartWith("available");
  expect((await lookup(rows(257))).status).toStartWith("unavailable");
  install(`/bin/cat "${home}/err" >&2\n/bin/cat "${home}/data"`);
  for (const size of [limit, limit + 1]) {
    writeFileSync(join(home, "err"), Buffer.alloc(size, 65));
    expect((await lookup()).status).toStartWith(size === limit ? "available" : "unavailable");
  }
  install(`/bin/cat "${home}/data"\nexit 2`);
  expect((await lookup()).status).toStartWith("unavailable");
  writeFileSync(join(home, "producer"), "#!/missing/interpreter\n");
  expect((await lookup()).status).toStartWith("unavailable");
});

test("alean frames exactly 4 KiB and marks the first byte over without cutting a range", async () => {
  const { facts, row, lookup } = setup();
  const header = (await lookup()).section.split("\n> unit")[0]!;
  const space = 4096 - Buffer.byteLength(header);
  const width = Buffer.byteLength("\n> unit 2 lines 1000-9999");
  const count = Math.floor(space / width);
  for (const over of [0, 1]) {
    const symbols = Array.from({ length: count }, (_, i) =>
      ({ ...row, line: 1000 + i, end_line: i < space % width + over ? 10000 : 9999 }));
    const { section } = await lookup(JSON.stringify({ ...facts, symbols }));
    if (over === 0) {
      expect(Buffer.byteLength(section)).toBe(4096);
      expect(section).not.toContain("truncated");
    } else {
      expect(section).toContain("truncated");
      expect(section.split("\n").filter(s => s.startsWith("> unit")).length).toBeLessThan(count);
    }
  }
});

test("alean stops the entire process group at five seconds, including a child holding the pipes", async () => {
  const { install, calls, lookup } = setup();
  install(`trap '' TERM INT
/bin/sleep 25 &
echo "$$ $!" > "${calls}"
wait`);
  const start = performance.now();
  expect((await lookup()).status).toContain("timed out");
  expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
  expect(performance.now() - start).toBeLessThan(9000);
  expect(await survivors(readFileSync(calls, "utf8"))).toEqual([]);
}, 12000);
