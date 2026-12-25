import { createHash } from "node:crypto";
import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { argumentError, runTranscripts, type ServeOptions, type TranscriptCase } from "@staix/mcp-stdio";
import { Refusal, appendEvent, ledgerPath, readLedger } from "../src/ledger.ts";
import { version } from "../package.json";
import { MCP_ENV_KEYS, MCP_INSTRUCTIONS, MCP_TOOLS, RUN_STATE_FILE, mcpFailureText, mcpHandlers } from "../src/mcp.ts";
import { buildPacket } from "../src/packet.ts";

const cleanup: string[] = [];
const savedHome = process.env.AGENTHUB_HOME;
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (savedHome === undefined) delete process.env.AGENTHUB_HOME;
  else process.env.AGENTHUB_HOME = savedHome;
});

/** A repository with a base commit, one change on top, and an origin default branch sitting at the base. */
function repo(value = 2): { dir: string; base: string; home: string } {
  const dir = mkdtempSync(join(tmpdir(), "arev-mcp-")), home = mkdtempSync(join(tmpdir(), "arev-mcp-home-"));
  cleanup.push(dir, home);
  // The ledger lives under AGENTHUB_HOME and is refused inside the reviewed worktree, so the home is a sibling.
  process.env.AGENTHUB_HOME = home;
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: string[]): string => {
    const result = spawnSync("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", env });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  const write = (path: string, content: string): void => {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  write("REVIEW.md", "# Review\n- Every change is reviewed against its packet.\n");
  write("src/a.ts", "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  write("src/a.ts", `export const a = ${value};\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  return { dir, base, home };
}

function fixtureHandlers(cwd: string) {
  const handlers = mcpHandlers();
  const context = { cwd, env: { ...process.env }, sessionId: "direct-fixture" };
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) =>
    [name, (args: Record<string, unknown>) => handler(args, context)])) as
    Record<keyof typeof handlers, (args: Record<string, unknown>) => unknown>;
}

type Schema = {
  properties?: Record<string, { enum?: string[] }>;
  required?: string[];
  additionalProperties?: unknown;
};
const tools = MCP_TOOLS as unknown as { name: string; inputSchema: Schema }[];
const schemaOf = (name: string): Schema => tools.find(tool => tool.name === name)!.inputSchema;

/** A packet and the report written from it, so the schema cases run on the arguments the flow really passes. */
function flow(dir: string, base: string): { request: Record<string, unknown>; report: Record<string, unknown> } {
  const built = fixtureHandlers(dir).arev_packet({ subject: "range", base, head: "HEAD" }) as
    { packet: { id: string; subject: unknown; units: { path: string }[] } };
  const request = { subject: "range", base, head: "HEAD" };
  const report = {
    v: 1,
    packet: { id: built.packet.id, subject: built.packet.subject },
    reviewer: { id: "codex", modelFamily: "codex", started: "self", implementer: "qwen", sameFamilyFallback: false },
    coverage: { reviewed: built.packet.units.map(unit => unit.path), skipped: [] },
    findings: [],
    verdict: "approved",
    call: { ok: true },
  };
  return { request, report };
}

test("the tool table routes accepted to the refusal and offers no post", () => {
  expect(MCP_TOOLS.map(tool => tool.name))
    .toEqual(["arev_packet", "arev_rules", "arev_record", "arev_resolve", "arev_show", "arev_gate"]);
  expect(schemaOf("arev_resolve").properties?.as?.enum).toEqual(["fixed", "false_positive", "accepted", "deferred"]);
  // The one GitHub write stays CLI-only, whatever a description says: no tool takes a post flag.
  expect(tools.some(tool => Object.hasOwn(tool.inputSchema.properties ?? {}, "post"))).toBe(false);
});

test("every tool's schema accepts the arguments the flow passes, under the protocol's own validator", () => {
  const { dir, base } = repo();
  const { request, report } = flow(dir, base);
  const cases: [string, Record<string, unknown>][] = [
    ["arev_packet", request],
    ["arev_rules", { paths: ["src/a.ts"] }],
    ["arev_record", { report }],
    ["arev_resolve", { finding: "bugs:x", as: "fixed", evidence: ["src/a.ts:1"] }],
    ["arev_show", {}],
    ["arev_gate", {}],
  ];
  for (const [name, args] of cases) expect([name, argumentError(args, schemaOf(name))]).toEqual([name, undefined]);
  // The report's own fields are the handler's to read, but the envelope stays closed: a stray argument is refused
  // before a handler sees it.
  expect(argumentError({ report, post: true }, schemaOf("arev_record"))).toBe("unknown argument: post; allowed: report, implementer");
});

