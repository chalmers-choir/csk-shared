import pino from "pino";
import { currentLogContext } from "./context";
import { serializeError } from "./error";

export { withLogContext } from "./context";
export { logCrashes } from "./crash";
export { fetchWithRequestId } from "./fetch";

type Reserved =
  | "time"
  | "level"
  | "msg"
  | "service"
  | "environment"
  | "version"
  | "audit";

/** Values that belong to one entry. The logger owns the reserved names. Pass a caught error as `err`. */
export type LogFields = { [name: string]: unknown } & {
  [name in Reserved]?: never;
};

type Log = (msg: string, fields?: LogFields) => void;

export type Logger = {
  trace: Log;
  debug: Log;
  info: Log;
  warn: Log;
  error: Log;
  fatal: Log;
  /** A security or money event: who did what. Written whatever `LOG_LEVEL` is. */
  audit: Log;
};

/** The public metadata produced by applicationRuntime; no server configuration is needed. */
export type RuntimeLogMetadata = Readonly<{
  appId: string;
  environment: "development" | "staging" | "production" | "test";
  version: string;
}>;

export type LoggerOptions = {
  /** The name of the application's repository, such as `csk-hub`. */
  service: string;
  /** Optional validated public metadata; its application ID must match service. */
  runtime?: RuntimeLogMetadata;
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Receives each line instead of stdout, for tests. */
  write?: (line: string) => void;
};

/** Supply runtime metadata instead of repeating the service name. */
export type RuntimeLoggerOptions = Omit<
  LoggerOptions,
  "service" | "runtime"
> & {
  runtime: RuntimeLogMetadata;
  service?: string;
};

/** A safety net for mistakes, not a licence to log these. */
const secrets = [
  "authorization",
  "cookie",
  "email",
  "password",
  "secret",
  "token",
  "accessToken",
  "refreshToken",
];

function defaultLevel(environment: string | undefined) {
  return environment === "development" || environment === "staging"
    ? "debug"
    : "info";
}

function logBindings(
  service: string | undefined,
  runtime: RuntimeLogMetadata | undefined,
  env: Record<string, string | undefined>,
) {
  if (runtime === undefined) {
    // Bootstrap logging must work before runtime configuration can be validated.
    return {
      service,
      environment: env.ENVIRONMENT || undefined,
      version: env.APP_VERSION || "dev",
    };
  }
  if (!runtime || typeof runtime !== "object")
    throw Error("Invalid runtime metadata");
  const { appId, environment, version } = runtime;
  if (typeof appId !== "string" || !appId || appId.trim() !== appId)
    throw Error("Invalid runtime appId");
  if (!["development", "staging", "production", "test"].includes(environment))
    throw Error("Invalid runtime environment");
  if (typeof version !== "string" || !version || version.trim() !== version)
    throw Error("Invalid runtime version");
  if (service !== undefined && service !== appId)
    throw Error("Logger service must match runtime appId");
  // Explicitly select the fields: never pass an application runtime/config object through to Pino.
  return { service: appId, environment, version };
}

export function createLogger({
  service,
  runtime,
  env = process.env,
  write,
}: LoggerOptions | RuntimeLoggerOptions): Logger {
  const base = logBindings(service, runtime, env);
  const options: pino.LoggerOptions = {
    level: env.LOG_LEVEL || defaultLevel(base.environment),
    base,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    serializers: { err: (error) => serializeError(error) },
    mixin: () => ({ ...currentLogContext() }),
    redact: secrets.flatMap((name) => [name, `*.${name}`]),
  };
  const output = write ? pino(options, { write }) : pino(options);
  const audit = output.child({ audit: true }, { level: "info" });

  return {
    trace: (msg, fields) => output.trace(fields ?? {}, msg),
    debug: (msg, fields) => output.debug(fields ?? {}, msg),
    info: (msg, fields) => output.info(fields ?? {}, msg),
    warn: (msg, fields) => output.warn(fields ?? {}, msg),
    error: (msg, fields) => output.error(fields ?? {}, msg),
    fatal: (msg, fields) => output.fatal(fields ?? {}, msg),
    audit: (msg, fields) => audit.info(fields ?? {}, msg),
  };
}
