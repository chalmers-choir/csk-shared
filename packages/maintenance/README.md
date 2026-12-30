# @chalmers-choir/maintenance

Gives a Bun application a maintenance console, with menus for operators and the same commands for scripts. The package handles prompts, confirmation and exit codes, and supplies scoped remote-command, read-only diagnostic and feature-check primitives. Your application owns the operations, their configuration and who may run them.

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
  checkReuseMs,
  runChecks,
  smtpCheckPolicy,
  type Check,
} from "@chalmers-choir/maintenance/checks";

const checks: Check[] = [
  {
    feature: "database",
    run: () => database.execute("select 1"),
    reuseMs: checkReuseMs,
  },
  {
    feature: "website",
    run: answers("https://example.com/api/health"),
    reuseMs: checkReuseMs,
  },
  // Without `run`, the feature is reported as turned off.
  {
    feature: "email",
    run: mailer && (() => mailer.verify()),
    ...smtpCheckPolicy,
  },
];

// Once, in a command:
const results = await runChecks(checks);
```

A result has the `feature`, its `state` (`ok`, `failed` or `off`) and `durationMs`. A failure also has a `reason`: `timeout`, the error's code, such as `ECONNREFUSED`, or `error`. Error messages are left out, because they can contain credentials. Throw `new CheckError("keys_differ")` to give your own reason.

Checks run side by side, each for at most `timeoutMs`. They must not change anything or send messages.
For repeated checks, use `checkReuseMs` (15 seconds) for ordinary successful results and
`smtpCheckPolicy` (30 minutes on success, 5 minutes after failure) for SMTP authentication. The
opt-in fields `reuseMs` and `failureReuseMs` also support other durations. By default no results are
cached. `runChecks` always performs a new round, regardless of reuse settings.

### On-demand feature checks

Reuse the safe, read-only checks declared by the application, but instantiate the runner once at server startup:

```typescript
import { createCheckRunner } from "@chalmers-choir/maintenance/checks";

const readFeatureHealth = createCheckRunner(checks);
// Inside an app-owned, authorized diagnostics route:
const observations = await readFeatureHealth();
```

The runner schedules nothing between requests. Checks run side by side with their own timeouts. Concurrent
requests share each outstanding check. Results are cached individually in memory, with no background
refresh. Each observation has `checkedAt` (UTC ISO timestamp) from the actual outcome, and its
`reuseMs` is the reuse duration for that outcome (zero for an uncached failure or `off`). It does not
reset when a cached result is read. The collector can use that duration to allow for reuse independently
of the cadence of its own collection rounds. A failed check reports only `timeout` or `error`; raw
exception messages and codes stay out of the API. An absent check is `off`, not healthy.

If a check ignores abort and continues after its timeout, later requests receive that same timeout observation
with its original `checkedAt` until the underlying work settles. This keeps callers bounded and prevents a
pile-up of operations against an unavailable dependency. Checks should honor their abort signal.
Use one on-demand runner per server. While migrating, keep existing logs and avoid duplicate checks by
passing the _same runner_ to `reportChecks` instead of the original array:

```typescript
import { reportChecks } from "@chalmers-choir/maintenance/checks";

const stop = reportChecks(readFeatureHealth, (result) =>
  log.info("feature.checked", result),
);
```

Scheduled reporting shares the in-flight work and reuse cache with remote requests, while retaining its
original result shape and local reason codes. Calling `reportChecks(checks, ...)` with an array remains
independent; it also honors explicitly configured reuse durations. New integrations should use on-demand
polling, not independent timers. Do not replace independent alerts until the direct health polling path has
been verified.

### Describing read-only diagnostics

Use `@chalmers-choir/maintenance/diagnostics` for a small, explicit list of parameterless diagnostics that
an application chooses to expose. It does not discover or execute CLI commands, authorize requests or
provide an API route.

```typescript
import {
  describeDiagnostics,
  diagnosticResult,
  diagnosticUnavailable,
  type ReadDiagnosticDescriptor,
} from "@chalmers-choir/maintenance/diagnostics";

