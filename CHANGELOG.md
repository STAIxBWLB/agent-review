# Changelog

## Unreleased

## 0.39.0

The advice from `arev run` and the state in `arev checkouts list` now match the
checks that `arev checkouts remove` makes on a reviewer checkout left behind. A
removal refused for a missing or redirected `.git` link, or for a registration
Git cannot confirm, says so on the first attempt. `arev attempts` reports
failure causes overall as well as by host.

- `arev run` now suggests inspection only when a retained checkout has moved or its registration cannot be confirmed. `arev checkouts list` reports `changed` for a noncanonical `.git` link or a relative registration that Git cannot confirm, matching the checks used by `arev checkouts remove` (#368).
- `arev run` suggests inspection when the checkout's `.git` link is missing or points elsewhere. If Git cannot confirm a relative registration, `arev checkouts remove` reports the reason on the first attempt, with or without `--changed` (#378).
- `arev attempts` now reports the overall failure causes and post-record errors alongside the per-host counts, prints a completion rate of 100% or 0% only for an exact value, and refuses a directory that does not exist with its own message (#373).
- `arev checkouts remove` now reports a missing or redirected `.git` link or an unconfirmed Git registration on the first attempt, even when runner directories remain beside the checkout. These failures cannot be overridden with `--changed` (#381).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.39.0`.
`CORE_CONTRACT` stays 4.4.0. Ledgers written by 0.38.0 or earlier replay
unchanged.

## 0.38.0

Two new read-only commands report on past reviews: `arev attempts` counts the
attempts and failures in a `--diagnostic` directory, and `arev reviewers` shows
first-review outcomes by recorded model. Reviewers are now asked to check what
could disprove a blocker before they report it. `arev run` no longer takes a
damaged or moved worktree registration for a removed one, and alean hints
survive files that alean or arev cannot read.

- `arev attempts DIR [--json]` reads a `--diagnostic` directory read-only and reports attempt counts and total invocation time (p50 and p95) overall and by host, and breaks failures and post-record errors down by cause for each host. It reuses `countAttempts` as the single source of the counts, never infers a host from anything but a recorded result, and prints partial with a nonzero exit when any observation is malformed or unreadable. It cannot show that every run in the window was instrumented (#366).
- `arev reviewers` reads local ledgers and reports usage and first-review outcomes by recorded model. It also counts shared packets across eligible runs and flags partial results when it skips a project (#364).
- The code brief and `arev run` now ask reviewers to trace a supported failure and check what could disprove it before reporting a new blocker. The prompt shows how a valid zero limit can return every row. Report validation and gate rules are unchanged (#365).
- `arev run` now recognizes its reviewer worktree's Git registration by the directory itself, not by the path it holds. A registration that is damaged, or whose worktree another process moved, no longer counts as removed, so the run's private parent directory and a worktree moved inside it are kept. If the registration's `gitdir` file changed, or another process replaced the registration or the private parent directory, the next step only names the directories to inspect and the reason. Nothing in a replaced parent directory is removed or offered for removal, and a Kimi quota message in it sets no cooldown. When only the registration is left, the next step now warns that the worktree may have been moved (#362).
- `arev checkouts list` no longer shows a checkout as `unchanged` when its registration's `gitdir` or `commondir` path is spelled in a way that `arev checkouts remove` refuses, such as one that ends in `.git/` or reads `checkout//.git`. A locked registration can still show `unchanged`, and removal still refuses it (#362).
- The alean hints in a review packet now accept the optional `skipped.nesting` count that alean 0.10.0 adds for files nested too deeply to read. The hints from the other files are kept and marked as incomplete, instead of the whole answer being refused (#361).
- The alean hints in a review packet now keep the rows for files arev reads when the answer also names a file type arev does not read, such as a shell file. The row for the unread file type is left out and the hints are marked incomplete, instead of the whole answer being refused. A row for a path that is not a packet unit or not a regular file at the head still refuses the whole answer. When a partial answer lists no locations, its status now reads `available (incomplete, no locations listed)` instead of `available (no spans observed)` (#370).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.38.0`.
`CORE_CONTRACT` stays 4.4.0. Ledgers written by 0.37.4 or earlier replay
unchanged.

## 0.37.4

When a cleanup step of `arev run` fails, the reviewer's own outcome is no longer
lost. A timeout or a nonzero exit keeps its failure cause, and a valid report is
recorded when the reviewer worktree is in fact gone. When the worktree is still
there, or Pi's event stream cannot be removed, the run stops without a report.

- When the clean reviewer worktree cannot be removed after the reviewer exits, `arev run` no longer loses the reviewer's own outcome. A timeout, a nonzero exit or withheld output keeps its failure cause, and both refusals are printed, each with its next step. When only the removal fails, the run still stops with `cleanup-failure` and records no report (#355).
- `arev run` now decides by what is left whether the reviewer worktree was removed, not by Git's exit code. When Git reports a failure but the directory and its registration are both gone, a valid report is recorded. When Git reports success but either is still there, the run keeps the parent directory, records no report and, unless the reviewer failed too, stops with `cleanup-failure`. The next step fits what is left (#358).
- When Pi's event stream cannot be removed, `arev run` no longer hides Pi's own failure, such as a timeout or a nonzero exit. Both refusals are printed, each with its next step. When only that removal fails, the run still stops with `cleanup-failure` and records no report (#358).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.37.4`.
`CORE_CONTRACT` stays 4.4.0. Ledgers written by 0.37.3 or earlier replay
unchanged.

## 0.37.3

When `arev run` stops, its messages now name the paths and private directories
involved. An error raised before the cleanup starts is no longer hidden when the
cleanup fails too, and a leftover `launch/` directory no longer loses a valid
report. If the reviewer worktree itself cannot be removed after the reviewer
exits, the run still stops there: it records no report, and it does not show a
reviewer timeout or nonzero exit (#355).

- Clearer `arev run` refusals: a changed path with a space, a comma or a quote is shown in quotes, so one file no longer reads as two. A private directory that cannot be created, for example on a full disk, is named with its purpose and what to check. When several private directories cannot be removed, all of them are named (#350).
- When an error is raised before the `arev run` cleanup starts and the clean reviewer worktree cannot be removed either, the first error is no longer hidden: both refusals are printed, each with its next step, and the first keeps its failure cause. When the reviewer leaves something in `launch/` that cannot be removed, the refusal names the directory to check, a valid report is still recorded, and the cause is `cleanup-failure` instead of `unknown` (#352).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.37.3`.
`CORE_CONTRACT` stays 4.4.0. Ledgers written by 0.37.2 or earlier replay
unchanged.

## 0.37.2

A finished `arev run` review is no longer lost to an open blocker the reviewer
was not told about, to Cargo's target artifacts or to Bun's default automatic
install.

- `arev run` now names the PR's open blocking findings in the reviewer's prompt, on every host. A reviewer that has the arev tools gets the refusal from its own `arev_record` and can correct the report in the same run. Before, a missed finding was refused only at recording and the whole review was lost (#345).
- Cargo's target artifacts and Bun's default automatic install no longer void a review. `arev run` sends the artifacts to a private directory beside the checkout and stops the install. A new or updated `Cargo.lock`, or Bun with `install.auto` set to `fallback` or `force`, still writes in the checkout and voids the review. When something else changes the checkout, the refusal now names up to five changed paths. `arev checkouts remove --changed` also removes the two new directories after an interrupted run (#346).
- A path that contains a literal backslash is now checked against the deny list by its own spelling too, in every command that screens paths (#346).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.37.2`.
`CORE_CONTRACT` stays 4.4.0. Ledgers written by 0.37.1 or earlier replay
unchanged. Inside a review, `bun file.ts` with a missing dependency now fails
instead of installing it.

## 0.37.1

A finding anchored to a reviewed file under `.agenthub/` no longer discards the
whole review report.

- `arev run`, `arev record` and `arev import` no longer refuse a whole report because a finding is anchored to a reviewed file under `.agenthub/`. The finding is recorded with its path and without the anchor, and a note on stderr names it. The MCP `arev_record` tool records it the same way without a note. Every other invalid anchor is still refused (#339).
- `CORE_CONTRACT` moves to 4.4.0 for the optional `onAnchorDropped` option of `parseReviewRecord` and `recordReview`. Return values and ledger events keep their shape (#339).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.37.1`.
`CORE_CONTRACT` is 4.4.0 and adds one optional option only, so a host that
accepts major 4 needs no change. Ledgers written by 0.37.0 or earlier replay
unchanged.

## 0.37.0

`arev gate --inspect` explains missing or outdated review evidence in one JSON
object. A host can record a decision that the conductor reports in the person's
own words, marked as such. `arev run` gives the detached reviewer checkout its
own time limit, which `--checkout-timeout` can raise.

- `arev run` allows 60 seconds for the detached reviewer checkout, reports timeouts separately from other Git failures and cleans up the interrupted checkout when it can verify ownership (#328).
- `arev run --checkout-timeout SEC` sets the limit for the detached reviewer checkout, from 1 to 3600 whole seconds (default 60). A checkout that exceeds the limit is refused even when Git finishes it late and exits 0. The timeout refusal names the limit in effect and the option (#330).
- `ConductorConfirmation` takes an optional `basis`. A host returns `"reported"` when the conductor reports the choice from the person's own words and the host cannot match every operand by itself. `arev show`, `show --json` and the Markdown export mark such actions. Without `basis` nothing changes, the gate treats both the same, and `applyCarriedFinding` still requires `matched` (#332).
- Refusals and the printed gate that send the person to a terminal also say that a host with an authorized conductor can record the person's decision (#332).
- `CORE_CONTRACT` moves to 4.2.0 for the optional `basis` on a confirmation and a stored `delegation`. Upgrade every reader of the shared ledger before a host writes `reported`: an older reader shows it as an ordinary matched action (#332).
- `arev gate --inspect` prints one JSON object that says why review evidence is `absent`, `stale`, `unresolved`, `refused` or `current`, with the repository, PR, head, base, merge base, record and open blocking count. It writes no ledger event, makes no network call and prints no finding text or local path. The default gate is unchanged (#331).
- `CORE_CONTRACT` moves to 4.3.0 for the new export `gateInspection` and its type `GateInspection` (#331).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.37.0`.
`CORE_CONTRACT` is 4.3.0 and adds optional fields and exports only, so a host
that accepts major 4 needs no change. Ledgers written by 0.36.0 or earlier
replay unchanged.

Upgrade every arev and agent-hub core that reads the shared ledger before a
host writes `basis: "reported"`: 0.36.0 and earlier show such an action as an
ordinary matched one.

## 0.36.0

Every code brief now asks the reviewer about operator-tunable values compiled
in as constants, and such findings have their own category. With `ahub` 0.67.0
or later, `arev run` also keeps reviewer hub state out of the checkout in
nested hub projects.

- With `ahub` 0.67.0 or later, `arev run` keeps reviewer audit files outside the checkout even in nested hub projects and Git repositories (#299).
- Findings can use the new category `hardcoded-tunable`: an operator-tunable value compiled in as a constant, with no configuration and no stated reason. `arev recurrence` counts it like the others. It is stored as `addedCategory`, so arev 0.35.0 still reads the ledger: its `recurrence`, `show`, `gate`, `export`, `record` and `resolve` work, and its `recurrence` does not count the new category. arev 0.35.0 refuses a report that names it (#325).
- Every code brief now asks the reviewer to check that new or changed operator-tunable values are configurable, or that the change states why they stay constant. Set `[review] hardcoded_tunable = off` in `REVIEW.md` to turn the line off. The packet event records `on` or `off`. arev 0.35.0 and earlier refuse a `REVIEW.md` with this key, so upgrade every arev and agent-hub core that reads the project first (#325).
- `CORE_CONTRACT` moves to 4.1.0 for the new optional fields: `addedCategory` on a stored finding, `review.hardcoded_tunable` on a packet event, and `hardcodedTunable` in the packet bundle and settings (#325).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.36.0`.
`CORE_CONTRACT` is 4.1.0 and adds optional fields only, so a host that accepts
major 4 needs no change. Ledgers written by 0.35.0 or earlier replay unchanged.

Add `[review] hardcoded_tunable` to a project's `REVIEW.md` only after every
arev and agent-hub core that reads that project is on 0.36.0 or later: older
ones refuse the file. Without the key, the new brief line is on.

## 0.35.0

`CORE_CONTRACT` moves to 4.0.0: an approval is refused while a blocking
finding on its PR is still open. Bun 1.5.0 is now the minimum, GitHub
Releases carry compiled executables, and reviewer checkouts move to an
arev-owned location with safe removal.

- GitHub Releases now include compiled `arev` executables and SHA-256 checksums for macOS arm64 and Linux x64. Use the npm package or asuite to register the console plugin. The compiled executable supports `arev setup console --undo` (#320).
- `arev` now requires Bun 1.5.0 or later. Upgrade Bun before installing this version (#316).
- `arev run` creates reviewer checkouts under `$AGENTHUB_HOME/review/<project-id>/retained/`. `arev checkouts remove --all` removes verified unchanged checkouts there. Discarding changes or unknown checkouts requires `--changed PATH`. Older temporary entries remain read-only. A failed read of the old location keeps the JSON list shape and exits 1. Projects with `retained` or `retention-receipts` in the origin path can use `arev packet` and `arev record` (#300).
- `arev checkouts list` checks a signed receipt before reporting Git state. Older checkouts and unverified markers show `unknown` with no repository, head or age. Inspect the checkout before cleanup, as a whole directory can still be fabricated (#301).
- `arev checkouts remove --changed PATH` can clear an interrupted checkout or an empty unregistered parent. It unlinks matching Kimi configuration links without following them. Session logs and audit records still block removal. Removal requires Git 2.36 or later. Failures give a next step, and storage refusals exit 1 with a diagnostic on stderr and `{"removals":[]}` in JSON mode. Skipped entries no longer fail `--all`. A void review points to the removal command, and lock failures identify the cause (#310).
- When only an unverified marker remains and the checkout has no Git registration, `arev checkouts remove --changed PATH` leaves it in place and names the marker and parent directory to remove by hand (#313).
- Core 3.3.0 adds `applyCarriedFinding` for a host-confirmed fix to an open blocker omitted by a PR approval (#304). The instruction binds both review records. A replacement approval needs fresh consent. Existing delegated resolution still refuses omitted IDs. Upgrade ledger readers and check for the new export before enabling it.
- An approval is refused while a blocking finding the PR it approves still has open, including when the approval's own findings never name the ID. The check runs before the ledger write in `arev record`, `arev_record`, `arev import` and `arev run`, and appends nothing. The report must settle the finding as `fixed` or `false_positive` with evidence, or report it open under the verdict `changes_requested`. It reads the PR's own thread, so a thread-wide `arev resolve` still settles the finding where a resolution recorded against one review does not, and an advisory, `pre_existing` or other-PR finding imposes nothing. The brief's previous rounds say what a delegated resolution answers, so a reviewer is not told it is settled for the approval. Existing ledgers replay unchanged, and an older approval that omitted an ID is still shown and exported as the approval it is. Coverage and the round stop are checked as before. `CORE_CONTRACT` moves to 4.0.0: a core `recordReview` call now refuses an approval the gate would still report open, where before the ledger took it, so a host that records or imports through the core meets a new refusal on a path that used to write. agent-hub is handed the consumer change in the same cycle: accept contract major 4, settle a rejection's dropped blockers before it records, and attach evidence to the `fixed` it maps, tracked at https://github.com/STAIxBWLB/agent-hub/issues/2315, which answers the release order (#303).
- The README states the `CORE_CONTRACT` range the conductor and the carried-fix APIs support: major 3 at the stated minor or later, or major 4 for a host adapted to it. A host following it no longer leaves the feature off at 4.0.0, and the capability tests gate on that same range and refuse a major the README does not name (#311).
- `arev run` keeps the PR, implementer, pins, chosen host, explicit Pi model and `--again` on retry. After an approval refusal it names the command and file for correcting a parsed JSON report or brief. Unparseable answers get a rerun only. Quota and withheld-output advice preserves the PR thread and keeps the original wording for local runs (#311).

### Upgrade

Upgrade in this order:

1. Bun to 1.5.0 or later.
2. If you use agent-hub, agent-hub to 0.67.0 or later. `CORE_CONTRACT` is
   4.0.0, and older agent-hub releases refuse it.
3. arev, with `asuite update arev` or `bun add -g @staix/agent-review@0.35.0`.

Ledgers written by 0.34.0 or earlier replay unchanged. A host that records or
imports approvals through the core `recordReview` directly must, before
recording an approval, settle each blocking finding that still binds it as
`fixed` or `false_positive` with evidence, or report that finding open under
`changes_requested`. The binding findings are the blocking findings still open
after replaying the PR's ledger for the incoming approval; `pre_existing`
findings and resolutions recorded against a single review do not count. An
approval that omits one is refused, and each carried blocker mapped to `fixed`
needs evidence.

The release workflow publishes to npm first and attaches the compiled
executables to the GitHub release afterwards. To install the compiled build,
wait until both the archive and the `.sha256` file for your target are listed
on the release.

## 0.34.0

`arev run` keeps reviewer hub state out of the checkout it reviews when `ahub`
finds the checkout as its project root by itself, and a checkout it keeps after
a void review can be found and inspected with `arev checkouts list`.

- `arev run` isolates `ahub` state when the command resolves the detached checkout as its project root (#295). An explicit `ahub --project` selection or a nested project can still write audit files inside the checkout, so reviewers should run `ahub` without `--project` (#299). Any checkout change, including an ignored file, voids the review.
- When `arev run` keeps a changed checkout, it writes `arev-retained.json` beside it. The refusal now points to `arev checkouts list` for inspection and `git worktree remove` for manual cleanup after saving changes. The list shows the repository, reviewed head, age and state without changing files or registrations. Add `--json` for machine-readable output (#296).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.34.0`.
`CORE_CONTRACT` stays 3.2.0: the core API and ledger events are unchanged, so
agent-hub needs no pin raise. Checkouts kept by 0.33.0 or earlier have no
`arev-retained.json` and are listed as `unknown`.

## 0.33.0

When Kimi's quota runs out, Kimi is kept out of default rotation for a while; Claude
and Codex are kept out only once marked with `arev host cooldown HOST --until DURATION`.
A refusal that only a cooldown caused says to wait or clear it, not to fix PATH.

- `arev run` names a new failure cause, `quota-exhausted`, when Kimi's session log shows its quota ran out, and keeps that host out of default rotation for 5 hours. `arev host cooldown HOST --until TIME|DURATION` and `--clear` set or end a cooldown by hand, `arev host` skips a host under cooldown as `cooldown` and `--json` lists active ones as `cooldowns`. An explicit `--host` still runs it with a warning, and a valid report clears it. `CORE_CONTRACT` stays 3.2.0 (#286).
- When only a quota cooldown leaves `arev host` or `arev run` with no host, the next step says to wait for it or clear it, not to fix PATH. The cooldown file is opened without following a link or waiting on a pipe, and its type and size are checked on the open file (#288).
- While only quota cooldowns block every host and `arev` is not on PATH, `arev host --worktree` and `arev run` ask to put `arev` on PATH first only when the host rotation takes once the earliest cooldown ends reports through MCP. When that host is Kimi, and in the advice to end a Kimi cooldown early, they note that Kimi needs `arev` only if its CLI has an MCP flag (#291).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.33.0`.
`CORE_CONTRACT` stays 3.2.0. Cooldowns live in
`$AGENTHUB_HOME/review/host-cooldown.json`, outside any ledger; a host with none
set behaves as in 0.32.0.

## 0.32.0

A trusted host can record one decision or disposition its conductor was directly
instructed to make, attributed to the agent that ran it.

- Core 3.2.0 adds `conductorSnapshot` and `applyConductorAction` for one host-verified decision or disposition. `arev show` identifies the executing peer and instruction. Identical retries return the existing event (#283).

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.32.0`.
`CORE_CONTRACT` moves from 3.1.0 to 3.2.0: the core adds `conductorSnapshot` and
`applyConductorAction`. Every existing core call returns what 0.31.0 returned, and
existing ledgers replay unchanged. A consumer that uses the new calls checks for
contract minor 2 before importing them. Before a host writes delegated actions to
a shared ledger, update every reader of that ledger, agent-hub's installed core
included, to 0.32.0 or later: an older reader ignores which record a delegated
disposition belongs to and can apply it to a replacement review of the same head.

## 0.31.0

Packets withhold secret-shaped rename and copy sources, a passing gate lists open
advisories, and the all-ledger readers report what they could not read.

- Small fixes left over from earlier reviews (#270): a ledger lock attempt whose errno reads 0 is retried as busy; `arev setup` warns with a next step when `arev` is not on PATH; the core export's anchor types no longer need `@staix/agent-console` installed, which the pack check now proves with a consumer type-check; pack check failures show the spawn error when stderr is empty; `--lean` finds native alean in a data home whose path contains `:`.
- `arev recurrence` names a ledger with a malformed event as unread instead of crashing, withholds a secret-shaped head, disposition or pass from its output, and gives the cause and a next step for every unread ledger. `arev export --all` no longer lists a stray entry inside a read project as unread, and refuses a review root that is not a real directory (#269).
- `arev export --all` remembers nested ledgers across pages and reports the affected projects when a parent directory becomes unreadable. `arev recurrence` orders timestamps with fractional seconds correctly and flags invalid dates, finding IDs and categories (#277).
- A passing `arev gate` now lists open advisories and shows how to resolve one for the selected PR and head. Advisory findings still allow the gate to pass (#267).
- `arev packet` now withholds a rename or copy whose source path matches a secret pattern: the change is listed as excluded with reason `denied`, and the source name no longer reaches `brief.md` or `diff.patch`. A secret-shaped destination is refused before the packet is built, and `--out` screens the packet before writing any file (#266).
- `arev resolve --record` now refuses an older PR review even with an explicit `--head`. Reviews without a PR stay scoped to one head. `arev run` checks repeats within the same thread, `gate` shows how to accept a reviewable skip, and `decide` enforces the 2048-byte rationale limit (#268).
- `arev packet` omits sensitive paths from the list of changes since the last review and replaces whole references to withheld rename and copy sources with `<withheld>` in other patches and displayed rules. Patch hashes cover the delivered text, and rule hashes still identify the original files (#273).
- `arev packet` now hides the leading `./` together with a withheld root filename in patches and displayed rules. References to files in other directories stay intact (#278).

## 0.30.0

A failed reviewer launch now names the executable that ran.

- When `arev run` refuses because the reviewer could not be started, exited nonzero or ended on a signal arev did not send, the refusal names the executable that ran, for example `The reviewer exited unsuccessfully (ran /path/to/codex)` (#263).

## 0.29.0

Reviews can count their attempts and failures, keep user-level Codex
integrations out of the reviewer, and optionally receive changed-line
definition hints from a local alean.

- `arev run --lean` now accepts v1 hints from native alean versions `0.4.0 <= X.Y.Z < 1.0.0`, restoring hints with alean 0.5.0 (#260).
- `arev run --lean` optionally gives reviewers packet unit numbers and head line ranges from local alean 0.4.0. Reviews continue if hints are unavailable (#244).
- The lean review evaluation scores the first completed report per cell and counts every retry in diagnostics and costs. A regression test isolates the effect of rule selection on packet identity (#254).
- A `--diagnostic` result now records whether the reviewer process launched, so a spawn failure whose worktree removal also failed counts as a launch failure, not a started attempt (#249).
- Document an optional, consumer-owned lean review rule (`docs/examples/lean-review.md`) that asks for simplifications as `compliance` advisories, and an offline protocol for evaluating it (`docs/lean-evaluation.md`). Nothing is installed by default (#243).
- `arev run --diagnostic DIR` writes an opt-in, content-free start, launch and result file per attempt, so run attempts and failures can be counted apart from recorded verdicts. A recording failure after a valid JSON report is now named `recording-error` (#242).
- `arev host --worktree` previews selection with the runner's own executable lookup, drops hosts planted in the worktree, shows each host's reporting path and labels what it did not test as unknown. A failed `arev run` now prints one `failure cause` from a closed list (`RUN_FAILURE_CAUSES`) beside the refusal; a cleanup failure after a recorded review keeps that record (#241). For a JSON report whose packet reference is missing, malformed or names another packet, `arev run` now refuses through its own check against the run's packet: a packet id that is missing or not this run's packet gives "the report's packet id is not the packet for head ...", and a packet subject head that is not this run's head gives "the report's packet subject head is not ...". These replace `arev record`'s earlier wording; the exit status and next step are the same (#247).
- Document standalone and Agent Suite installation, verification and updates separately from optional MCP setup (#238).
- `arev run` starts the Codex reviewer with `--ignore-user-config` and the `hooks`, `plugins`, `apps` and `memories` features off, so user-level MCP servers, hooks and plugins (a memory tool among them) no longer start in the temporary launch directory and leave a memory project behind per review. The run passes `approval_policy="never"` and carries the user's top-level `model_reasoning_effort` when it is a known effort word; other user `config.toml` settings such as the model provider no longer apply to the reviewer, while auth and the attested model still do (#240).

## 0.28.0

Findings can name their kind of defect, so recurrence can be counted across PRs,
and a finding keeps its description when a later record only repeats its id.

- Let a finding name its kind of defect in an optional `category`, one of 14
  values listed in the README, the `arev-review` skill and the reviewer prompt.
  `arev recurrence` counts each category over distinct PRs as
  `category:<name>`, because ids differ in every PR and never recurred. A report
  with another value is refused. `CORE_CONTRACT` is 3.1.0: `recordReview` can
  write the new optional field.
  [Issue #232](https://github.com/STAIxBWLB/agent-review/issues/232)
- Keep a finding's text, path and anchor when a later record of the same PR only
  repeats its id, as agent-hub's `hub_review` does for a finding without a
  rationale. `arev show`, the gate details, exports, the console panel, the next
  brief and `arev recurrence` showed `<term> finding <id>` instead.
  [Issue #231](https://github.com/STAIxBWLB/agent-review/issues/231)
- State the total reviewed heads and recorded decisions beside the round number
  once a PR has a decision, because each decision restarts that number. `arev
  decide` now says so when it repeats the PR's last decision and no review was
  recorded in between. The decision is still recorded.
  [Issue #233](https://github.com/STAIxBWLB/agent-review/issues/233)

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.28.0`.
`CORE_CONTRACT` moves from 3.0.0 to 3.1.0: a finding has the new optional field
`category`. Existing ledgers are read as before and no ledger line changes.
Records written before this release have no category, so category counts start
with the reviews made after it.

## 0.27.0

A local review can be pinned to the exact base and head its caller checked.

- Accept `--expect-base` and `--expect-head` on `arev run` without `--pr`. The
  run refuses before it builds a packet when the tip of the origin default
  branch or the checkout's HEAD is not the pinned commit, and it packs the
  commits it checked.
  [Issue #222](https://github.com/STAIxBWLB/agent-review/issues/222)

### Upgrade

Use `asuite update arev` or `bun add -g @staix/agent-review@0.27.0`.
`CORE_CONTRACT` stays 3.0.0. Runs with `--pr`, and runs without pins, behave as
in 0.26.0.

## 0.26.0

A `#N` in the PR text that is not an issue no longer stops a PR review, and a
failed `gh` read names its cause.

- Build a PR packet when its title or body holds a `#N` that is not an issue.
  A `#N` inside Markdown code is no longer read as a reference, and a reference
  GitHub cannot find is listed in the contract as unresolved. A failed `gh`
  read still stops the packet, and the message now says whether it was
  authentication, the network, a timeout or something else.
  [Issue #226](https://github.com/STAIxBWLB/agent-review/issues/226)

### Upgrade

Update agent-hub first. agent-hub 0.60.0 to 0.60.2 allow this version in their
dependency range but accept contract major 2 only, so they refuse this core.
Use a later agent-hub release that accepts major 3, then update with
`asuite update ahub arev`. Without agent-hub, use `asuite update arev` or
`bun add -g @staix/agent-review@0.26.0`.

`CORE_CONTRACT` is now 3.0.0: for a `pr` request, `buildPacket` returns a
contract without the issues named only inside Markdown code, and with an
`Issue #N (unresolved)` section where a missing issue used to throw. The
contract `kind` is `brief` when no referenced issue was read. `range` and file
requests, and the other core calls, return what 0.25.0 returned. A range
consumer that checks the contract major adds 3 to the majors it supports.

## 0.25.0

A range consumer can read the core contract from the package manifest before
it imports the core.

- Publish `coreContract` in `@staix/agent-review/package.json` so consumers can
  check compatibility before importing `@staix/agent-review/core`. The field
  matches the runtime `CORE_CONTRACT` export.
  [Issue #223](https://github.com/STAIxBWLB/agent-review/issues/223)

### Upgrade

Update with `asuite update arev`, or `bun add -g @staix/agent-review@0.25.0`.

`CORE_CONTRACT` stays 2.0.0: every core call returns what 0.24.0 returned.

0.25.0 is the first release with the `coreContract` field and the
`./package.json` export. A consumer that reads the field before importing the
core declares `>=0.25.0 <1.0.0` or a later floor.

## 0.24.0

`arev run` can pin the PR range its caller already checked, and the Claude
reviewer stages its report over MCP again.

- Add `arev run --expect-base` and `--expect-head` for PR reviews. A mismatch
  refuses the run before packet creation, ledger writes or reviewer startup.
  [Issue #217](https://github.com/STAIxBWLB/agent-review/issues/217)
- `arev run --host claude` stages its report over the run-scoped MCP server
  again. Claude Code's plan mode refused the run tools, so the report came
  through the answer fallback. The run tools now declare `readOnlyHint`, and
  the Claude prompt says why `arev_record` is allowed in plan mode.
  [Issue #219](https://github.com/STAIxBWLB/agent-review/issues/219)

### Upgrade

Update with `asuite update arev`, or `bun add -g @staix/agent-review@0.24.0`.

`CORE_CONTRACT` stays 2.0.0: every core call returns what 0.23.0 returned. The
core `PacketRequest` for a PR accepts optional `expectBase` and `expectHead`.

agent-hub pins 0.23.0, whose `arev run` rejects the two flags as a usage
error. Raise the pin to 0.24.0 in the change that passes them.

## 0.23.0

Pi can review as an opt-in host and its record names the model it used, the
gate refuses a reviewer whose model family arev cannot name, and the review
stop no longer counts heads whose blockers a person already settled.

- The review stop no longer counts a head whose open blocking findings were
  each resolved `accepted` or `false_positive` before the next record for the
  PR. A host that records a person's approval of a new blocker writes it open
  and then accepts it; that head no longer brings the PR closer to a stop.
  A resolve after the next record changes nothing, and a fired stop stays.
  [Issue #205](https://github.com/STAIxBWLB/agent-review/issues/205)
- Add Pi as an opt-in reviewer host: `arev run --host pi` starts Pi read-only
  without MCP and records the report it prints, and `arev host --hosts pi`
  accepts it. arev reads no Pi config; `--model ID` picks Pi's model, and
  `PI_CODING_AGENT_DIR` may start with `~`. Pi starts with `--offline`, so
  its grep and find need `rg` and `fd` installed. The default rotation stays
  `claude, codex, kimi`. The record's model and family come from Pi's
  answers (#210 below) (#207).
- `arev run --host pi` reads Pi's `--mode json` stream: the record attests the
  `provider/model` Pi's answers name and its family, or `unknown` when they
  name none or several, and a stream with no final answer fails the run. The
  stream is filtered to Pi's answers as it arrives and removed after the run
  unless `--keep-session` keeps it; a final answer that stopped on an error
  fails the run. A run attestation
  gains an optional `observedFamily`; existing attestations record as before
  (#210).
- `arev gate` fails a record whose reviewer model family arev cannot name,
  since it cannot show the review is independent, unless `REVIEW.md` sets
  `[gate] same_family = "allow"`. Old records are judged by the same rule on
  replay. A known reviewer family against an unknown implementer family still
  passes. Model family names now ignore a version number, so `qwen3-coder` maps
  to `alibaba` and `gpt5` to `openai` (#209).
- `arev run --host pi` decodes only a literal `file://` `PI_CODING_AGENT_DIR`,
  as Pi does; `file:/path` is a relative path. The secret screen and a kept
  copy cover only Pi's answer text, without thinking blocks or tool-call
  arguments, which no longer count toward the 4 MiB output cap; Pi's error text is
  screened whole and withheld when secret-shaped. A Pi refusal names its
  actual screening cause, and with
  `--keep-session` a failure points at `reviewer-response.md`, never the
  event stream. The README notes that Pi may migrate its own profile at
  startup (#211).

### Upgrade

Update with `asuite update arev`, or `bun add -g @staix/agent-review@0.23.0`.
Bun 1.4.4 or newer is required.

`CORE_CONTRACT` is now 2.0.0: `roundSignal` returns a lower
`changesRequested`, and can return `stop: false`, for a ledger in which a
head's blockers were all accepted or false_positive before the next record,
and `gateReport` then leaves out the review-stop item it built from that
count. `gateReport` also returns `ok: false` with an unknown-family item for a
record whose reviewer family arev cannot name, unless `REVIEW.md` sets
`[gate] same_family = "allow"` (#209), and `recordReview` stores the
canonical family for a versioned name such as `qwen3-coder` or `gpt5` (#209).
The other core calls return what 1.3.0 returned. A range consumer that checks
the contract major adds 2 to the majors it supports once it reads the round
signal this way.

agent-hub pins 0.22.0, which reads contract 1.3.0. Raise the pin to 0.23.0 and
update its contract check to accept major 2 in the same change, so the hub's
gate and `arev gate` apply the same rules.

## 0.22.0

A finding can be deferred to an issue, a record's verdict must match its
blocking findings, a record that reviewed nothing never passes the gate, and
core consumers can depend on a version range.

- Add `arev resolve <id> --as deferred --issue <#N, owner/repo#N or issue URL>`
  for a finding that is real but out of scope, from the CLI and from
  `arev_resolve`. An agent defers a blocking finding only after the person
  records `arev decide --as narrow` or `--as split` for the PR. The gate does
  not hold a head on a deferred finding, and `arev show` and `arev gate` list
  each one with its issue.
  [Issue #195](https://github.com/STAIxBWLB/agent-review/issues/195)
- Refuse a record whose verdict contradicts its blocking findings: `approved`
  with an open blocking finding, or `changes_requested` with no blocking
  finding. The refusal applies to `arev record`, `arev_record`, `arev run`,
  `arev import` and the core `recordReview`, and a verdict `arev import`
  derives now follows the findings alone. The review stop counts a head as a
  round when its record has an open blocking finding, not by its verdict, so an
  older `changes_requested` record without one no longer counts, and its
  message names heads with open blocking findings.
  [Issue #196](https://github.com/STAIxBWLB/agent-review/issues/196)
- Store a record that reviewed no path on a packet with units as
  `incomplete: "no coverage"`, from every write path, instead of refusing it.
  An incomplete record never counts toward the review stop and never passes the
  gate, which names it ("the record reviewed no path; review the head again"),
  even when a person accepted every skipped path. `arev show` marks it.
  Existing zero-coverage records are judged the same way.
  [Issue #197](https://github.com/STAIxBWLB/agent-review/issues/197)

### Upgrade

Update with `asuite update arev`, or `bun add -g @staix/agent-review@0.22.0`.
Bun 1.4.4 or newer is required.

Core consumers can depend on a range: declare `>=<first release with the
contract you need> <1.0.0` and check at load that the `CORE_CONTRACT` major is
supported and its minor is at least your floor. From this release,
`test/core-contract.test.ts` fails when the output of `recordReview`,
`resolveFinding`, `gateReport` or `roundSignal` changes without a contract major
bump. 0.21.0 broke that rule under a minor bump (contract 1.2.0): a record's
`reviewer.modelFamily` became the canonical family (`claude` is stored as
`anthropic`), and resolve events gained `by`. A consumer that compared those
values against 0.20.x output must update.

`CORE_CONTRACT` is now 1.3.0: the core `resolveFinding` accepts `as: "deferred"`
with an `issue`, and ledger readers meet resolve events that carry them. The
existing dispositions keep their contract. Upgrade agent-hub, or any other core
consumer, to a version that reads contract 1.3.0 before an agent writes a
deferred resolve.

A reader from 0.21.0 or earlier, including agent-hub's pinned core, cannot
refuse a `deferred` resolve: it replays it as a settled disposition, so its gate
does not hold the head and its show prints `deferred` without the issue. From
this release on, a reader that meets a resolve disposition it does not know
refuses the ledger and names the upgrade.

## 0.21.0

Review rounds that stop converging stay stopped until a person decides,
settling a finding as `fixed` needs evidence, and the gate judges reviewer
independence by model family.

- Keep a PR's review stop in effect across later reviews. `arev run` and
  `arev gate` refuse it until the person records a decision with `arev decide`.
  [Issue #188](https://github.com/STAIxBWLB/agent-review/issues/188)
- Map reviewer families to one canonical name (`gpt` and `codex` record as
  `openai`, `claude` as `anthropic`) on record, run and export, and treat a
  reviewer whose id or family matches the implementer's known family, such as
  `claude-arev-runner` for `claude`, as a same-family review in `arev gate`.
  [Issue #190](https://github.com/STAIxBWLB/agent-review/issues/190)
- Record whether a person or agent wrote a resolve and show that attribution in
  `arev show`.
  [Issue #189](https://github.com/STAIxBWLB/agent-review/issues/189)

### Upgrade

Update with `asuite update arev`, or `bun add -g @staix/agent-review@0.21.0`.
Bun 1.4.4 or newer is required. `CORE_CONTRACT` is `"1.2.0"` (a new `decision`
ledger event); existing ledger entries remain readable.

An open PR whose review rounds already fired the stop is now refused by
`arev run` and `arev gate` until the person runs
`arev decide --pr N --as redesign|narrow|split|continue --rationale TEXT`.

CLI and MCP callers settling a finding as `fixed` now need an evidence reference,
such as a commit SHA, a `path:line`, or command output. Pass `--evidence REF` in
the CLI or `evidence: ["REF"]` over MCP. Existing ledger entries remain readable.

0.16.0 and 0.18.0 changed the console plugin file without saying so in their
upgrade notes. If you registered the console plugin with a version before
0.18.0 and have not registered it since, run `arev setup console --undo` and
then `arev setup console --apply`.

## 0.20.1

`arev recurrence --propose` keeps its amem note within amem's text limit, and
the reviewer prompt says where blocked checks go.

- Keep each `arev recurrence --propose` note body within 3,000 characters: list
  pull requests up to that budget, end the list with `and N more`, and still
  state the total count.
  [Issue #183](https://github.com/STAIxBWLB/agent-review/issues/183)
- Tell the reviewer to name checks the read-only sandbox blocked as prose
  before the json block, never as a report field, and to leave `reviewer` as
  in the example. A report with a field added to `reviewer` is still refused.
  [Issue #184](https://github.com/STAIxBWLB/agent-review/issues/184)

### Upgrade

Update with `bun add -g @staix/agent-review@0.20.1`. Bun 1.4.4 or newer is required.

Only `--propose` output for long PR lists and reviewer prompt wording change.
Packet ids, the record schema and `CORE_CONTRACT` (`"1.1.0"`) are unchanged.

## 0.20.0

`arev recurrence` lists finding ids that recur across pull requests, and the
round signal's stop is configurable and waits for rounds that keep adding new
blocking ids.

- Added `arev recurrence [--since DATE] [--min N] [--json | --propose]`: lists semantic finding ids that recur in at least N pull requests (default 3) across the local project ledgers, and prints one `amem note add` command per id with `--propose`. It reads the ledgers only and writes nothing.
- Make the round signal's stop configurable with `[review] stop_after` in
  `REVIEW.md` (default 5 changes_requested heads), and stop only while the last
  two heads each add new blocking ids. Core contract 1.1.0 adds `roundSignal`
  and `DEFAULT_STOP_AFTER`; `packetSettings` returns `stopAfter`.
  [Issue #180](https://github.com/STAIxBWLB/agent-review/issues/180)

### Upgrade

Update with `bun add -g @staix/agent-review@0.20.0`. Bun 1.4.4 or newer is required.

`arev run` no longer prints the stop-patching sentence at round four. It prints
it once `[review] stop_after` heads were changes_requested (default 5, set in
`REVIEW.md`, 1 to 99) and the last two heads each named a blocking id no earlier
head named. The sentence is advice to the implementer: the run still records
the review and exits 0, and the gate is unchanged.
`CORE_CONTRACT` is now `"1.1.0"`: it adds `roundSignal` and
`DEFAULT_STOP_AFTER`, and `packetSettings` returns `stopAfter`. Packet ids and
the record schema are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.19.1...v0.20.0)

## 0.19.1

Races, timing windows and corrupt local input are now advisory unless the spec
or PR puts them in scope, and round four tells the implementer to stop patching.

- Require explicit review scope for races and corrupt local input, and tell
  implementers to stop patching at round four and ask for a design decision.
  [Issue #175](https://github.com/STAIxBWLB/agent-review/issues/175)

### Upgrade

Update with `bun add -g @staix/agent-review@0.19.1`. Bun 1.4.4 or newer is required.

Only reviewer brief and `arev run` output wording change. Packet ids, the
record schema and `CORE_CONTRACT` (`"1.0.0"`) are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.19.0...v0.19.1)

## 0.19.0

Review rounds on one PR now converge. The brief carries the earlier rounds, a
blocking finding needs realistic user impact, and `arev run` reports the round.

- Include previous PR rounds in review briefs, require realistic user impact
  for blocking findings, and report round counts. Rerunning the same reviewer
  on an already reviewed head requires `--again`.
  [Issue #172](https://github.com/STAIxBWLB/agent-review/issues/172)

### Upgrade

Update with `bun add -g @staix/agent-review@0.19.0`. Bun 1.4.4 or newer is required.

`arev run` now refuses to review a head again with a host that already
recorded a review for it; pass `--again` to rerun. Reviewer briefs change
wording, but packet ids, the record schema and `CORE_CONTRACT` (`"1.0.0"`) do not.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.18.1...v0.19.0)

## 0.18.1

An `--all` JSONL export now names the project ledgers it could not read,
instead of leaving them out without saying so.

- Report unread project ledgers in the JSONL export trailer so an all-project
  export can signal incomplete coverage.
  [Issue #169](https://github.com/STAIxBWLB/agent-review/issues/169)

### Upgrade

Update with `bun add -g @staix/agent-review@0.18.1`. Bun 1.4.4 or newer is required.

The export schema stays `agent-review.ledger-export/v1`. The trailer gains
`unread`, and `incomplete` is also true when a project went unread. A consumer
that ignores unknown fields needs no change. `CORE_CONTRACT` stays `"1.0.0"`.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.18.0...v0.18.1)

## 0.18.0

`arev export --to jsonl` streams every project's review records and
dispositions as read-only JSONL, so a collector can read the ledgers
incrementally.

- Export review records and dispositions as read-only JSONL across project
  ledgers, with a resumable cursor and opt-in screened finding text.
  [Issue #166](https://github.com/STAIxBWLB/agent-review/issues/166)

### Upgrade

Update with `bun add -g @staix/agent-review@0.18.0`. Bun 1.4.4 or newer is required.

`CORE_CONTRACT` stays `"1.0.0"`. The export schema is versioned on its own as
`agent-review.ledger-export/v1`. Existing commands, MCP tools and the ledger
format are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.17.3...v0.18.0)

## 0.17.3

agent-review now uses the same `@staix/cli-output` version as agent-hub and
agent-mem 0.50.0.

- Pin `@staix/cli-output` to 0.1.6 so agent-hub can resolve the same direct
  version as agent-mem.

### Upgrade

Update with `bun add -g @staix/agent-review@0.17.3`. Bun 1.4.4 or newer is required.

`CORE_CONTRACT` stays `"1.0.0"`. The CLI, MCP tools and ledger format are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.17.2...v0.17.3)

## 0.17.2

A `--pr` refusal at a checkout outside the PR now points to the head that was
reviewed.

- When a PR review is recorded at a different head, point to that head in the
  refusal instead of suggesting a new review at the current checkout.
  [Issue #154](https://github.com/STAIxBWLB/agent-review/issues/154)

### Upgrade

Update with `bun add -g @staix/agent-review@0.17.2`. Bun 1.4.4 or newer is required.

`CORE_CONTRACT` stays `"1.0.0"`. The CLI, MCP tools and ledger format are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.17.1...v0.17.2)

## 0.17.1

The library core answers `findingsForHead` exactly as agent-hub does, so the
hub can replace its own copy with the core.

- Preserve the disposition of a settled finding on its original head when a
  later head reports the same finding with a different disposition.
  [Issue #150](https://github.com/STAIxBWLB/agent-review/issues/150)

### Upgrade

Update with `bun add -g @staix/agent-review@0.17.1`. Bun 1.4.4 or newer is required.

`CORE_CONTRACT` stays `"1.0.0"`: this restores the behaviour that number
already claims. The CLI, MCP tools and ledger format are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.17.0...v0.17.1)

## 0.17.0

Other tools can import arev's review core as a versioned library, starting
with agent-hub's adoption of the review ledger.

- Export the library API at `@staix/agent-review/core` with `CORE_CONTRACT = "1.0.0"`.
  Ship the shared anchor fixture at `@staix/agent-review/fixtures/review-cases.json`.
  [Issue #147](https://github.com/STAIxBWLB/agent-review/issues/147)

### Upgrade

Update with `bun add -g @staix/agent-review@0.17.0`. Bun 1.4.4 or newer is required.

The CLI, MCP tools and ledger format are unchanged. Library callers import
`@staix/agent-review/core` and check `CORE_CONTRACT`: the core contract is
versioned apart from the package, and a major bump of it removes or changes a
listed export. Pin the exact package version.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.16.0...v0.17.0)

## 0.16.0

The gate blocks skipped review units until a person accepts them, and resolve
and export can name the exact record they act on.

- Block the gate on skipped review units until a new review covers them or a
  person accepts the skip. Show coverage IDs and report counts in gate JSON.
  [Issue #141](https://github.com/STAIxBWLB/agent-review/issues/141)
- Pin finding resolutions to the latest record with `arev resolve --record`
  or the equivalent MCP argument. Stale record selectors leave the ledger unchanged.
  [Issue #142](https://github.com/STAIxBWLB/agent-review/issues/142)
- Use `arev export --record` with Markdown and hub exports to select an exact
  review record.
  [Issue #143](https://github.com/STAIxBWLB/agent-review/issues/143)

### Upgrade

Update with `bun add -g @staix/agent-review@0.16.0`. Bun 1.4.4 or newer is required.

A record that lists packet units under `coverage.skipped` now fails `arev gate`
until a later record for the same PR and head reviews them or a person runs
`arev resolve 'coverage:<path>' --pr N --head SHA --as accepted --rationale '<reason>'`
from a terminal, naming the gated PR and head. Records with full coverage gate
as before. `arev record` refuses reports whose finding ids start with `coverage:`.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.15.0...v0.16.0)

## 0.15.0

Reviewers started by `arev run` look past the claimed acceptance criteria,
and a run record's call states what arev observed.

- Pin `@staix/mcp-stdio` to 1.3.0 and replay the published arev transcript pair
  over stdio and Unix sockets.
  [Issue #139](https://github.com/STAIxBWLB/agent-review/issues/139)
- The reviewer prompt asks for defects beyond the claimed acceptance criteria:
  option combinations, out-of-range values, all-filtered results, and output
  shape and exit status across early returns.
  [Issue #135](https://github.com/STAIxBWLB/agent-review/issues/135)
- An `arev run` record stores the call outcome arev observed instead of the
  reviewer's own `call` field, so a blocked local check no longer shows as a
  failed reviewer call in `arev gate`.
  [Issue #136](https://github.com/STAIxBWLB/agent-review/issues/136)

### Upgrade

Update with `bun add -g @staix/agent-review@0.15.0`. Bun 1.4.4 or newer is required.

Records made by `arev run` from this version store `call: { ok: true }`
whatever the reviewer wrote in its own `call` field: arev records only after
the reviewer exits 0 within the timeout with a report it can read. Records
from `arev record` and `arev import` keep the reported call.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.14.0...v0.15.0)

## 0.14.0

Host setup survives arev upgrades, and installers can read the MCP tool
manifest.

- Host setup registers `arev mcp` through PATH, targets the personal MCP config
  and skill directory for managed Orca profiles, and directs suite-owned entries to `asuite sync`.
  [Issue #131](https://github.com/STAIxBWLB/agent-review/issues/131)
- `arev manifest --json` advertises shared MCP sessions, their environment keys,
  and the MCP tool list to installers.
  [Issue #114](https://github.com/STAIxBWLB/agent-review/issues/114)

### Upgrade

Update with `bun add -g @staix/agent-review@0.14.0`. Bun 1.4.4 or newer is required.

An entry written by an earlier `arev setup` launches arev through the Bun
binary and install path of that version. Run `arev setup <host> --undo` and
then `arev setup <host> --apply` to switch it to the PATH launch. Entries owned
by agent-suite are updated with `asuite sync --apply`.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.13.0...v0.14.0)

## 0.13.0

The gate checks a PR against the branch it targets, and concurrent arev
processes no longer interleave ledger writes.

- PR packets record the target branch so the offline gate checks the
  correct local merge base for PRs into release or integration branches.
  [Issue #126](https://github.com/STAIxBWLB/agent-review/issues/126)
- Serialize ledger writes across processes, including review records, finding
  resolutions, imported reviews, and evidence attachments.
  [Issue #127](https://github.com/STAIxBWLB/agent-review/issues/127)

### Upgrade

Update with `bun add -g @staix/agent-review@0.13.0`. Bun 1.4.4 or newer is required.

PR packets built by 0.13.0 record the PR's target branch, and `arev gate`
measures the merge base against `origin/<target>`. Fetch that branch before
gating. Records built by earlier versions keep the previous `origin/HEAD`
check; review the PR again (`arev run --pr`, or `arev packet --pr` followed by
`arev record`) to switch it to its target branch.

Ledger writes take a lock file next to the ledger and wait up to one second
for another writer. Locking uses the platform C library through Bun FFI on
macOS and glibc Linux; other platforms refuse ledger writes.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.12.0...v0.13.0)

## 0.12.0

PR reviewers see CI results for the commit they are reviewing. Code briefs
direct reviewers to the smallest check that can verify a finding.

- PR reviews include CI results for the reviewed head. Code briefs ask
  reviewers to verify findings with focused checks and leave full suites
  and builds to CI.
  [Issue #120](https://github.com/STAIxBWLB/agent-review/issues/120)

### Upgrade

Update with `bun add -g @staix/agent-review@0.12.0`. Bun 1.4.4 or newer is required.

When `gh` reports checks for the reviewed PR head, the prompt lists their
results. The code brief directs reviewers to rely on CI for full test suites
and builds and to run focused checks when needed.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.11.0...v0.12.0)

## 0.11.0

arev can serve multiple MCP sessions over a Unix socket. Reviews started in
linked worktrees now point reviewers to the main checkout to find sibling
dependencies, and Kimi cleanup failures are reported alongside review errors.

- Serve independent MCP sessions over a Unix socket with `arev mcp --listen`.
  Both stdio and socket sessions use the caller's working directory and the
  environment keys listed in `MCP_ENV_KEYS`.
  [Issue #114](https://github.com/STAIxBWLB/agent-review/issues/114)
- Update `@staix/mcp-stdio` to 1.2.1 to prevent intermittent socket startup
  failures caused by case-insensitive filename collisions.
  [Issue #32](https://github.com/STAIxBWLB/mcp-stdio/issues/32)
- The reviewer prompt points to the main checkout for sibling dependencies.
  When another review error occurs, arev also reports a Kimi home it could
  not remove and tells you how to clean it up.
  [Issue #112](https://github.com/STAIxBWLB/agent-review/issues/112)

### Upgrade

Update with `bun add -g @staix/agent-review@0.11.0`. Bun 1.4.4 or newer is required.

Existing stdio clients can keep using `arev mcp`. On macOS and Linux,
use `arev mcp --listen SOCKET [--idle-exit-ms N]` for a shared backend.
Both transports use the caller's working directory and the environment keys
listed in `MCP_ENV_KEYS`. The 1.2.1 dependency pin fixes intermittent socket
startup failures on case-insensitive filesystems.

From a linked worktree, the review prompt points to the main checkout when
Git can identify it. If a Kimi home cannot be removed, the run names the
directory and cleanup step alongside any other error.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.10.0...v0.11.0)

## 0.10.0

`arev run` can keep screened Kimi session files, still records a finished
review when the temporary Kimi home cannot be removed, and asks reviewers
not to quote secret-shaped values. The terminal output dependency is updated.

- Update `@staix/cli-output` to 0.1.5, which removes a stray escape and the
  entire following character, preventing lone surrogates in terminal text.
  [Issue #44](https://github.com/STAIxBWLB/cli-output/issues/44)
- Keep screened Kimi sessions with `arev run --host kimi --keep-session`.
  Finished reviews still record if temporary home removal fails, and the
  reviewer prompt asks for secret-shaped values to be described without quoting.
  [Issue #112](https://github.com/STAIxBWLB/agent-review/issues/112)

### Upgrade

Update with `bun add -g @staix/agent-review@0.10.0`. Bun 1.4.4 or newer is required.

The new opt-in flag `arev run --host kimi --keep-session` keeps screened Kimi
session files in `<out>/kimi-sessions`. Passing `--keep-session` without an
explicit `--host kimi` is a usage error.

When the temporary Kimi home cannot be removed after a review records,
`arev run` now exits non-zero and names the directory to remove. The review
is still recorded.

The reviewer prompt gained one line asking reviewers to describe
secret-shaped values instead of quoting them. Packet IDs remain the same
because packet construction is unchanged. The installed skill and the
console plugin file are unchanged.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.9.0...v0.10.0)

## 0.9.0

`arev run` gives reviewers clearer guidance on advisory and blocking
findings, points them to local dependencies, and starts Kimi with a temporary
configuration home.

- Code review briefs ask reviewers to compare ported behavior with its
  reference, report unresolved concerns as advisories, and verify blocking
  findings. The runner states the advisory cap and points to local sibling
  repositories.
- Kimi reviewers start with only the existing configuration and login
  entries linked from their Kimi home. The runner passes known models
  explicitly to Claude and Kimi.
  [Issue #110](https://github.com/STAIxBWLB/agent-review/issues/110)

### Upgrade

Update with `bun add -g @staix/agent-review@0.9.0`. Bun 1.4.4 or newer is required.

Kimi reviewers no longer see the MCP servers, plugins or global `AGENTS.md`
from your Kimi home. Skills named by `extra_skill_dirs` in `config.toml`
still load. When the model is known, Claude and Kimi receive the same model
that arev records.

Code packet briefs gained three review guidelines. Packet IDs remain the
same because the brief is outside the hashed packet metadata.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.8.0...v0.9.0)

## 0.8.0

`arev run` reviewers now read the repository's root `AGENTS.md` instructions
before the review bundle.

- `arev run` puts the merge-base root `AGENTS.md` instructions at the start of
  the reviewer prompt, before the bundle and the report format, instead of at
  the end. The prompt's own rules still take precedence. Prompts without
  instructions and packet IDs do not change.
  [Issue #106](https://github.com/STAIxBWLB/agent-review/issues/106)

### Upgrade

Update with `bun add -g @staix/agent-review@0.8.0`. Bun 1.4.4 or newer is required.

`arev run` uses the new prompt right away. The installed skill and the console
plugin file have not changed since 0.7.0. If the package is now installed at a
different path, as with a per-version install prefix, run
`arev setup console --undo` and then `arev setup console --apply`.

Packet IDs are unchanged, so reviews recorded with 0.7.0 still match their
packets. Those reviews had the instructions at the end of the prompt.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.7.0...v0.8.0)

## 0.7.0

`arev run` reviewers now follow the repository's root `AGENTS.md` as
instructions, not only as quoted rule data.

- `arev run` gives the reviewer the merge-base root `AGENTS.md` as
  instructions in its prompt, after the prompt's own read-only, exact-head and
  report-format rules. Packet IDs do not change.
  [Issue #103](https://github.com/STAIxBWLB/agent-review/issues/103)

### Upgrade

Update with `bun add -g @staix/agent-review@0.7.0`. Bun 1.4.4 or newer is required.

`arev run` uses the new prompt right away. The installed skill and the console
plugin file have not changed since 0.6.0. If the package is now installed at a
different path, as with a per-version install prefix, run
`arev setup console --undo` and then `arev setup console --apply`.

Packet IDs are unchanged, so reviews recorded with 0.6.0 still match their
packets. Those reviews were run without the instructions in the prompt.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.6.0...v0.7.0)

## 0.6.0

Code reviews now read the repository's root `AGENTS.md` as a rule, and
reviewers are asked to check failure paths and the code around the change.

- Code review packets include the root `AGENTS.md` from the merge base. This
  changes packet IDs for repositories with an eligible `AGENTS.md`. Rerun
  reviews recorded with 0.5.1 for still-open heads in those repositories.
- Reviewers are prompted to read related code and the contracts of called
  tools. Code review briefs call out failure paths and cleanup that commits state,
  and ask reviewers to check those paths against mandatory rules and cite any violated rule.
  [Issue #99](https://github.com/STAIxBWLB/agent-review/issues/99)

### Upgrade

Update with `bun add -g @staix/agent-review@0.6.0`. Bun 1.4.4 or newer is required.

`arev run` uses the new prompt and brief right away. The installed skill and
the console plugin file have not changed since 0.5.1. If the package is now
installed at a different path, as with a per-version install prefix, run
`arev setup console --undo` and then `arev setup console --apply`.

Packet IDs change for repositories with an eligible root `AGENTS.md`.
`arev gate` checks a record against the packet stored in that record and does
not rebuild it, so a passing review recorded with 0.5.1 still passes the gate.
Unless a review-rules attribute in `.gitattributes` already named `AGENTS.md`
for the reviewed paths, that review did not include it. For each open head in those
repositories, rerun the review by hand; a passing gate does not show that the
rerun happened.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.5.1...v0.6.0)

## 0.5.1

Reviewers now learn how to give a finding's location. Before, a report could
be refused because the reviewer put the line number in an unknown field.

- The `arev run` prompt and review skill show how to give a finding's location
  with an optional path and line-range anchor.
  [Issue #96](https://github.com/STAIxBWLB/agent-review/issues/96)

### Upgrade

Update with `bun add -g @staix/agent-review@0.5.1`. Bun 1.4.4 or newer is required.

`arev run` uses the new prompt right away. The installed skill is a copy, so
updating the package does not change it. If you installed it with
`arev setup <host> --apply`, run `arev setup <host> --undo` and then
`arev setup <host> --apply`.

The console plugin file has not changed since 0.5.0. If you registered it
before 0.5.0, or the package is now installed at a different path, run
`arev setup console --undo` and then `arev setup console --apply`.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.5.0...v0.5.1)

## 0.5.0

Keep copies of reviewed files on request, and use them to show in
agent-console where findings point.

- Use `--keep-copy` with document or paper packets, including ares paper
  imports, to keep eligible reviewed file bytes beside the ledger.
  [Issue #77](https://github.com/STAIxBWLB/agent-review/issues/77)

- Agent-console uses verified kept copies to place head anchors and show
  short excerpts in review details.
  [Issue #77](https://github.com/STAIxBWLB/agent-review/issues/77)

### Upgrade

Update with `bun add -g @staix/agent-review@0.5.0`. Bun 1.4.4 or newer is required.

If you registered the console plugin with an earlier version, run
`arev setup console --undo` and then `arev setup console --apply`.
Updating the package alone does not update the registration.

Copies are only made with `--keep-copy`. They are not encrypted and stay until
you delete them. Reviews with no kept copy still show their anchors as
unavailable. See "Keeping reviewed copies" in the README.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.4.1...v0.5.0)

## 0.4.1

Fix two agent-console problems: a repository named `ledger.jsonl` was
missing, and a finding raised to blocking showed the wrong inbox time.

- The console plugin shows a repository named `ledger.jsonl` under its own
  project name, with its reviews, inbox items, detail view and dispositions.
  The parent path no longer appears as an unavailable project. A symlink
  named `ledger.jsonl` is still refused.
  [Issue #87](https://github.com/STAIxBWLB/agent-review/issues/87)
- An open finding that a later report raises from advisory to blocking now
  shows in the console inbox with the time of that blocking report, for the
  same head or a new one, instead of the earlier advisory report's time.
  [Issue #88](https://github.com/STAIxBWLB/agent-review/issues/88)

### Upgrade

Update with `bun add -g @staix/agent-review@0.4.1`. Bun 1.4.4 or newer is required.

If you registered the console plugin with an earlier version, run
`arev setup console --undo` and then `arev setup console --apply`.
Updating the package alone does not update the registration.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.4.0...v0.4.1)

## 0.4.0

View local arev reviews in agent-console, confirm finding dispositions from
its inbox, and export an ares receipt for a specific review record.

- The agent-console plugin lists recorded heads, review coverage, findings,
  and local gate status. It shows same-family fallback as a warning and
  lists each open blocker once per review thread. Dispositions require a
  preview and confirmation and record the verified console actor. Both
  steps enforce the same rationale length limit. A reopened finding gets
  the time of its new report. Anchor positions show as `unavailable` in
  this release. [Issue #77](https://github.com/STAIxBWLB/agent-review/issues/77)
- Run `arev setup console` to preview registration, then
  `arev setup console --apply` to install the hash-pinned manifest.
  `arev setup console --undo` removes an unchanged registration using its
  receipt. After upgrading, run undo and then apply to register the new
  version. Setup gives recovery guidance for invalid receipts and preserves
  replacement directories during cleanup.
- `arev export --to ares --head SHA --record ID` selects one review by its
  full record ID or a unique prefix of at least eight hex characters.
  Its receipt carries that review's metadata and findings, with later
  dispositions applied. For a head with multiple records, the command lists
  a selection command for each record.
- Packet generation replaces secret-shaped text in prose contracts with
  `<withheld>` and reports a count. Rubric contracts still refuse matching
  values. The serialized ledger screen also recognizes JSON-escaped
  whitespace after the existing prose exemption.
- Ledger appends refuse a nonempty ledger missing its final newline and
  preserve its bytes. `arev gate` gives a record-and-retry hint for an
  unknown file-set head. In a SHA-256 repository, an unresolved 64-character
  head may also be a commit that has yet to be fetched. The console displays
  file-set gate results and isolates unavailable ledgers by project, with
  alerts for unreadable paths and version guidance for unknown events.
- The ledger has no write lock. A CLI, MCP, or console process can write
  between a revision check and an append. A disposition can therefore follow
  a record the person confirming it did not preview.

### Known issues

- The console omits reviews for a repository named `ledger.jsonl`. [#87](https://github.com/STAIxBWLB/agent-review/issues/87)
- A finding that starts as advisory and later becomes blocking can show its
  earlier time in the inbox. [#88](https://github.com/STAIxBWLB/agent-review/issues/88)

Update with `bun add -g @staix/agent-review@0.4.0`. Bun 1.4.4 or newer is required.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.3.0...v0.4.0)

## 0.3.0

`arev` can now review documents and literature material, track evidence for
claims a review leaves unsupported, and build packets straight from an
`agent-research` (`ares`) study directory.

- `arev packet --profile document` reviews a draft against labelled sources
  (`--sources label=path ...`) and an optional checklist contract. Each source
  is framed and its hash binds into the packet id. Document findings can set
  `kind` to `unsupported-claim` or to `checklist-N` for a numbered item in
  the contract, and `arev record` validates the kind.
- `arev packet --profile material` reviews an ares candidate list and its
  extraction cards. It includes screening reasons, verification metadata and
  abstracts. Material findings use the kinds `screening-disagreement`,
  `card-fidelity`, `citation-support` and `unsupported-claim`, and
  `arev export --to ares` carries the kind in the receipt.
- `arev import --from ares <study> --profile paper|material --out DIR` builds
  the same packet, with the same id, as a direct `arev packet` run over the
  study's files. A missing input names the ares command that produces it.
- `arev evidence request|attach|list` tracks support for an open
  `unsupported-claim` finding offline. `arev show` and `arev evidence list`
  show it as `needs_evidence` before an attachment and `evidence_attached`
  after one, and `arev gate` fails until the finding is resolved, at either
  severity.
- The secret screen no longer refuses prose such as
  `special token: representations,`. The exemption covers only a whole
  lowercase word followed by one closing mark, in a decoded string and in a
  serialized ledger line. A value with a digit, an uppercase letter, a
  hyphen, another symbol or a quote is still refused, and so is every
  existing secret fixture.
- An oversized profile input is refused with its role and limit, for example
  "The manuscript exceeds the 256 KiB profile input limit". A malformed ares
  study file is refused with a next step: the ares command that regenerates
  it, or a check that it is ares 0.6.0 output. In a material packet, the
  cards and the contract share one 8 MiB limit, which is separate from the
  candidate list.
- `@staix/mcp-stdio` is pinned to 0.5.0, and the lockfile resolves
  `@staix/agent-mem` 0.43.0 with one copy of each `@staix` package. An MCP
  refusal for an unknown argument now lists the accepted fields.

Update with `bun add -g @staix/agent-review@0.3.0`. Bun 1.4.4 or newer is required.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.2.0...v0.3.0)

## 0.2.0

`arev` can now review manuscripts and rubric-scored outputs as well as Git
changes, and hand the recorded result to `agent-research` (`ares`) as an
attested receipt.

- `arev packet --profile paper|rubric` builds a packet from files instead of
  a pull request. The subject is a content-addressed file set: the same
  files get the same head with or without Git, and the Git commit is kept
  as context. Rubric packets bind the rubric JSON, and a recorded review
  must score every criterion on its scale.
- `arev export --to ares` writes one JSON receipt per recorded review with
  the packet id, the reviewer, the current finding dispositions, the rubric
  scores and the ledger entry hash. A review that `arev run` started also
  carries an attestation with the `packet.json` hash, host and model. Self or
  manual reviews export without one.
- `arev host` reports the Claude model from the top-level `model` in
  `settings.json` (or `CLAUDE_CONFIG_DIR`). A value that is not a plain model
  identifier reads as `unknown`, and no other setting reaches the output.
- `@staix/agent-mem` is now declared as `>=0.40.0 <1.0.0`, so an install
  picks the newest compatible 0.x release; the repository lockfile resolves
  0.42.0. `@staix/cli-output` 0.1.4 and `@staix/mcp-stdio` 0.4.0 are pinned
  exactly. With mcp-stdio 0.4.0, a client can initialize after a rejected
  stateless request.

Update with `bun add -g @staix/agent-review@0.2.0`. Bun 1.4.4 or newer is required.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.1.1...v0.2.0)

## 0.1.1

`arev run` can now record reviews with Codex, Claude and Kimi in the
real-host parity fixture.

- Codex can submit a report over MCP without an interactive approval.
  Approval is limited to the four tools of the run-scoped server.
- Claude runs in plan mode without user plugins and hooks. The checkout
  still has to pass the same clean-state check before a report is recorded.
- Kimi's JSON fallback prompt shows the exact report shape. The runner
  handles a bullet added before the opening JSON fence, and the report
  still passes the existing validator.

The real-host check recorded the same synthetic Git change through Codex
MCP and through Claude and Kimi's JSON output.

Update with `bun add -g @staix/agent-review@0.1.1`. Bun 1.4.4 or newer is required.

[Full changelog](https://github.com/STAIxBWLB/agent-review/compare/v0.1.0...v0.1.1)

## 0.1.0

`arev` brings the review workflow into one CLI. You can build a packet for a
Git change, run a reviewer, and check whether the recorded review passes
the gate for that exact head.

- Build review packets with merge-base rules and a content-bound packet ID.
  Record and resolve findings in an append-only ledger, gate the reviewed
  head, and exchange reports through import and export.
- Select a reviewer by pull request number and implementer identity. PR
  packets carry the PR description and referenced issue text as framed
  contract data.
- Run a reviewer against a detached checkout. Supported hosts submit one
  report over scoped MCP stdio, and the runner records it after checking
  that the checkout is clean. JSON output and brief import are available
  as fallbacks.
- Use `arev setup` to register the MCP server and install the review skill.

Install with `bun add -g @staix/agent-review` on Bun 1.4.4 or newer.
