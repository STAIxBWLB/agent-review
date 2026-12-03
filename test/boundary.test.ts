import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBoundary } from "../scripts/check-boundary.ts";
import ts from "typescript";
import manifest from "../package.json";

function fixture(
  source: string, bootstrap = "", dependencies = manifest.dependencies, modules: Record<string, string> = {},
): string[] {
  const root = mkdtempSync(join(tmpdir(), "arev-boundary-"));
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies }));
    writeFileSync(join(root, "src", "cli.ts"), source);
    writeFileSync(join(root, "bin", "arev.js"), bootstrap);
    writeFileSync(join(root, "outside.js"), "");
    for (const [name, contents] of Object.entries(modules)) {
      writeFileSync(join(root, "src", name), contents);
    }
    return checkBoundary(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("accepts approved dependencies and the type-only anchor contract", () => {
  expect(fixture(`
    import "node:fs";
    import "bun:sqlite";
    import "@staix/agent-mem/platform";
    export * from "@staix/cli-output";
    import("@staix/mcp-stdio");
    import type { ReviewAnchor } from "@staix/agent-console/contract";
  `, 'import "../src/cli.ts";')).toEqual([]);
});

test("core can use shared modules also imported by the CLI", () => {
  expect(fixture('import "./shared.ts";', "", manifest.dependencies, {
    "core.ts": 'export { shared } from "./shared.ts";',
    "shared.ts": "export const shared = true;",
  })).toEqual([]);
});

test.each(['import "./cli.ts";', 'export * from "./cli.ts";'])(
  "core rejects transitive CLI edges through %s",
  edge => {
    expect(fixture("", "", manifest.dependencies, {
      "core.ts": 'export * from "./shared.ts";',
      "shared.ts": edge,
    })).toEqual(["Core dependency reaches a CLI module: src/core.ts -> src/shared.ts -> src/cli.ts"]);
  },
);

test("rejects runtime dependencies in source and the bootstrap", () => {
  const errors = fixture(`
    import "third-party";
    export * from "@staix/agent-mem";
    require("@staix/agent-console/contract");
    import(packageName);
    import "../outside.js";
  `, 'import "bootstrap-package";');
  expect(errors).toHaveLength(6);
  for (const name of ["third-party", "@staix/agent-mem", "@staix/agent-console/contract",
    "literal runtime import", "../outside.js", "bootstrap-package"]) {
    expect(errors.some(error => error.includes(name))).toBe(true);
  }
});

test("rejects a loosened pin and an extra manifest dependency", () => {
  expect(fixture("", "", { ...manifest.dependencies, "@staix/cli-output": "^0.1.5" })).toHaveLength(1);
  expect(fixture("", "", { ...manifest.dependencies, "@staix/mcp-stdio": "^1.2.0" })).toHaveLength(1);
  const extra = { ...manifest.dependencies, thirdParty: "1.0.0" };
  expect(fixture("", "", extra)).toHaveLength(1);
});

test("permits named node:module helpers and rejects indirect runtime loaders", () => {
  expect(fixture('import { isBuiltin as known } from "node:module";')).toEqual([]);
  const errors = fixture(`
    import { createRequire as load } from "node:module";
    import * as moduleNamespace from "module";
    export { createRequire as loadModule } from "node:module";
    const dynamic = import("node:module");
    const alias = require;
  `);
  expect(errors).toHaveLength(5);
  expect(errors.slice(0, 4).every(error => error.includes("allowlisted isBuiltin"))).toBe(true);
  expect(errors[4]).toContain("call require directly");
});

test("rejects unlisted module bindings and indirect loader properties", () => {
  const errors = fixture(`
    import { _load } from "node:module";
    process.getBuiltinModule("node:path");
    import.meta.require("node:path");
    process["getBuiltinModule"]("node:path");
    import.meta["require"]("node:path");
  `);
  expect(errors).toHaveLength(5);
  expect(errors[0]).toContain("allowlisted isBuiltin");
  expect(errors[1]).toContain("instead of getBuiltinModule");
  expect(errors[2]).toContain("instead of require");
  expect(errors[3]).toContain("instead of getBuiltinModule");
  expect(errors[4]).toContain("instead of require");
});

// The listed reads remain in CLI entry points or in the lazy fallback for review calls outside a session.
// Any new process-global read in the MCP handler graph must use the session instead.
test("review source keeps process cwd and environment reads at the CLI boundaries", () => {
  const root = join(import.meta.dir, "../src");
  const reads: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).filter(path => path.endsWith(".ts"))) {
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
          ts.isIdentifier(node.expression) && node.expression.text === "process") {
        const member = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
        if ((ts.isIdentifier(member) || ts.isStringLiteral(member)) && (member.text === "env" || member.text === "cwd")) {
          reads.push(`${file}: ${node.parent.getText(source)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(reads.sort()).toEqual([
    "cli.ts: process.cwd()",
    "host.ts: modelOf(choice.host, process.env.HOME ?? homedir(), process.env)",
    "host.ts: process.env.HOME",
    "host.ts: process.env.PATH",
    "review-git.ts: reviewSession.getStore()?.env ?? process.env",
    "run.ts: process.env.HOME",
    "run.ts: process.env.PATH",
    "run.ts: process.env[key]",
    "run.ts: process.env[key]",
    "setup.ts: env: NodeJS.ProcessEnv = process.env",
  ].sort());
});
