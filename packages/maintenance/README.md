# @chalmers-choir/maintenance

Interactive and scripted maintenance commands for Bun applications.

```sh
bun add --exact @chalmers-choir/maintenance
```

Import `maintenance`, `targetLabel` and the `Command` type from `@chalmers-choir/maintenance`.

Call `maintenance(appName, target, commands)` and assign its result to `process.exitCode`.
Use `targetLabel(origin, productionHosts, stagingHost)` for exact hostname matching.
The package uses Clack on a TTY and line input for `--simple`. Without a TTY or arguments it prints help.

Register each operation in the app's `cli.ts` with a stable `id`, task `group`, operator-facing
`label` and `run` handler. Return a numeric exit code or resolve without a value for success.
Throwing reports a generic failure and exits 1. Invalid scripted arguments exit 2.
For writes, supply an `effect` describing the change. The menu asks for confirmation and
scripts must pass a trailing `--yes`. Use `argument` for one non-secret positional value
with a name, prompt message and validator. The confirmation echoes that value.
Keep database queries, host lists and privileged job instructions in each app.
