import { posix } from "node:path";
import { isDenied } from "@staix/agent-mem/platform";
import { Refusal, secretShaped, shown } from "./ledger.ts";

export const foldPathSegment = (segment: string): string =>
  segment.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().toUpperCase().toLowerCase();

/** Check both the supplied spelling and its equivalent folded repository path. */
export function deniedReportPath(value: string): boolean {
  const path = value.trim().replaceAll("\\", "/");
  const folded = path.split("/").map(foldPathSegment).join("/");
  return [path, folded].some(spelling => isDenied(spelling) || isDenied(posix.normalize(spelling)));
}

/** A repository path for output: a deny-listed, secret-shaped or unprintable name is withheld. */
export const shownPath = (path: string): string =>
  deniedReportPath(path) || /[\p{Cc}\p{Cf}]/u.test(path) ? "<withheld>" : shown(path);

const SENSITIVE_KEY = /secret|password|passwd|token|apikey|privatekey|credential|authorization|oauth|^auth$/;
const credentialKey = (key: string) => SENSITIVE_KEY.test(foldPathSegment(key).replace(/[^a-z0-9]/g, ""));

function exchangeRisk(value: unknown, checkPaths: boolean): "value" | "credential" | undefined {
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (secretShaped(item) || (checkPaths && deniedReportPath(item))) return "value";
    } else if (item && typeof item === "object") {
      for (const [key, entry] of Object.entries(item)) {
        if (credentialKey(key) && entry != null && entry !== "") return "credential";
        pending.push(key, entry);
      }
    }
  }
}

export function assertSafeExchange(value: unknown): void {
  const risk = exchangeRisk(value, true);
  if (risk === "value") {
    throw new Error("The review exchange contains a denied path or secret-shaped value. Remove it before exchanging the report.");
  }
  if (risk === "credential") {
    throw new Error("The review exchange contains a credential field. Remove it before exchanging the report.");
  }
}

export function assertSafeStudyContent(value: unknown, path: string): void {
  const risk = exchangeRisk(value, false);
  if (risk === undefined) return;
  const issue = risk === "credential" ? "a credential field" : "a secret-shaped value";
  throw new Refusal(`The ares study input ${shownPath(path)} contains ${issue}`,
    "remove the sensitive value from the source data and regenerate the study input before retrying");
}
