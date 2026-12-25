import { expect, test } from "bun:test";
import * as core from "@staix/agent-review/core";
import { fixture } from "./packet-fixture.ts";

test("the core runtime exports match contract 4.3.0", () => {
  expect(core.CORE_CONTRACT).toBe("4.3.0");
  expect(Object.keys(core).sort()).toEqual([
    "CORE_CONTRACT", "COVERAGE_PREFIX", "DEFAULT_MAX_NITS", "DEFAULT_STOP_AFTER", "HOST_ORDER", "Refusal", "ReviewAnchorError",
    "anchorStatus", "appendPacketEvent", "applyCarriedFinding", "applyConductorAction", "blocksApproval", "buildPacket", "chooseHost",
    "conductorSnapshot", "coverageGap",
    "coverageState", "findingFollowUps", "findingHead", "findingTally", "findingsForHead", "frame",
    "gateInspection", "gateReport", "ledgerPath", "packetBrief", "packetSettings", "parseReviewAnchor", "parseReviewFindings",
    "parseReviewRecord", "positionalFindingId", "readLedger", "recordId", "recordReview", "resolveFinding",
    "reviewAnchorContractProblems", "reviewAnchorErrorMessage", "reviewHome", "reviewProjectId",
    "reviewThreadContractProblems", "reviewThreadsContractProblems", "roundSignal", "safeCopyText", "sanitize",
  ].sort());
});

test("the package exports the shared anchor fixture", () => {
  expect(import.meta.resolve("@staix/agent-review/fixtures/review-cases.json")).toBe(
    new URL("../fixtures/review/cases.json", import.meta.url).href,
  );
});

test("core records a blocking finding and gates the head after resolution", () => {
  const { dir, home, git, write } = fixture();
  write("REVIEW.md", "# Review rules\n");
  git("add", "REVIEW.md");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD").trim();
  git("update-ref", "refs/remotes/origin/main", base);
  write("feature.ts", "export const ready = true;\n");
  git("add", "feature.ts");
  git("commit", "-qm", "feature");
  const head = git("rev-parse", "HEAD").trim();

  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  try {
    const bundle = core.buildPacket(dir, { kind: "range", base, head });
    const settings = core.packetSettings(dir, bundle);
    expect(settings.stopAfter).toBe(core.DEFAULT_STOP_AFTER);
    // The settings shapes of contract 4.0.0 still type-check (#325).
    const { advisoryCap, stopAfter, sameFamily } = settings;
    const declared: core.ReviewMdSettings = { advisoryCap, stopAfter, sameFamily };
    core.appendPacketEvent(dir, bundle, { advisoryCap: declared.advisoryCap, sameFamily: declared.sameFamily });
    const finding = "bugs:feature-validation";
    // #196 AC1: the core refuses a verdict that contradicts the blocking findings, as agent-hub's path calls it.
    const mismatch = {
      v: 1, packet: { id: bundle.packet.id, subject: { head } },
      reviewer: { id: "fixture-reviewer", modelFamily: "anthropic", started: "self", implementer: "fixture-author", sameFamilyFallback: false },
      coverage: { reviewed: ["feature.ts"], skipped: [] }, findings: [], verdict: "changes_requested", call: { ok: true },
    };
    expect(() => core.recordReview(dir, mismatch, { label: "fixture" })).toThrow("the verdict is changes_requested but no finding is blocking");
    // agent-hub's rejection shape: a blocking compliance:changes-requested finding keeps changes_requested valid.
    expect(() => core.parseReviewRecord({ ...mismatch, findings: [{ id: "compliance:changes-requested", term: "compliance",
      severity: "blocking", disposition: "open", origin: "indeterminate", text: "The reviewer requested changes." }] },
    { packet: bundle.packet })).not.toThrow();
    core.recordReview(dir, {
      v: 1,
      packet: { id: bundle.packet.id, subject: { head } },
      reviewer: { id: "fixture-reviewer", modelFamily: "anthropic", started: "self",
        implementer: "fixture-author", sameFamilyFallback: false },
      coverage: { reviewed: ["feature.ts"], skipped: [] },
      findings: [{ id: finding, term: "bugs", severity: "blocking", disposition: "open", origin: "introduced",
        text: "Verify the feature readiness check." }],
      verdict: "changes_requested",
      call: { ok: true },
    }, { label: "fixture" });

    expect(core.gateReport(dir, { head })).toMatchObject({
      ok: false, open: [`blocking findings are open: ${finding}`],
    });
    // Agent-hub uses its approval verdict as the evidence and passes it in the rationale.
    const rationale = "settled by the approval of fixture-reviewer in hub task 1";
    core.resolveFinding(dir, finding, { as: "fixed", rationale, head, person: false });
    const resolve = core.readLedger(dir).at(-1);
    expect(resolve).toMatchObject({ type: "resolve", by: "agent", as: "fixed", rationale });
    expect(resolve).not.toHaveProperty("evidence");
    expect(core.gateReport(dir, { head })).toMatchObject({ ok: true, open: [] });
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME;
    else process.env.AGENTHUB_HOME = previous;
  }
});
