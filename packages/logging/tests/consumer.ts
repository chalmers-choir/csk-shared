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

// Browser entry points have no dependency on the server's logger/Hono.
import {
  browserAssetId,
  installBrowserErrorReporting,
  type BrowserErrorReport,
} from "@chalmers-choir/logging/browser";
import {
  browserErrorKinds,
  browserErrorPath,
  parseBrowserError,
} from "@chalmers-choir/logging/browser-contract";
const report: BrowserErrorReport = { kind: browserErrorKinds[0] };
assert.equal(browserErrorPath, "/api/browser-errors");
assert.deepEqual(parseBrowserError(report), report);
assert.equal(typeof browserAssetId("/assets/index-a.js"), "number");
const reporting = installBrowserErrorReporting();
reporting.report(new Error("safe to call without a browser"));
reporting.dispose();

// The non-Hono handler is usable by a framework route directly without Hono.
import { browserErrorHandler } from "@chalmers-choir/logging/browser-report";
const browserLines: string[] = [];
const handleBrowser = browserErrorHandler({
  origin: "https://example.com",
  logger: createLogger({
    service: "consumer",
    env: {},
    write: (line) => browserLines.push(line),
  }),
});
const response = await handleBrowser(
  new Request("https://example.com/api/browser-errors/", {
    method: "POST",
    headers: {
      Origin: "https://example.com",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(report),
  }),
);
assert.equal(response.status, 204);
assert.equal(JSON.parse(browserLines[0]!).msg, "browser.error");
