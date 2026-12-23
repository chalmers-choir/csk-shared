import * as clack from "@clack/prompts";
import { simplePrompts } from "./simple-prompts";

const unknownTarget = "UNKNOWN — verify the target before making changes";
const recognizedTargets = ["PRODUCTION", "STAGING", "LOCAL"] as const;

export type Target = (typeof recognizedTargets)[number] | typeof unknownTarget;

export function targetLabel(
  origin: string | undefined,
  production: string[],
  staging: string,
): Target {
  const host = origin && URL.canParse(origin) ? new URL(origin).hostname : "";
  // An unset host setting must not match a missing origin.
  if (!host) return unknownTarget;
  if (production.includes(host)) return "PRODUCTION";
  if (host === staging) return "STAGING";
  if (host === "localhost" || host === "127.0.0.1") return "LOCAL";
  return unknownTarget;
}

interface CommandBase {
  group: string;
  id: string;
  label: string;
  argument?: {
    name: string;
    message: string;
    validate: (value: string | undefined) => string | undefined;
  };
  run: (value?: string) => Promise<number | void> | number | void;
}

export interface ReadCommand extends CommandBase {
  effect: "read";
}

export interface WriteCommand extends CommandBase {
  effect: "write";
  /** What the command changes, shown when asking for confirmation. */
  change: string;
}

export type Command = ReadCommand | WriteCommand;

export interface Options {
  /** Arguments after the script name. Defaults to those of the process. */
  args?: readonly string[];
  /**
   * Receives what a command threw. The error may hold sensitive details, so
   * the package never prints it. The command's argument is not passed along.
   */
  onError?: (
    error: unknown,
    command: { id: string; label: string },
  ) => Promise<void> | void;
}

const allowUnknown = "--allow-unknown-target";

// Types alone do not protect callers that widen or cast their commands.
function validateCommands(commands: readonly Command[]) {
  const ids = new Set<string>();
  for (const cmd of commands) {
    const name = `Command ${JSON.stringify(cmd.id)}`;
    if (!/^[^\s-]\S*( [^\s-]\S*)*$/.test(cmd.id))
      throw new Error(
        `${name} needs an ID of words separated by single spaces, without leading hyphens`,
      );
    if (ids.has(cmd.id)) throw new Error(`${name} is registered twice`);
    ids.add(cmd.id);
    if (cmd.effect !== "read" && cmd.effect !== "write")
      throw new Error(`${name} must have the effect "read" or "write"`);
    if (cmd.effect === "write" && !cmd.change?.trim())
      throw new Error(`${name} must describe its change`);
  }
}

export async function maintenance(
  app: string,
  target: Target,
  commands: readonly Command[],
  { args: input = process.argv.slice(2), onError }: Options = {},
) {
  validateCommands(commands);
  const recognized = recognizedTargets.some((label) => label === target);
  const banner = `${app} · ${process.env.APP_VERSION ?? "dev"} · ${target}`;
  const overrideHint = `Check the app's origin setting, or run the scripted command with ${allowUnknown} --yes.`;

  function help() {
    console.log(banner);
    console.log(
      "bun cli.ts (interactive terminal) or bun cli.ts --simple (numbered menu)",
    );
    for (const cmd of commands) {
      const usage =
        cmd.id +
        (cmd.argument ? " " + cmd.argument.name : "") +
        (cmd.effect === "write" ? " --yes" : "");
      console.log(`bun cli.ts ${usage} — ${cmd.label}`);
    }
    if (!recognized) console.log(`Changes are blocked. ${overrideHint}`);
  }

  function reportBlocked(cmd: Command) {
    console.error(
      `${cmd.label} is blocked because the target is unknown. ${overrideHint}`,
    );
  }

  async function execute(cmd: Command, value?: string) {
    try {
      return (await cmd.run(value)) ?? 0;
    } catch (error) {
      console.error(
        `${cmd.label} failed. Check service status and configuration.`,
      );
      try {
        await onError?.(error, { id: cmd.id, label: cmd.label });
      } catch {
        console.error("The error could not be logged.");
      }
      return 1;
    }
  }

  async function menu({
    intro,
    outro,
    select,
    text,
    confirm,
  }: typeof clack | ReturnType<typeof simplePrompts>) {
    intro(banner);
    const groups = [...new Set(commands.map((cmd) => cmd.group))];
    while (true) {
      const group = await select({
        message: "Maintenance menu",
        options: [...groups, "Exit"].map((value) => ({ value, label: value })),
      });
      if (clack.isCancel(group) || group === "Exit") break;
      const entries = commands.filter((cmd) => cmd.group === group);
      const id = await select({
        message: group,
        options: [
          ...entries.map((cmd) => ({ value: cmd.id, label: cmd.label })),
          { value: "--back", label: "Back" },
        ],
      });
      const cmd = entries.find((entry) => entry.id === id);
      if (!cmd) continue;
      if (cmd.effect === "write" && !recognized) {
        reportBlocked(cmd);
        continue;
      }
      const value = cmd.argument ? await text(cmd.argument) : undefined;
      if (clack.isCancel(value) || (cmd.argument && !value)) continue;
      if (
        cmd.effect === "write" &&
        (await confirm({
          message: `${target} · ${cmd.change}${value ? " for " + value : ""}?`,
          initialValue: false,
        })) !== true
      )
        continue;
      await execute(cmd, value);
    }
    outro("Console closed.");
  }

  const args = [...input];
  if (args.length === 1 && args[0] === "--simple") {
    const prompts = simplePrompts();
    try {
      await menu(prompts);
    } catch (error) {
      if (error !== prompts.end) throw error;
      console.log("Console closed.");
    } finally {
      prompts.close();
    }
    return 0;
  }
  if (!args.length && process.stdin.isTTY && process.stdout.isTTY) {
    await menu(clack);
    return 0;
  }
  if (!args.length || args[0] === "--help") {
    help();
    return 0;
  }
  const confirmed = args.at(-1) === "--yes";
  if (confirmed) args.pop();
  const override = confirmed && args.at(-1) === allowUnknown;
  if (override) args.pop();
  const cmd = commands.find(
    (entry) =>
      (entry.effect === "write") === confirmed &&
      entry.id === (entry.argument ? args.slice(0, -1) : args).join(" "),
  );
  const value = cmd?.argument ? args.at(-1) : undefined;
  if (!cmd || (cmd.argument && (!value || cmd.argument.validate(value)))) {
    help();
    return 2;
  }
  console.log(banner);
  if (cmd.effect === "write" && !recognized && !override) {
    reportBlocked(cmd);
    return 1;
  }
  return execute(cmd, value);
}
