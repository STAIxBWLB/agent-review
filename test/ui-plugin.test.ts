import * as fs from "node:fs";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registerConsoleConformance } from "@staix/agent-console/conformance";
import type { ActionMeta, InboxItem } from "@staix/agent-console/contract";
import { appendEventAt, readLedgerAt, type LedgerEvent } from "../src/ledger.ts";
import plugin from "@staix/agent-review/ui-plugin";

const roots: string[] = [];
const homeFixture = () => {
  const home = mkdtempSync(join(tmpdir(), "arev-console-"));
  roots.push(home);
  return home;
};
const at = "2026-11-30T00:00:00.000Z";
const head = "a".repeat(40), base = "b".repeat(40);
const privateValue = "ghp_" + "x".repeat(36);
const identity = "console-person";
const meta: ActionMeta = { identity, node: "local", via: "console", actor: { kind: "person", id: identity } };

function fixture(home = homeFixture()) {
  const file = join(home, "review", "github.com", "sample", "repo", "ledger.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  const record: Extract<LedgerEvent, { type: "record" }> = {
    v: 1, type: "record", at, id: "c".repeat(64), record: {
      v: 1, packet: { id: "d".repeat(64), subject: { head, pr: 7, mergeBase: base }, units: [{ path: "draft.md" }] },
      reviewer: { id: "reviewer-one", modelFamily: "fixture-family", model: "fixture-model", started: "manual", sameFamilyFallback: true },
      coverage: { reviewed: ["draft.md"], skipped: [{ path: "notes.md", reason: "Outside coverage." }] },
      verdict: "changes_requested", call: { ok: true },
      findings: [{ id: "bugs:evidence", term: "bugs", severity: "blocking", disposition: "open", origin: "introduced",
        path: "draft.md", text: "Explain the source.",
        anchor: { path: "draft.md", selectors: [{ kind: "lineRange", startLine: 2, endLine: 2 }] } }],
    },
  };
  appendEventAt(file, record, { home });
  const gate: LedgerEvent = { v: 1, type: "gate", at, head, base, record: record.id, ok: false };
  appendEventAt(file, gate, { home });
  const open = () => plugin.open({ home, log() {} });
  return { home, file, record, open, gate };
}

const conformanceHome = homeFixture();
fixture(conformanceHome);
registerConsoleConformance(plugin, { home: conformanceHome });
afterEach(() => {
  for (const root of roots.filter(root => root !== conformanceHome)) rmSync(root, { recursive: true, force: true });
  roots.splice(1);
});
afterAll(() => rmSync(conformanceHome, { recursive: true, force: true }));

async function firstItem(provider: Awaited<ReturnType<typeof plugin.open>>) {
  const { items } = await provider.snapshot({ panel: "inbox", after: 0 });
  return (items as InboxItem[])[0]!;
}

test("head details expose coverage, gate state, and unavailable anchors with redacted prose", async () => {
  const { file, record, open } = fixture();
  const historical = structuredClone(record);
  historical.record.findings[0]!.text += ` Historical value: ${privateValue}`;
  appendFileSync(file, JSON.stringify(historical) + "\n");
  const provider = await open();
  const list = await provider.snapshot({ panel: "reviews", after: 0 });
  expect(list.rows).toMatchObject([{ head, pr: 7, reviewer: "reviewer-one", model: "fixture-model",
    sameFamilyFallback: true, gate: "stale", openBlocking: 1 }]);
  const item = await firstItem(provider);
  const result = await provider.snapshot({ panel: item.link.panel, after: 0, ...item.link.params });
  expect(result.detail).toMatchObject({
    coverage: { reviewed: ["draft.md"], skipped: [{ path: "notes.md", reason: "Outside coverage." }] },
    findings: [{ id: "bugs:evidence", path: "draft.md", text: "> Explain the source. Historical value: <withheld>",
      severity: "important", disposition: "open", anchorStatus: "unavailable" }],
  });
  expect(JSON.stringify([list, item, result])).not.toContain(privateValue);
  expect(provider.assets.js).not.toMatch(/innerHTML|style\s*=|<script/i);
});

