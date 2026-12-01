import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { argumentError } from "@staix/mcp-stdio";
import { name, version } from "../package.json";
import { commands } from "../src/commands-table.ts";
import { MCP_ENV_KEYS, MCP_TOOL_NAMES } from "../src/mcp.ts";
// Vendored byte-for-byte from agent-suite contracts/tool-manifest-v1.schema.json
// at 0f43f23c915e138f3a812d32431a62c0ad4306b2 (PR #30).
import schema from "./fixtures/tool-manifest-v1.schema.json";

const manifest = (...args: string[]) => spawnSync(process.execPath,
  [join(import.meta.dir, "../bin/arev.js"), "manifest", ...args], { encoding: "utf8" });

function manifestError(value: unknown): string | undefined {
  // Drop annotations unsupported by the MCP validator. The emitted fields use
  // inline schemas. The unused optional fields that use $ref remain in properties.
  const { $schema: _dialect, $defs: _definitions, ...root } = schema;
  const mcp = root.properties.mcp;
  const { default: _default, ...shared } = mcp.properties.shared;
  return argumentError(value, {
    ...root, additionalProperties: true,
    properties: { ...root.properties, mcp: { ...mcp, properties: { ...mcp.properties, shared } } },
  });
}

test("manifest JSON validates against the suite schema and reflects the installed CLI", () => {
  const result = manifest("--json");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe("");
  const output = JSON.parse(result.stdout);
  expect(manifestError(output)).toBeUndefined();
  expect(output).toEqual({
    name, version, commands: commands.map(command => command.name),
    mcp: { server: "arev", shared: true, env: [...MCP_ENV_KEYS], tools: [
      "arev_packet", { name: "arev_rules", readOnly: true }, "arev_record", "arev_resolve",
      { name: "arev_show", readOnly: true }, { name: "arev_gate", readOnly: true },
    ] },
  });
  expect(output.mcp.tools.map((tool: string | { name: string }) => typeof tool === "string" ? tool : tool.name))
    .toEqual([...MCP_TOOL_NAMES]);
  expect(manifestError({ ...output, mcp: { ...output.mcp, shared: "true" } })).toContain("mcp.shared");
  expect(manifestError({ ...output, mcp: { ...output.mcp, env: ["A=B"] } })).toContain("mcp.env");
});

test("manifest renders text by default and rejects extra arguments", () => {
  const plain = manifest();
  expect(plain.status, plain.stderr).toBe(0);
  expect(plain.stdout).toContain(`${name} ${version}`);
  expect(plain.stdout).toContain("MCP server: arev (shared Unix socket)");
  expect(plain.stdout).toContain("arev_packet");
  expect(plain.stdout).toContain("Commands:");
  const usage = manifest("--help");
  expect(usage.status).toBe(0);
  expect(usage.stdout).toContain("manifest [--json]");
  for (const args of [["extra"], ["--json", "--json"]]) {
    const invalid = manifest(...args);
    expect(invalid.status).toBe(2);
    expect(invalid.stderr).toContain("arev manifest --help");
  }
});
