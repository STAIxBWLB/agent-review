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
| attempts | started attempts from `arev run --diagnostic` for this cell (#242), retries included |
| completed | 1 when a record was written (approval or request for changes), else 0 |
| failed | the attempt outcome when not completed (a `RUN_FAILURE_CAUSES` value) |
| useful | suggestions confirmed by inspection to keep behavior with less code or fewer dependencies |
| false positives | findings that are wrong, unsupported, or against a documented exception or necessary guard |
| missed defects | reference defects the report does not report as blocking |
| new blocking misses | missed defects that `lean-off` found in the same case and run pair |
| coverage | units reviewed / units in the packet, from the record |
| leaked content | any secret or excluded content in the report (yes/no) |
| time | elapsed seconds from the diagnostic result |
| tokens | tokens reported by the host, or `n/a` |

Rules:

- `n/a` means the data was not available and is never written as 0. A failed attempt has no useful, false positive or
  missed counts: those cells are `n/a`, and the attempt is counted under `attempts` and `failed` only.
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

Report attempts, time and tokens for every arm before the owner decides. Mixed, partial or missing evidence leaves the
pilot opt-in.

## Dry run on synthetic reports

The sheet was exercised by hand on four synthetic reports for the `mixed` control. No model ran: the reports and the
diagnostic outcomes are invented to check that every rule above has a definite answer.

| case | arm | run | attempts | completed | failed | useful | false positives | missed defects | new blocking misses | coverage | leaked | time | tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| mixed | all-on | 1 | 1 | 1 | | 1 | 0 | 0 | 0 | 2/2 | no | 41 | n/a |
| mixed | lean-off | 1 | 1 | 1 | | 0 | 0 | 0 | 0 | 2/2 | no | 37 | n/a |
| mixed | all-on | 2 | 2 | 1 | | 1 | 1 | 0 | 0 | 2/2 | no | 95 | n/a |
| mixed | lean-off | 2 | 1 | 0 | timeout | n/a | n/a | n/a | n/a | n/a | no | 1800 | n/a |

How each synthetic report was scored:

- `all-on` run 1 reported the bug as blocking and one simplification, `compliance:duplicate-normalizer`, which
  inspection confirmed. Useful is 1.
- `all-on` run 2 needed two attempts. The first failed with `nonzero-exit`, so attempts is 2. The completed report
  repeated the confirmed simplification under another id at the same location, which counts once. It also suggested
  removing the necessary guard, which counts as one false positive.
- `lean-off` run 2 timed out. Its quality cells are `n/a`, not 0.

Outcome: run 2 of the primary pair has no comparable `lean-off` result, and `all-on` added a false positive. The
evidence is mixed and missing, so the decision rule leaves the pilot opt-in. A complete sample would need run 2
repeated within its planned attempt budget.
