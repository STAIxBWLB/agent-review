# Lean review checklist

Scoped review rule. Copy this file into your repository, adapt it, and map it with `.gitattributes`. The questions
follow the [alean review vocabulary](https://github.com/STAIxBWLB/agent-lean/blob/ba7ab039f1bff42651c820fbe512cadf1f2bf7ae/plugin/skills/review/SKILL.md).
arev does not run alean.

Correctness, security, compatibility, the requested scope and coverage come first. This checklist never outranks
them, and never outranks an exception the repository documents (in REVIEW.md, AGENTS.md or a rule for the same path).

For each changed path this rule applies to, ask:

- Does the change duplicate an implementation that already exists in the repository?
- Does it add a dependency without a demonstrated need?
- Does it add an abstraction (a layer, option, wrapper or indirection) beyond the requested behavior?

Report a simplification only when you can name:

1. the location (path and line at the packet head);
2. a concrete replacement;
3. the behavior the replacement must preserve.

Omit a suggestion you cannot support with all three. Do not report a guard, check or fallback as removable unless you
verified that nothing depends on it.

A simplification alone is an advisory finding: term `compliance`, severity `advisory`, with a stable, issue-specific
id such as `compliance:duplicate-path-normalizer`. A tag like `shrink` belongs in the finding text only. Keep the
report format, the finding terms and categories, and the advisory cap (including a cap of zero) unchanged. A defect you
verify separately follows the normal blocking standard, under its own term.

Never turn a marker, a clone report, an uncertain call edge or a missing result directly into a finding. Read the
actual source, including code deleted at the merge base.

Optional manual confirmation, from the pinned repository root with full commit ids:

```sh
alean facts at FILE:LINE --rev HEAD_OID
alean facts callees NAME --in FILE --rev HEAD_OID
alean facts callers NAME --rev HEAD_OID
```

Treat ambiguous rows, omitted rows and lower bounds as stated. They are not proof that a caller is absent.
