# @chalmers-choir/maintenance

Gives a Bun application a maintenance console, with menus for operators and the same commands for scripts. The package handles prompts, confirmation and exit codes. Your application owns the operations, their configuration and who may run them.

## Installation

```bash
bun add --exact @chalmers-choir/maintenance
```

## Quick start

Create `cli.ts` in your application:

```typescript
import {
  maintenance,
  targetLabel,
  type Command,
} from "@chalmers-choir/maintenance";

const commands: Command[] = [
  {
    group: "Diagnostics",
    id: "health",
    label: "Check application health",
    effect: "read",
    run: async () => {
      const response = await fetch("http://127.0.0.1:3000/api/health");
      if (!response.ok) return 1;
      console.log("Application is healthy");
    },
  },
  {
    group: "Maintenance",
    id: "cache clear",
    label: "Clear application cache",
    effect: "write",
    change: "Regenerate every page on the next request",
    run: () => {
      console.log("Cache cleared");
    },
  },
];

const target = targetLabel(
  process.env.APP_URL,
  ["app.example.com"],
  "staging.app.example.com",
);

process.exitCode = await maintenance("My application", target, commands);
```

Try it against a local target:

```bash
APP_URL=http://localhost:3000 bun cli.ts
APP_URL=http://localhost:3000 bun cli.ts cache clear --yes
```

The first command opens the menu. The second prints `Cache cleared` and exits with 0.

## Usage

### Running commands

| Command                        | Result                                              |
| ------------------------------ | --------------------------------------------------- |
| `bun cli.ts`                   | Interactive menu, or help when there is no terminal |
| `bun cli.ts --simple`          | Numbered menu for consoles that cannot draw it      |
| `bun cli.ts --help`            | Every command with its scripted form                |
| `bun cli.ts health`            | Runs a read command                                 |
| `bun cli.ts cache clear --yes` | Runs a write command                                |

### Registering commands

Every command states its `effect`:

- `"read"` runs immediately.
- `"write"` also needs a `change`, which describes the consequence. The menu asks for confirmation and scripts must pass `--yes`.

`run` returns an exit code, or nothing for success. IDs must be unique, since scripts depend on them.

### Accepting an argument

A command can take one value:

```typescript
const revokeSessions: Command = {
  group: "Owner",
  id: "owner revoke-sessions",
  label: "Revoke sessions",
  effect: "write",
  change: "Sign the owner out on all devices",
  argument: {
    name: "EMAIL",
    message: "Owner email",
    validate: (value) =>
      value?.includes("@") ? undefined : "Enter an email address",
  },
  run: (email) => {
    console.log(`Revoked sessions for ${email}`);
  },
};
```

Run it with `bun cli.ts owner revoke-sessions owner@example.com --yes`. The confirmation repeats the value, so never use an argument for a secret.

### Logging errors

When a command throws, the operator sees a generic message, because errors can contain credentials or personal data. Pass `onError` to record more:

```typescript
process.exitCode = await maintenance("My application", target, commands, {
  onError: (error, command) => {
    const type = error instanceof Error ? error.name : "unknown";
    console.error(JSON.stringify({ event: "maintenance", ...command, type }));
  },
});
```

`onError` receives the original error. Remove sensitive details before logging it.

### Checking features

`@chalmers-choir/maintenance/checks` tests whether the features an application depends on work. Use the same checks in a maintenance command and in the running application:

```typescript
import {
  answers,
  reportChecks,
  runChecks,
  type Check,
} from "@chalmers-choir/maintenance/checks";

const checks: Check[] = [
  { feature: "database", run: () => database.execute("select 1") },
  { feature: "website", run: answers("https://example.com/api/health") },
  // Without `run`, the feature is reported as turned off.
  { feature: "email", run: mailer && (() => mailer.verify()) },
];

// Once, in a command:
const results = await runChecks(checks);

// Every 5 minutes, in the application:
const stop = reportChecks(checks, (result) =>
  log.info("feature.checked", result),
);
```

A result has the `feature`, its `state` (`ok`, `failed` or `off`) and `durationMs`. A failure also has a `reason`: `timeout`, the error's code, such as `ECONNREFUSED`, or `error`. Error messages are left out, because they can contain credentials. Throw `new CheckError("keys_differ")` to give your own reason.

Checks run side by side, each for at most `timeoutMs`. They must not change anything or send messages. Set `reuseMs` on one that shouldn't run every round, such as signing in to a mail server. Then `reportChecks` repeats a successful result for that long.

### Testing commands

Pass `args` to run a command without changing `process.argv`:

```typescript
const code = await maintenance("My application", "LOCAL", commands, {
  args: ["cache", "clear", "--yes"],
});
```

## Configuration

`targetLabel(origin, productionHosts, stagingHost)` identifies the environment from the application's URL. Hostnames must match exactly.

| Label        | Hostname                               |
| ------------ | -------------------------------------- |
| `PRODUCTION` | One of `productionHosts`               |
| `STAGING`    | `stagingHost`                          |
| `LOCAL`      | `localhost` or `127.0.0.1`             |
| `UNKNOWN …`  | Anything else, or a missing or bad URL |

The console also shows `APP_VERSION` from the environment, or `dev`.

### Unknown targets

Write commands are blocked when the target is unknown. Correct the application's URL setting first. To proceed anyway, an operator can override the block for a single scripted command:

```bash
bun cli.ts cache clear --allow-unknown-target --yes
```

The menus have no override.

## Reference

### `maintenance(app, target, commands, options?)`

Resolves to an exit code. It throws before running anything if a command has a duplicate or malformed ID, no valid `effect`, or a write without a `change`.

| Option    | Default                 | Purpose                                                      |
| --------- | ----------------------- | ------------------------------------------------------------ |
| `args`    | `process.argv.slice(2)` | Arguments to run                                             |
| `onError` | None                    | Receives the thrown error and the command's `id` and `label` |

| Exit code | Meaning                                                        |
| --------- | -------------------------------------------------------------- |
| 0         | Success, help, or a closed menu                                |
| 1         | The command threw, or a write to an unknown target was blocked |
| 2         | Unknown command, invalid argument or missing `--yes`           |
| Other     | Returned by the command                                        |

Exported types are `Command`, `ReadCommand`, `WriteCommand`, `Options` and `Target`.

### Upgrading from 0.1

- Add `effect: "read"` to commands without an `effect`.
- For the others, move the description to `change` and set `effect: "write"`.
- Annotate command arrays with `Command[]`, so TypeScript keeps the literal values.
- Check that every environment where you run writes has a recognized URL.
