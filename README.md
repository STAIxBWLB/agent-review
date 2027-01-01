# agent-review

`arev` is a Bun CLI for deterministic review tooling. Build packets from Git changes and inspect the rules that apply to each path.

## Install

Choose one installation method. Both use [Bun](https://bun.sh) 1.5.0 or later.

### Standalone install

Keep the directory printed by `bun pm bin -g` on `PATH` in new shells.

```sh
bun add -g @staix/agent-review
export PATH="$(bun pm bin -g):$PATH"
command -v arev
arev --help
```

### Install with asuite

With [Agent Suite](https://github.com/STAIxBWLB/agent-suite#install) on macOS or Linux, preview the selection, then install and check which executable your shell finds.

```sh
export PATH="$HOME/.local/bin:$PATH"
asuite install arev --dry-run
asuite install arev
command -v arev
arev --help
```

Keep `$HOME/.local/bin` on `PATH`. If the installer kept a standalone copy, back up that copy outside `PATH` and rerun `asuite install arev` before switching to the managed launcher. Check `command -v arev` and `asuite list` before updating. Use `asuite update arev` for the Suite-managed copy.

For a Suite-managed MCP entry, preview `asuite sync --tools arev --hosts codex` and review the changes before adding `--apply`. Use `arev setup` only for registrations you manage directly.

### Compiled executables

[GitHub Releases](https://github.com/STAIxBWLB/agent-review/releases) include
`arev-v<version>-<target>.tar.gz` and its checksum file `arev-v<version>-<target>.sha256`
for macOS arm64 (`aarch64-apple-darwin`) and Linux x64 (`x86_64-unknown-linux-gnu`).
Each archive contains one executable named `arev`. For installation, see
[Agent Suite](https://github.com/STAIxBWLB/agent-suite#install). The npm package
remains available on all supported platforms.

The compiled executable refuses `arev setup console` and `arev setup console --apply`
because agent-console needs the plugin on disk. Run `arev setup console --apply`
from the npm package or let asuite register the plugin. The compiled executable
can still remove an existing registration with `arev setup console --undo`.

## Commands

<!-- arev commands:start -->

- `arev host`: Choose the reviewer host for a pull request and the model it will use, or keep a host out of rotation until its quota resets
- `arev packet`: Build a review packet
- `arev rules`: Read the rules that apply to paths
- `arev import`: Import a legacy review report or build a packet from an ares study
- `arev export`: Export a recorded review or stream ledger events
- `arev run`: Run a read-only reviewer with optional alean hints, record its report, and optionally keep the Kimi session or Pi event stream
- `arev attempts`: Count reviewer attempts from a --diagnostic directory by host, with failure causes and elapsed time
- `arev reviewers`: Show usage and first-review outcomes by recorded model, plus shared packet counts
- `arev checkouts`: List or remove retained reviewer checkouts
- `arev status`: Show implementation status
- `arev record`: Validate a review report against the packet for its head and append it to the ledger
- `arev decide`: Record the person's decision and restart review rounds for a PR
- `arev resolve`: Settle a finding. Fixed and false_positive require evidence, deferred an issue
- `arev show`: Show the recorded review for a head
- `arev recurrence`: List semantic finding ids and categories that recur across pull requests in the local ledgers
- `arev evidence`: Request, attach or list evidence for unsupported claims
- `arev gate`: Answer whether this exact head is reviewed, post the status with --post, or print why evidence is missing or stale with --inspect
- `arev manifest`: Show the package version, MCP tools and command names
- `arev mcp`: Serve the review tools over MCP on stdio or a Unix socket
- `arev setup`: Set up a coding host or register the agent-console plugin
- `arev --help`: Show usage
- `arev --version`: Show version

<!-- arev commands:end -->

Run `arev packet --help` for subject and output options. Code packets and
Git-backed rule selection require Git with support for `--attr-source` and
`check-attr --source`.
`arev packet --pr N` reads the pull request from the repository `origin` names
on `github.com`, never from the repository `gh` resolves for itself (`GH_REPO`,
the working directory), and refuses an origin that names no GitHub repository.
The standalone `arev rules` command compares against the default branch on `origin`.
Code packets and `arev rules` read the root `REVIEW.md`, the root `AGENTS.md`
when available, and files tagged with `arev-review-rules` (or its legacy alias
`ahub-review-rules`) at the merge base. Both root rules apply to every reviewable path.
`arev run` also gives the reviewer that merge-base root `AGENTS.md` as
instructions at the start of its prompt, before the bundle. The prompt's
read-only, exact-head and report-format rules take precedence over them.
Nothing from the reviewed head is passed as instructions.
A path the deny list withholds from review contributes no rule: the supplied
spelling is matched the way the packet matches it, so a folded or backslashed
spelling counts too, and the output counts it as `withheld as denied` instead of
echoing it.

#### Operator-tunable values

Every code brief asks the reviewer to check that each new or changed
operator-tunable value is configurable, or that the change states why it stays
constant. A value is operator-tunable when an operator could reasonably need to
change it for their workload, host or policy without changing what stored or
exchanged data means or what untrusted input is accepted: a timeout, retry,
retention window, size cap, page size or threshold, for example. It is
configurable when it comes from the project's validated configuration with a
documented default. A safety floor, a contract, a test seam or a value with no
operator effect may stay constant. A violation is a `compliance` finding with
category `hardcoded-tunable`; arev does not set its severity.

To turn the line off, set `[review] hardcoded_tunable = off` in the root
`REVIEW.md` at the merge base (the default is `on`). The brief then says the
check is off, and the packet event in the ledger records
`review.hardcoded_tunable` as `on` or `off`. The packet id does not depend on it.
Document, paper, rubric and material briefs never carry the line. arev 0.35.0
and earlier refuse a `REVIEW.md` that sets this key, so upgrade every arev that
reads the project before adding it.

#### Optional lean review rule

[`docs/examples/lean-review.md`](https://github.com/STAIxBWLB/agent-review/blob/main/docs/examples/lean-review.md)
is an example scoped rule. It asks the reviewer whether a change duplicates existing code, adds a dependency it does
not need, or adds an abstraction beyond the requested behavior. Each such suggestion is reported as a `compliance`
advisory with a location, a replacement and the behavior to preserve. The questions follow the
[alean review vocabulary](https://github.com/STAIxBWLB/agent-lean/blob/ba7ab039f1bff42651c820fbe512cadf1f2bf7ae/plugin/skills/review/SKILL.md).
arev never runs alean and needs nothing extra.

To adopt it, copy the file into your repository, for example as `docs/lean-review.md`. Then map it in
`.gitattributes`:

```gitattributes
src/** arev-review-rules=docs/lean-review.md
```

Commit both files to your base branch. A rule applies from the merge base, so a pull request that adds the mapping or
edits the rule does not review itself under it.

Some limits apply:

- If a path already has a rule, add the checklist to that rule instead. A second `arev-review-rules` value on the same
  path displaces the first.
- The root `REVIEW.md` and `AGENTS.md` count toward the limit of eight rule files.
- Each rule is shown up to 32,000 bytes.
- Your advisory cap, including zero, and the gate stay as they are.

To remove it, delete the mapping line and the file on the base branch. arev does not install this rule in any
repository, including this one. [`docs/lean-evaluation.md`](https://github.com/STAIxBWLB/agent-review/blob/main/docs/lean-evaluation.md)
is the protocol for measuring whether it helps.

`arev packet --pr N --out DIR` includes a framed `contract.md` with the PR title,
body, and referenced issue bodies. A reviewer can read this file without
GitHub access. A `#N` inside Markdown code is not a reference. A reference
GitHub cannot find is listed as unresolved; any other failed read stops the
packet and names the cause. For a local subject, use `--contract FILE` to embed
a local brief.
Contract-bearing `--json` and MCP results return the packet and its framed
`contract` text together. Plain CLI output includes the contract below the brief.

Build a file-set packet for a manuscript, rubric review, document check or literature review:

```sh
arev packet --profile paper --files manuscript.md --evidence evidence.json --contract checklist.md --out paper-review
arev packet --profile rubric --files candidate-a.md candidate-b.md --contract rubric.json --out rubric-review
arev packet --profile document --files draft.md --sources material=source.md vault=summary.md instructions=feedback.md --contract checklist.md --out document-review
arev packet --profile material --files literature/candidates.json literature/cards/example.json --out material-review
```

Paper takes one manuscript with optional JSON evidence and a checklist. Rubric
takes one or more text artifacts and a v1 JSON rubric with 1-20 criteria. Each
criterion has `id`, `description`, a `scale` of `binary` or `ordinal-1-5`, and
an optional boolean `blocking`. Document takes one or more drafts. Each
optional source uses a `material`, `vault` or `instructions` label. A label
can repeat, and every source digest is bound to the packet. Select inputs
within the Git worktree or, for a standalone review, within the current
directory.

These packets bind each included input's SHA-256 and carry the current commit
as context when available. The report copies the packet ID and file-set head
from `packet.json`. For rubric reports, also supply `rubricSha256` from
`packet.rubric.sha256` and `rubricScores` with one `{id, score}` per criterion.
Binary scores are booleans and ordinal scores are integers from 1 through 5.

Document findings can set `kind` to `unsupported-claim` or `checklist-N` for
an unindented `N.` item in the captured checklist outside fenced blocks.
Paper findings can set `kind` to `unsupported-claim`. The finding's `term`
still classifies it as `bugs`, `security` or `compliance`. The ares receipt
includes the optional kind.

In every profile a finding can set `category` to the kind of defect it names.
Any other value makes arev refuse the report. Omit it when none fits:

- `changelog`: a user-visible change without its changelog entry, or a wrong entry
- `stale-docs`: documentation, help or a comment that no longer matches the code
- `unmet-criterion`: an acceptance criterion the change claims but does not meet
- `missing-test`: changed behaviour with no test, or a test that cannot fail
- `unclear-message`: an error or status text that is wrong or gives no usable next step
- `error-handling`: a failure that is swallowed, misreported or leaves partial state
- `input-validation`: input accepted or rejected wrongly
- `option-interaction`: options, states or branches that are wrong in combination
- `concurrency`: a race, stale state or ordering defect
- `path-safety`: symlink, traversal or wrong-root handling
- `secret-exposure`: a secret or private value written or shown
- `unbounded`: no limit on size, time, memory or retries
- `encoding`: Unicode, escaping or quoting
- `compatibility`: a platform, version or schema that stops working
- `hardcoded-tunable`: an operator-tunable value compiled in as a constant, with no configuration and no stated reason

`arev recurrence` counts each category over distinct PRs as `category:<name>`,
because reviewers give the same kind of defect a different id in every PR. Every
finding with the category counts except a `false_positive` one, so a defect
that is fixed again in each PR shows up. An id counts only while it is open or
accepted.

arev 0.35.0 and earlier leave a whole ledger out of `arev recurrence` when a
stored `category` holds a value they do not list. Categories added since,
`hardcoded-tunable` first, are therefore stored in the finding as
`addedCategory`, which those versions ignore: a finding reclassified to one keeps
its earlier category in their count. A report always uses `category`.

A material packet reads the ares candidate array and optional extraction cards.
It includes screening reasons, verification metadata and abstracts for included
and excluded candidates. The candidate list may be up to 8 MiB and each card up
to 256 KiB. The cards and the contract share a combined 8 MiB limit, separate
from the candidate list. A material packet accepts up to 500 cards.
Material finding kinds are `screening-disagreement`, `card-fidelity`,
`citation-support` and `unsupported-claim`.

Import a local ares study to build the same packet as a direct build from its
study directory:

```sh
arev import --from ares study --profile paper --out paper-review
arev import --from ares study --profile material --out material-review
```

Paper reads `paper/build/manuscript.md` and `paper/build/evidence.json`.
Material reads `literature/candidates.json` and any `literature/cards/*.json`,
in filename order. The import writes the packet event to the
study directory's project ledger. It resolves the output directory relative to
the invoking directory.

### `arev gate`

The gate checks the merge base of the reviewed head against the local
`origin/<target>` ref when the PR record names its target branch. Fetch the
target from `origin` if the ref is missing. Reviews without a recorded target,
including older PR records and `--pr none` reviews, use the local default
branch of `origin`.

After `gate: passes`, plain `arev gate` lists open advisories and shows an
`arev resolve` template for the first one. Choose one `--as` value and supply
its evidence, rationale or issue before running it.

`arev gate --post` writes one commit status, `arev/gate`, on the head, and only
after a pass. It is the only GitHub write `arev` makes. Both the status and the
pull-request read before it pin `github.com` and the repository `origin` names,
never the host or repository `gh` resolves for itself, and the read takes every
page. The status is refused when the head belongs to more than one review
thread in the ledger or to an open pull request the gate was not asked about: a
commit status is per commit, so it would show as a pass on every other pull
request at that head, including one opened after the status was posted. For the
pull request the review names, `--post` also checks its current base on GitHub.
The current merge base must equal the reviewed one. Both gh calls give up after 15 seconds, and a refusal that
reaches that bound names it and the retry, with the same `--head` and `--pr` the
run gated.

GitHub lists open pull requests for this endpoint only while the commit is
outside the default branch, so a head already on `main` has no open pull
request for a status to leak onto.

The gate also checks that the reviewer is independent of the implementer the
record names. A reviewer with the implementer's id or model family passes only
with `sameFamilyFallback` and `[gate] same_family = "allow"` in `REVIEW.md` at
the merge base. A reviewer whose model family arev cannot name from its id or
its recorded `modelFamily`, such as a Pi run on a local model, is no proof of
independence: it passes only with `[gate] same_family = "allow"`. Older records
are judged by the same rule. A known reviewer family against an implementer
whose family arev cannot name still passes. A version number on a model name is
ignored when naming its family, so `qwen3-coder` is Alibaba's.

#### Inspect the evidence without recording

`arev gate --inspect [--head SHA] [--pr N|none]` prints one JSON object that
says why a head has or lacks current review evidence. It makes the same
decision as the plain gate, but writes no ledger event, makes no network call
and posts nothing. It cannot be combined with `--post`. The core export is
`gateInspection(cwd, options)`, from contract 4.3.0.

| `reason` | Meaning |
| --- | --- |
| `absent` | The selected thread has no record for this head, and the numbered PR has none at another head. |
| `stale` | The numbered PR has a record only at another head, or the selected record was made against another merge base. |
| `unresolved` | A record for this head and merge base exists, and a gate condition is open. |
| `refused` | The gate refused to evaluate, for example for an invalid head or a head shared by several threads. Run the plain gate for the message. |
| `current` | The gate passes. |

The first matching reason applies, in the order `absent`, `stale`,
`unresolved`, `current`. These fields are always present, and `null` when
unknown: `reason`, `ok`, `repository` (the GitHub slug of `origin`), `prMode`
(`number`, `none` or `unspecified`), `pr`, `head`, `base` and `mergeBase` (the
recorded base and the current merge base, as in `arev gate --json`), `record`
and `openBlockingFindings` (a count). The output holds no finding text, finding
ID, open condition, refusal message or local path.

`ok` is true only for `current`. The exit status is 0 for `current`, 1 for
any other reason and 2 for a usage error. An unexpected Git or file error
prints no JSON and also exits nonzero. Before accepting a pass, compare every
field with the values you expect: `ok` alone does not name the repository, PR
or record it speaks for.

### Evidence for unsupported claims

```sh
arev evidence request --finding compliance:claim --out request.json
arev evidence attach compliance:claim --reference candidate.json --passage excerpt.md
arev evidence list
```

The request includes all open unsupported claims by default. Use `--finding`
once per ID to select a subset. The reference is one candidate JSON object
verified by `ares lit verify`. The ledger stores its identifier and hashes of
the reference and optional passage. `arev show` and `arev evidence list` show
`needs_evidence` before attachment and `evidence_attached` after attachment.
An open unsupported claim blocks the gate at any severity until the reviewer
records a disposition with `arev resolve`. Pass `--record ID` (or `record` in
MCP) to pin the PR's latest review by full ID or a unique prefix of at least
eight hex characters. If the PR has a newer review at another head, even an
explicit `--head` cannot select the older record. Without a PR, the pin must
match the latest review at the selected head. Get the record ID from
`arev show --json`.

Skipped review units block the gate and appear in `arev show` as
`coverage:<path>`. Review the path and record a new report, or accept the
skip from your terminal with
`arev resolve 'coverage:<path>' --pr N --head SHA --as accepted --rationale '<reason>'`.
For a review without a PR, use
`arev resolve 'coverage:<path>' --pr none --head SHA --as accepted --rationale '<reason>'`.
Use the exact ID shown, including the stored spelling of the path. Only
reviewable paths skipped in the latest report at that head in that thread
can be accepted. Packet exclusions do not block the gate.
Use a prefix other than `coverage:` for findings you write in a review.
`arev gate --json` reports reviewed, skipped and accepted coverage counts
for the packet's review units when a review is recorded.

For a local file-set check, pass the packet's content head to
`arev gate --head SHA`. GitHub status posting requires a branch review.

### `arev host`

Choose the reviewer for a pull request, and the model it will run.

The rotation starts at the pull request number over `claude, codex, kimi`, and
the implementer is skipped. A host whose CLI is not on `PATH`, or one named to
`--unavailable`, is skipped too. The implementer is chosen only when it is the
last one left, as `same-family fallback`, so a review never runs on the AI that
wrote the change unless nothing else can run.

`--unavailable` and `--hosts` are list flags: give the flag once per id
(`--unavailable kimi --unavailable claude`) or comma-separate the ids
(`--unavailable kimi,claude`). A bare second id is a positional and is refused,
so the flag itself has to repeat.

For Claude, `arev host` reads the top-level `model` in
`~/.claude/settings.json` (`CLAUDE_CONFIG_DIR` overrides the directory).
For Codex it reads `model` from `~/.codex/config.toml`, and for Kimi it reads
`default_model` from `~/.kimi-code/config.toml`. Only the model value reaches
the answer. A missing or invalid model or unreadable config yields `unknown`.
`arev run` passes a known model explicitly using `--model` for Claude and
`-m` for Codex and Kimi.
Pi is an opt-in host: `--host pi` and `--hosts pi` accept it, but it is not in
the default rotation. arev reads no Pi config, so `arev host` reports Pi's
model as `unknown`. `arev run` passes no model to Pi, so Pi keeps its own
default model and provider, unless the caller gives
`arev run --host pi --model ID`; the ID takes letters, digits, dots, colons,
slashes, `@`, dashes and underscores, with no spaces. Other hosts refuse
`--model`, and arev never picks Pi without `--host pi`.
The command writes no ledger. Without `--worktree` it reads no repository.

`arev host --worktree` is an opt-in preview from inside the repository. It
uses the same executable lookup as `arev run`: relative `PATH` entries resolve
against the current directory, and an executable inside the worktree is not
counted (`executable worktree only`). It also shows each host's reporting path:
`mcp` when `arev` is on `PATH`, `missing arev for mcp` for Claude and Codex
without it, and `printed report` for Pi. Kimi without `arev` prints its report
only when it has no MCP config flag and is refused otherwise, which the preview
labels unknown, and Kimi with `arev` is `mcp or printed report (unknown)`.
It picks from the same hosts the runner picks from, so a chosen
host whose prerequisite is missing is not replaced: the preview says the run
would be refused for it, gives the next step and exits 1. It starts no
reviewer and no probe and writes nothing, so it lists what it did not test as
`unknown`: login, quota, Kimi's MCP flag, the host config home and whether a
review completes. The default output, without `--worktree`, is unchanged.
Availability comes from arev alone: no hub, roster or provider is consulted.

`--json` prints `host`, `model`, `reason`, `considered` and, when no host can
run, `next` with the same instruction the lines carry. When no host can run it
exits nonzero either way. With `--worktree` the JSON adds a `preview` object:
`started: "none"`, `hosts` (each host's `executable` and `reporting`),
`unknown`, and `run: "refused"` when the chosen host would be refused. In that
case `next` is also printed and the command exits 1.

## Library core

Import the library from `@staix/agent-review/core`. The package also ships the
shared anchor fixture at `@staix/agent-review/fixtures/review-cases.json`.

`CORE_CONTRACT` is `"4.4.0"`, versioned independently of the package. Adding an
export, or an optional field to what a core call returns or writes, requires a
contract minor bump. Removing or renaming an export, or changing what a core
call returns or writes, requires a contract major bump and a changelog Upgrade
note. A new optional option, such as `onAnchorDropped` from 4.4.0, is a minor
bump too. `test/core-contract.test.ts` records the output of `recordReview`,
`resolveFinding`, `gateReport` and `roundSignal` on a fixed ledger and fails
when that output changes while the major stays.

Declare the dependency range `>=<first release with the contract you need> <1.0.0`.
Read `coreContract` from the installed `@staix/agent-review/package.json`
before importing `@staix/agent-review/core`. Import the core only if the
declared major is supported and the minor meets your floor. The core still
exports the runtime contract as `CORE_CONTRACT`. 0.25.0 is the first release
with the field and the `./package.json` export, so the range starts at 0.25.0
or later.

0.21.0 changed consumer-visible output under the minor bump to 1.2.0, which
this rule now forbids. Records store the canonical `reviewer.modelFamily`
(`claude` and `anthropic` become `anthropic`, `codex`, `openai` and `gpt`
become `openai`), and resolve events carry `by: "person" | "agent"`. A
consumer moving from 0.20.x compares against those values.

- Findings: `parseReviewFindings`, `blocksApproval`, `findingsForHead`, `findingTally`,
  `findingFollowUps`, `findingHead`, `positionalFindingId`, `DEFAULT_MAX_NITS`.
  Types: `ReviewFinding`, `ReviewFindingSet`, `FindingContract`, `FindingBoundary`, `ReviewFindingTally`.
- Anchors: `parseReviewAnchor`, `anchorStatus`, `reviewAnchorContractProblems`,
  `reviewThreadContractProblems`, `reviewThreadsContractProblems`, `ReviewAnchorError`,
  `reviewAnchorErrorMessage`. Types: `ReviewAnchor`, `ReviewSelector`, `ReviewThread`,
  `ReviewMaterial`, `ReviewAnchorStatus`.
- Framing: `frame`, `sanitize`, `safeCopyText`.
- Packets: `buildPacket`, `packetBrief`, `coverageGap`, `appendPacketEvent`, `packetSettings`.
  Types: `PacketRequest`, `PacketBuildOptions`, `PacketBundle`, `ReviewPacket`,
  `PacketSubject`, `PacketUnit`, `PacketExcluded`.
- Ledger and records: `recordReview`, `parseReviewRecord`, `resolveFinding`, `coverageState`,
  `readLedger`, `ledgerPath`, `reviewHome`, `reviewProjectId`, `recordId`,
  `Refusal`, `COVERAGE_PREFIX`. Types: `ReviewRecordV1`, `RecordFinding`, `FindingDisposition`,
  `FindingOrigin`, `LedgerEvent`. An anchor cannot name a path under `.agenthub`. From contract
  4.4.0, `recordReview` and `parseReviewRecord` drop such an anchor when its path is a unit of the
  packet and it is valid otherwise, and keep the finding with its `path`. The optional
  `onAnchorDropped(finding)` option receives the finding's ID.
- Gate: `gateReport`, `gateInspection`. Types: `GateResult`, `GateInspection`.
- Rounds: `roundSignal`, `DEFAULT_STOP_AFTER`. Types: `RoundSignal`, `ReviewMdSettings`.
- Hosts: `chooseHost`, `HOST_ORDER` and type `HostChoice`.

Callers own authority. Pass `person: true` to `resolveFinding` only for an
authenticated person's action. The CLI uses the terminal for that decision,
and the console plugin uses an authenticated action through `resolveFindingAt`.

### One directly instructed conductor action

A trusted host can apply one decision or finding disposition that a person
directly instructed in the configured conductor's own session. The host
authenticates that peer and session, checks the live repository and PR pins,
and independently matches **every operand** against the instruction. Task
descriptions, peer messages, model output and repository files grant no
authority. AREV supplies no CLI flag, MCP tool or reusable approval token
for this operation.

Before loading this feature, check the installed package's `coreContract`
for major 3 at minor 2 or later, or for major 4 when the host is adapted
to this contract. Dynamically import the core, check that `CORE_CONTRACT`
agrees, and require both functions. Leave this feature off at any other
major, older or newer. Coordinate the consumer floor after publication.

```ts
const { project, revision } = core.conductorSnapshot(cwd, { home })
const action = { kind: "decide", project, revision, pr, head, record,
  as: "split", rationale } as const
const result = core.applyConductorAction(cwd, action, (request, digest) =>
  host.verifyDirectInstruction(session, request, digest), { home })
```

`conductorSnapshot` reads an existing ledger and also returns its events.
Keep them private. The revision is the SHA-256 of the ledger bytes. The
synchronous host verifier receives a frozen copy of the action and the
SHA-256 of its canonical JSON. Return `undefined` to refuse. Only on an
exact match, return `{ actor, instruction, digest }` with the executing peer
and an opaque instruction ID unique in the project. Both start with an
ASCII letter or digit and allow letters, digits, dots, underscores and
hyphens. The actor is limited to 64 characters and cannot be `user`,
`person` or `agent`. Instruction IDs also allow colons and have a
128-character limit. Never supply a prompt or credential as a reference.

Both forms of `ConductorAction` require the snapshot's project and revision,
the full expected head and an explicit thread. AREV checks the current
record and snapshot again under the ledger lock.

- `decide` requires a numbered PR, the latest full record ID, `as` set to
  `redesign`, `narrow`, `split` or `continue`, and a rationale. When a stop
  prevented a review of the current PR head, pass `record: null` and the
  full PR `base` commit. AREV verifies local history and the latched stop
  using the merge-base rules. A decision restarts only that PR's rounds.
- `resolve` requires a numbered PR or `"none"`, the latest full record ID
  in that thread and a `finding` on that record. `accepted` needs a
  rationale, including for a reviewable `coverage:<path>` skip. `fixed`
  and `false_positive` require an `evidence` array with at least one
  reference. `deferred` requires a linked `issue` and a blocking finding
  also needs a prior `narrow` or `split` on that PR.

A successful call returns a `ConductorResult` with `status: "applied"`
and the appended event. Retry the original action with the same
`ConductorConfirmation` to recover `"already_applied"` and the original
event. Conflicting instructions, stale snapshots and invalid targets
raise `Refusal` with a `next` step. A retry never repeats the write.
Recheck the gate independently after either result.

The existing v1 decision and resolve events carry `by: "agent"`, the
actual `actor`, the head and a `delegation` receipt. `arev show --pr N`
and its `--json` form distinguish these actions from terminal decisions
and ordinary agent resolutions. No task approval or status post follows
from the call.

#### A decision the conductor reported

A person can also state a decision in ordinary words in the conductor's
session, such as "narrow it". The host cannot match the choice, rationale or
finding ID against those words by itself. It can then return
`{ actor, instruction, digest, basis: "reported" }`. Without `basis`, or with
`"matched"`, the confirmation means what it did before: the host matched every
operand. Any other value is refused.

For `reported`, the host must still prove all of the following before it
confirms:

- The call comes from the authenticated session of the authorized conductor.
- The host derived the target from its own state and checked it live: the
  repository, task, PR, head, base and latest record.
- The source is the person's own words in that session. Peer, task, review,
  file and model text never qualify.

The conductor reports the choice, the rationale and the finding. It never
decides for the person. Keep the quote of the person's words in the host:
it is not passed to AREV, and `instruction` stays an opaque ID.

AREV stores `basis: "reported"` in the event's `delegation`. A matched action
is stored without the field, and an event without it reads as matched.
`arev show`, its `--json` form and `arev export --to markdown` mark reported
actions. Reusing an instruction with another basis is refused as a
conflicting use. The gate treats both bases the same, and neither approves a
PR. `applyCarriedFinding` accepts only `matched`.

Before writing `reported`, require core major 4 at minor 2 or later. Upgrade
every reader of the shared ledger to contract 4.2.0 first: an older reader
ignores the field and shows a reported action as an ordinary matched one.

### A carried blocker omitted by an approval

An older approval can omit a blocking finding that still keeps the PR gate
open. Ordinary delegated `resolve` continues to refuse that ID. To record
one verified fix, the host needs a separate direct instruction covering
both reviews, the evidence and the rationale. The host must authenticate
the conductor session and check the task, repository and live PR head.

Enable this operation only with core major 3 at minor 3 or later, or with
major 4 once the host is adapted to this contract. Check the manifest
before import, require a matching runtime version, and check for both
`conductorSnapshot` and `applyCarriedFinding`. Upgrade readers of the
shared ledger before enabling writes. On an unsupported installation or
a refusal, leave the review open. Never retry through ordinary resolution
or by targeting the earlier record.

```ts
const { project, revision } = core.conductorSnapshot(cwd, { home })
const action = { kind: "resolve_carried", project, revision, pr, head, record,
  sourceHead, sourceRecord, finding, as: "fixed", evidence, rationale
} as const satisfies core.CarriedFindingAction
const result = core.applyCarriedFinding(cwd, action, (request, digest) =>
  host.verifyDirectInstruction(session, request, digest), { home })
```

Use full hashes. `record` must be the latest approval on the numbered PR.
`sourceRecord` must be the last report naming the open ID on that PR,
on a different head. Supply 1 to 16 evidence references (up to 512 bytes
each) and a rationale (up to 2048 bytes). The host verifies the evidence.
AREV checks the snapshot, both records and the effective blocker under
the ledger lock. Coverage skips and other dispositions are ineligible.

The v1 `resolve` event stores the current head, `delegation.record` and
`delegation.source` with the earlier `{ head, record }`. Ledger order
identifies the selected approval even if a later review repeats its
content hash. A retry of the identical instruction returns
`already_applied`. Run the gate again to check other findings, coverage
and any latched stop. This call makes no other change.

### Ledger JSONL export

`arev export --to jsonl (--all | --project ID) [--cursor C] [--limit N] [--with-text]`
reads the review home from any working directory. A project ID is the path of
its ledger directory relative to `$AGENTHUB_HOME/review`, with `/` separators.
The exporter reads projects in ID order and events in ledger order.

Each line is a JSON object under schema `agent-review.ledger-export/v1`.

- `record` includes `projectId`, `recordId`, `packetId`, `pr`, `headSha`,
  `baseSha`, `mergeBaseSha`, `verdict`, `at`, `reviewer` and `findings`.
  The reviewer fields are `id`, `modelFamily` and `model`. Each finding has
  `id`, `pass` (the ledger term), `severity`, `disposition`, `origin` and
  `path`. Absent PR, base, merge base, model and path values are JSON null.
- `resolve` includes `projectId`, `finding`, `disposition`, `head`, `pr`
  and `at`, with a null PR when absent.
- `trailer` is the last row. It reports `exported`, `passed` for other event
  types, `skipped` for malformed lines, and `nextCursor`. In an `--all` export,
  `unread` lists the sorted project IDs the exporter could not read, with
  secret-shaped IDs shown as `<withheld>`. `incomplete` is true when a line was
  skipped or a project went unread.

`--with-text` adds screened, framed finding text and available resolve
rationale. Resend the opaque `nextCursor` as `--cursor` for subsequent reads.
Each cursor tracks the last consumed byte in each project. The default limit
is 1000 emitted rows, and a partial final line is read after it is completed.
On a cursor refusal caused by a shorter ledger, export again without the
cursor. The export does not change ledgers or acquire their write locks.

## Import and export

Build a packet for the reviewed head before importing a report. Supply the
review's full `head` and `base` commit IDs, reviewer ID and model family,
`call.ok`, and reviewed or skipped paths. Coverage totals alone are insufficient.
Supply `packet_id` from the reviewed packet if more than one PR shares its
head and base.

- `arev import --from ocr report.json` accepts OCR comment entries or findings
  with `category`, `severity`, `path`, and optional `start_line` and `end_line`.
  OCR reports may use `head_commit`, `base_commit`, and a `files` coverage list.
- `arev import --from brief report.json` accepts P0–P3 findings in JSON. For a
  Markdown brief, prepend a fenced JSON block with the review metadata and list
  findings under a `Findings` heading as `P2. Title` or `P2: Title` entries.
- A JSON brief can wrap original `hub_review` arguments under the
  `hub_review` key. `arev export --to hub` reproduces those arguments and
  reflects subsequent finding resolutions.
- For any export target, `--record ID` selects one record by full ID or a
  unique prefix of at least eight hex characters, scoped by any head or PR
  selector. Explicit exports use that record's findings and later dispositions
  in its thread. A delegated resolution applies only to the record it names,
  even when another review shares the same head and finding ID.
- `arev export --to markdown` prints the recorded review and finding lifecycle.

- `arev export --to ares [--head SHA] [--pr N|none] [--record ID]` emits one
  JSON receipt. If the head has multiple records, choose one with its full id
  or a unique prefix of at least eight hex characters. An explicit selection
  includes the record's reviewer, findings with later dispositions, and any
  recorded rubric scores. Finding prose is framed.
- For a run record, `attestation.packetSha256` hashes the packet bundle's
  `packet.json` bytes, including the final newline. Self and manual records
  omit attestation. `ledgerEntrySha256` hashes the original record event's
  JSON payload without its line terminator. Later finding resolutions update
  the receipt's findings while this entry hash stays the same.
- For file-set reviews, `subjectHashes` binds the packet snapshot the reviewer
  received. Edits to the current files do not alter those hashes.

## Keeping reviewed copies

Add `--keep-copy` to `arev packet --profile document|paper` (with `--files` and
`--out`) or to `arev import --from ares STUDY --profile paper --out DIR`.
The copy uses the exact bytes read for the packet and can hold up to 8 MiB.
Excluded inputs, secret-shaped text, contracts with withheld values, and
text that needs sanitizing, such as CRLF, terminal escape sequences or
hub headers, are skipped. The command reports counts and reasons on stderr.

When a review is open in agent-console, matching copies can place head anchors
and show short, plain-text excerpts. Missing or invalid copies leave their
anchors unavailable.

Copies hold unencrypted reviewed text in
`$AGENTHUB_HOME/review/<project-id>/copies/<packet-id>/`. Delete that folder
by hand to remove the copy without changing the ledger. A crash can leave a
`<packet-id>.tmp-*` folder, which can be removed when no arev command is
running.

## Setup receipts

A coding host launches `arev mcp` through its own PATH. Setup writes the
personal MCP config and installs the skill in the personal skill directory
for Orca-managed Claude and Codex profiles. If agent-suite
owns the entry, run `asuite sync` to manage it.

`arev setup <host> --apply` stores its undo receipt under
`$AGENTHUB_HOME/setup/` (default `~/.agenthub/setup/`). The receipt is scoped
to the host configuration path. Run `arev setup <host> --undo` in the same
configuration to revert what setup installed.

From the npm package, run `arev setup console` to preview registration of the review plugin.
`arev setup console --apply` writes the hash-pinned manifest to
`$AGENTHUB_HOME/console/plugins/arev.json` and saves an undo receipt under
`$AGENTHUB_HOME/setup/`. Run `arev setup console --undo` to remove the
manifest while its contents still match the receipt.

The manifest pins the plugin's path and hash, and `--apply` never overwrites an
existing registration. After each upgrade of arev, run
`arev setup console --undo` and then `arev setup console --apply` to register
the new version.

## MCP transports

`arev mcp` serves one stdio session. On macOS and Linux,
`arev mcp --listen SOCKET [--idle-exit-ms N]` serves a separate MCP session
for each same-user Unix socket connection. Both stdio and socket sessions
use the caller's working directory and the environment keys listed in
`MCP_ENV_KEYS`. Socket clients supply these in their hello frame.

`arev host cooldown HOST --until TIME|DURATION` keeps a host (`claude`, `codex`
or `kimi`; opt-in Pi never rotates) out of default rotation until an ISO time with a zone (`2026-12-24T09:00:00Z`) or for a
duration (`30m`, `5h`, `7d`), and `arev host cooldown HOST --clear` ends that
early. `arev run` sets one itself when a host's own record shows its quota ran
out (see Running a review); it never shortens a later cooldown already set.
Cooldowns are per user, in `$AGENTHUB_HOME/review/host-cooldown.json`, so every
worktree and caller sees them. Like the ledger, the file is never written
inside the current worktree: an `AGENTHUB_HOME` there is refused. While one is
active, `arev host` and `arev run` without `--host` skip that host as
`cooldown` with its `until`, and fall through as they do for `--unavailable`,
including a same-family fallback the cooldown blocks. An expired entry is
ignored; only the next cooldown write drops it, so the preview stays read-only.
`--json` then adds `cooldowns`, each with `host`, `since`, `until` and
`source` (`observed` or `manual`). An explicit `--host` still runs the host,
with a warning, and a valid report from it clears the cooldown.

`arev manifest --json` reports the package version, command names, MCP tools
and environment key names used by the shared server.

## Running a review

A report that approves a numbered PR is refused while a blocking finding that
PR still holds stays open, whether its own findings omit the ID or name it and
leave it open. `arev record`, `arev_record`, `arev import` and `arev run` all
refuse it before the ledger write, so nothing is appended. The report must
settle the finding as `fixed` or `false_positive` with evidence, or report it
open under the verdict `changes_requested`. The check reads the approval's own
PR thread at its head: a disposition that applies to the whole thread settles
the finding, while one recorded against a single review does not, and
advisory, `pre_existing` or other-PR findings impose nothing. Reading is
unchanged, so an older approval that omitted an ID still shows and exports as
the approval it is, and coverage or a latched round stop still stops the gate
on its own. `arev run` names these finding IDs in the reviewer's prompt (up to
64, then a count), and the reviewer's own `arev_record` refuses an approval
that leaves one unanswered while the report can still be corrected. That list
is read when the run starts. The check before the ledger write still decides.
`CORE_CONTRACT` 4.0.0 covers this: a core `recordReview` call now
refuses an approval the gate would still report open, where before the ledger
took it, so a host that records through the core must settle a blocker its
rejection drops before it records and attach evidence to a `fixed` it maps.

When `arev run` fails after the reviewer process started, it prints
`arev run: failure cause: <cause>` before the refusal, with one of
`spawn-failure`, `timeout`, `output-limit`, `nonzero-exit`, `quota-exhausted`,
`unsupported-output`, `withheld-output`, `invalid-report`, `changed-checkout`,
`recording-error`, `cleanup-failure` or `unknown`. arev names only what it observed itself, so a
reviewer's own login or quota text is `unknown` or `nonzero-exit`. The one
exception is `quota-exhausted`, set only from a captured marker: for Kimi, the
last turn in its one session log under the temporary Kimi home ends with
`APIProviderQuotaExhaustedError` (a home with more than one session attributes
nothing). It also sets a 5-hour cooldown for that host (`arev host cooldown`),
since Kimi names no reset time, and the next step is to wait or name another
`--host`. Claude and Codex have
no captured marker, so their quota failures stay `nonzero-exit`; mark them with
`arev host cooldown`.
`nonzero-exit` is a numeric exit code, and an exit by a signal arev did not
send is `unknown`. `invalid-report` is a report refused for what it says before
anything is written: a JSON report refused against this run's packet, or an
approval refused for a blocker the PR still holds. A failure while recording it
(the ledger, its lock or I/O) is `recording-error`, and a failure while
importing a printed brief is `unknown`. When the reviewer worktree cannot be
removed, a reviewer failure keeps its own cause and both refusals are printed.
Without such a failure the run ends with `cleanup-failure` and records no
report, because nothing shows that the worktree still matches the reviewed
head: remove the worktree and rerun the review. Malformed JSON found
before the import, such as in the answer's last JSON block, is still reported as
`invalid-report`. The rest of a printed Markdown brief is checked only while it
is imported, so in that case the run does not say what is wrong there. The
worktree counts as removed when its directory and its Git registration are both
gone, whatever exit code Git returned. A registration directory that is still
the one this run made counts as left, even if it is damaged or its worktree was
moved, and so does anything there that is not a directory. If the registration's
`gitdir` file has changed, if something else is in the registration's place or if
another process replaced the private parent directory, the run cannot tell where
the worktree is or whose the directories are. The next step then only names the
directories to inspect and the reason. The runner checks the parent's device and
inode before cleanup, before reading Kimi's quota log or copying sessions, and
before giving removal instructions. If it detects a replacement, it leaves the
new directory alone. A replacement found before the worktree is removed voids
the review. These checks cannot detect a swap between a check and the action
that follows it. If another process removes the registration and
adds a worktree of its own inside the private parent directory, that worktree is
deleted with it.

When Pi's event stream cannot be removed from the output directory, Pi's own
failure also keeps its cause, and both refusals are printed. Without one the run
ends with `cleanup-failure` and records no report, because Pi's answer would
have to be saved in that same directory. The answer is not checked either:
remove the file and rerun the review. A private directory that cannot
be removed says nothing about the worktree, so a valid report is recorded
before the run ends with `cleanup-failure`. A run never retries or switches an
explicitly chosen host, and remembers no failure other than a quota cooldown.

### Retained reviewer checkouts

`arev run` creates a random, private parent (mode `0700`) under
`$AGENTHUB_HOME/review/<project-id>/retained/` before launching the reviewer.
The default home is `~/.agenthub`. A clean run removes its linked worktree
and parent. A changed checkout stays in place for inspection and voids the
review. Retained and unfinished runs use disk space until you clean them up.
There is no scheduled deletion or fallback to temporary storage.

Run `arev checkouts list` from the reviewed repository. The list reads that
project's directory and marks entries from versions through 0.34.0 in the
current temporary directory as `old location (read-only)`. Each row shows
the checkout path, state, age since retention, abbreviated head, repository
and location. Add `--json` for the full head, `ageMs`, parent `path`,
`checkout` path and `location` (`retained` or `legacy`).

| State | Meaning |
| --- | --- |
| `changed` | The checkout differs from the reviewed head, or its Git link or status could not be verified. |
| `unchanged` | The checkout is clean at the reviewed head. |
| `gone` | The marker verifies but the checkout directory is missing. |
| `unknown` | The list cannot verify the marker. The repository, head and age each show `unknown` in text and `null` in JSON. |

Only verified entries get a Git status check. An older six-character parent
suffix, an old temporary checkout, an unfinished run, a failed write, or
missing, conflicting or invalid evidence gives `unknown`. A reboot or remount
can change the storage device number. Moving the parent can also change its
inode. When either differs from the signed v1 receipt, even a previously
verified checkout shows `unknown` and `remove --all` skips it.

Before launch the runner generates a fresh Ed25519 key pair. It names the
parent `arev-review-worktree-<sha256>` using the public key's SPKI DER hash
and keeps the private key in memory. If the checkout must stay, the runner
tries to create `arev-retained.json` beside it after the reviewer exits or
when the review is already void before launch. The marker records the
repository, common Git directory, reviewed head and retention time.

The project directory reserves `retained/` and its private sibling
`retention-receipts/`. A signed v1 receipt in
`retention-receipts/<parent>.<random>.json` binds the project directory,
parent name, device and inode to the exact marker bytes. An existing marker
or receipt for that parent prevents signing. The runner preserves existing
files and records an unverified result where possible. If a segment of the
origin path is `retained` or `retention-receipts`, `arev run` and both
checkout commands refuse to access this storage. Use `arev packet` and
`arev record` instead. The ledger stays accessible at its existing path.

This check ties the marker to the original parent. Someone who creates an
entire parent with their own key and receipt can still produce a matching
set. The check cannot prevent concurrent replacement or protect a compromised
runner. Never use the listing alone to decide what to remove.

Listing leaves files and registrations in place. A missing project directory
is empty. For a refused directory, check its ownership, permissions and any
symlinks under `AGENTHUB_HOME`. If the old location cannot be read, the list
still prints project entries and exits 1 with a diagnostic for `TMPDIR`.
With no entries the JSON output is `{"checkouts":[]}`.

#### Removing a retained checkout

Run these commands from the repository that created the checkout. Inspect
the listed paths and save your work first. Removal discards local files.
Removal requires Git 2.36 or later for `git worktree list --porcelain -z`.
The NUL separators keep paths containing newlines distinct during registration
checks.

| Command | What it removes |
| --- | --- |
| `arev checkouts remove --all` | Only verified `unchanged` checkouts in this project's retained directory. |
| `arev checkouts remove PATH` | One unchanged checkout, or the remaining registration and parent of a verified `gone` checkout. |
| `arev checkouts remove --changed PATH` | Also allows discarding the named `changed` or `unknown` checkout after checking its Git registration. |

Use either the listed checkout or its parent for `PATH`. Repeat `--changed`
to allow additional paths, including with `--all`. All names must match
before anything is removed. Empty paths exit 2. The command never searches
temporary storage. For an old checkout, inspect and save changes, then run
`git worktree remove PATH` with the listed checkout path from its repository.

After an interrupted run, wait for the reviewer to stop and inspect the
parent. Use `arev checkouts remove --changed PATH` with the listed parent
path to clear an empty, unregistered `unknown` parent or discard the
interrupted checkout. Only this explicit request can also remove the
runner's private `launch`, `hub-state`, `kimi-home`, `node_modules` and
`build` directories after the registration checks.

`build` holds only build output and is deleted with its contents. Symbolic
links in it are removed, never followed. The other directories must be empty
except for the runner's Kimi links. Use
the same `KIMI_CODE_HOME` (default `~/.kimi-code`) as the interrupted run.
Removal unlinks only `config.toml`, `credentials`, `oauth` and `device_id`
in `kimi-home` that point to their matching paths in that home. It never
follows the links. Kimi session logs in `kimi-home/sessions`, audit records
under `hub-state/` and other files block removal. Inspect and save
what you need, then delete those entries from the retained parent before
retrying. Leave the original Kimi home untouched.

The runner locks the parent while active. Removal checks the lock, contents,
Git links and current state again. It keeps other symlinks, locked registrations,
parents with extra files and moved worktrees. If the `.git` link is missing,
inspect the checkout and repair the link before retrying. Save any populated
submodules before considering a manual `git worktree remove --force PATH`.
For relative registrations use Git that supports `worktree.useRelativePaths`.

If an `unknown` parent contains only an unverified `arev-retained.json`
and Git has no registration for the missing checkout, even `--changed PATH`
leaves both the file and directory in place. The refusal names both paths.
To finish cleanup by hand, delete the marker file first, then remove the
empty parent directory.

Only the selected registration is removed. Its absence must be confirmed
before the marker and empty parent are deleted. Separate receipts remain.
An unverifiable registration or failed removal exits 1 and preserves the
marker for retry. Add `--json` for a `removals` array with `path`, `removed`
and a `reason` with the cause and next step for any failed removal. If the
project storage cannot be read, the command reports the cause on stderr,
prints `{"removals":[]}` in JSON mode and exits 1. A worktree moved within
a skipped parent can trigger a warning on stderr. Only selected entries
contribute to the removal results and exit status.

### First-review outcomes by recorded model

`arev reviewers (--all | --project ID) [--since YYYY-MM-DD] [--json]`
reads local ledgers once each. Use the same project ID as for the JSONL
export. The date starts at midnight UTC, inclusive. The observed range spans
the record times in that window. The report separates three counts.

- **Usage** counts every record in the window, including repeated hashes and
  failed calls. Rows group by launch mode, reviewer host, canonical family
  and recorded model. An alias and a versioned label stay separate. Missing
  labels appear as `<absent>` (JSON null), distinct from `unknown` and unsafe
  labels grouped as `<withheld>`. Current model settings have no effect.
  Namespaces such as `workers-ai/@cf/openai` stay visible. Even when
  `arev run` accepts an ID, the report withholds it if it contains `:/`
  or an empty or dot-prefixed segment, since these can resemble paths or URLs.
- **Outcomes** use the first eligible code review of each numbered PR in
  each project, in ledger order. The call must succeed, cover a packet unit
  and have no incomplete flag. An earlier `manual`, `self` or pre-window
  first review rules out a later run. The exclusion counts show why records
  did not qualify. For each host, family and model, the denominator for
  change requests and PRs with a fix is the number of first reviews launched
  by `run` in the window. The implementer mix uses recognized families or
  `unknown` for those same PRs.
- **Packet overlap** counts distinct (project, PR, packet) groups across
  all eligible runs in the window, including repeats. The numerator counts
  groups with at least two distinct known model labels. A shared packet
  alone cannot establish equivalent launch conditions.

Each originally open, introduced blocker counts once per ID on its PR.
The report reads its effective disposition at the first head through the
full ledger snapshot. Ordinary resolutions can settle that blocker later.
A delegated resolution applies only to the record it names. If the only
fix is delegated to a later head's record, the blocker stays open at the
first head. The reported fix rate is therefore a lower bound on the share
of those PRs with a recorded fix for an original blocker.

Advisories on the first review count separately. A fix records a workflow
outcome and a false positive requires an explicit decision. These counts
cannot measure accuracy or rank reviewers.

Rates include the numerator and denominator. An empty denominator gives
`n/a` (JSON null). A missing selection or an unreadable or malformed ledger
sets `partial` and exits nonzero. The whole affected project is left out.
The command prints no project list, paths, raw implementer IDs or report text.

### Counting run attempts

`arev run --diagnostic DIR` writes a per-attempt diagnostic for that run only.
Without the flag nothing changes. `DIR` must be a directory you own with mode
0700 outside the reviewed worktree. It is created 0700 when missing. A symbolic
link, a file or a shared directory is refused before any packet or reviewer
work. Each attempt gets a random 32-hex id and writes its own files once
(mode 0600, never overwritten):

- `<id>.start.json` before the packet is built;
- `<id>.launch.json` once the reviewer process is confirmed started (Kimi's
  `--help` probe is not a launch);
- `<id>.result.json` when the run ends, with `host` (or `unknown`), `outcome`,
  `recorded`, `afterRecord` when a cleanup or output failure followed a record,
  `launched` (whether the reviewer process's start was confirmed) and
  `elapsedMs`.

`outcome` is `preflight-refusal` before any launch, `recorded` once the record
call returned (an approval or a request for changes), or one failure cause
from the list above. `recorded` comes from the record call, never from the
exit code. No output, command, prompt, path, repository, user, model or
report content is written. A run killed before it ends leaves no result. A
diagnostic write failure prints one warning and changes nothing else.

To count a sample, point every run in the window at one `DIR`, then count
each attempt id once:

- **started**, the denominator: ids with a launch file, or with a result
  that has `"launched":true`. A result written before `launched` existed
  counts as started when its outcome is past the launch (not
  `preflight-refusal` or `spawn-failure`);
- **completed**: started ids whose result has `"recorded":true`;
- **failed**: started ids with any other known outcome;
- **unknown**: started ids with no result or outcome `unknown`.

Report outside the denominator: `preflight-refusal` results; as
**launchFailed**, ids with no launch file whose result has `"launched":false`
and an outcome other than `preflight-refusal` (so a spawn failure whose cleanup
also failed counts here), or, for a result without `launched`, outcome
`spawn-failure`; and ids with only a start file (interrupted before the launch,
unknown). Also report ids missing their start file and repeated
files, because those mean the sample was partly collected or copied twice.
`countAttempts` in `src/run.ts` implements exactly this rule over the parsed
files. Packets and ledger records are never attempts: a packet can be built
without a launch, and one packet can be run many times.

`arev attempts DIR [--json]` reads such a directory read-only and reports the
same counts, overall and by host, with known failure causes and post-record
errors overall and by host, and the elapsed time of completed attempts
(nearest-rank p50 and p95, total invocation time including setup and cleanup).
`DIR` must be a directory you own with mode 0700; a missing directory, symlink,
file or shared directory is refused. The host comes only from
a recorded result, so an attempt with no result stays in the `unknown` group.
Malformed or unreadable observations are counted as `partial` and the command
exits nonzero. The window is whatever you pointed at: `arev attempts` cannot
show that every run in it was instrumented, or that the observations are
truthful. No attempt ids, paths or input text are printed.

Pass `--expect-base OID` and `--expect-head OID` to pin the commits the run
reviews. Each flag accepts a full 40-character Git commit ID. With `--pr N`
they are checked against the PR target and head commits; without `--pr`,
against the tip of the origin default branch and the checkout's HEAD. If
either supplied ID differs, the run reports the expected and actual IDs before
building a packet or starting a reviewer. With both IDs pinned, the packet
uses the diff from their merge base to the pinned head.

Run `arev run --pr N --implementer ID` to select a reviewer, export the packet
and contract, and review a detached worktree. The reviewer and its scoped MCP
server start outside that worktree, and the reviewer gets its path for reading.
Without `--pr`,
the run reviews HEAD against the origin default branch and starts the
automatic host rotation at the first host. Pass `--host ID` to select an
installed reviewer explicitly.

For optional navigation hints, add `--lean` to a local or PR run, for example
`arev run --pr 7 --implementer dev --lean`. Omit it to restore the usual
prompt and skip the lookup entirely. Install `alean` outside the source and
reviewer worktrees. arev accepts v1 facts from native engines in the range
`0.4.0 <= X.Y.Z < 1.0.0`. Prerelease and build suffixes are unsupported.
If the Claude Code plugin launcher is on `PATH`, arev checks
the native executable in the alean data directory or later on `PATH` and
links only that executable into a private home for the lookup.
After pin, stop and host checks, arev skips the lookup for
packets with any exclusion or no supported regular head file (Rust,
TypeScript, JavaScript, Python or Go).
Otherwise it asks once for definitions spanning changed lines between the
packet's merge base and head. The lookup runs locally with a five-second
deadline, a 256 KiB limit on each output stream and a 256-row limit.

The reviewer gets up to 4 KiB of one-based unit numbers from `packet.json`
and inclusive head line ranges. A truncated list is marked. Treat the
locations as leads only. Skips, ambiguity, deletions and different rename
or copy detection can leave gaps. Inspect the diff to determine what
changed, even if the list is empty. The packet and report attestations
do not cover the hints. Coverage, findings and the gate still use the
ordinary review. Standard error reports hint availability separately from
review completion. Reviews continue if the tool is missing, incompatible
or fails. Cancelling the lookup cancels the run.

Supported reviewers submit one validated report over the scoped MCP stdio
channel. The runner records the staged report after it verifies the checkout.
The record's `call` is the outcome the runner observed: it records only after
the reviewer exits 0 within the timeout with a report it can read, so a run
record always has `call.ok` true and ignores the reviewer's own `call` field.
Codex waits for the run-scoped server and pre-approves only its four review
tools. It ignores the user `config.toml` and turns off hooks, plugins, apps
and memories, so no user-level integration starts. It carries only the
user's top-level `model_reasoning_effort` when that is a known effort word.
It runs read-only with `approval_policy="never"`. A server startup failure
stops the Codex run.

Claude starts in plan mode with user plugins and hooks disabled and the
scoped MCP config supplied explicitly. The four run tools are marked
read-only so plan mode admits them, and the Claude prompt says that staging
the report with `arev_record` is allowed there: it writes only the run's
report file. Kimi starts with a private
`KIMI_CODE_HOME` that links only the existing `config.toml`, `credentials`,
`oauth` and `device_id` from the caller's Kimi home. A Kimi CLI without an
MCP config flag reads the bundle files directly. If a reviewer finishes without staging a
report, the prompt gives an exact JSON example with string paths in
`coverage.reviewed`. The runner also accepts the opening-fence bullet that
Kimi's text renderer may add.

Pi starts as `pi -p --no-session --mode json --offline --no-mcp --tools
read,grep,find,ls --no-extensions --no-skills --no-prompt-templates
--no-context-files`, with the prompt on stdin and its own agent directory.
`--offline` keeps Pi from installing missing configured packages at startup.
Under `--offline` Pi does not download `rg` or `fd`, so its grep and find
tools need them installed. A managed Pi install may still clean its own update
staging at startup, and Pi may migrate its own profile at startup even with
`--offline` and `--no-session`: with legacy OAuth or key settings and no
`auth.json`, it can rename the legacy OAuth file, rewrite `settings.json` and
create `auth.json` in its agent directory. arev still reads, writes and passes
no Pi config. The user's own Pi system prompts (`SYSTEM.md` and
`APPEND_SYSTEM.md` in Pi's agent directory) stay active, since
`--no-context-files` does not cover them. Pi has no sandbox flag and reads
MCP servers only from that directory, so it runs without MCP and prints the
report for arev to record. The detached worktree and the clean-checkout check
are the guard, as for Kimi. arev reads, writes and passes no Pi credential.
Pi prints a JSON event stream. As it arrives, arev keeps only Pi's answers
(assistant `message_end` events, reduced to their text parts) and drops tool
events, tool results, thinking blocks and tool-call arguments, so the
4 MiB output cap and the secret screen apply to the answers alone; an answer
over the cap fails the run. It records
the report from the text of the final answer, written to
`reviewer-response.md`, and removes the kept answers unless `--keep-session`
keeps them as `reviewer.stdout`. A stream with no final answer, or one whose
final answer stopped on `error`, `aborted` or `length`, fails the run.
When every assistant message names the same provider and model, the record's
`reviewer.model` is `provider/model` and `reviewer.modelFamily` its family
(from the model id, else from the provider, else that id as given). When they
name none or several, the model is `unknown` and the family is `pi`, which the
gate treats as an unknown family. arev passes `PI_CODING_AGENT_DIR` on to Pi and refuses one inside the
reviewed worktree. It may start with `~` or be a `file:` URL, which arev
expands as Pi does. When it is unset, arev still refuses a run whose default
`~/.pi/agent` resolves inside the reviewed worktree.

The PR brief includes earlier rounds, and a successful run reports the number
of distinct reviewed heads. It also tells the implementer to stop patching and
ask the person for a redesign, a narrower spec or a split once `stop_after`
heads (default 5) ended changes_requested and the last two heads each added a
blocking finding id no earlier head named. Set it at the merge base with
`[review] stop_after = N` (1-99) in `REVIEW.md`. Once stopped, the PR cannot start another reviewer or pass the gate,
even if a later record approves the head. In their own terminal, the person runs
`arev decide --pr N --as <choice> --rationale TEXT` with `redesign`, `narrow`, `split`,
or `continue`. The rationale can take up to 2048 UTF-8 bytes, including any
framing added to the text. The decision restarts the round count. From then on the round text
also states how many heads were reviewed and how many decisions were recorded in
total, and `arev decide` says so when it repeats the last decision with no review
in between. To rerun a host that already recorded a review for the same head
in the same thread, pass `--again` and use a fresh output directory. Each PR
and the review without a PR have separate histories.

Pass `--host kimi --keep-session` to keep screened session logs in
`<out>/kimi-sessions`, including after a reviewer failure. Secret-shaped
lines and oversized files are replaced with a redaction marker. Symbolic
links and other non-regular entries are omitted.

To verify the MCP channel with an installed and authenticated Codex CLI, run
`arev run --host codex --implementer <id> --out <fresh-dir>` on a reviewable
branch. A successful run with `report.json` in the output directory confirms
that the report was staged over MCP. A successful run without that file used
the output fallback.

For reviewer commands, `arev run` sets `AGENTHUB_STATE_TREE` to the detached
checkout and `AGENTHUB_STATE_BASE` to a private directory beside it.
With `ahub` 0.67.0 or later, each project root inside the checkout gets its
own state under `<base>/<project id>/`, including its `cli-audit/` rows.
This covers the checkout itself, ordinary subdirectories, nested
`.agenthub/config.json` files and nested Git repositories, including roots
selected with `--project`. A root outside the checkout keeps its own state.

Older versions ignore this pair. The runner also sets `AGENTHUB_PROJECT_DIR`
to the checkout and `AGENTHUB_STATE_DIR` to the private directory. With
`ahub` 0.66.0 this protects commands that resolve to the checkout root.
Nested roots and explicit project selection can still write inside the
checkout on that version. Upgrade `ahub` before using them during a review.
The runner also keeps common build output out of the checkout.
`CARGO_TARGET_DIR` points Cargo's target artifacts to a private `build`
directory beside it. An empty `node_modules` beside it stops Bun, in its
default `install.auto` mode, from installing a missing dependency by itself,
so `bun file.ts` then fails with a missing package error. These can still
write in the checkout: a new or updated `Cargo.lock`, Cargo started with a
replaced environment, Bun with `install.auto` set to `fallback` or `force`,
`bun install` and other build tools.

Any checkout change, including an ignored file, still voids the review. The
refusal names up to five changed paths and counts the rest, and it withholds
deny-listed, secret-shaped and unprintable names. A name with a space, a comma
or a quote is shown in quotes.
The runner attempts to remove its private directories even on failure or a
void review. If removal fails, the refusal names every directory it could not
remove. Their parent directory then stays too, and `launch/` in it may stay.
If only `launch/` blocks the removal, the refusal names the parent directory.
A valid report is still recorded. If the run had already failed, its own error
is printed too. Check the reported paths before cleaning them up.

The reviewer timeout is 30 minutes by default. Set it with `--timeout MIN`.
Creating the detached reviewer checkout has its own limit, 60 seconds by
default. On a large repository or a busy disk, set it with
`--checkout-timeout SEC`, a whole number of seconds from 1 to 3600. A checkout
that exceeds the limit is refused even if Git finishes it late, and the runner
removes it when it can verify ownership.

Use `--out DIR` outside the source worktree to choose where packet files and reviewer output are saved. A dirty
reviewer checkout is retained for inspection and its review is void.
Use `arev gate` to check the recorded result.

## Release

Keep user-visible changes under `## Unreleased` in [CHANGELOG.md](CHANGELOG.md).
In a release PR, move those entries into the new version section and leave
`## Unreleased` empty. `bun run check` verifies that the package version
has a nonempty changelog section before the release workflow publishes.

The [Release workflow](.github/workflows/release.yml) publishes tags through
npm trusted publishing. An npm maintainer configures GitHub Actions for the
public `@staix/agent-review` package in the package settings on npmjs.com.
Set the owner to `STAIxBWLB`, repository to `agent-review`, workflow filename
to `release.yml`, and allow `npm publish`. Validate a new connection by
publishing within two days. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

- When bumping the core contract, update `CORE_CONTRACT` in `src/core.ts` and
  `coreContract` in `package.json` in the same commit.
- From the verified release commit on `main`, set `release_version` from
  `package.json` and push the matching `v<version>` tag.

  ```sh
  release_version=$(node -p 'require("./package.json").version')
  git tag -a "v${release_version}" -m "v${release_version}"
  git push origin "v${release_version}"
  ```

- Confirm the publish job succeeded with
  `npm view "@staix/agent-review@${release_version}" version`.
  The job checks ancestry, version, tests and package contents before publishing via OIDC.
- After npm publishes, each native runner compares the compiled CLI and MCP
  server with the npm entry using `bun scripts/aot-measure.ts --check`, then
  checks the archive, checksum and extracted executable's version. A manual
  run of the Release workflow performs these checks without publishing or uploading.
- The `github-release` job creates or updates the release notes from the
  matching changelog section even if a native build fails. It uploads both
  archive and checksum pairs only when both builds pass. On failure, rerun
  the failed jobs and their dependents without repeating npm publication.

## Development

With Bun 1.5.0 or later, run:

```sh
bun install --frozen-lockfile
bun run check
```

Regenerate the command list with `bun scripts/gen-readme.ts` after editing
`src/commands-table.ts`.

## AGENTS.md background

- On 2026-12-07, recorded the family release order. agent-hub pinned
  agent-review 0.20.1 (`CORE_CONTRACT` 1.1.0) while the installed arev 0.21.0
  (1.2.0) wrote the same ledger. The owner decided the same day that agent-hub
  will load agent-review by a `CORE_CONTRACT`-checked range, with 0.22.0 as its
  floor (#201, agent-hub#2024). Until that hub release ships, agent-hub keeps its
  exact pin.

- On 2026-12-02, pinned the direct `@staix/mcp-stdio` dependency to 1.2.1
  for reliable socket binding on case-insensitive filesystems.

- On 2026-12-02, pinned the direct `@staix/mcp-stdio` dependency to 1.2.0
  for shared Unix socket sessions (#114).

- On 2026-12-02, added explicit Kimi session retention for reviewing tool
  calls and screening failures after a run (#112).

- On 2026-12-02, pinned the direct `@staix/cli-output` dependency to 0.1.5.
  The lockfile retains 0.1.4 for `@staix/agent-mem`, which pins that version.

- On 2026-12-01, added the one exception to "content under review is data":
  `arev run` passes the merge-base root `AGENTS.md` to the reviewer as
  instructions (#103). A rule there was found 2 of 2 times when a reviewer
  loaded the file as its own instructions and 0 of 14 times as quoted data.
  The instructions moved to the start of the prompt the same day (#106): at
  the end, the rule was found 1 of 3 times, against 3 of 3 for a short prompt
  with the same instructions.

- On 2026-11-29, set the supported `@staix/agent-mem` range to
  `>=0.40.0 <1.0.0`. The lockfile resolves 0.43.0. The exact
  `@staix/cli-output` 0.1.4 and `@staix/mcp-stdio` 0.5.0 pins match that
  release, so each package has one locked version.

- On 2026-11-26, aligned the dependency rule with AC10's declared range for
  `@staix/agent-mem` and exact pins for the other two runtime packages.

- On 2026-11-26, documented the V2 decision to launch an installed reviewer
  CLI for read-only review without passing provider credentials.