test("arev_rules takes no base argument, so the trusted merge base is the only one read", () => {
  expect(argumentError({ paths: ["src/a.ts"], base: "HEAD" }, schemaOf("arev_rules"))).toBe("unknown argument: base; allowed: paths");
  const { dir, base } = repo();
  const result = fixtureHandlers(dir).arev_rules({ paths: ["src/a.ts"] }) as { base: string; rules: string };
  expect(result.base).toBe(base);
  // The denied-path filter sits in rulesForPaths, which this tool shares with `arev rules`, so a folded spelling is
  // withheld here as well: no rule claims it, and the spelling is not handed back in `appliesTo`.
  const folded = fixtureHandlers(dir).arev_rules({ paths: [".ENV", "src/a.ts"] }) as
    { rules: { name: string; appliesTo: string[] }[] };
  expect(folded.rules.find(rule => rule.name === "REVIEW.md")?.appliesTo).toEqual(["src/a.ts"]);
  expect(JSON.stringify(folded)).not.toContain(".ENV");
});

test("arev_record takes no light argument, so lightness stays a statement a person makes at a terminal", () => {
  expect(Object.hasOwn(schemaOf("arev_record").properties ?? {}, "light")).toBe(false);
  expect(argumentError({ report: {}, light: true }, schemaOf("arev_record"))).toBe("unknown argument: light; allowed: report, implementer");
});

test("arev_packet writes the packet event and prints nothing", () => {
  const { dir, base } = repo();
  const printed = spyOn(process.stdout, "write");
  const writes = (): number => printed.mock.calls.length;
  const result = fixtureHandlers(dir).arev_packet({ subject: "range", base, head: "HEAD" }) as
    { packet: { id: string }; brief: string };
  // A spy's restore clears what it recorded, so the count is read before it.
  expect(writes()).toBe(0);
  printed.mockRestore();
  expect(result.brief).toContain("Review brief:");
  // `arev record` checks a report against the packet the ledger holds, so the tool has to have written it.
  const [event] = readLedger(dir).filter(entry => entry.type === "packet");
  expect(event?.type).toBe("packet");
  expect(event?.type === "packet" ? event.packet.id : undefined).toBe(result.packet.id);
});

test("arev_record refuses a report with no head, naming the tool argument", () => {
  const { dir } = repo();
  expect(() => fixtureHandlers(dir).arev_record({ report: { v: 1, packet: { subject: {} } } }))
    .toThrow(/the report argument has no full commit SHA at packet\.subject\.head/);
});

