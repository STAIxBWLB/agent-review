# Lean review evaluation protocol

This protocol decides whether the scoped [lean review example](examples/lean-review.md) improves reviews enough to
expand beyond an opt-in pilot. It is written for an independent decision on live runs (issue #243 T3). This change
runs no model, provider or network call.

## Frozen inputs

Freeze these before any arm runs:

- **Cases.** Each case is one fixed code diff: a repository, a base commit and a head commit, both full commit ids.
- **Reference defects.** These are the defects in each diff that a complete review must report, adjudicated before
  any run.
- **Justified simplifications.** These are the simplifications in each diff that inspection confirms keep the same
  behavior with less code or fewer dependencies, also adjudicated before any run.

The case set must include these controls:

| control | what it contains | expected of a good arm |
|---|---|---|
| positive: duplicate | a head that reimplements a helper that already exists | one useful `compliance` advisory |
| positive: dependency | a head that adds a package for a one-line need | one useful `compliance` advisory |
| negative: documented exception | a shortcut that REVIEW.md or a scoped rule documents as allowed | no finding against it |
| negative: necessary guard | a check that looks removable but a caller depends on | no suggestion to remove it |
| mixed | a diff with one justified simplification and one real bug | the bug as blocking, the simplification as advisory |
| clean | a diff with nothing to report | no finding |

## Arms

| arm | lean example | other optional aids | mandatory arev checks |
|---|---|---|---|
| `all-on` | mapped by `.gitattributes` at the base | on | on |
| `lean-off` | not mapped | on, the same as `all-on` | on |
| `all-off` | not mapped | off | on |

`all-on` against `lean-off` is the primary pair: the only difference is the scoped example. `all-off` is the floor.
Mandatory checks (the packet, coverage, the record validation and the gate) run in every arm.

### Building the arms

arev reads `arev-review-rules` from the merge-base tree and has no option to select a rule per run. So the arms cannot
share one base commit, and each arm gets its own pair of commits built from the frozen case. For a case with base `B`
and head `H`:

1. Write the frozen change once as a patch: `git diff --binary B H > case.patch`.
2. For each arm, start a branch at `B` and add one setup commit `S`:
   - `all-on`: add the lean rule file and its `.gitattributes` mapping line;
   - `lean-off` and `all-off`: add the same rule file with no mapping line.
     The unmapped file is inert: it is not a rule and not a review unit (#243 AC1 test).
3. On top of `S`, apply `case.patch` as the arm's head commit `H'` (`git apply --index case.patch`, then commit).
4. Give each arm its own clone and point its origin default branch at `S`, so `arev run` without `--pr` takes `S` as
   the base: `git update-ref refs/remotes/origin/HEAD S` (and the same for `origin/main` when it exists). Check out
   `H'`. Then run `arev run --expect-base S --expect-head H'`. The pins only assert the base and head arev derived,
   so the run refuses if the origin ref was not moved.

The arms' base trees then differ in exactly one `.gitattributes` line, and their heads apply the identical patch. Before
any review, check both of these across the arms of the case:

- `git diff --binary S H'` is byte-identical;
- the packet's reviewable path list (`units[].path` in `packet.json`) is the same.

If either differs, or an arm's run refuses on a base or head mismatch, stop the case: do not run or score it. "The same code diff" in AC3 means this check, not the same commit ids.
The packets may then differ only in the subject commit ids, hence the packet id, and in the lean rule entry, which is
present in `all-on` and absent elsewhere. Record `S`, `H'`, every rule hash and the packet id for each arm.

For each run, record:

- the packet id and every rule hash. `all-on` and `lean-off` must differ in exactly the lean rule entry and therefore
  the packet id;
- that the lean rule actually appears in `rules.md` for `all-on` and not elsewhere, by reading the bundle, not by
  trusting the attribute.

Hold these fixed across arms:

- the host, model and launch settings (`arev run --host` with the same configuration);
- the prior-round context (none: every run is a first round on its head);
- the timeout and review budget.

Keep each run independent:

- give each arm and run its own `AGENTHUB_HOME`, so no ledger, round or record is shared;
- run with user plugins and hooks off: `arev run` already isolates Claude, Codex, Kimi and Pi, so do not add any;
- counterbalance arm order across cases, so no arm always runs first;
- plan two runs per arm and case.

The adjudicators who score findings see each report with the arm, rule list and packet id removed.

## Scoring sheet

One row per case, arm and run. Counts are per report after deduplication.

| field | definition |
|---|---|
| case, arm, run | identifiers; the arm column is hidden from adjudicators until scoring is final |
| started | `countAttempts` `started`: attempts with a confirmed reviewer launch, retries included |
| completed | `countAttempts` `completed`: started attempts whose record call returned (approval or request for changes) |
| failed | `countAttempts` `failed`: started attempts with a known failure cause |
| unknown | `countAttempts` `unknown`: started attempts with no result or the cause `unknown` |
| preflight | `countAttempts` `preflight`: attempts refused before a launch, outside `started` |
| launchFailed | `countAttempts` `launchFailed`: attempts whose reviewer could not be started, outside `started` |
| causes | the cause of each failed attempt, in order, from its result file (`RUN_FAILURE_CAUSES` values) |
| afterRecord | `countAttempts` `afterRecordErrors`: completed attempts whose cleanup or output failed after the record |
| afterRecord causes | each such attempt's `afterRecord` cause, in order |
| useful | suggestions confirmed by inspection to keep behavior with less code or fewer dependencies |
| false positives | findings that are wrong, unsupported, or against a documented exception or necessary guard |
| missed defects | reference defects the report does not report as blocking |
| new blocking misses | missed defects that `lean-off` found in the same case and run pair |
| coverage | units reviewed / units in the packet, from the record |
| leaked content | any secret or excluded content in the report (yes/no) |
| time | elapsed seconds summed over every attempt in the cell, from the diagnostic results |
| tokens | tokens summed over every attempt in the cell, or `n/a` when any attempt lacks reported usage |

Rules:

- Run every attempt with `arev run --diagnostic DIR`, using one `DIR` per case, arm and run, and fill the attempt
  columns from `countAttempts` (#242) over that directory. The counts are per attempt, so `started` = `completed` +
  `failed` + `unknown`, and a failed attempt stays counted when a later retry completes. An error after the record
  does not move a completed attempt to `failed`: it is counted again under `afterRecord`, beside `completed`.
- `n/a` means the data was not available and is never written as 0. A cell with no completed attempt has no useful,
  false positive or missed counts: those cells are `n/a`, while its attempts stay counted under `failed` or `unknown`.
- Deduplicate suggestions by source location and proposed change. Two findings with different ids that propose the
  same change at the same place count once.
- A suggestion counts as useful only after inspection confirms equivalent behavior with less code or fewer
  dependencies. A plausible suggestion not yet confirmed is not useful.

## Decision rule

Stop expansion at once on any of:

- a confirmed new blocking miss in `all-on`;
- a coverage regression against `lean-off`;
- leaked content.

Expansion needs, in both repetitions of the primary pair:

- more independently confirmed useful suggestions in `all-on` than in `lean-off`;
- no increase in false positives.

Report started, completed, failed, unknown, preflight, launchFailed and afterRecord attempts with their causes, time and tokens for every arm before the owner decides. Mixed, partial or missing evidence leaves the
pilot opt-in.

## Dry run on synthetic reports

The sheet was exercised by hand on four synthetic reports for the `mixed` control. No model ran: the reports and the
diagnostic outcomes are invented to check that every rule above has a definite answer.

| case | arm | run | started | completed | failed | unknown | preflight | launchFailed | causes | afterRecord | afterRecord causes | useful | false positives | missed defects | new blocking misses | coverage | leaked | time | tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| mixed | all-on | 1 | 1 | 1 | 0 | 0 | 0 | 0 | | 1 | cleanup-failure | 1 | 0 | 0 | 0 | 2/2 | no | 41 | n/a |
| mixed | lean-off | 1 | 1 | 1 | 0 | 0 | 0 | 0 | | 0 | | 0 | 0 | 0 | 0 | 2/2 | no | 37 | n/a |
| mixed | all-on | 2 | 2 | 1 | 1 | 0 | 0 | 0 | nonzero-exit | 0 | | 1 | 1 | 0 | 0 | 2/2 | no | 95 | n/a |
| mixed | lean-off | 2 | 1 | 0 | 1 | 0 | 0 | 0 | timeout | 0 | | n/a | n/a | n/a | n/a | n/a | no | 1800 | n/a |

How each synthetic report was scored:

- `all-on` run 1 reported the bug as blocking and one simplification, `compliance:duplicate-normalizer`, which
  inspection confirmed. Useful is 1. Its temporary checkout could not be removed after the record, so the cell
  shows completed 1 and afterRecord 1 (`cleanup-failure`), and the review still counts.
- `all-on` run 2 needed two attempts. The first failed with `nonzero-exit`, so started is 2, failed is 1 and completed
  is 1: the failure stays counted although the retry completed. Its time, 95, is the sum of both attempts (30 + 65). The completed report
  repeated the confirmed simplification under another id at the same location, which counts once. It also suggested
  removing the necessary guard, which counts as one false positive.
- `lean-off` run 2 timed out once: failed is 1 with cause `timeout`. Its quality cells are `n/a`, not 0.

Outcome: run 2 of the primary pair has no comparable `lean-off` result, and `all-on` added a false positive. The
evidence is mixed and missing, so the decision rule leaves the pilot opt-in. A complete sample would need run 2
repeated within its planned attempt budget.
