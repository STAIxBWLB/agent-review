# Receipt: a `bun compile` (AOT) arev executable against the JIT entry (#317, T1 to T3)

Measurement only. No change to `src/`, `bin/` or the package. The compiled executable was built in a temporary stage
outside the package, moved out of its build tree, and deleted after the run. It was never committed or published.

- Source: `f00e5a0` (main after #318, Bun pin 1.5.0). The measured tree is `6a5a29f`, which is that commit plus
  `scripts/aot-measure.ts`.
- Bun 1.5.0 for both variants. JIT is `bun --no-env-file bin/arev.js`, the shebang's command. AOT is
  `bun compile bin/arev.js` with no extra flags.
- Fixture: a synthetic two-commit repository (`REVIEW.md`, `AGENTS.md`, `src/a.ts`, `file.txt`) with
  `origin/main` at the base. Each variant gets its own copy, plus its own empty HOME and `AGENTHUB_HOME`, a fake
  `gh` that answers PR 7, and a fake `codex` that writes an approved report. PATH is the fixture bin plus
  `/usr/bin:/bin`.
- Reproduce: `bun scripts/aot-measure.ts --runs 15 --warmup 2 --out FILE.json`.

## T1: `bun check --aot bin/arev.js` (AC1)

Exit 0, no type errors in 45 files:

```
src/import.ts(40,25): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/packet.ts(881,20): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/packet.ts(883,21): warning TS100058: the pattern of this regular expression isn't a constant, so it may be compiled when the program runs
src/setup.ts(528,45): warning TS100098: This reads "skills/arev-review", but the executable has no file at that path. Embed it with --asset skills/arev-review
src/setup.ts(540,46): warning TS100098: This reads "skills/arev-review", but the executable has no file at that path. Embed it with --asset skills/arev-review
src/setup.ts(554,36): warning TS100098: This reads "skills/arev-review", but the executable has no file at that path. Embed it with --asset skills/arev-review
             note  2 regular expressions in @staix/mcp-stdio are compiled at run time (--explain lists them)
✓ No type errors in 45 files, 12,672 lines, 41.7k lines/s
```

| finding | class |
|---|---|
| TS100058 `src/import.ts:40`, `src/packet.ts:881,883`: RegExp built from run-time text | fixable in source, but optional. The program compiles and runs; only these patterns are compiled at run time. |
| 2 run-time RegExps in `@staix/mcp-stdio` | not ours. Compiles and runs. |
| TS100098 `src/setup.ts:528,540,554`: reads `skills/arev-review` | needs a build flag: `--asset skills/arev-review` (see T2) |

Nothing blocks compilation.

## T2: source assumptions in a moved executable (AC2)

| item | outcome |
|---|---|
| `arev setup <host> --apply` reads `skills/arev-review` next to the package | fails without a flag (exit 1, "the arev-review skill is missing from this install"). **Works with `--asset skills/arev-review`**: config and `SKILL.md` were installed into the fixture home. |
| `arev setup console` registers `src/ui/plugin.ts` (`src/setup.ts:385`, `import.meta.dir`); the plugin reads `panel.js` through `import.meta.url` (`src/ui/plugin.ts:306`) | **needs a code change.** Without a flag, `--apply` exits 1 because `/$bunfs/root/src/ui/plugin.ts` does not resolve. With `--asset src/ui` it exits 0, but it registers `/$bunfs/root/src/ui/plugin.ts`, a path that exists only inside the executable, so agent-console cannot import it. The change, described but not made: register the plugin from an on-disk install, such as the npm package next to the executable, or refuse `setup console` from the compiled executable. `panel.js` is read only by the plugin when the console loads it from disk, so it stays correct when the plugin is on disk. The preview (`setup console` without `--apply`) differs only in the receipt file name. That is a fixture artifact, not an AOT difference: `receiptPath` (`src/setup.ts:117`) hashes the absolute manifest path, which is under each variant's own fixture home, and the preview returns before it resolves the plugin module. |
| Commands that run `git` (`rules`, `packet`, `show`, `gate`, `checkouts`, `export`) | works unchanged |
| Commands that start a reviewer host or call `gh` (`host --pr 7`, `run --pr 7 --host codex`, which records an approved review) | works unchanged as far as this fixture reaches. The fake `codex` writes `report.json` itself and never calls the `arev` MCP server it is configured with, so this row does not show that the compiled executable serves a reviewer's MCP. The MCP path is covered separately by the stdio sessions below (tool list plus one call per tool family), not through `arev run`. |

## T3: timings (AC3)

### macOS arm64 (18 CPUs)

Executable 64.2 MB, built in 0.4 s. 15 timed runs per op and variant after 2 warm-ups, variants interleaved, cwd the
fixture repository. Each CLI call ran under a fresh probe process that reports the call's wall time, user+system CPU
and peak RSS. MCP runs are cold starts over stdio.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MB | AOT peak RSS MB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 36.7 / 50.2 | 10.8 / 13.4 | 38.1 | 8.4 | 34.5 | 18.7 | -71% | met |
| `--help` | 37.2 / 49.8 | 10.4 / 13.7 | 40.3 | 8.4 | 35.0 | 18.8 | -72% | not gated |
| `rules src/a.ts` | 101.6 / 142.1 | 69.3 / 85.8 | 89.5 | 54.6 | 36.8 | 21.2 | -32% | met |
| `status` | 36.1 / 48.1 | 10.7 / 13.2 | 38.4 | 8.5 | 33.8 | 18.6 | -70% | met |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 38.0 / 47.0 | 9.4 / 14.8 |
| idle RSS MB (300 ms after `tools/list`) | 37.1 / 38.1 | 20.4 / 20.5 |
| one call (`arev_rules src/a.ts`) ms | 62.4 / 93.0 | 66.4 / 72.5 |
| peak RSS MB over the session | 38.7 / 39.6 | 22.8 / 22.8 |

MCP start to `tools/list` p50 change -75%: met.

`rules` is the noisiest op here. An earlier full run of the same source with the previous script revision gave -24%
(110.9 to 84.5 ms), which does not meet the threshold. This run gives -32%. Both are reported, and the gate row uses this run.

### Linux x64 (224 CPUs, kernel 6.8, remote container)

Executable 81.2 MB, built in 0.6 s. The method is the same as on macOS. The commit was passed with
`AREV_MEASURE_COMMIT` (`6a5a29f`), because the mirror has no `.git`. Peak RSS for a live MCP session is `VmHWM`.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MB | AOT peak RSS MB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 24.1 / 25.2 | 6.5 / 8.2 | 28.9 | 6.2 | 21.0 | 22.8 | -73% | met |
| `--help` | 24.0 / 25.7 | 6.3 / 7.3 | 28.7 | 5.8 | 21.0 | 22.8 | -74% | not gated |
| `rules src/a.ts` | 40.2 / 42.6 | 20.2 / 22.5 | 47.0 | 20.9 | 24.5 | 24.5 | -50% | met |
| `status` | 23.6 / 24.5 | 6.1 / 7.0 | 28.3 | 5.7 | 21.0 | 22.8 | -74% | met |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 32.0 / 33.7 | 7.0 / 8.3 |
| idle RSS MB (300 ms after `tools/list`) | 30.6 / 30.9 | 26.4 / 26.5 |
| one call (`arev_rules src/a.ts`) ms | 16.9 / 18.5 | 14.4 / 16.3 |
| peak RSS MB over the session | 32.3 / 32.5 | 28.7 / 28.8 |

MCP start to `tools/list` p50 change -78%: met.

## Equivalence (AC4)

Each call compares exit status, stdout with paths, times and uuids masked, and the files written under the fixture,
with Bun's own transpiler cache excluded. That covers every equivalence call, every timed CLI call (snapshotted outside the timed span), and every MCP session (exit status and files written), and the JIT and AOT references are cross-checked. On macOS arm64 and on Linux x64, the results are identical:

- Same: `--version`, `--help`, `manifest --json`, `rules src/a.ts`, `rules check src/a.ts`, `status`,
  `packet --commit HEAD --json`, `show`, `gate`, `checkouts list --json`, `host --pr 7 ... --json`,
  `run --pr 7 --host codex ...`, `show --pr 7`, `gate --pr 7 --json`, `export --to markdown --pr 7`,
  `setup codex` (preview).
- Same over MCP: the tool list, and one result each for `arev_rules`, `arev_packet`, `arev_show`, `arev_gate`,
  `arev_record` (refusal) and `arev_resolve` (refusal).
- Every timed call matched its variant's first run and the other variant.
- Different: `setup codex --apply` and `setup console --apply` (exit 0 vs 1), and the `setup console` preview
  (receipt name, a fixture artifact). The causes are in T2. None of these calls is in the timed set.

## Gate (AC5)

Proposed threshold: p50 wall at least 25% lower.

| op | macOS arm64 | Linux x64 |
|---|---|---|
| `--version` | met (-71%) | met (-73%) |
| `rules src/a.ts` | met (-32%; -24%, not met, in the earlier run) | met (-50%) |
| `status` | met (-70%) | met (-74%) |
| MCP start to `tools/list` | met (-75%) | met (-78%) |