const diagnostics: ReadDiagnosticDescriptor[] = [
  {
    id: "storage",
    label: "Managed storage",
    description: "File and byte counts",
    effect: "read",
    environments: ["staging", "production"],
  },
];

// After authorizing discovery, use the application's validated deployment environment,
// never one selected by the caller.
const available = describeDiagnostics(diagnostics, "staging");

// After authorizing this particular read and checking its environment, call the app's
// existing read-only domain function and explicitly select safe values:
const result = diagnosticResult({ fileCount: 10, bytes: null });
```

Discovery returns only the metadata of explicit read-only entries for the selected deployment tier.
IDs are unique lowercase slugs, and parameters are empty. The application must verify the requested ID,
actual environment, scoped service/user authorization, read permission, execution bounds and audit outcome
before dispatching its own domain function. The same function can be called by a CLI command that formats
its result for humans. Do not expose CLI `run` callbacks, stdout, prompts, overrides, or a generic command runner.

The initial result shape accepts finite numbers, booleans and `null` for unknown metrics. It returns
`state: "ok"` or `"partial"` (when any metric is `null`), `checkedAt` and the selected `values`; use
`diagnosticUnavailable()` for a whole read that could not complete. This validates the shape, not the
sensitivity of the selected fields. Applications must choose safe static metadata and safe aggregate values,
not credentials, personal data, raw query results, object keys or error messages. Keep the original error
in sanitized application logs, not the returned result.

### Exposing remote maintenance commands

The application's CLI remains an independent emergency tool. CSK Ops discovers and invokes only
parameterless actions explicitly registered by the application using
`@chalmers-choir/maintenance/commands`. Reuse the underlying domain function, not a CLI callback,
console output, shell command or database query runner.

```typescript
import {
  createRemoteCommands,
  readRemoteCommandRequest,
} from "@chalmers-choir/maintenance/commands";

// Construct once per server process from its actual deployed runtime.
const commands = createRemoteCommands(
  runtime,
  [
    {
      id: "storage-cleanup",
      group: "Storage",
      label: "Clean managed storage",
      effect: "write",
      change: "Delete eligible non-live managed files",
      destructive: true,
      environments: ["development", "staging", "production"],
      parameters: [],
      metricKeys: ["deleted", "failed"],
      run: async () => {
        const { deleted, failed } = await files.cleanup();
        return {
          outcome: failed ? "partial" : "succeeded",
          values: { deleted, failed },
        };
      },
    },
  ],
  { audit: recordCommandAudit },
);

// GET catalog, after verifying the read scope:
const catalog = commands.catalog();
// POST execution, after verifying the exact command run scope:
const input = await readRemoteCommandRequest(request);
const result = await commands.execute(
  "storage-cleanup",
  input,
  verifiedServiceId,
);
```

The application must authorize catalog reads and the exact command scope independently, using the
verified service token and its own environment. The UI must authenticate and explicitly confirm the
human operator before requesting a write. The request has exactly `requestId` (a new UUID v4),
`expectedVersion` and `actorId` (a GitHub user ID asserted by Ops, written as `github:123`). Never
treat that assertion as a verified Hub user or use a service ID from the body. The synchronous audit
hook, required for write registrations, records the real verified service and asserted actor
separately. An audit failure before dispatch prevents execution.

The catalog excludes unregistered and off-tier commands. The reader bounds streamed JSON to 2 KiB
and five seconds. A rejected request throws `RemoteCommandRejection` with a safe reason and HTTP
status; authorization remains the application's responsibility. Accepted executions return only
the registered scalar metrics (finite numbers, booleans or null) and a safe outcome. A timeout,
exception or malformed result yields `unknown`, not proof that no changes occurred.

Requests with the same verified service and request ID share/replay the same execution, bound to
its command, version and actor. A conflicting request or a different request while the same command
is running is rejected. The response deadline is 20 seconds by default (up to 60); the command
remains locked until the actual operation settles. Up to 256 replay results per process are kept
for ten minutes after settlement; live or unexpired records are never evicted to make room. This
does not provide durable exactly-once execution across replicas or restarts. Keep operations
bounded and safe to repeat, and never automatically retry a write with an uncertain outcome.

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
