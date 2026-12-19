# Receipt: a `bun compile` (AOT) arev executable against the JIT entry (#317, T1 to T3)

Measurement only. No change to `src/`, `bin/` or the package. The compiled executable was built in a temporary stage
outside the package, moved out of its build tree, and deleted after the run. It was never committed or published.

- Source: `f00e5a0` (main after #318, Bun pin 1.5.0). The measured tree is `77a2616`, which is that commit plus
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
| `--version` | 38.2 / 45.5 | 10.7 / 12.0 | 40.6 | 8.5 | 34.6 | 18.7 | -72% | met |
| `--help` | 38.3 / 44.1 | 10.6 / 12.8 | 41.1 | 8.4 | 34.2 | 18.8 | -72% | not gated |
| `rules src/a.ts` | 110.9 / 196.3 | 84.5 / 103.0 | 102.0 | 66.2 | 37.3 | 21.2 | -24% | not met |
| `status` | 43.4 / 55.2 | 12.6 / 14.1 | 46.5 | 9.8 | 34.8 | 18.6 | -71% | met |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 42.3 / 56.2 | 10.6 / 13.4 |
| idle RSS MB (300 ms after `tools/list`) | 37.4 / 39.0 | 20.4 / 20.5 |
| one call (`arev_rules src/a.ts`) ms | 72.7 / 97.0 | 70.0 / 97.2 |
| peak RSS MB over the session | 38.9 / 40.6 | 22.8 / 23.0 |

MCP start to `tools/list` p50 change -75%: met.

### Linux x64 (224 CPUs, kernel 6.8, remote container)

Executable 81.2 MB, built in 0.6 s. The method is the same as on macOS. The commit was passed with
`AREV_MEASURE_COMMIT` (`77a2616`), because the mirror has no `.git`. Peak RSS for a live MCP session is `VmHWM`.

| op | JIT p50 / p95 wall ms | AOT p50 / p95 wall ms | JIT p50 CPU ms | AOT p50 CPU ms | JIT peak RSS MB | AOT peak RSS MB | p50 wall change | >=25% lower |
|---|---|---|---|---|---|---|---|---|
| `--version` | 23.9 / 25.8 | 6.5 / 7.6 | 28.6 | 6.1 | 21.0 | 22.8 | -73% | met |
| `--help` | 24.3 / 26.5 | 6.4 / 7.3 | 29.1 | 6.1 | 21.0 | 22.8 | -74% | not gated |
| `rules src/a.ts` | 41.0 / 42.3 | 20.2 / 22.7 | 47.7 | 21.4 | 24.5 | 24.5 | -51% | met |
| `status` | 24.0 / 24.5 | 5.6 / 7.0 | 28.6 | 5.3 | 21.0 | 22.8 | -77% | met |

| MCP over stdio | JIT p50 / p95 | AOT p50 / p95 |
|---|---|---|
| start to `tools/list` ms | 32.2 / 33.4 | 7.5 / 8.2 |
| idle RSS MB (300 ms after `tools/list`) | 30.6 / 30.8 | 26.4 / 26.6 |
| one call (`arev_rules src/a.ts`) ms | 17.3 / 18.4 | 14.3 / 15.1 |
| peak RSS MB over the session | 32.3 / 32.5 | 28.7 / 28.8 |

MCP start to `tools/list` p50 change -77%: met.

## Equivalence (AC4)

Each call compares exit status, stdout with paths, times and uuids masked, and the files written under the fixture,
with Bun's own transpiler cache excluded. On macOS arm64 and on Linux x64, the results are identical:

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
| `--version` | met (-72%) | met (-73%) |
| `rules src/a.ts` | not met (-24%) | met (-51%) |
| `status` | met (-71%) | met (-77%) |
| MCP start to `tools/list` | met (-75%) | met (-77%) |
