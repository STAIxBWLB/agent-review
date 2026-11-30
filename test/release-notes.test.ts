import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { releaseNotes } from "../scripts/release-notes.ts";

const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const script = fileURLToPath(new URL("../scripts/release-notes.ts", import.meta.url));

test("changelog preserves historical release notes and lists Unreleased first", () => {
  expect(changelog.startsWith("# Changelog\n\n## Unreleased\n")).toBe(true);
  const historical = ["0.3.0", "0.2.0", "0.1.1", "0.1.0"];
  let position = -1;
  for (const version of historical) {
    const prior = readFileSync(new URL(`../docs/releases/v${version}.md`, import.meta.url), "utf8");
    expect(releaseNotes(changelog, version)).toBe(prior.replace(/^# v[^\n]+\n\n/, ""));
    const next = changelog.indexOf(`\n## ${version}\n`);
    expect(next).toBeGreaterThan(position);
    position = next;
  }
});

test("the current package version has one nonempty changelog section", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  expect(releaseNotes(changelog, pkg.version).trim()).not.toBe("");
});

test("notes extraction matches exact versions and keeps subsections and fenced examples", () => {
  const middle = ["Middle notes.", "", "### Details", "", "~~~~md", "## 1.2.3", "~~~~"].join("\n");
  const fixture = `# Changelog\n\n## Unreleased\n\n## 1.2.30\n\nPrefix only.\n\n## 1.2.3\n\n${middle}\n\n## 1.0.0\n\nLast notes.`;
  expect(releaseNotes(fixture, "1.2.3")).toBe(middle + "\n");
  expect(releaseNotes(fixture, "1.0.0")).toBe("Last notes.\n");
  expect(() => releaseNotes(fixture, "1.2")).toThrow("has no ## 1.2 section");
});

test("notes extraction explains duplicate or empty sections", () => {
  expect(() => releaseNotes("## 1.0.0\nFirst.\n## 1.0.0\nAgain.\n", "1.0.0"))
    .toThrow("duplicate ## 1.0.0 sections. Combine them");
  expect(() => releaseNotes("## 1.0.0\n \n## 0.1.0\nEarlier.\n", "1.0.0"))
    .toThrow("## 1.0.0 section is empty. Add release notes");
});

test("release notes CLI writes only notes and diagnoses missing input", () => {
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, script, ...args], { cwd: import.meta.dir });
  const success = run("0.4.0");
  expect(success.exitCode).toBe(0);
  expect(success.stderr.toString()).toBe("");
  expect(success.stdout.toString()).toBe(releaseNotes(changelog, "0.4.0"));
  const noArg = run();
  expect(noArg.exitCode).toBe(1);
  expect(noArg.stdout.toString()).toBe("");
  expect(noArg.stderr.toString()).toContain("Run bun scripts/release-notes.ts VERSION");
  const absent = run("999.0.0");
  expect(absent.exitCode).toBe(1);
  expect(absent.stdout.toString()).toBe("");
  expect(absent.stderr.toString()).toContain("Add that heading and its release notes to CHANGELOG.md");
});
