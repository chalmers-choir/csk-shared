# @chalmers-choir/logging

Writes a server application's logs to stdout as one JSON object per line, in the format every CSK application shares. The [application contract](https://github.com/chalmers-choir/.github/blob/main/docs/application-contract.md) says what applications must log and what they must never log. The package runs on Bun and Node.js, not in browsers.

## Installation

```bash
bun add --exact @chalmers-choir/logging
```

## Quick start

Create the application's logger once:

```typescript
import { createLogger } from "@chalmers-choir/logging";

export const log = createLogger({ service: "csk-example" });

log.info("groups.listed", { memberCount: 42 });
```

```json
{
  "level": "info",
  "time": "2026-12-20T10:30:00.000Z",
  "service": "csk-example",
  "environment": "production",
  "version": "1.8.2",
  "memberCount": 42,
  "msg": "groups.listed"
}
```

The output is a single line. It is spread out here to be readable. For readable output during development, add [pino-pretty](https://github.com/pinojs/pino-pretty) as a development dependency and pipe the server through it:

```json
"dev": "bun --watch src/main.ts | pino-pretty --colorize"
```

Put the pipe in the server's own script. A script that runs several at once adds a prefix to each line, which `pino-pretty` can't read.

## Usage

### Using validated runtime metadata

An application that already uses [`@chalmers-choir/runtime`](../runtime) can derive the service,
environment and version from its validated public metadata. Create a bootstrap logger first if startup
failures need logging, then use the runtime-aware logger for normal work:

```typescript
import { createLogger, logCrashes } from "@chalmers-choir/logging";
import { applicationRuntime } from "@chalmers-choir/runtime";

const bootstrap = createLogger({ service: "csk-bookie" });
logCrashes(bootstrap);
const runtime = applicationRuntime("csk-bookie");
const log = createLogger({ runtime: runtime.public });
```

The bootstrap form works without valid runtime configuration. The runtime-aware form picks only
`appId` (as `service`), `environment` and `version`; never put server settings or credentials in logs.
If both `service` and `runtime` are supplied, the application IDs must agree. Logging does not depend on
the runtime package or keep a mutable application-wide logger. The application decides where to create
and pass its normal logger.

### Writing entries

Keep `msg` constant and put values in fields, so entries can be found and counted:

```typescript
log.warn("delivery.retried", { deliveryId, attempts });
```

Log IDs and counts, never names, email addresses or credentials. A few common field names, such as `email`, `password` and `token`, are redacted in the entry and one level down. That catches mistakes, but not every one.

### Logging errors

Pass a caught error as `err`:

```typescript
log.error("delivery.failed", { deliveryId, err: error });
```

The entry holds the error's type, message, code, stack and causes. Database errors, and errors caused by one, are logged without their message, since it can repeat values from the query. The code still tells what went wrong.

### Logging crashes

Call `logCrashes` once, first thing when the server or job starts:

```typescript
import { logCrashes } from "@chalmers-choir/logging";

logCrashes(log);
```

An error that nothing caught is then logged as `app.crashed`, at `fatal`, and the process exits with code 1. Without it, the runtime prints the whole error outside the log format, with every object attached to it, which can include connection details. Don't use it in Next.js, which keeps its server running after such an error. Log those from `instrumentation.ts` instead.

### Audit events

```typescript
log.audit("auth.signed_in", { method: "hub", actorId });
```

Use `audit` for security and money events. They are written at `info` with `"audit": true`, whatever `LOG_LEVEL` is.

### Logging requests with Hono

Mount `requestLogger` before all other middleware:

```typescript
import { requestLogger } from "@chalmers-choir/logging/hono";
import { Hono } from "hono";

const app = new Hono().use(requestLogger(log));
```

Each answered request is logged as `request.completed` with its `method`, `route`, `status` and `durationMs`. `route` is the registered pattern, such as `/api/groups/:id`, because URLs can carry tokens. Successful `/api/health` requests and event streams are not logged.

Everything logged while handling a request carries the same `requestId`. It is also available as `c.var.requestId` and returned in `X-Request-ID`. A request that arrives with that header keeps its ID if it is at most 64 letters, digits, `-` or `_`.

### Calling another CSK application

Use `fetchWithRequestId` instead of `fetch`, so both applications log the same `requestId`:

```typescript
import { fetchWithRequestId } from "@chalmers-choir/logging";

await fetchWithRequestId(new URL("/api/website/concerts", bookieUrl));
```

It sends the current request's ID as `X-Request-ID`. Outside a request it works like `fetch`. Use plain `fetch` for services outside CSK.

### Logging background work

Give work outside a request its own ID:

```typescript
import { withLogContext } from "@chalmers-choir/logging";

await withLogContext({ requestId: crypto.randomUUID() }, () => cleanReceipts());
```

### Testing

Pass `write` to receive the lines, and `env` to be independent of the environment:

```typescript
const lines: string[] = [];
const log = createLogger({
  service: "test",
  env: {},
  write: (line) => lines.push(line),
});
```

## Configuration

| Variable      | Default                                         | Purpose                                                                        |
| ------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `LOG_LEVEL`   | `debug` in development and staging, else `info` | Least severe level written: `trace`, `debug`, `info`, `warn`, `error`, `fatal` |
| `ENVIRONMENT` | Left out                                        | Bootstrap: logged as `environment` when set                                    |
| `APP_VERSION` | `dev`                                           | Bootstrap: logged as `version`                                                 |

Runtime metadata takes precedence over the bootstrap environment and version fields. The default log level is
computed from the effective environment; `LOG_LEVEL` still overrides it. An unknown `LOG_LEVEL` stops the application at startup.
