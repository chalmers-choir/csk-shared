import assert from "node:assert/strict";
import {
  createLogger,
  fetchWithRequestId,
  logCrashes,
  withLogContext,
} from "@chalmers-choir/logging";

const lines: string[] = [];
const log = createLogger({
  service: "consumer",
  env: { ENVIRONMENT: "production" },
  write: (line) => lines.push(line),
});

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
