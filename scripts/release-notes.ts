import { readFileSync } from "node:fs";

function sectionHeadings(lines: string[]): number[] {
  const headings: number[] = [];
  let fence: string | undefined;
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const run = marker?.[1];
    if (fence !== undefined) {
      if (run && run[0] === fence[0] && run.length >= fence.length && !marker?.[2]?.trim()) fence = undefined;
      continue;
    }
    if (run) {
      fence = run;
      continue;
    }
    if (/^##(?:[ \t]|$)/.test(line)) headings.push(index);
  }
  return headings;
}

export function releaseNotes(changelog: string, version: string): string {
  const lines = changelog.split(/\r?\n/);
  const headings = sectionHeadings(lines);
  const heading = `## ${version}`;
  const matches = headings.filter(index => lines[index] === heading);
  if (matches.length === 0) {
    throw new Error(`The changelog has no ${heading} section. Add that heading and its release notes to CHANGELOG.md.`);
  }
  if (matches.length > 1) {
    throw new Error(`The changelog has duplicate ${heading} sections. Combine them under one heading in CHANGELOG.md.`);
  }
  const section = matches[0]!;
  let start = section + 1;
  let end = headings[headings.indexOf(section) + 1] ?? lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (start < end && !lines[end - 1]!.trim()) end--;
  if (start === end) throw new Error(`The ${heading} section is empty. Add release notes to CHANGELOG.md.`);
  return lines.slice(start, end).join("\n") + "\n";
}

if (import.meta.main) {
  const [version, ...extra] = process.argv.slice(2);
  if (!version?.trim() || extra.length) {
    console.error("Expected one release version. Run bun scripts/release-notes.ts VERSION.");
    process.exitCode = 1;
  } else {
    try {
      let changelog: string;
      try { changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"); }
      catch { throw new Error("Cannot read CHANGELOG.md. Restore a readable copy and retry."); }
      process.stdout.write(releaseNotes(changelog, version));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Cannot read release notes. Check CHANGELOG.md and retry.");
      process.exitCode = 1;
    }
  }
}