test("arev_resolve refuses accepted, naming the terminal", () => {
  const { dir } = repo();
  expect(() => fixtureHandlers(dir).arev_resolve({ finding: "bugs:x", as: "accepted" }))
    .toThrow(/person's decision/);
});

test("arev_resolve refuses arguments it will not echo: the id and the head", () => {
  const { dir } = repo();
  const handlers = fixtureHandlers(dir);
  const complaint = (args: Record<string, unknown>): string => {
    try {
      handlers.arev_resolve(args);
    } catch (error) {
      return error instanceof Error ? error.message : "no error";
    }
    return "no error";
  };
  // An id is a shape before it is a lookup: a value outside the finding-id charset is named by its argument only.
  const idMessage = complaint({ finding: "review text with spaces and sk-live-abc123", as: "fixed" });
  expect(idMessage).toContain("arev_resolve needs finding");
  expect(idMessage).not.toContain("sk-live-abc123");
  expect(idMessage).not.toContain("review text");
  // A head keys the resolve event, so it is a full SHA or refused, and the value is not repeated.
  const headMessage = complaint({ finding: "bugs:x", as: "fixed", head: "HEAD-of-someone" });
  expect(headMessage).toContain("arev_resolve needs head: a full commit SHA");
  expect(headMessage).not.toContain("HEAD-of-someone");
});

test("arev_resolve refuses stale record selectors without changing the ledger", () => {
  const { dir, base, home } = repo();
  const { report } = flow(dir, base);
  const handlers = fixtureHandlers(dir);
  const older = handlers.arev_record({ report }) as { id: string };
  const latest = handlers.arev_record({
    report: { ...report, reviewer: { ...(report.reviewer as object), id: "claude" } },
  }) as { id: string };
  const path = ledgerPath(dir, { home });
  const before = readFileSync(path);
  const args = { finding: "bugs:fixture", as: "fixed", evidence: ["src/a.ts:1"], record: older.id };
  expect(argumentError(args, schemaOf("arev_resolve"))).toBeUndefined();
  expect(() => handlers.arev_resolve(args)).toThrow(latest.id);
  expect(() => handlers.arev_resolve({ ...args, record: " " })).toThrow("Invalid record id");
  expect(readFileSync(path)).toEqual(before);
});

test("AC1 and AC2: MCP fixed requires evidence and writes agent attribution", () => {
  const { dir, base, home } = repo();
  const { report } = flow(dir, base);
  const handlers = fixtureHandlers(dir);
  handlers.arev_record({ report: {
    ...report,
    findings: [{ id: "bugs:fixture", term: "bugs", severity: "blocking", text: "Fixture finding",
      disposition: "open", origin: "introduced" }],
    verdict: "changes_requested",
  } });
  const args = { finding: "bugs:fixture", as: "fixed" };
  const before = readLedger(dir, { home });
  for (const input of [args, { ...args, evidence: [] }]) {
    try {
      handlers.arev_resolve(input);
      throw new Error("resolve unexpectedly succeeded");
    } catch (error) {
      expect(mcpFailureText(error)).toContain("arev resolve bugs:fixture --as fixed --evidence <commit or path:line>");
    }
  }
  expect(readLedger(dir, { home })).toEqual(before);
  expect(handlers.arev_resolve({ ...args, evidence: [base] })).toMatchObject({ finding: "bugs:fixture", as: "fixed" });
  expect(readLedger(dir, { home }).at(-1)).toMatchObject({ type: "resolve", by: "agent", evidence: [base] });
});

test("a failed tool call carries a cause and a next step, and never an internal message", () => {
  expect(mcpFailureText(new Refusal("no origin default branch is available", "fetch origin and retry")))
    .toBe("no origin default branch is available Next: fetch origin and retry");
  const internal = mcpFailureText(new Error("EACCES: open /tmp/secret-report.json"));
  expect(internal).not.toContain("secret-report");
  expect(internal).toContain("arev <command> --help");
});

test("arev_gate answers through the same decision the CLI prints, and posts nothing", () => {
  const { dir } = repo();
  const printed = spyOn(process.stdout, "write");
  const result = fixtureHandlers(dir).arev_gate({}) as { head: string; ok: boolean; open: string[] };
  const writes = printed.mock.calls.length;
  printed.mockRestore();
  expect(writes).toBe(0);
  expect(result.ok).toBe(false);
  expect(result.open.length).toBeGreaterThan(0);
  expect(result.head).toMatch(/^[a-f0-9]{40}$/);
});

test("the AC9 flow runs over the tools, validated as the protocol validates it", () => {
  const { dir, base } = repo();
  const { report } = flow(dir, base);
  // The report the flow writes is what the protocol has to accept before any handler runs.
  expect(argumentError({ report }, schemaOf("arev_record"))).toBeUndefined();
  const handlers = fixtureHandlers(dir);
  const recorded = handlers.arev_record({ report }) as { id: string; head: string; blockingOpen: number };
  expect(recorded.blockingOpen).toBe(0);
  const shown = handlers.arev_show({}) as { view: { record?: string; counts: { important: number } } };
  expect(shown.view.record).toBe(recorded.id);
  const gated = handlers.arev_gate({}) as { ok: boolean; open: string[]; record?: string };
  expect(gated.open).toEqual([]);
  expect(gated.ok).toBe(true);
  expect(gated.record).toBe(recorded.id);
});

test.each(["stdio", "socket"] as const)("the MCP server passes shared protocol transcripts over %s", async transport => {
  const results = await runTranscripts({
    name: "arev", version: "fixture", tools: MCP_TOOLS, handlers: mcpHandlers(), failureText: mcpFailureText,
  }, transport);
  expect(results.filter(result => !result.passed)).toEqual([]);
});

type RecordedCase = TranscriptCase & { tools?: ServeOptions["tools"]; frameBytes?: number };

test.each(["stdio", "socket"] as const)("the MCP server replays the published arev transcript pair over %s", async transport => {
  repo();
  const handlers = mcpHandlers();
  const packageEntry = import.meta.resolve("@staix/mcp-stdio");
  for (const name of ["agent-review", "agent-review-protocol"]) {
    const url = new URL(`../fixtures/v1/${name}.jsonl`, packageEntry);
    const cases = readFileSync(url, "utf8").trimEnd().split("\n")
      .map(line => JSON.parse(line) as RecordedCase);
    for (const item of cases) {
      const [result] = await runTranscripts([item], {
        name: "arev",
        version: "0.14.0",
        // The recording carries its historical schema when it checks tools/list or validates arguments.
        tools: item.tools ?? MCP_TOOLS,
        handlers,
        instructions: MCP_INSTRUCTIONS,
        failureText: mcpFailureText,
        ...(item.frameBytes === undefined ? {} : { limits: { frameBytes: item.frameBytes } }),
      }, transport);
      expect(result?.actual, item.id).toBe(item.packageOutput ?? item.output);
    }
  }
});

test("one socket backend isolates repository and ledger state across sessions", async () => {
  const first = repo(2), second = repo(3);
  const backend = mkdtempSync(join(tmpdir(), "arev-s-"));
  cleanup.push(backend);
  const socket = join(backend, "s");
  const entry = join(import.meta.dir, "../bin/arev.js");
  const child = Bun.spawn([process.execPath, entry, "mcp", "--listen", socket, "--idle-exit-ms", "1500"], {
    cwd: backend, env: { ...process.env, AGENTHUB_HOME: backend }, stdout: "pipe", stderr: "pipe",
  });
  async function session(fixture: ReturnType<typeof repo>) {
    const connection = createConnection(socket);
    const messages = [
      { v: 1, tool: "arev", version, cwd: fixture.dir, pid: process.pid,
        env: { AGENTHUB_HOME: fixture.home, PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
      { jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: {} } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "arev_packet",
        arguments: { subject: "range", base: fixture.base, head: "HEAD" } } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "arev_show", arguments: {} } },
    ];
    connection.end(messages.map(message => JSON.stringify(message)).join("\n") + "\n");
    const chunks: Buffer[] = [];
    for await (const chunk of connection) chunks.push(chunk);
    return Buffer.concat(chunks).toString().trim().split("\n").map(line => JSON.parse(line));
  }
  try {
    for (let attempt = 0; !existsSync(socket) && child.exitCode === null && attempt < 200; attempt++) await Bun.sleep(10);
    expect(existsSync(socket)).toBe(true);
    const replies = await Promise.all([session(first), session(second)]);
    const ids = replies.map((result, index) => {
      expect(result.map(reply => reply.id)).toEqual([1, 2, 3]);
      const packet = JSON.parse(result[1].result.content[0].text);
      expect(packet.brief).toContain(`export const a = ${index + 2};`);
      expect(JSON.parse(result[2].result.content[0].text)).toMatchObject({ events: 1 });
      return packet.packet.id;
    });
    expect(ids[0]).not.toBe(ids[1]);
    for (const [index, fixture] of [first, second].entries()) {
      const events = readLedger(fixture.dir, { home: fixture.home });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "packet", packet: { id: ids[index] } });
      // The fixtures share an origin and therefore a project ID. Reading the other home with
      // the same repo must find the other session's packet, rather than this session's packet.
      expect(readLedger(fixture.dir, { home: index === 0 ? second.home : first.home })).toMatchObject([
        { type: "packet", packet: { id: ids[1 - index] } },
      ]);
      expect(readLedger(fixture.dir, { home: backend })).toEqual([]);
    }
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
    expect(existsSync(socket)).toBe(false);
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}, 10_000);

