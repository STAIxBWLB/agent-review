import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json";
import { CORE_CONTRACT } from "../src/core.ts";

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
${unpack.stderr ?? unpack.error?.message ?? ""}`);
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
    for (const name of ["recordReview", "gateReport", "chooseHost"]) {
      if (typeof core[name] !== "function") throw new Error(name + " is not a function");
    }
    await import(${JSON.stringify(fixtureExport)});
  `], options);
  if (smoke.status !== 0) {
    throw new Error(`Cannot verify ${manifestExport}, ${coreExport} and ${fixtureExport} from ${archive}. Check package.json exports and run bun scripts/check-pack.ts to reproduce.
${smoke.stderr ?? smoke.error?.message ?? ""}`);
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
${pack.stderr ?? pack.error?.message ?? ""}`);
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