test("console dispositions demand rationale, bind verified actor and refuse ledger drift", async () => {
  const { home, file, open, gate } = fixture();
  const provider = await open();
  const { id } = await firstItem(provider);
  expect((await provider.snapshot({ panel: "reviews", after: 0 })).rows).toMatchObject([{ gate: "blocked" }]);
  for (const action of ["resolve.false_positive", "resolve.accepted"]) {
    expect(await provider.action({ action, id, reason: "  " }, meta)).toMatchObject({ ok: false, error: expect.stringContaining("requires a rationale") });
  }
  const payload = { action: "resolve.accepted", id, reason: "Reviewed the impact.", actor: "untrusted-page" };
  const unverified = await provider.action(payload);
  expect(unverified).toMatchObject({ ok: false, error: expect.stringContaining("verified person") });
  const count = readLedgerAt(file, { home }).length;
  const preview = await provider.action(payload, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  expect(preview).toMatchObject({ ok: false, needsConfirm: true });
  expect(preview.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(readLedgerAt(file, { home })).toHaveLength(count);
  expect(await provider.action({ ...payload, confirmed: true }, meta)).toMatchObject({ ok: false });
  appendEventAt(file, gate, { home });
  expect(await provider.action({ ...payload, confirmed: true, fingerprint: preview.fingerprint }, meta))
    .toMatchObject({ ok: false, error: expect.stringContaining("changed after preview") });
  const fresh = await provider.action(payload, meta);
  if (!("fingerprint" in fresh) || typeof fresh.fingerprint !== "string") throw new Error("expected confirmation after refresh");
  expect(await provider.action({ ...payload, confirmed: true, fingerprint: fresh.fingerprint }, {
    ...meta, identity: "different-person", actor: { kind: "person", id: "different-person" },
  })).toMatchObject({ ok: false });
  expect(await provider.action({ ...payload, confirmed: true, fingerprint: fresh.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({
    type: "resolve", actor: identity, head, pr: 7, finding: "bugs:evidence", as: "accepted", rationale: payload.reason,
  });
  expect((await provider.snapshot({ panel: "inbox", after: 0 })).items).toEqual([]);
});

test("path readers and writers refuse outside ledgers and symlink escapes", () => {
  const { file, home, gate } = fixture();
  const outside = join(homeFixture(), "ledger.jsonl");
  writeFileSync(outside, "");
  expect(() => readLedgerAt(outside, { home })).toThrow("inside review home");
  expect(() => appendEventAt(outside, gate, { home })).toThrow("inside review home");
  rmSync(file);
  symlinkSync(outside, file);
  expect(() => readLedgerAt(file, { home })).toThrow("inside review home");
  expect(() => appendEventAt(file, gate, { home })).toThrow("inside review home");
  expect(readFileSync(outside, "utf8")).toBe("");
});

test("list, detail, inbox and confirmed write make no subprocess or network calls", async () => {
  const { open } = fixture();
  const forbidden = () => { throw new Error("unexpected process or network operation"); };
  const spawn = spyOn(Bun, "spawn").mockImplementation(forbidden);
  const spawnSync = spyOn(Bun, "spawnSync").mockImplementation(forbidden);
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(forbidden, { preconnect: forbidden }));
  try {
    const provider = await open();
    await provider.snapshot({ panel: "reviews", after: 0 });
    const item = await firstItem(provider);
    await provider.snapshot({ panel: item.link.panel, after: 0, ...item.link.params });
    const input = { action: "resolve.false_positive", id: item.id, reason: "Verified the source." };
    const preview = await provider.action(input, meta);
    if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
    expect(await provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
    spawnSync.mockRestore();
    fetch.mockRestore();
  }
});

test("the console read-only guard refuses before calling the plugin", async () => {
  const { home, file, open } = fixture();
  const provider = await open();
  const item = await firstItem(provider);
  const action = spyOn(provider, "action");
  const { startServer } = await import(join(dirname(Bun.resolveSync("@staix/agent-console/contract", import.meta.dir)), "server.ts"));
  const port = 42123;
  const origin = `http://127.0.0.1:${port}`;
  let dispatch!: (request: Request) => Promise<Response>;
  const serve = spyOn(Bun, "serve").mockImplementation(options => {
    dispatch = (options as { fetch(request: Request): Promise<Response> }).fetch;
    return { port, stop() {} } as ReturnType<typeof Bun.serve>;
  });
  let stop: (() => Promise<void>) | undefined;
  try {
    const server = startServer({ pluginsDir: join(home, "console", "plugins"), version: "0.2.0",
      plugins: [{ tool: "arev", status: "ready", provider, manifest: plugin.manifest }],
      serve: { hostname: "127.0.0.1", port, origins: [origin], hosts: [new URL(origin).host],
        readOnly: true, mode: "loopback", authenticate: async () => identity },
    });
    stop = server.stop;
    const result = await dispatch(new Request(`${origin}/p/arev/action`, {
      method: "POST", headers: { host: new URL(origin).host, origin, "content-type": "application/json" },
      body: JSON.stringify({ action: "resolve.fixed", id: item.id }),
    }));
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ readOnly: true });
    expect(action).not.toHaveBeenCalled();
    const asset = await dispatch(new Request(`${origin}/p/arev/panel.js`, {
      headers: { host: new URL(origin).host },
    }));
    expect(asset.status).toBe(200);
    const csp = asset.headers.get("content-security-policy");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(await asset.text()).toBe(provider.assets.js);
    expect(readLedgerAt(file, { home }).map(event => event.type)).toEqual(["record", "gate"]);
  } finally {
    await stop?.();
    serve.mockRestore();
    action.mockRestore();
  }
});

test("a PR thread resolves only on its newest ledger record, including re-recorded heads", async () => {
  const { home, file, record, open } = fixture();
  const heads = ["1".repeat(40), "2".repeat(40), "3".repeat(40)];
  const make = (head: string, findings = record.record.findings) => ({
    ...record, record: { ...record.record, packet: { ...record.record.packet,
      subject: { ...record.record.packet.subject, head } }, findings },
  });
  writeFileSync(file, "");
  for (const [index, head] of heads.entries()) {
    appendEventAt(file, make(head, index === 2 ? record.record.findings : []), { home });
  }
  const provider = await open();
  const inbox = async () => (await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[];
  const rows = (await provider.snapshot({ panel: "reviews", after: 0 })).rows as { key: string; head: string }[];
  const old = rows.find(row => row.head === heads[0])!;
  const older = (await provider.snapshot({ panel: "reviews", after: 0, key: old.key })).detail as {
    findings: { key: string; canResolve: boolean }[];
  };
  expect(older.findings).toMatchObject([{ canResolve: false }]);
  expect(await provider.action({ action: "resolve.fixed", id: older.findings[0]!.key }, meta))
    .toMatchObject({ ok: false, error: expect.stringContaining("latest record") });
  expect(await inbox()).toHaveLength(1);

  const input = { action: "resolve.fixed", id: (await inbox())[0]!.id };
  const preview = await provider.action(input, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  expect(preview).toMatchObject({ preview: expect.arrayContaining([`Head ${heads[2]}`]) });
  expect(await provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({ type: "resolve", head: heads[2] });

  appendEventAt(file, make(heads[0]!), { home });
  const rerecorded = await inbox();
  expect(rerecorded).toHaveLength(1);
  expect(rerecorded[0]?.link.params?.key).toBe(old.key);
  const replay = await provider.action({ action: "resolve.fixed", id: rerecorded[0]!.id }, meta);
  expect(replay).toMatchObject({ preview: expect.arrayContaining([`Head ${heads[0]}`]) });
});

test("no-PR heads each keep their own inbox item and resolution target", async () => {
  const { home, file, record, open } = fixture();
  writeFileSync(file, "");
  for (const current of ["1".repeat(40), "2".repeat(40)]) {
    appendEventAt(file, { ...record, record: { ...record.record, packet: {
      ...record.record.packet, subject: { head: current },
    } } }, { home });
  }
  const provider = await open();
  const items = (await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[];
  expect(items).toHaveLength(2);
  expect(items[0]?.id).not.toBe(items[1]?.id);
  for (const item of items) {
    expect(await provider.action({ action: "resolve.fixed", id: item.id }, meta)).toMatchObject({ needsConfirm: true });
  }
});

test("a broken project is visible and cannot block a healthy project's confirmation", async () => {
  const { home, file, record, open } = fixture();
  const bad = join(home, "review", "aaa-broken", "ledger.jsonl");
  mkdirSync(dirname(bad), { recursive: true });
  writeFileSync(bad, JSON.stringify(record) + "\n");
  const provider = await open();
  const original = (await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[];
  const badItem = original.find(item => item.project === "aaa-broken")!;
  const goodItem = original.find(item => item.project === "github.com/sample/repo")!;
  const input = { action: "resolve.fixed", id: goodItem.id };
  const preview = await provider.action(input, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  let previousAlert: InboxItem | undefined;
  for (const [contents, cause] of [
    ["{broken", "not valid JSON"],
    [JSON.stringify(record) + "\n" + JSON.stringify({ v: 1, type: "record", at, record: null }), "unexpected shape"],
  ] as const) {
    writeFileSync(bad, contents);
    const snapshot = await provider.snapshot({ panel: "reviews", after: 0 });
    expect(snapshot.rows).toMatchObject([
      { project: "aaa-broken", unavailable: true, message: expect.stringContaining(cause) },
      { project: "github.com/sample/repo", head, openBlocking: 1 },
    ]);
    const items = (await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[];
    expect(items).toHaveLength(2);
    const alert = items.find(item => item.group === "alert")!;
    expect(alert).toMatchObject({ project: "aaa-broken", detail: expect.stringContaining("ledger.jsonl"), verbs: [] });
    if (previousAlert) expect([alert.id, alert.at]).toEqual([previousAlert.id, previousAlert.at]);
    previousAlert = alert;
    expect(await provider.snapshot({ panel: "reviews", after: 0, ...badItem.link.params }))
      .toMatchObject({ detail: { project: "aaa-broken", unavailable: true, message: expect.stringContaining(cause) } });
    expect(await provider.action({ action: "resolve.fixed", id: badItem.id }, meta))
      .toMatchObject({ ok: false, error: expect.stringContaining("aaa-broken") });
    expect(readFileSync(bad, "utf8")).toBe(contents);
  }
  expect(await provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({ type: "resolve", head });
});

test("file-set gate status ignores the packet's synthetic base and becomes stale after a later disposition", async () => {
  for (const commit of [undefined, base]) {
    const { home, file, record, open } = fixture();
    const { base: _base, ...gate } = { head, base, record: record.id, v: 1, type: "gate", at } as const;
    const target = "f".repeat(64);
    writeFileSync(file, "");
    appendEventAt(file, { ...record, record: { ...record.record, packet: {
      ...record.record.packet, subject: { kind: "file-set", head: target, mergeBase: commit ?? target,
        ...(commit === undefined ? {} : { commit }) },
    } } }, { home });
    const provider = await open();
    const status = async () => (await provider.snapshot({ panel: "reviews", after: 0 })).rows;
    appendEventAt(file, { ...gate, head: target, ok: true }, { home });
    expect(await status()).toMatchObject([{ gate: "pass" }]);
    appendEventAt(file, { ...gate, head: target, ok: false }, { home });
    expect(await status()).toMatchObject([{ gate: "blocked" }]);
    appendEventAt(file, { v: 1, type: "resolve", at, head: target, finding: "bugs:evidence", as: "fixed" }, { home });
    expect(await status()).toMatchObject([{ gate: "stale" }]);
  }

  const { file, home, gate, open } = fixture();
  appendEventAt(file, { ...gate, base: "e".repeat(40) }, { home });
  expect((await (await open()).snapshot({ panel: "reviews", after: 0 })).rows).toMatchObject([{ gate: "stale" }]);
});

test("an unreadable or vanished directory is attributed without blocking healthy dispositions", async () => {
  const { home, file, open } = fixture();
  const broken = join(home, "review", "aaa-directory");
  mkdirSync(broken);
  const provider = await open();
  // Inject the filesystem failures so the test exercises both errors even under root.
  const readdir = fs.readdirSync;
  let code = "EACCES";
  const read = spyOn(fs, "readdirSync").mockImplementation(((path, options) => {
    if (path === broken) throw Object.assign(new Error("test directory failure"), { code });
    return Reflect.apply(readdir, fs, [path, options]);
  }) as typeof fs.readdirSync);
  try {
    const rows = await provider.snapshot({ panel: "reviews", after: 0 });
    expect(rows.rows).toMatchObject([{ project: "aaa-directory", unavailable: true,
      message: expect.stringContaining("could not be read") }, { head }]);
    code = "ENOENT";
    const { items } = await provider.snapshot({ panel: "inbox", after: 0 });
    const inbox = items as InboxItem[];
    expect(inbox).toMatchObject([{ project: "aaa-directory", group: "alert",
      detail: expect.stringContaining("disappeared during discovery") }, { group: "review" }]);
    const input = { action: "resolve.fixed", id: inbox[1]!.id };
    const preview = await provider.action(input, meta);
    if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
    expect(await provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
    expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({ type: "resolve", head });
  } finally {
    read.mockRestore();
  }
});

test("a harmless terminal keyword rationale confirms and a secret-shaped one is refused", async () => {
  const { file, home, open } = fixture();
  const provider = await open();
  const { id } = await firstItem(provider);
  const input = { action: "resolve.accepted", id };
  expect(await provider.action({ ...input, reason: privateValue }, meta))
    .toMatchObject({ ok: false, error: expect.stringContaining("secret pattern") });
  const reason = "The reviewer misread the token:";
  const preview = await provider.action({ ...input, reason }, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  expect(await provider.action({ ...input, reason, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({ type: "resolve", actor: identity, rationale: reason });
});

test("a symlinked review root is unavailable while a missing review root is empty", async () => {
  const home = homeFixture();
  const outside = fixture().home;
  const provider = await plugin.open({ home, log() {} });
  const reviews = { panel: "reviews", after: 0 };
  const inbox = { panel: "inbox", after: 0 };
  expect(await provider.snapshot(reviews)).toEqual({ rows: [] });
  expect(await provider.snapshot(inbox)).toEqual({ items: [] });
  symlinkSync(join(outside, "review"), join(home, "review"));
  expect(await provider.snapshot(reviews)).toMatchObject({ rows: [
    { project: "Review home", unavailable: true, message: expect.stringContaining("symlink") },
  ] });
  expect(await provider.snapshot(inbox)).toMatchObject({ items: [
    { project: "Review home", group: "alert", detail: expect.stringContaining("Use a real directory") },
  ] });
});

test("obsolete detail links point back to Reviews and open nonblocking findings are labelled by policy", async () => {
  const { file, home, record, open } = fixture();
  writeFileSync(file, "");
  appendEventAt(file, { ...record, record: { ...record.record,
    findings: [{ ...record.record.findings[0]!, origin: "pre_existing" }],
  } }, { home });
  const provider = await open();
  const reviews = { panel: "reviews", after: 0 };
  const snapshot = await provider.snapshot(reviews);
  const { key } = (snapshot.rows as { key: string }[])[0]!;
  expect(await provider.snapshot({ ...reviews, key })).toMatchObject({
    detail: { openBlocking: 0, findings: [{ severity: "important", disposition: "open", blocking: false }] },
  });
  for (const obsolete of ["unknown", key.split(":")[0]!]) {
    expect(await provider.snapshot({ ...reviews, key: obsolete })).toMatchObject({
      detail: { unavailable: true, message: expect.stringContaining("Go back to Reviews") },
    });
  }
});

test("unreadable ancestor and nested symlink explain descendant detail and action failures", async () => {
  const { home, file, record, open } = fixture();
  const parent = join(home, "review", "aaa-parent");
  const nested = join(parent, "team", "repo", "ledger.jsonl");
  mkdirSync(dirname(nested), { recursive: true });
  writeFileSync(nested, JSON.stringify(record) + "\n");
  const provider = await open();
  const inbox = { panel: "inbox", after: 0 };
  const items = (await provider.snapshot(inbox)).items as InboxItem[];
  const affected = items.find(item => item.project === "aaa-parent/team/repo")!;
  const healthy = items.find(item => item.project === "github.com/sample/repo")!;
  const inspect = async (cause: string) => {
    const rows = (await provider.snapshot({ panel: "reviews", after: 0 })).rows;
    expect(rows).toMatchObject([{ project: "aaa-parent", unavailable: true, message: expect.stringContaining(cause) }, { head }]);
    expect((await provider.snapshot(inbox)).items).toMatchObject([
      { project: "aaa-parent", group: "alert", detail: expect.stringContaining(cause) }, { id: healthy.id },
    ]);
    expect(await provider.snapshot({ panel: "reviews", after: 0, ...affected.link.params }))
      .toMatchObject({ detail: { project: "aaa-parent", message: expect.stringContaining(cause) } });
    expect(await provider.action({ action: "resolve.fixed", id: affected.id }, meta))
      .toMatchObject({ ok: false, error: expect.stringContaining(`aaa-parent: ${cause}`) });
  };

  const readdir = fs.readdirSync;
  const read = spyOn(fs, "readdirSync").mockImplementation(((path, options) => {
    if (path === parent) throw Object.assign(new Error("injected unreadable ancestor"), { code: "EACCES" });
    return Reflect.apply(readdir, fs, [path, options]);
  }) as typeof fs.readdirSync);
  try { await inspect("The review directory could not be read"); }
  finally { read.mockRestore(); }

  const outside = join(homeFixture(), "outside");
  fs.renameSync(parent, outside);
  symlinkSync(outside, parent);
  await inspect("The review entry is a symlink");
  const input = { action: "resolve.fixed", id: healthy.id };
  const preview = await provider.action(input, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  expect(await provider.action({ ...input, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({ type: "resolve", head });
  expect(readFileSync(join(outside, "team", "repo", "ledger.jsonl"), "utf8")).toBe(JSON.stringify(record) + "\n");
});

test("inbox time stays with an open finding across heads and resets after a settled finding returns", async () => {
  const { home, file, record, open } = fixture();
  const provider = await open();
  expect((await firstItem(provider)).at).toBe(at);
  const laterHead = "e".repeat(40), laterAt = "2026-12-01T00:00:00.000Z";
  const next = { ...record, at: laterAt, record: { ...record.record, packet: {
    ...record.record.packet, subject: { ...record.record.packet.subject, head: laterHead },
  } } };
  appendEventAt(file, next, { home });
  expect((await firstItem(provider)).at).toBe(at);
  appendEventAt(file, { v: 1, type: "resolve", at: laterAt, head: laterHead, pr: 7, finding: "bugs:evidence", as: "fixed" }, { home });
  expect((await provider.snapshot({ panel: "inbox", after: 0 })).items).toEqual([]);
  const reopenedAt = "2026-12-02T00:00:00.000Z";
  appendEventAt(file, { ...next, at: reopenedAt }, { home });
  expect((await firstItem(provider)).at).toBe(reopenedAt);
});

test("console rationale preview and confirmation use the same sanitized byte budget", async () => {
  const { home, file, open } = fixture();
  const provider = await open();
  const input = { action: "resolve.accepted", id: (await firstItem(provider)).id };
  const oversize = "--- from " + "a".repeat(2048 - "--- from ".length);
  const answer = await provider.action({ ...input, reason: oversize }, meta);
  expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("exceeds 2048 UTF-8 bytes after framing") });
  expect(JSON.stringify(answer)).not.toContain("--rationale");
  const reason = oversize.slice(0, -2);
  const preview = await provider.action({ ...input, reason }, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  expect(await provider.action({ ...input, reason, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(file, { home }).at(-1)).toMatchObject({ type: "resolve", rationale: "> " + reason });
});

test("an unknown event leaves the project unavailable and mentions version compatibility", async () => {
  const { file, open } = fixture();
  const provider = await open();
  const contents = JSON.stringify({ v: 1, type: "future.review.event", at }) + "\n";
  appendFileSync(file, contents);
  const { items } = await provider.snapshot({ panel: "inbox", after: 0 });
  expect(items).toMatchObject([{ group: "alert", project: "github.com/sample/repo", detail: expect.stringContaining(
    "may come from a different arev version. Use the arev version that wrote this ledger, then refresh Reviews",
  ) }]);
  expect(readFileSync(file, "utf8").endsWith(contents)).toBe(true);
});

test("Reviews list retains the gate chip and renders a separate same-family warning", async () => {
  const { default: reviewPanel } = await import(new URL("../src/ui/panel.js", import.meta.url).href);
  type Row = { sub: string; chip: { text: string; tone: string }; verbs: { text: string; tone: string }[] };
  let rendered: unknown;
  let snapshot!: (data: unknown) => void;
  const panel = reviewPanel({
    mount: { replaceChildren(value: unknown) { rendered = value; } },
    onSnapshot(callback: (data: unknown) => void) { snapshot = callback; },
    ui: {
      notice: (text: string) => text,
      rows: (rows: unknown[], render: (row: unknown) => Row) => rows.map(render),
      row: (options: Row) => options,
      chip: (text: string, tone: string) => ({ text, tone }),
    },
  });
  panel.show();
  const row = { head, project: "sample/repo", reviewer: "reviewer", model: "model", pr: 7, openBlocking: 0 };
  snapshot({ rows: [
    { ...row, gate: "pass", sameFamilyFallback: true },
    { ...row, gate: "blocked", sameFamilyFallback: false },
  ] });
  expect(rendered).toMatchObject([
    { chip: { text: "pass", tone: "ok" }, verbs: [{ text: "Same-family fallback", tone: "warn" }] },
    { chip: { text: "blocked", tone: "err" }, verbs: [] },
  ]);
  const [fallback] = rendered as Row[];
  expect(fallback?.sub).not.toContain("Same-family fallback");
});

/** A fixture ledger moved to a repository named `owner/name` under github.com. */
function projectFixture(home: string, owner: string, name: string) {
  const made = fixture(home);
  const file = join(home, "review", "github.com", owner, name, "ledger.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  fs.renameSync(made.file, file);
  return { ...made, file };
}

test("a repository named ledger.jsonl is its own project in Reviews, the inbox, detail and dispositions (#87 AC1)", async () => {
  const home = homeFixture();
  const named = projectFixture(home, "o", "ledger.jsonl");
  const plain = projectFixture(home, "o", "plain");
  rmSync(join(home, "review", "github.com", "sample"), { recursive: true, force: true });
  const provider = await plugin.open({ home, log() {} });
  const { rows } = await provider.snapshot({ panel: "reviews", after: 0 });
  expect(rows).toHaveLength(2);
  expect(rows).toMatchObject([
    { project: "github.com/o/ledger.jsonl", head, openBlocking: 1 },
    { project: "github.com/o/plain", head, openBlocking: 1 },
  ]);
  expect(JSON.stringify(rows)).not.toContain("unavailable");
  expect((rows as { project: string }[]).map(row => row.project)).not.toContain("github.com/o");
  const items = (await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[];
  expect(items.map(item => item.project).sort()).toEqual(["github.com/o/ledger.jsonl", "github.com/o/plain"]);
  const item = items.find(entry => entry.project === "github.com/o/ledger.jsonl")!;
  const detail = await provider.snapshot({ panel: item.link.panel, after: 0, ...item.link.params });
  expect(detail.detail).toMatchObject({ findings: [{ id: "bugs:evidence", disposition: "open" }] });
  const payload = { action: "resolve.accepted", id: item.id, reason: "Reviewed the impact." };
  const preview = await provider.action(payload, meta);
  if (!("fingerprint" in preview) || typeof preview.fingerprint !== "string") throw new Error("expected confirmation");
  expect(await provider.action({ ...payload, confirmed: true, fingerprint: preview.fingerprint }, meta)).toMatchObject({ ok: true });
  expect(readLedgerAt(named.file, { home }).at(-1)).toMatchObject({ type: "resolve", finding: "bugs:evidence", as: "accepted" });
  expect(readLedgerAt(plain.file, { home }).at(-1)).toMatchObject({ type: "gate" });
  expect(((await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[]).map(entry => entry.project))
    .toEqual(["github.com/o/plain"]);
});

test("a symlink named ledger.jsonl is still refused and not followed (#87 AC2)", async () => {
  const home = homeFixture();
  const outside = fixture().file;
  const before = readFileSync(outside, "utf8");
  const link = join(home, "review", "github.com", "o", "linked", "ledger.jsonl");
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(outside, link);
  const provider = await plugin.open({ home, log() {} });
  expect(await provider.snapshot({ panel: "reviews", after: 0 })).toMatchObject({ rows: [
    { project: "github.com/o/linked", unavailable: true, message: expect.stringContaining("inside review home") },
  ] });
  expect(JSON.stringify(await provider.snapshot({ panel: "inbox", after: 0 }))).not.toContain("Explain the source");
  expect(readFileSync(outside, "utf8")).toBe(before);
});

/** Each case reports one finding in order: [severity, time, head]; the expected inbox time, or undefined if not listed. */
const t1 = "2026-11-30T01:00:00.000Z", t2 = "2026-11-30T02:00:00.000Z", t3 = "2026-11-30T03:00:00.000Z";
const otherHead = "e".repeat(40);
const inboxTimeCases: [string, ["blocking" | "advisory", string, string][], string | undefined][] = [
  ["blocking at t2 only", [["blocking", t2, head]], t2],
  ["blocking at t1, blocking at t2", [["blocking", t1, head], ["blocking", t2, otherHead]], t1],
  ["advisory at t1 only", [["advisory", t1, head]], undefined],
  ["advisory at t1, blocking at t2, new head (#88 AC1)", [["advisory", t1, head], ["blocking", t2, otherHead]], t2],
  ["advisory at t1, blocking at t2, same head (#88 AC1)", [["advisory", t1, head], ["blocking", t2, head]], t2],
  ["blocking at t1, advisory at t2", [["blocking", t1, head], ["advisory", t2, otherHead]], t1],
  ["blocking at t1, advisory at t2, blocking at t3", [["blocking", t1, head], ["advisory", t2, otherHead], ["blocking", t3, head]], t1],
];

for (const [name, reports, expected] of inboxTimeCases) {
  test(`inbox time: ${name} (#88)`, async () => {
    const home = homeFixture();
    const file = join(home, "review", "github.com", "sample", "repo", "ledger.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "");
    const { record } = fixture(homeFixture());
    for (const [index, [severity, when, reportHead]] of reports.entries()) {
      const event = structuredClone(record);
      event.at = when;
      event.id = String(index + 1).repeat(64).slice(0, 64);
      event.record.packet.subject.head = reportHead;
      event.record.findings[0]!.severity = severity;
      appendEventAt(file, event, { home });
    }
    const provider = await plugin.open({ home, log() {} });
    const items = (await provider.snapshot({ panel: "inbox", after: 0 })).items as InboxItem[];
    if (expected === undefined) expect(items).toEqual([]);
    else expect(items.map(item => item.at)).toEqual([expected]);
  });
}
