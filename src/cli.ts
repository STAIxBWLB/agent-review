import { EXIT, errorLine } from "@staix/cli-output";
import { name, version } from "../package.json";
import { commandUsage, commands, usage } from "./commands-table.ts";
import { setupCommand } from "./setup.ts";
import { mcpCommand, mcpManifest } from "./mcp.ts";
import { gateCommand } from "./gate.ts";
import { runCommand } from "./run.ts";
import { hostCommand } from "./host.ts";
import { checkoutsCommand } from "./checkouts.ts";
import { Refusal } from "./ledger.ts";
import { PacketUsageError, runPacket, runRules } from "./packet-cli.ts";
import { decideCommand, recordCommand, resolveCommand, showCommand } from "./record.ts";
import { importCommand } from "./import.ts";
import { exportCommand } from "./export.ts";
import { recurrenceCommand } from "./recurrence.ts";
import { evidenceCommand } from "./evidence.ts";
import { attemptsCommand } from "./attempts.ts";
import { reviewersCommand } from "./reviewers.ts";

function manifestCommand(_cwd: string, args: readonly string[]): number {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) {
    throw new PacketUsageError("Pass only --json to arev manifest.");
  }
  const manifest = { name, version, mcp: mcpManifest(), commands: commands.map(command => command.name) };
  if (args[0] === "--json") {
    console.log(JSON.stringify(manifest));
  } else {
    console.log([
      `${manifest.name} ${manifest.version}`,
      `MCP server: ${manifest.mcp.server} (shared Unix socket)`,
      `MCP environment keys: ${manifest.mcp.env.join(", ")}`,
      `MCP tools: ${manifest.mcp.tools.map(tool => typeof tool === "string" ? tool : tool.name).join(", ")}`,
      `Commands: ${manifest.commands.join(", ")}`,
    ].join("\n"));
  }
  return EXIT.ok;
}

type Runner = (cwd: string, args: readonly string[]) => number | void | Promise<number>;
const RUN = {
  host: hostCommand,
  run: runCommand,
  attempts: attemptsCommand,
  reviewers: reviewersCommand,
  checkouts: checkoutsCommand,
  packet: runPacket,
  rules: runRules,
  import: importCommand,
  export: exportCommand,
  record: recordCommand,
  resolve: resolveCommand,
  decide: decideCommand,
  show: showCommand,
  recurrence: recurrenceCommand,
  evidence: evidenceCommand,
  gate: gateCommand,
  manifest: manifestCommand,
  setup: setupCommand,
} as const satisfies Record<string, Runner>;
const dispatchable = (name: string): name is keyof typeof RUN => Object.hasOwn(RUN, name);

export async function main(args: readonly string[]): Promise<number> {
  const [first = "--help", ...extra] = args;
  const command = commands.find(({ name, aliases }) =>
    name === first || aliases.some(alias => alias === first));

  if (command && (command.name === "mcp" || dispatchable(command.name))) {
    if (extra.length === 1 && ["-h", "--help"].includes(extra[0]!)) {
      console.log(commandUsage(command));
      return EXIT.ok;
    }
    try {
      if (command.name === "mcp") return mcpCommand(extra);
      if (!dispatchable(command.name)) return EXIT.usage;
      const code = await RUN[command.name](process.cwd(), extra);
      return typeof code === "number" ? code : EXIT.ok;
    } catch (error) {
      for (const line of errorLine("arev", error instanceof Error ? error.message : "Command failed.", "", {
        tty: Boolean(process.stderr.isTTY),
        // A refusal states its own next step; only an unexpected failure has nothing to offer but the usage text.
        next: error instanceof Refusal ? error.next : `arev ${command.name} --help`,
      })) console.error(line);
      return error instanceof PacketUsageError ? EXIT.usage : EXIT.fail;
    }
  }

  if (!command || extra.length > 0) {
    for (const line of errorLine("arev", command ? `${command.name} takes no arguments` : "unknown command", "", {
      tty: Boolean(process.stderr.isTTY),
      next: "arev --help",
    })) console.error(line);
    return EXIT.usage;
  }

  switch (command.name) {
    case "--help":
      console.log(usage());
      break;
    case "--version":
      console.log(version);
      break;
    case "status":
      console.log("Packet and rules commands are available.");
      break;
  }
  return EXIT.ok;
}