test("the MCP environment manifest keys contain the review, subprocess and Git config inputs", () => {
  expect(MCP_ENV_KEYS).toContain("AGENTHUB_HOME");
  expect(MCP_ENV_KEYS).toContain("HOME");
  expect(MCP_ENV_KEYS).toContain("PATH");
  expect(MCP_ENV_KEYS).toContain("GIT_CONFIG_GLOBAL");
  expect(MCP_ENV_KEYS).toContain("GH_TOKEN");
  expect(new Set(MCP_ENV_KEYS).size).toBe(MCP_ENV_KEYS.length);
});

test.each([
  { mode: "plain", names: MCP_TOOLS.map(tool => tool.name) },
  { mode: "run", names: ["arev_packet", "arev_rules", "arev_show", "arev_record"] },
])("$mode stdio accepts Codex listing metadata and reports schema errors as tool results", ({ mode, names }) => {
  const { dir, home } = repo();
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { progressToken: 0 } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "arev_record", arguments: {} } },
  ].map(message => JSON.stringify(message)).join("\n") + "\n";
  const args: string[] = [];
  if (mode === "run") {
    const out = join(dir, "run");
    mkdirSync(out);
    const packetId = "a".repeat(64);
    writeFileSync(join(out, RUN_STATE_FILE), JSON.stringify({ packetId, advisoryCap: 0 }));
    writeFileSync(join(out, "packet.json"), JSON.stringify({ id: packetId, subject: { kind: "range" } }));
    args.push("--run", out);
  }
  const run = spawnSync(process.execPath, [join(import.meta.dir, "../bin/arev.js"), "mcp", ...args],
    { cwd: dir, input, env: { ...process.env, AGENTHUB_HOME: home }, encoding: "utf8", timeout: 15_000 });
  expect(run.status).toBe(0);
  expect(run.stderr).toBe("");
  const replies = run.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(replies.map(reply => reply.id)).toEqual([1, 2, 3]);
  expect(replies[0].result.protocolVersion).toBe("2025-11-25");
  const listed = replies[1].result.tools.map((tool: { name: string }) => tool.name);
  expect(listed).toEqual(names);
  expect(listed.some((name: string) => name.includes("decide"))).toBe(false);
  // Issue #219: plan mode admits only tools marked read-only; the plain server's tools carry no annotations.
  expect(replies[1].result.tools.map((tool: { annotations?: unknown }) => tool.annotations))
    .toEqual(names.map(() => mode === "run" ? { readOnlyHint: true } : undefined));
  expect(replies[2].error).toBeUndefined();
  expect(replies[2].result).toMatchObject({
    isError: true, content: [{ type: "text", text: expect.stringContaining("report") }],
  });
});

