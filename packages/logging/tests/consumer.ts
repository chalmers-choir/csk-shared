import assert from "node:assert/strict";
import {
  createLogger,
  type LoggerOptions,
  fetchWithRequestId,
  logCrashes,
  withLogContext,
} from "@chalmers-choir/logging";

const lines: string[] = [];
const bootstrapOptions: LoggerOptions = {
  service: "consumer",
  env: { ENVIRONMENT: "production" },
  write: (line) => lines.push(line),
};
// Existing typed callers retain a required service string.
const service: string = bootstrapOptions.service;
assert.equal(service, "consumer");
const log = createLogger(bootstrapOptions);

withLogContext({ requestId: "r1" }, () =>
  log.error("example.failed", { err: new Error("failed") }),
);
// @ts-expect-error The logger owns the reserved names.
log.debug("example", { level: "info" });

assert.equal(lines.length, 1);
const entry = JSON.parse(lines[0]!);
assert.equal(entry.service, "consumer");
assert.equal(entry.requestId, "r1");
assert.equal(entry.err.message, "failed");

assert.equal(typeof fetchWithRequestId, "function");
assert.equal(typeof logCrashes, "function");

createLogger({ service: "consumer" }).info("consumer.finished");

// A standalone logging consumer can pass public runtime-shaped metadata without installing runtime.
const runtime = {
  appId: "csk-ops",
  environment: "staging",
  version: "2.0.0",
  cookieSecret: "example-only-secret",
} as const;
const runtimeLines: string[] = [];
const runtimeLog = createLogger({
  runtime,
  env: { ENVIRONMENT: "production", APP_VERSION: "old" },
  write: (line) => runtimeLines.push(line),
});
runtimeLog.debug("runtime.ready");
assert.equal(runtimeLines.length, 1);
const runtimeEntry = JSON.parse(runtimeLines[0]!);
assert.equal(runtimeEntry.service, "csk-ops");
assert.equal(runtimeEntry.environment, "staging");
assert.equal(runtimeEntry.version, "2.0.0");
assert.equal(runtimeEntry.level, "debug");
assert.equal(runtimeEntry.cookieSecret, undefined);
assert.equal(runtimeEntry.appId, undefined);
