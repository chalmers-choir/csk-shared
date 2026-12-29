import { afterAll, expect, test } from "bun:test";
import {
  answers,
  CheckError,
  createCheckRunner,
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

function fakeClock() {
  let wall = Date.UTC(2026, 0, 1);
  let monotonic = 0;
  return {
    now: () => wall,
    monotonicNow: () => monotonic,
    advance(ms: number) {
      wall += ms;
      monotonic += ms;
    },
    shiftWall(ms: number) {
      wall += ms;
    },
  };
}

test("on-demand rounds coalesce SMTP checks, preserve the observation time and reuse only until expiry", async () => {
  const clock = fakeClock();
  const work = Promise.withResolvers<void>();
  let calls = 0;
  const run = createCheckRunner(
    [
      {
        feature: "email",
        reuseMs: 1000,
        run: async () => {
          calls++;
          await work.promise;
        },
      },
    ],
    clock,
  );
  const first = run();
  const concurrent = run();
  expect(calls).toBe(1);
  clock.advance(50);
  const checkedAt = new Date(clock.now()).toISOString();
  work.resolve();
  const [a, b] = await Promise.all([first, concurrent]);
  expect(a).toEqual(b);
  expect(a).toEqual([
    {
      feature: "email",
      state: "ok",
      durationMs: expect.any(Number),
      checkedAt,
    },
  ]);
  clock.advance(999);
  clock.shiftWall(-5000); // Wall-clock changes must not extend reuse.
  expect(await run()).toEqual(a);
  expect(calls).toBe(1);
  clock.advance(1);
  expect(await run()).toMatchObject([
    { state: "ok", checkedAt: new Date(clock.now()).toISOString() },
  ]);
  expect(calls).toBe(2);
});

test("on-demand failures never cache arbitrary codes or error messages; off is separate", async () => {
  const clock = fakeClock();
  let calls = 0;
  const secret = "synthetic-token-do-not-return";
  const run = createCheckRunner(
    [
      {
        feature: "database",
        reuseMs: 60_000,
        run: async () => {
          calls++;
          throw new CheckError(secret);
        },
      },
      { feature: "email" },
      {
        feature: "storage",
        run: failing(
          Object.assign(new Error(secret), { code: "anotherSecret" }),
        ),
      },
    ],
    clock,
  );
  const result = await run();
  expect(result).toEqual([
    {
      feature: "database",
      state: "failed",
      durationMs: expect.any(Number),
      reason: "error",
      checkedAt: new Date(clock.now()).toISOString(),
    },
    {
      feature: "email",
      state: "off",
      checkedAt: new Date(clock.now()).toISOString(),
    },
    {
      feature: "storage",
      state: "failed",
      durationMs: expect.any(Number),
      reason: "error",
      checkedAt: new Date(clock.now()).toISOString(),
    },
  ]);
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(JSON.stringify(result)).not.toContain("anotherSecret");
  clock.advance(1);
  expect((await run())[0]?.checkedAt).toBe(new Date(clock.now()).toISOString());
  expect(calls).toBe(2);
});

test("timeout returns immediately, but a non-cooperative check is not restarted while still running", async () => {
  const clock = fakeClock();
  const stuck = Promise.withResolvers<void>();
  let calls = 0;
  let signalSeen: AbortSignal | undefined;
  let healthyCalls = 0;
  const run = createCheckRunner(
    [
      {
        feature: "email",
        timeoutMs: 15,
        run: async (signal) => {
          calls++;
          signalSeen = signal;
          if (calls === 1) await stuck.promise;
        },
      },
      {
        feature: "database",
        run: async () => {
          healthyCalls++;
        },
      },
    ],
    clock,
  );
  const [first, healthy] = await run();
  expect(first).toMatchObject({
    state: "failed",
    reason: "timeout",
    checkedAt: new Date(clock.now()).toISOString(),
  });
  expect(healthy?.state).toBe("ok");
  expect(signalSeen?.aborted).toBe(true);
  clock.advance(5000);
  const [later] = await run();
  expect(later).toEqual(first); // Timestamp stays stale; no repeated SMTP connection.
  expect(calls).toBe(1);
  expect(healthyCalls).toBe(2);
  stuck.resolve();
  await Bun.sleep(0);
  const [recovered] = await run();
  expect(recovered).toMatchObject({
    state: "ok",
    checkedAt: new Date(clock.now()).toISOString(),
  });
  expect(calls).toBe(2);
});

test("on-demand cooperative timeout aborts and can retry", async () => {
  let calls = 0;
  const run = createCheckRunner([
    {
      feature: "email",
      timeoutMs: 15,
      run: (signal) => {
        calls++;
        if (calls > 1) return Promise.resolve();
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      },
    },
  ]);
  expect(await run()).toMatchObject([{ state: "failed", reason: "timeout" }]);
  expect(await run()).toMatchObject([{ state: "ok" }]);
  expect(calls).toBe(2);
});

test("on-demand runner validates duplicate features and timing settings", () => {
  expect(() =>
    createCheckRunner([{ feature: "email" }, { feature: "email" }]),
  ).toThrow("feature");
  expect(() => createCheckRunner([{ feature: "private url" }])).toThrow(
    "feature",
  );
  expect(() => createCheckRunner([{ feature: "email", timeoutMs: 0 }])).toThrow(
    "timeoutMs",
  );
  expect(() => createCheckRunner([{ feature: "email", reuseMs: -1 }])).toThrow(
    "reuseMs",
  );
});

test("legacy scheduled reporting can share one runner with remote reads and retain local reasons", async () => {
  const work = Promise.withResolvers<void>();
  const reported = Promise.withResolvers<CheckResult[]>();
  const localResults: CheckResult[] = [];
  let smtpCalls = 0;
  let databaseCalls = 0;
  const runner = createCheckRunner([
    {
      feature: "email",
      reuseMs: 60_000,
      run: async () => {
        smtpCalls++;
        await work.promise;
        throw new CheckError("smtp_unavailable");
      },
    },
    {
      feature: "database",
      reuseMs: 60_000,
      run: async () => {
        databaseCalls++;
      },
    },
  ]);
  const remote = runner();
  const stop = reportChecks(
    runner,
    (result) => {
      localResults.push(result);
      if (localResults.length === 2) {
        stop();
        reported.resolve(localResults);
      }
    },
    { delayMs: 1, everyMs: 60_000 },
  );
  try {
    // Let the scheduled round start while the remote SMTP invocation is still outstanding.
    await Bun.sleep(5);
    expect(smtpCalls).toBe(1);
    expect(databaseCalls).toBe(1);
    work.resolve();
    const [remoteResults, logs] = await Promise.all([remote, reported.promise]);
    const durationMs =
      remoteResults[0]?.state === "failed" ? remoteResults[0].durationMs : -1;
    expect(remoteResults[0]).toMatchObject({
      state: "failed",
      reason: "error",
      checkedAt: expect.any(String),
    });
    expect(logs[0]).toEqual({
      feature: "email",
      state: "failed",
      reason: "smtp_unavailable",
      durationMs,
    });
    expect(logs[1]).toEqual({
      feature: "database",
      state: "ok",
      durationMs: expect.any(Number),
    });
    expect(smtpCalls).toBe(1);
    expect(databaseCalls).toBe(1);
  } finally {
    stop();
  }
});
