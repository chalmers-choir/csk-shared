import assert from "node:assert/strict";
import {
  maintenance,
  targetLabel,
  type Command,
} from "@chalmers-choir/maintenance";
import {
  checkReuseMs,
  createCheckRunner,
  reportChecks,
  runChecks,
  smtpCheckPolicy,
} from "@chalmers-choir/maintenance/checks";
import {
  createRemoteCommands,
  readRemoteCommandRequest,
} from "@chalmers-choir/maintenance/commands";
import {
  describeDiagnostics,
  diagnosticResult,
  diagnosticUnavailable,
} from "@chalmers-choir/maintenance/diagnostics";

const calls: string[] = [];
const commands: Command[] = [
  {
    group: "Diagnostics",
    id: "status",
    label: "Check status",
    effect: "read",
    run: () => void calls.push("status"),
  },
  {
    group: "Maintenance",
    id: "cache clear",
    label: "Clear cache",
    effect: "write",
    change: "Regenerate pages",
    run: () => void calls.push("cache clear"),
  },
];
const target = targetLabel("http://localhost:3000", [], "staging.example.com");
const run = (...args: string[]) =>
  maintenance("Consumer", target, commands, { args });

assert.equal(await run("status"), 0);
assert.equal(await run("cache", "clear"), 2);
assert.equal(await run("cache", "clear", "--yes"), 0);
assert.deepEqual(calls, ["status", "cache clear"]);
assert.deepEqual(await runChecks([{ feature: "email" }]), [
  { feature: "email", state: "off" },
]);

const runHealth = createCheckRunner([
  { feature: "database", reuseMs: checkReuseMs, run: async () => {} },
  {
    feature: "email",
    ...smtpCheckPolicy,
    run: async () => {
      throw new Error("synthetic error");
    },
  },
]);
const [observation, email] = await runHealth();
assert.equal(observation?.state, "ok");
assert.equal(typeof observation?.checkedAt, "string");
assert.equal(observation?.reuseMs, 15_000);
assert.equal(email?.state, "failed");
assert.equal(email?.reuseMs, 300_000);
// The packed API accepts the same callable runner for scheduled reporting during migration.
reportChecks(runHealth, () => {}, { delayMs: 60_000 })();
const descriptors = describeDiagnostics(
  [
    {
      id: "storage",
      label: "Storage",
      description: "Managed storage counts",
      effect: "read",
      environments: ["staging"],
    },
  ],
  "staging",
);
assert.equal(descriptors.length, 1);
assert.deepEqual(descriptors[0]?.parameters, []);
assert.deepEqual(
  diagnosticResult({ count: 0, bytes: null }, () => 0),
  {
    state: "partial",
    checkedAt: "1970-01-01T00:00:00.000Z",
    values: { count: 0, bytes: null },
  },
);
assert.equal(diagnosticUnavailable().state, "unavailable");

const commandsApi = createRemoteCommands(
  { appId: "consumer", environment: "staging", version: "1.0.0" },
  [
    {
      id: "cleanup",
      group: "Storage",
      label: "Cleanup",
      effect: "write",
      change: "Delete eligible non-live files",
      destructive: true,
      environments: ["staging"],
      parameters: [],
      metricKeys: ["deleted", "failed"],
      run: () => ({ outcome: "succeeded", values: { deleted: 1, failed: 0 } }),
    },
  ],
  { audit: () => {} },
);
assert.equal(commandsApi.catalog().commands[0]?.id, "cleanup");
const commandRequest = await readRemoteCommandRequest(
  new Request("http://localhost/cleanup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: crypto.randomUUID(),
      expectedVersion: "1.0.0",
      actorId: "github:123",
    }),
  }),
);
const executed = await commandsApi.execute(
  "cleanup",
  commandRequest,
  "service",
);
assert.equal(executed.outcome, "succeeded");
assert.deepEqual("values" in executed ? executed.values : null, {
  deleted: 1,
  failed: 0,
});