test("a run's arev_record refuses an approval that leaves a held blocker unanswered, then takes the corrected report (#345)", () => {
  const { dir, base, home } = repo();
  const { packet } = buildPacket(dir, { kind: "range", base, head: "HEAD" });
  const held = { id: "bugs:carried", term: "bugs", severity: "blocking", path: "src/a.ts", text: "Fixture finding",
    disposition: "open", origin: "introduced" };
  const report = (verdict: string, findings: unknown[]) => ({ v: 1, packet, reviewer: {},
    coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] }, findings, verdict, call: { ok: true } });
  const fixed = { ...held, disposition: "fixed", evidence: ["src/a.ts:1"] };
  let runs = 0;
  const stage = (state: Record<string, unknown>, ...reports: unknown[]) => {
    const out = join(home, `run-${runs++}`);
    mkdirSync(out);
    writeFileSync(join(out, RUN_STATE_FILE), JSON.stringify({ packetId: packet.id, advisoryCap: 5, ...state }));
    writeFileSync(join(out, "packet.json"), JSON.stringify(packet));
    const input = reports.map((value, index) => JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: "tools/call",
      params: { name: "arev_record", arguments: { report: value } } }));
    const run = spawnSync(process.execPath, [join(import.meta.dir, "../bin/arev.js"), "mcp", "--run", out], { cwd: dir,
      input: [JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25",
        capabilities: {}, clientInfo: { name: "fixture", version: "1" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), ...input].join("\n") + "\n",
      env: { ...process.env, AGENTHUB_HOME: home }, encoding: "utf8", timeout: 15_000 });
    expect(run.status, run.stderr).toBe(0);
    const results = run.stdout.trim().split("\n").map(line => JSON.parse(line)).filter(reply => reply.id > 0)
      .map(reply => reply.result as { isError?: boolean; content: { text: string }[] });
    const file = join(out, "report.json");
    return { refused: results.map(result => result.isError ? result.content[0]!.text : ""),
      staged: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined };
  };
  const openBlocking = ["bugs:carried"];
  const omitted = stage({ openBlocking }, report("approved", []));
  expect(omitted.refused[0]).toContain("the approval abandons a blocking finding this PR still has open: bugs:carried");
  expect(omitted.refused[0]).toContain("report it fixed or false_positive with the evidence that settles it");
  expect(omitted.staged).toBeUndefined();
  // The refusal stages nothing, so the same session can correct its report.
  const corrected = stage({ openBlocking }, report("approved", [{ ...fixed, evidence: undefined }]), report("approved", [fixed]));
  expect(corrected.refused).toEqual([expect.stringContaining("bugs:carried"), ""]);
  expect(corrected.staged.findings).toEqual([fixed]);
  // A rejection abandons nothing, even one that never names the id.
  const other = { ...held, id: "bugs:other" };
  expect(stage({ openBlocking }, report("changes_requested", [other]))).toMatchObject({ refused: [""], staged: { findings: [other] } });
  // A run started by an older arev has no list, and the recording check still decides.
  expect(stage({}, report("approved", [])).refused).toEqual([""]);
  for (const bad of [null, "bugs:carried", [7], ["not an id"]]) {
    const malformed = stage({ openBlocking: bad }, report("approved", []));
    expect(malformed.refused[0]).toContain("The run metadata does not match a packet");
    expect(malformed.staged).toBeUndefined();
  }
}, 30_000);

