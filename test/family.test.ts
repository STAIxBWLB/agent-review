import { expect, test } from "bun:test";
import { modelFamily, sameFamilyRule, storedFamily } from "../src/family.ts";

test("issue #190 AC1: the alias table maps known families, suffixed peer ids and leaves unknowns unknown", () => {
  for (const [value, family] of [
    ["claude", "anthropic"], ["Anthropic", "anthropic"], ["codex", "openai"], ["openai", "openai"], ["GPT", "openai"],
    ["kimi", "moonshot"], ["moonshot", "moonshot"], ["qwen", "alibaba"], ["alibaba", "alibaba"],
    ["claude-arev-runner", "anthropic"], ["codex-2", "openai"], ["kimi-cli", "moonshot"],
  ] as const) expect(modelFamily(value)).toBe(family);
  for (const value of ["jcode", "pi", "local", "human", "jcode-claude", "-claude", "", "constructor", "toString-x"]) {
    expect(modelFamily(value)).toBeUndefined();
  }
  expect(storedFamily("gpt")).toBe("openai");
  expect(storedFamily("Jcode")).toBe("Jcode");
});

test("issue #190: the same-family rule names which rule matched", () => {
  expect(sameFamilyRule({ id: "codex", modelFamily: "openai" }, "codex")).toBe("same-id");
  expect(sameFamilyRule({ id: "claude-arev-runner", modelFamily: "anthropic" }, "claude")).toBe("same-family");
  expect(sameFamilyRule({ id: "codex", modelFamily: "openai" }, "jcode")).toBeUndefined();
  expect(sameFamilyRule({ id: "jcode", modelFamily: "local" }, "claude")).toBeUndefined();
  expect(sameFamilyRule({ id: "codex", modelFamily: "gpt" }, "claude")).toBeUndefined();
});
