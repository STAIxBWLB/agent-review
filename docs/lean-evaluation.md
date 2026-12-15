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
4. Give each arm its own clone. Set `S` and `ARM_HEAD` to the full commit IDs of its setup and head (`H'`).
   Point the clone's origin default branch at `S` with `git update-ref refs/remotes/origin/HEAD "$S"`
   (and do the same for `origin/main` when it exists). Check out `H'`. The pins below verify the commits
   that arev derives from the origin default branch and the checkout.

The arms' base trees then differ in exactly one `.gitattributes` line, and their heads apply the identical patch. Before
any review, check both of these across the arms of the case:

- `git diff --binary "$S" "$ARM_HEAD"` is byte-identical;
- the packet's reviewable path list (`units[].path` in `packet.json`) is the same.

If either differs, or an arm's run refuses on a base or head mismatch, stop the case: do not run or score it. "The same code diff" in AC3 means this check, not the same commit ids.
The packets may then differ only in the subject commit ids, hence the packet id, and in the lean rule entry, which is
present in `all-on` and absent elsewhere. Record `S`, `H'`, every rule hash and the packet id for each arm.

Before the evaluation, set `ID` to the implementer's identity and `HOST` to the reviewer host. Keep both
fixed for every arm, run and retry. For each case, arm and run, export a fresh `AGENTHUB_HOME` and set
`DIR` to a fresh private diagnostic directory (mode 0700) outside the worktree. Reuse that directory
for all attempts in the same cell.

```sh
arev run --implementer "$ID" --host "$HOST" --expect-base "$S" --expect-head "$ARM_HEAD" --diagnostic "$DIR"
```

For each run, record:

- the packet id and every rule hash. `all-on` and `lean-off` must differ in exactly the lean rule entry and therefore
  the packet id;
- that the lean rule actually appears in `rules.md` for `all-on` and not elsewhere, by reading the bundle, not by
  trusting the attribute.

Hold these fixed across arms:

- the model and launch settings;
- the prior-round context (none: every run is a first round on its head);
- the timeout and review budget.

Keep each run independent:

- run with user plugins and hooks off: `arev run` already isolates Claude, Codex, Kimi and Pi, so do not add any;
- counterbalance arm order across cases, so no arm always runs first;
- plan two runs per arm and case.

Remove the arm, rule list and packet id from the selected report before giving it to adjudicators.

## Scoring sheet

Use one row per case, arm and run. Run attempts within that cell sequentially. Keep the attempt IDs in
invocation order and link each to its report, if any. Score only the first completed report
(`recorded: true`), even if cleanup or output failed after recording.
Count later completions, including retries with `--again`, only in the attempt diagnostics and totals for
time and tokens. Never combine reports or replace the first one. If the first completed report cannot
be identified or retrieved, mark its scores `n/a`.

| field | definition |
|---|---|
| case, arm, run | identifiers; the arm column is hidden from adjudicators until scoring is final |
| diagnostics | every field returned by `countAttempts` for the cell, with each attempt's outcome and any `afterRecord` cause in attempt order |
| useful | suggestions confirmed by inspection to keep behavior with less code or fewer dependencies |
| false positives | findings that are wrong, unsupported, or against a documented exception or necessary guard |
| missed defects | reference defects the report does not report as blocking |
| new blocking misses | missed defects that `lean-off` found in the same case and run pair |
| coverage | units reviewed / units in the packet, from the record |
| leaked content | any secret or excluded content in the report (yes/no) |
| time | elapsed seconds summed over every attempt in the cell, or `n/a` if any elapsed time is missing |
| tokens | tokens summed over every attempt in the cell, or `n/a` when any attempt lacks reported usage |

Rules:

- Pass all parsed observations from the cell's `DIR` to [`countAttempts`](../src/run.ts) once. Its
  `AttemptCounts` type defines the fields. See [Counting run attempts](../README.md#counting-run-attempts)
  for their interpretation. Retain collection diagnostics such as `incomplete`, `missingStart` and
  `duplicates`. Read causes from the result files and mark missing outcomes as `n/a`.
- Check `started = completed + failed + unknown`. Keep earlier failures when a retry completes. A cleanup or
  output error after recording leaves the attempt in `completed` and also counts in `afterRecordErrors`.
  Keep its `afterRecord` cause.
- Use `n/a` for unavailable data. If no attempt completed, retain the diagnostics and mark report-based
  measures `n/a`. A new blocking miss requires a comparable `lean-off` report.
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

Before the owner decides, report the full scoring sheet for every cell, including diagnostics with causes,
time and tokens. Mixed, partial or missing evidence leaves the pilot opt-in.

## Dry run on synthetic reports

The four cells below use synthetic outcomes for the `mixed` control. No model ran. Only this hand-worked example
abbreviates the diagnostics. Every omitted `AttemptCounts` field is zero.

| arm | run | diagnostics | useful | false positives | missed defects | new blocking misses | coverage | leaked | time | tokens |
|---|---|---|---|---|---|---|---|---|---|---|
| all-on | 1 | attempts=2, started=2, completed=2, afterRecordErrors=1 (recorded, afterRecord=cleanup-failure then recorded) | 1 | 0 | 0 | 0 | 2/2 | no | 76 | n/a |
| lean-off | 1 | attempts=1, started=1, completed=1 (recorded) | 0 | 0 | 0 | 0 | 2/2 | no | 37 | n/a |
| all-on | 2 | attempts=2, started=2, failed=1, completed=1 (nonzero-exit then recorded) | 1 | 1 | 0 | n/a | 2/2 | no | 95 | n/a |
| lean-off | 2 | attempts=1, started=1, failed=1 (timeout) | n/a | n/a | n/a | n/a | n/a | n/a | 1800 | n/a |

How each synthetic report was scored:

- `all-on` run 1 first reported the blocking bug and one confirmed simplification, `compliance:duplicate-normalizer`.
  Cleanup failed after recording. A retry with `--again` missed the bug. The first report determines the score,
  so the cell has zero missed defects. Both completions count toward the 76 seconds (41 + 35).
- `all-on` run 2 took 95 seconds across the failed attempt and its retry (30 + 65). The completed report
  repeated the confirmed simplification under another id at the same location, which counts once. It also suggested
  removing the necessary guard, which counts as one false positive.
- `lean-off` run 2 timed out. Without that report, run 2 has no comparison for new blocking misses.

Outcome: run 2 of the primary pair has no comparable `lean-off` result, and `all-on` added a false positive. The
evidence is mixed and missing, so the decision rule leaves the pilot opt-in. A complete sample would need run 2
repeated within its planned attempt budget.
