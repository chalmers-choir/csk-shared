import assert from "node:assert/strict";
import {
  maintenance,
  targetLabel,
  type Command,
} from "@chalmers-choir/maintenance";
import { runChecks } from "@chalmers-choir/maintenance/checks";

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