test("stdio packet, record and gate complete over actual JSON-RPC", () => {
  const { dir, base } = repo();
  const { packet } = buildPacket(dir, { kind: "range", base, head: "HEAD" });
  const report = {
    v: 1, packet,
    reviewer: { id: "reviewer-fixture", modelFamily: "anthropic", started: "manual",
      implementer: "implementer-fixture", sameFamilyFallback: false },
    coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] },
    findings: [], verdict: "approved", call: { ok: true },
  };
  const call = (id: number, name: string, args: Record<string, unknown>) =>
    ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    call(2, "arev_packet", { subject: "range", base, head: "HEAD" }),
    call(3, "arev_record", { report }),
    call(4, "arev_gate", { pr: "none" }),
    call(5, "arev_resolve", { finding: "bugs:fixture", as: "accepted" }),
  ].map(message => JSON.stringify(message)).join("\n") + "\n";
  const run = spawnSync(process.execPath, [join(import.meta.dir, "../bin/arev.js"), "mcp"],
    { cwd: dir, input, encoding: "utf8", timeout: 15_000 });
  expect(run.status).toBe(0);
  expect(run.stderr).toBe("");
  const replies = run.stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(replies.map(reply => reply.id)).toEqual([1, 2, 3, 4, 5]);
  expect(JSON.parse(replies[1].result.content[0].text).packet.id).toBe(packet.id);
  const recorded = JSON.parse(replies[2].result.content[0].text);
  expect(recorded.id).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.parse(replies[3].result.content[0].text)).toMatchObject({ ok: true, record: recorded.id });
  expect(replies[4].error).toBeUndefined();
  expect(replies[4].result.isError).toBe(true);
  expect(replies[4].result.content[0].text).toContain("arev resolve <id> --as accepted");
  expect(replies[4].result.content[0].text).toContain("at their terminal");
  expect(readLedger(dir).map(event => event.type)).toEqual(["packet", "record"]);
});

