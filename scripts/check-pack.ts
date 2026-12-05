import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
const coreExport = "@staix/agent-review/core";
const fixtureExport = "@staix/agent-review/fixtures/review-cases.json";

function checkPackedImports(directory: string, archive: string): void {
  writeFileSync(join(directory, "package.json"), JSON.stringify({
    name: "arev-pack-check",
    private: true,
    dependencies: { "@staix/agent-review": `file:./${archive}` },
  }));
  const options = { cwd: directory, encoding: "utf8", timeout: 10_000 } as const;
  const install = spawnSync(process.execPath, ["install", "--offline", "--ignore-scripts"], options);
  if (install.status !== 0) {
    throw new Error(`Cannot install ${archive} offline. Run bun install --frozen-lockfile in the repository to populate the dependency cache.
${install.stderr ?? install.error?.message ?? ""}`);
  }

  const smoke = spawnSync(process.execPath, ["--no-env-file", "-e", `
    const core = await import(${JSON.stringify(coreExport)});
    if (core.CORE_CONTRACT !== ${JSON.stringify(CORE_CONTRACT)}) {
      throw new Error("CORE_CONTRACT does not match src/core.ts");
    }
    for (const name of ["recordReview", "gateReport", "chooseHost"]) {
      if (typeof core[name] !== "function") throw new Error(name + " is not a function");
    }
    await import(${JSON.stringify(fixtureExport)});
  `], options);
  if (smoke.status !== 0) {
    throw new Error(`Cannot load ${coreExport} and ${fixtureExport} from ${archive}. Check package.json exports and run bun scripts/check-pack.ts to reproduce.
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
    checkPackedImports(directory, archive);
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
