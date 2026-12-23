import { afterAll, expect, test } from "bun:test";
import {
  answers,
  CheckError,
  reportChecks,
  runChecks,
  type CheckResult,
} from "../src/checks";

const server = Bun.serve({
  port: 0,
  fetch: (request) =>
    new Response("body", {
      status: new URL(request.url).pathname === "/ok" ? 200 : 503,
    }),
});
afterAll(() => server.stop(true));

const failing = (error: unknown) => () => Promise.reject(error);

test("reports what works, fails and is turned off", async () => {
  const secret = "postgres://user:secret@database";
  const wrapped = new Error(secret, {
    cause: Object.assign(new Error(secret), { code: "28P01" }),
  });
  const results = await runChecks([
    { feature: "ok", run: async () => {} },
    { feature: "off" },
    { feature: "code", run: failing(wrapped) },
    { feature: "message", run: failing(new Error(secret)) },
    {
      feature: "unsafe-code",
      run: failing(Object.assign(new Error(), { code: secret })),
    },
    { feature: "own", run: failing(new CheckError("keys_differ")) },
    {
      feature: "throws",
      run: () => {
        throw new CheckError("sync");
      },
    },
  ]);
  const durationMs = expect.any(Number);
  const failed = (feature: string, reason: string) => ({
    feature,
    state: "failed" as const,
    durationMs,
    reason,
  });
  expect(results).toEqual([
    { feature: "ok", state: "ok", durationMs },
    { feature: "off", state: "off" },
    failed("code", "28P01"),
    failed("message", "error"),
    failed("unsafe-code", "error"),
    failed("own", "keys_differ"),
    failed("throws", "sync"),
  ]);
  expect(JSON.stringify(results)).not.toContain("secret");
});

test("gives up on a check that hangs, and aborts it", async () => {
  let aborted = false;
  const results = await runChecks([
    {
      feature: "hangs",
      timeoutMs: 20,
      run: (signal) =>
        new Promise((_, reject) => {
          signal.onabort = () => {
            aborted = true;
            reject(new Error("aborted"));
          };
        }),
    },
    { feature: "ok", run: async () => {} },
  ]);
  expect(results).toMatchObject([
    { state: "failed", reason: "timeout" },
    { state: "ok" },
  ]);
  expect(aborted).toBe(true);
});

test("checks that an address answers", async () => {
  expect(
    await runChecks([
      { feature: "up", run: answers(new URL("/ok", server.url)) },
      { feature: "down", run: answers(new URL("/down", server.url)) },
      { feature: "closed", run: answers("http://127.0.0.1:1") },
    ]),
  ).toMatchObject([
    { state: "ok" },
    { state: "failed", reason: "http_503" },
    { state: "failed", reason: expect.stringMatching(/^\w+$/) },
  ]);
});

test("reports every round until stopped, and reuses only successes", async () => {
  const runs = { reused: 0, retried: 0 };
  const reported: CheckResult[] = [];
  const { promise, resolve } = Promise.withResolvers<void>();
  const stop = reportChecks(
    [
      {
        feature: "reused",
        reuseMs: 60_000,
        run: async () => runs.reused++,
      },
      {
        feature: "retried",
        reuseMs: 60_000,
        run: async () => {
          runs.retried++;
          throw new CheckError("down");
        },
      },
    ],
    (result) => {
      reported.push(result);
      if (reported.length === 6) {
        stop();
        resolve();
      }
    },
    { everyMs: 1, delayMs: 1 },
  );
  await promise;
  await Bun.sleep(20);
  expect(runs).toEqual({ reused: 1, retried: 3 });
  expect(reported.map((result) => result.state)).toEqual([
    "ok",
    "failed",
    "ok",
    "failed",
    "ok",
    "failed",
  ]);
});