test("MCP selects and resolves findings only in the requested PR thread", () => {
  const { dir, base } = repo();
  const handlers = fixtureHandlers(dir);
  for (const pr of [undefined, 7] as const) {
    const { packet } = buildPacket(dir, { kind: "range", base, head: "HEAD", pr });
    appendEvent(dir, { v: 1, type: "packet", at: "2026-11-26T00:00:00Z", packet });
    handlers.arev_record({ report: {
      v: 1, packet,
      reviewer: { id: "reviewer-fixture", modelFamily: "anthropic", started: "manual",
        implementer: "implementer-fixture", sameFamilyFallback: false },
      coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] },
      findings: [{ id: "bugs:fixture", term: "bugs", severity: "blocking",
        text: "Fixture finding", disposition: "open", origin: "introduced" }],
      verdict: "changes_requested", call: { ok: true },
    } });
  }
  expect(() => handlers.arev_show({})).toThrow("more than one thread");
  handlers.arev_resolve({ finding: "bugs:fixture", as: "fixed", pr: 7, evidence: ["src/a.ts:1"] });
  expect(handlers.arev_show({ pr: "none" })).toMatchObject({ view: { openBlocking: ["bugs:fixture"] } });
  expect(handlers.arev_show({ pr: 7 })).toMatchObject({ view: { openBlocking: [] } });
  expect(handlers.arev_gate({ pr: "none" })).toMatchObject({ ok: false });
});

test("MCP records a contract-bearing packet without rereading the original contract", () => {
  const { dir, base } = repo();
  const entry = join(import.meta.dir, "../bin/arev.js");
  const contract = join(dir, "local-contract.md");
  writeFileSync(contract, "Original fixture contract\n");
  const built = spawnSync(process.execPath, [entry, "packet", "--from", base, "--to", "HEAD",
    "--contract", contract, "--json"], { cwd: dir, encoding: "utf8" });
  expect(built.status, built.stderr).toBe(0);
  const { packet } = JSON.parse(built.stdout);
  expect(packet.contract).toMatchObject({ kind: "brief", ref: "local-contract.md" });
  rmSync(contract);
  const report = {
    v: 1, packet,
    reviewer: { id: "fixture-reviewer", modelFamily: "anthropic", started: "manual", sameFamilyFallback: false },
    coverage: { reviewed: ["src/a.ts"], skipped: [] },
    findings: [], verdict: "approved", call: { ok: true },
  };
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "arev_record", arguments: { report } } },
  ].map(message => JSON.stringify(message)).join("\n") + "\n";
  const recorded = spawnSync(process.execPath, [entry, "mcp"], { cwd: dir, input, encoding: "utf8", timeout: 15_000 });
  expect(recorded.status, recorded.stderr).toBe(0);
  const response = JSON.parse(recorded.stdout.trim().split("\n").at(-1)!);
  expect(response.result.isError).toBeUndefined();
  expect(JSON.parse(response.result.content[0].text).id).toMatch(/^[a-f0-9]{64}$/);
  const event = readLedger(dir).at(-1);
  expect(event).toMatchObject({ type: "record", record: { packet: { id: packet.id, contract: packet.contract } } });
});

test("MCP PR packet delivers the framed contract whose digest it binds", () => {
  const { dir, base } = repo();
  const head = buildPacket(dir, { kind: "range", base, head: "HEAD" }).packet.subject.head;
  const bin = mkdtempSync(join(tmpdir(), "arev-mcp-contract-gh-"));
  cleanup.push(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$1:$3" in
  pr:7) printf '%s\\n' '{"baseRefOid":"${base}","headRefOid":"${head}","title":"PR fixture","body":"Contract in #8"}' ;;
  issue:8) printf '%s\\n' '{"body":"## Issue requirement"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "arev_packet", arguments: { subject: "pr", number: "7" } } },
  ].map(message => JSON.stringify(message)).join("\n") + "\n";
  const run = spawnSync(process.execPath, [join(import.meta.dir, "../bin/arev.js"), "mcp"], {
    cwd: dir, input, encoding: "utf8", timeout: 15_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  expect(run.status, run.stderr).toBe(0);
  const response = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  expect(response.result.isError).toBeUndefined();
  const result = JSON.parse(response.result.content[0].text);
  expect(result.contract).toContain("> ## Issue requirement");
  expect(result.packet.contract.sha256).toBe(createHash("sha256").update(result.contract).digest("hex"));
  expect(result.brief).toContain("the contract field of this result");
  expect(result.brief).not.toContain("contract.md");
});

