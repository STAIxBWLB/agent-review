export const commands = [
  { name: "host", aliases: [], description: "Choose the reviewer host for a pull request and the model it will use, or keep a host out of rotation until its quota resets",
    syntax: "host --pr N --implementer ID [--hosts LIST] [--unavailable ID]... [--worktree] [--json] | host cooldown HOST (--until TIME|DURATION | --clear)" },
  { name: "packet", aliases: [], description: "Build a review packet",
    syntax: "packet [--pr N | --from A --to B | --commit C | --workspace | --files P...] [--profile code|paper|rubric|document|material] [--sources LABEL=PATH...] [--evidence FILE] [--contract FILE] [--keep-copy] [--json | --out DIR]" },
  { name: "rules", aliases: [], description: "Read the rules that apply to paths",
    syntax: "rules [check] <path...>" },
  { name: "import", aliases: [], description: "Import a legacy review report or build a packet from an ares study",
    syntax: "import --from ocr|brief FILE | --from ares STUDY --profile paper|material --out DIR [--keep-copy]" },
  { name: "export", aliases: [], description: "Export a recorded review or stream ledger events",
    syntax: "export (--to hub|markdown|ares [--head SHA] [--pr N|none] [--record ID] | --to jsonl (--all | --project ID) [--cursor C] [--limit N] [--with-text])" },
  { name: "run", aliases: [], description: "Run a read-only reviewer with optional alean hints, record its report, and optionally keep the Kimi session or Pi event stream",
    syntax: "run [--pr N] [--expect-base OID] [--expect-head OID] [--host ID] --implementer ID [--timeout MIN] [--checkout-timeout SEC] [--out DIR] [--keep-session] [--again] [--model ID] [--diagnostic DIR] [--lean]" },
  { name: "attempts", aliases: [], description: "Count reviewer attempts from a --diagnostic directory by host, with failure causes and elapsed time",
    syntax: "attempts DIR [--json]" },
  { name: "reviewers", aliases: [], description: "Show usage and first-review outcomes by recorded model, plus shared packet counts",
    syntax: "reviewers (--all | --project ID) [--since YYYY-MM-DD] [--json]" },
  { name: "checkouts", aliases: [], description: "List or remove retained reviewer checkouts",
    syntax: "checkouts (list | remove [--all] [PATH...] [--changed PATH]...) [--json]" },
  { name: "status", aliases: [], description: "Show implementation status" },
  { name: "record", aliases: [], description: "Validate a review report against the packet for its head and append it to the ledger",
    syntax: "record <report.json> [--implementer NAME] [--light] [--json]" },
  { name: "decide", aliases: [], description: "Record the person's decision and restart review rounds for a PR",
    syntax: 'decide --pr N --as redesign|narrow|split|continue --rationale TEXT' },
  { name: "resolve", aliases: [], description: "Settle a finding. Fixed and false_positive require evidence, deferred an issue",
    syntax: "resolve <finding-id> --as fixed|false_positive|accepted|deferred [--issue REF] [--evidence REF]... [--rationale TEXT] [--head SHA] [--pr N|none] [--record ID] [--json]" },
  { name: "show", aliases: [], description: "Show the recorded review for a head",
    syntax: "show [--head SHA] [--pr N|none] [--json]" },
  { name: "recurrence", aliases: [], description: "List semantic finding ids and categories that recur across pull requests in the local ledgers",
    syntax: "recurrence [--since YYYY-MM-DD] [--min N] [--json | --propose]" },
  { name: "evidence", aliases: [], description: "Request, attach or list evidence for unsupported claims",
    syntax: "evidence request [--head SHA] [--finding ID...] --out FILE | attach ID --reference FILE [--passage FILE] | list [--head SHA]" },
  { name: "gate", aliases: [], description: "Answer whether this exact head is reviewed, post the status with --post, or print why evidence is missing or stale with --inspect",
    syntax: "gate [--head SHA] [--pr N|none] [--post | --inspect] [--json]" },
  { name: "manifest", aliases: [], description: "Show the package version, MCP tools and command names",
    syntax: "manifest [--json]" },
  { name: "mcp", aliases: [], description: "Serve the review tools over MCP on stdio or a Unix socket", syntax: "mcp [--run DIR | --listen SOCKET [--idle-exit-ms N]]" },
  { name: "setup", aliases: [], description: "Set up a coding host or register the agent-console plugin",
    syntax: "setup <host|console> [--apply | --undo]" },
  { name: "--help", aliases: ["-h"], description: "Show usage" },
  { name: "--version", aliases: ["-v"], description: "Show version" },
] as const;

export type Command = typeof commands[number];

export function commandUsage(command: Command): string {
  return "syntax" in command ? `Usage: arev ${command.syntax}` : `Usage: arev ${command.name}`;
}

export function usage(): string {
  const labels = commands.map(({ name, aliases }) => [name, ...aliases].join(", "));
  const width = Math.max(...labels.map(label => label.length));
  const lines = commands.map(({ description }, index) =>
    `  ${labels[index]?.padEnd(width)}  ${description}`);
  return ["Usage: arev [command]", "", ...lines].join("\n");
}
