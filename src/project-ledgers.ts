import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isPacketCopyFolder } from "./copies.ts";
import { Refusal } from "./ledger.ts";

export type ProjectLedger = { project: string } & ({ file: string; error?: never } | { error: Refusal; file?: never });
export const reviewRootProject = ".";

export function projectLedgers(review: string): ProjectLedger[] {
  const files: ProjectLedger[] = [];
  const pending = [{ dir: review, parts: [] as string[] }];
  while (pending.length) {
    const { dir, parts } = pending.pop()!;
    const project = parts.join("/") || reviewRootProject;
    let exists = false;
    try {
      if (!lstatSync(dir).isDirectory()) {
        throw new Refusal("The review directory must be a real directory, not a symlink or another file type.",
          "Use a real directory under AGENTHUB_HOME/review and refresh Reviews.");
      }
      exists = true;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (parts.at(-1) === "copies" && isPacketCopyFolder(entry.name)) continue;
        const path = join(dir, entry.name);
        if (entry.name === "ledger.jsonl" && parts.length && !entry.isDirectory()) {
          files.push({ file: path, project });
        } else if (entry.isDirectory()) {
          pending.push({ dir: path, parts: [...parts, entry.name] });
        } else if (entry.isSymbolicLink()) {
          files.push({ project: [...parts, entry.name].join("/"), error: new Refusal(
            "The review entry is a symlink.",
            "Remove it, or replace it with a real review directory, then refresh Reviews.",
          ) });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!exists && project === reviewRootProject && code === "ENOENT") continue;
      files.push({ project, error: error instanceof Refusal ? error : new Refusal(
        code === "ENOENT" ? "The review directory disappeared during discovery." : "The review directory could not be read.",
        "Check that the directory exists and is readable, then refresh Reviews.",
      ) });
    }
  }
  return files.sort((a, b) => a.project.localeCompare(b.project));
}

/**
 * The discovery errors that stand for a project ledger nobody could read. An error for an entry inside a project whose
 * ledger was discovered (a stray symlink beside `ledger.jsonl`, or a directory under it) does not: that project is read.
 */
export function unreadProjectEntries(entries: readonly ProjectLedger[]): (ProjectLedger & { error: Refusal })[] {
  const discovered = entries.flatMap(entry => entry.file === undefined ? [] : [entry.project]);
  return entries.filter((entry): entry is ProjectLedger & { error: Refusal } => entry.error !== undefined &&
    !discovered.some(project => entry.project === project || entry.project.startsWith(`${project}/`)));
}