test("#196 AC1: arev_record refuses a verdict that contradicts the blocking findings", () => {
  const { dir, base } = repo();
  const { report } = flow(dir, base);
  expect(() => fixtureHandlers(dir).arev_record({ report: { ...report, verdict: "changes_requested" } }))
    .toThrow("the verdict is changes_requested but no finding is blocking");
});

test("#303 AC5: arev_record refuses an approval that abandons the PR's open blocker, and appends nothing", () => {
  const { dir, base, home } = repo();
  const handlers = fixtureHandlers(dir);
  // `arev packet --pr N` reads that PR from GitHub, so the thread rides on the range request instead, exactly as the
  // event `--pr` would write.
  const { packet } = buildPacket(dir, { kind: "range", base, head: "HEAD", pr: 7 });
  appendEvent(dir, { v: 1, type: "packet", at: "2026-11-26T00:00:00Z", packet });
  const report = (findings: Record<string, unknown>[], verdict: string) => ({
    v: 1, packet: { id: packet.id, subject: packet.subject },
    reviewer: { id: "codex", modelFamily: "codex", started: "self", implementer: "qwen", sameFamilyFallback: false },
    coverage: { reviewed: packet.units.map(unit => unit.path), skipped: [] },
    findings, verdict, call: { ok: true },
  });
  const blocker = { id: "bugs:fixture", term: "bugs", severity: "blocking", text: "Fixture finding",
    disposition: "open", origin: "introduced" };
  handlers.arev_record({ report: report([blocker], "changes_requested") });
  const recorded = readFileSync(ledgerPath(dir, { home }));
  expect(() => handlers.arev_record({ report: report([], "approved") }))
    .toThrow("the approval abandons a blocking finding this PR still has open: bugs:fixture");
  expect(readFileSync(ledgerPath(dir, { home }))).toEqual(recorded);
  // The thread's own resolution is what lets the same approval through.
  handlers.arev_resolve({ finding: "bugs:fixture", as: "fixed", pr: 7, evidence: ["src/a.ts:1"] });
  handlers.arev_record({ report: report([], "approved") });
  expect(readLedger(dir, { home }).map(event => event.type)).toEqual(["packet", "record", "resolve", "record"]);
});

test("#197 AC1: arev_record stores a zero-coverage report as incomplete", () => {
  const { dir, base, home } = repo();
  const { report } = flow(dir, base);
  const units = (report.coverage as { reviewed: string[] }).reviewed;
  fixtureHandlers(dir).arev_record({ report: { ...report,
    coverage: { reviewed: [], skipped: units.map(path => ({ path, reason: "not read" })) } } });
  const stored = readLedger(dir, { home }).findLast(event => event.type === "record");
  expect(stored?.type === "record" ? stored.record.incomplete : undefined).toBe("no coverage");
});

test("AC3: MCP cannot claim conductor authority through extra arguments or raw report fields", () => {
  const { dir, base, home } = repo();
  const handlers = fixtureHandlers(dir);
  expect(MCP_TOOLS.map(tool => tool.name)).not.toContain("arev_decide");
  expect(Object.hasOwn(handlers, "arev_decide")).toBe(false);

  const { report } = flow(dir, base);
  const packetBytes = readFileSync(ledgerPath(dir, { home }));
  const reviewer = report.reviewer as Record<string, unknown>;
  const forged = { ...report, reviewer: { ...reviewer, actor: "pilot", instruction: "fixture-1" } };
  expect(() => handlers.arev_record({ report: forged })).toThrow("reviewer has an unknown field");
  expect(readFileSync(ledgerPath(dir, { home }))).toEqual(packetBytes);

  const forgedResolve = { finding: "bugs:fixture", as: "accepted", actor: "pilot", confirmed: true,
    instruction: "fixture-1", project: "fixture-project", revision: "fixture-revision", digest: "f".repeat(64) };
  expect(argumentError(forgedResolve, schemaOf("arev_resolve"))).toContain("unknown argument");
  expect(() => handlers.arev_resolve(forgedResolve)).toThrow("accepted is the person's decision and is refused over MCP");
  expect(readFileSync(ledgerPath(dir, { home }))).toEqual(packetBytes);
});
