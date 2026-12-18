import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json";
import { CORE_CONTRACT } from "../src/core.ts";
import type * as Console from "@staix/agent-console/contract";
import type * as Core from "../src/core.ts";

// #270 AC3: core carries its own copy of the console's anchor types; this fails the typecheck when they drift apart.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const anchorTypesMatch: [Same<Core.ReviewAnchor, Console.ReviewAnchor>, Same<Core.ReviewSelector, Console.ReviewSelector>,
  Same<Core.ReviewThread, Console.ReviewThread>] = [true, true, true];
void anchorTypesMatch;

const rootFiles = new Set(["package.json", "README.md", "LICENSE", "fixtures/review/cases.json"]);
const directories = ["bin/", "src/", "skills/"];

export function manifestPaths(raw: string): string[] {
  const manifest = JSON.parse(raw);
  const packs = Array.isArray(manifest) ? manifest
    : manifest !== null && typeof manifest === "object" ? Object.values(manifest) : [];
  const files = Array.isArray(packs) && packs.length === 1 ? packs[0]?.files : undefined;
  if (!Array.isArray(files) || files.length === 0) throw new Error("missing file list");
  return files.map((file: { path?: unknown } | null) => {
    if (typeof file?.path !== "string" || file.path.length === 0) throw new Error("invalid file entry");
    return file.path;
  });
}

const inspectPack = "Run npm pack --dry-run --json --offline from the repository root.";
const manifestExport = "@staix/agent-review/package.json";
const coreExport = "@staix/agent-review/core";
const fixtureExport = "@staix/agent-review/fixtures/review-cases.json";

function checkPackedImports(root: URL, directory: string, archive: string): void {
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "arev-pack-check", private: true }));
  const modules = join(directory, "node_modules");
  const installed = join(modules, "@staix/agent-review");
  mkdirSync(installed, { recursive: true });
  const options = { cwd: directory, encoding: "utf8", timeout: 10_000 } as const;
  const unpack = spawnSync("tar", ["-xzf", archive, "--strip-components", "1", "-C", installed], options);
  if (unpack.status !== 0) {
    throw new Error(`Cannot extract ${archive} into the temporary project. Run bun scripts/check-pack.ts to reproduce.
${unpack.stderr || unpack.error?.message || ""}`);
  }

  // Use the exact runtime dependencies already installed from bun.lock. The
  // package itself comes only from the tarball under test.
  for (const dependency of Object.keys(manifest.dependencies)) {
    const source = fileURLToPath(new URL(`node_modules/${dependency}`, root));
    if (!existsSync(source)) {
      throw new Error(`Missing installed runtime dependency ${dependency}. Run bun install --frozen-lockfile in the repository.`);
    }
    const target = join(modules, dependency);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, "dir");
  }

  const smoke = spawnSync(process.execPath, ["--no-env-file", "-e", `
    const { default: manifest } = await import(${JSON.stringify(manifestExport)});
    const core = await import(${JSON.stringify(coreExport)});
    if (core.CORE_CONTRACT !== ${JSON.stringify(CORE_CONTRACT)}) {
      throw new Error("CORE_CONTRACT does not match src/core.ts");
    }
    if (manifest.coreContract !== core.CORE_CONTRACT) {
      throw new Error("Packed package.json coreContract does not match the packed CORE_CONTRACT export");
    }
    for (const name of ["recordReview", "gateReport", "chooseHost", "applyCarriedFinding"]) {
      if (typeof core[name] !== "function") throw new Error(name + " is not a function");
    }
    await import(${JSON.stringify(fixtureExport)});
  `], options);
  if (smoke.status !== 0) {
    throw new Error(`Cannot verify ${manifestExport}, ${coreExport} and ${fixtureExport} from ${archive}. Check package.json exports and run bun scripts/check-pack.ts to reproduce.
${smoke.stderr || smoke.error?.message || ""}`);
  }

  // #270 AC3: a consumer type-checks the core export with only the runtime dependencies (and Bun's types) installed,
  // so no core type may come from a devDependency such as @staix/agent-console.
  for (const types of ["@types/bun", "bun-types", "@types/node", "undici-types"]) {
    const source = fileURLToPath(new URL(`node_modules/${types}`, root));
    const target = join(modules, types);
    if (!existsSync(source) || existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target, "dir");
  }
  writeFileSync(join(directory, "consumer.ts"), `import type { ReviewAnchor, ReviewSelector, ReviewThread } from "${coreExport}";
import { CORE_CONTRACT, parseReviewAnchor } from "${coreExport}";
const selector: ReviewSelector = { kind: "lineRange", startLine: 1, endLine: 1 };
const anchor: ReviewAnchor = { path: "a.ts", selectors: [selector] };
const thread: ReviewThread = { id: "t", anchor, body: "b", author: "a", at: "2026-01-01T00:00:00Z" };
export const used = [CORE_CONTRACT, parseReviewAnchor, thread] as const;
`);
  writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
    compilerOptions: { target: "ESNext", module: "Preserve", moduleResolution: "Bundler", strict: true,
      noUncheckedIndexedAccess: true, allowImportingTsExtensions: true, noEmit: true, types: ["bun"] },
    files: ["consumer.ts"],
  }));
  const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", root));
  const typecheck = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { ...options, timeout: 60_000 });
  if (typecheck.status !== 0) {
    throw new Error(`A consumer cannot type-check ${coreExport} from ${archive} without devDependencies. Keep core types inside the package and run bun scripts/check-pack.ts to reproduce.
${typecheck.stdout || typecheck.stderr || typecheck.error?.message || ""}`);
  }
}

function checkPack(root: URL): void {
  const directory = mkdtempSync(join(tmpdir(), "arev-pack-"));
  try {
    const pack = spawnSync("npm", ["pack", "--json", "--offline", "--ignore-scripts", "--pack-destination", directory], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (pack.status !== 0) {
      throw new Error(`Cannot pack @staix/agent-review. ${inspectPack}
${pack.stderr || pack.error?.message || ""}`);
    }

    let paths: string[];
    try {
      paths = manifestPaths(pack.stdout);
    } catch {
      throw new Error(`npm pack returned an invalid file manifest. ${inspectPack}`);
    }
    const unexpected = paths.filter(path => !rootFiles.has(path) && !directories.some(dir => path.startsWith(dir)));
    const missing = ["src/ui/plugin.ts", "src/ui/panel.js", "fixtures/review/cases.json"].filter(path => !paths.includes(path));
    const failures = [
      ...unexpected.map(path => `Unexpected npm package file ${JSON.stringify(path)}.`),
      ...missing.map(path => `Missing npm package file ${path}.`),
    ];
    if (failures.length > 0) {
      throw new Error([...failures, `Check package.json's files list. ${inspectPack}`].join("\n"));
    }

    const archive = readdirSync(directory).find(name => name.endsWith(".tgz"));
    if (!archive) throw new Error(`npm pack did not write the @staix/agent-review tarball. ${inspectPack}`);
    checkPackedImports(root, directory, archive);
    console.log(`npm package files: OK (${paths.length} files)`);
    console.log("Packed core and fixture imports: OK");
    console.log("Packed core types without devDependencies: OK");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    checkPack(new URL("..", import.meta.url));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
