import { posix } from "node:path";
import { isDenied } from "@staix/agent-mem/platform";
import { secretShaped } from "./ledger.ts";

export const foldPathSegment = (segment: string): string =>
  segment.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").toLowerCase().toUpperCase().toLowerCase();

/** Check both the supplied spelling and its equivalent folded repository path. */
export function deniedReportPath(value: string): boolean {
  const path = value.trim().replaceAll("\\", "/");
  const folded = path.split("/").map(foldPathSegment).join("/");
  return [path, folded].some(spelling => isDenied(spelling) || isDenied(posix.normalize(spelling)));
}

const SENSITIVE_KEY = /secret|password|passwd|token|apikey|privatekey|credential|authorization|oauth|^auth$/;
const credentialKey = (key: string) => SENSITIVE_KEY.test(foldPathSegment(key).replace(/[^a-z0-9]/g, ""));

export function assertSafeExchange(value: unknown): void {
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (secretShaped(item) || deniedReportPath(item)) {
        throw new Error("The review exchange contains a denied path or secret-shaped value. Remove it before exchanging the report.");
      }
    } else if (item && typeof item === "object") {
      for (const [key, entry] of Object.entries(item)) {
        if (credentialKey(key) && entry != null && entry !== "") {
          throw new Error("The review exchange contains a credential field. Remove it before exchanging the report.");
        }
        pending.push(key, entry);
      }
    }
  }
}
