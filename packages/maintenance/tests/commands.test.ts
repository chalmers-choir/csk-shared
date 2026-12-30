import { expect, test } from "bun:test";
import {
  createRemoteCommands,
  readRemoteCommandRequest,
  type RemoteCommand,
  type RemoteCommandAudit,
  type RemoteCommandRequest,
  type RemoteCommandResult,
} from "../src/commands";

const runtime = {
  appId: "test-app",
  environment: "staging",
  version: "1.2.3",
} as const;

const succeeded = {
  outcome: "succeeded",
  values: { deleted: 2, failed: 0 },
} as const;

function cleanup(overrides: Partial<RemoteCommand> = {}): RemoteCommand {
  return {
    id: "storage-cleanup",
    group: "Storage",
    label: "Clean managed storage",
    effect: "write",
    change: "Delete eligible non-live managed files",
    destructive: true,
    environments: ["development", "staging", "production"],
    parameters: [],
    metricKeys: ["deleted", "failed"],
    run: async () => succeeded,
    ...overrides,
  };
}

function input(
  overrides: Partial<RemoteCommandRequest> = {},
): RemoteCommandRequest {
  return {
    requestId: crypto.randomUUID(),
    expectedVersion: runtime.version,
    actorId: "github:12345",
    ...overrides,
  };
}

const audit = () => {};

test("catalog exposes static metadata only for the actual environment", () => {
  const commands = createRemoteCommands(
    runtime,
    [
      cleanup(),
      cleanup({
        id: "production-only",
        environments: ["production"],
      }),
      {
        id: "read-counts",
        label: "Read counts",
        group: "Storage",
        effect: "read",
        destructive: false,
        environments: ["staging"],
        parameters: [],
        metricKeys: ["count"],
        run: () => ({ outcome: "succeeded", values: { count: 5 } }),
      },
    ],
    { audit },
  );
  const catalog = commands.catalog();
  expect(catalog.runtime).toEqual(runtime);
  expect(catalog.commands.map((command) => command.id)).toEqual([
    "storage-cleanup",
    "read-counts",
  ]);
  expect(catalog.commands[0]).toEqual({
    id: "storage-cleanup",
    label: "Clean managed storage",
    group: "Storage",
    effect: "write",
    change: "Delete eligible non-live managed files",
    destructive: true,
    environments: ["development", "staging", "production"],
    parameters: [],
    metricKeys: ["deleted", "failed"],
  });
  expect(catalog.commands[0]).not.toHaveProperty("run");
  expect(catalog.commands[0]).not.toHaveProperty("timeoutMs");
});

test("registration validates command metadata, bounds and effect", () => {
  expect(() => createRemoteCommands(runtime, [cleanup()])).toThrow("audit");
  expect(() =>
    createRemoteCommands(runtime, [cleanup(), cleanup()], { audit }),
  ).toThrow("Duplicate");
  for (const override of [
    { id: "../shell" },
    { change: "" },
    { environments: [] },
    { metricKeys: ["deleted", "deleted"] },
    { metricKeys: ["not allowed"] },
    { timeoutMs: 60_001 },
    { effect: "read" },
    { label: "Unsafe\nlabel" },
  ] satisfies Partial<RemoteCommand>[]) {
    expect(() =>
      createRemoteCommands(runtime, [cleanup(override)], { audit }),
    ).toThrow("Invalid");
  }
  expect(() =>
    createRemoteCommands(runtime, [cleanup()], { audit, capacity: 257 }),
  ).toThrow("limits");
});

test("rejects invalid or stale requests before executing and writes audit identity separately", async () => {
  let calls = 0;
  const events: RemoteCommandAudit[] = [];
  const commands = createRemoteCommands(
    runtime,
    [
      cleanup({
        run: async () => {
          calls++;
          return succeeded;
        },
      }),
      cleanup({ id: "production-only", environments: ["production"] }),
    ],
    { audit: (event) => void events.push(event), now: () => 0 },
  );
  const request = input();
  for (const malformed of [
    { ...request, clientId: "forged-client" },
    { ...request, arguments: [] },
    { ...request, actorId: "hub:12345" },
    { ...request, requestId: "not-a-uuid" },
    { ...request, expectedVersion: "" },
    null,
  ]) {
    await expect(
      commands.execute("storage-cleanup", malformed, "verified-client"),
    ).rejects.toMatchObject({ status: 400, reason: "invalid-request" });
  }
  await expect(
    commands.execute("storage-cleanup", request, ""),
  ).rejects.toMatchObject({ status: 400, reason: "invalid-request" });
  await expect(
    commands.execute(
      "storage-cleanup",
      input({ expectedVersion: "1.2.2" }),
      "verified-client",
    ),
  ).rejects.toMatchObject({ status: 409, reason: "version-mismatch" });
  for (const id of ["unknown", "production-only"]) {
    await expect(
      commands.execute(id, request, "verified-client"),
    ).rejects.toMatchObject({ status: 404, reason: "not-found" });
  }
  expect(calls).toBe(0);
  expect(events).toEqual([]);

  const result = await commands.execute(
    "storage-cleanup",
    request,
    "verified-client",
  );
  expect(result).toEqual({
    runtime,
    commandId: "storage-cleanup",
    requestId: request.requestId,
    startedAt: "1970-01-01T00:00:00.000Z",
    reportedAt: "1970-01-01T00:00:00.000Z",
    ...succeeded,
  });
  const expected = {
    runtime,
    commandId: "storage-cleanup",
    requestId: request.requestId,
    verifiedServiceId: "verified-client",
    assertedActorId: request.actorId,
    effect: "write" as const,
    occurredAt: "1970-01-01T00:00:00.000Z",
  };
  expect(events).toEqual([
    { ...expected, phase: "started" },
    { ...expected, phase: "reported", outcome: "succeeded" },
  ]);
  expect(calls).toBe(1);
});

test("same service and request coalesce; changed identity, command or version cannot reuse it", async () => {
  const work = Promise.withResolvers<RemoteCommandResult>();
  let calls = 0;
  let reports = 0;
  const commands = createRemoteCommands(
    runtime,
    [
      cleanup({
        run: () => {
          calls++;
          return work.promise;
        },
      }),
      cleanup({ id: "another-command" }),
    ],
    { audit: (event) => void (reports += event.phase === "reported" ? 1 : 0) },
  );
  const request = input();
  const first = commands.execute("storage-cleanup", request, "service-a");
  const duplicate = commands.execute("storage-cleanup", request, "service-a");
  for (const different of [
    { ...request, actorId: "github:42" },
    { ...request, expectedVersion: "1.2.4" },
  ]) {
    await expect(
      commands.execute("storage-cleanup", different, "service-a"),
    ).rejects.toMatchObject({ status: 409, reason: "request-conflict" });
  }
  await expect(
    commands.execute("another-command", request, "service-a"),
  ).rejects.toMatchObject({ status: 409, reason: "request-conflict" });
  await expect(
    commands.execute("storage-cleanup", request, "service-b"),
  ).rejects.toMatchObject({ status: 409, reason: "busy" });
  await expect(
    commands.execute("storage-cleanup", input(), "service-a"),
  ).rejects.toMatchObject({ status: 409, reason: "busy" });
  work.resolve(succeeded);
  const result = await first;
  expect(await duplicate).toEqual(result);
  expect(
    await commands.execute("storage-cleanup", request, "service-a"),
  ).toEqual(result);
  expect(calls).toBe(1);
  expect(reports).toBe(1);

  // IDs are scoped to a verified service, not to the asserted operator.
  expect(
    await commands.execute("storage-cleanup", request, "service-b"),
  ).toMatchObject(succeeded);
  expect(calls).toBe(2);
  expect(reports).toBe(2);
});

test("does not evict an unexpired replay record when capacity is reached", async () => {
  let time = 0;
  let calls = 0;
  const commands = createRemoteCommands(
    runtime,
    [
      cleanup({
        run: () => {
          calls++;
          return succeeded;
        },
      }),
    ],
    { audit, capacity: 1, retentionMs: 10, monotonicNow: () => time },
  );
  const request = input();
  const original = await commands.execute(
    "storage-cleanup",
    request,
    "service",
  );
  time = 9;
  await expect(
    commands.execute("storage-cleanup", input(), "service"),
  ).rejects.toMatchObject({ status: 503, reason: "capacity" });
  expect(await commands.execute("storage-cleanup", request, "service")).toEqual(
    original,
  );
  expect(calls).toBe(1);
  time = 10;
  await commands.execute("storage-cleanup", input(), "service");
  expect(calls).toBe(2);
});

test("timeout returns unknown and keeps the slot until actual work settles", async () => {
  let time = 0;
  let calls = 0;
  const stopped = Promise.withResolvers<RemoteCommandResult>();
  const events: RemoteCommandAudit[] = [];
  const commands = createRemoteCommands(
    runtime,
    [
      cleanup({
        timeoutMs: 10,
        run: () => (++calls === 1 ? stopped.promise : succeeded),
      }),
    ],
    {
      audit: (event) => void events.push(event),
      retentionMs: 20,
      monotonicNow: () => time,
    },
  );
  const request = input();
  const result = await commands.execute("storage-cleanup", request, "service");
  expect(result.outcome).toBe("unknown");
  expect(result).not.toHaveProperty("values");
  time = 100;
  expect(await commands.execute("storage-cleanup", request, "service")).toEqual(
    result,
  );
  await expect(
    commands.execute("storage-cleanup", input(), "service"),
  ).rejects.toMatchObject({ status: 409, reason: "busy" });
  expect(calls).toBe(1);
  stopped.resolve(succeeded);
  await Bun.sleep(0);
  // A late completion cannot transform an already reported uncertain outcome.
  expect(await commands.execute("storage-cleanup", request, "service")).toEqual(
    result,
  );
  expect(
    await commands.execute("storage-cleanup", input(), "service"),
  ).toMatchObject(succeeded);
  expect(calls).toBe(2);
  expect(
    events.map((event) => [
      event.phase,
      event.phase === "reported" && event.outcome,
    ]),
  ).toEqual([
    ["started", false],
    ["reported", "unknown"],
    ["started", false],
    ["reported", "succeeded"],
  ]);
});

test("unsafe results or thrown errors become unknown with no output or exception", async () => {
  const secret = "synthetic-private-data";
  for (const run of [
    () => {
      throw new Error(secret);
    },
    () => ({ outcome: "succeeded", values: { deleted: 1, failed: secret } }),
    () => ({ outcome: "succeeded", values: { deleted: 1, failed: 0, secret } }),
    () => ({ outcome: "succeeded", values: { deleted: Infinity, failed: 0 } }),
    () => ({ outcome: "succeeded", values: { deleted: 1 }, extra: secret }),
  ]) {
    const commands = createRemoteCommands(
      runtime,
      [cleanup({ run: run as RemoteCommand["run"] })],
      { audit },
    );
    const result = await commands.execute(
      "storage-cleanup",
      input(),
      "service",
    );
    expect(result.outcome).toBe("unknown");
    expect(result).not.toHaveProperty("values");
    expect(JSON.stringify(result)).not.toContain(secret);
  }

  const partial = {
    outcome: "partial",
    values: { deleted: 1, failed: null, ok: false },
  } as const;
  const commands = createRemoteCommands(
    runtime,
    [cleanup({ metricKeys: ["deleted", "failed", "ok"], run: () => partial })],
    { audit },
  );
  expect(
    await commands.execute("storage-cleanup", input(), "service"),
  ).toMatchObject(partial);
});

test("the start audit is mandatory; a post-execution logging failure cannot undo the result", async () => {
  let calls = 0;
  const command = cleanup({
    run: () => {
      calls++;
      return succeeded;
    },
  });
  const blocked = createRemoteCommands(runtime, [command], {
    audit: () => {
      throw new Error("private log failure");
    },
  });
  await expect(
    blocked.execute("storage-cleanup", input(), "service"),
  ).rejects.toMatchObject({ status: 503, reason: "audit-unavailable" });
  expect(calls).toBe(0);
  const reported = createRemoteCommands(runtime, [command], {
    audit: (event) => {
      if (event.phase === "reported") throw new Error("private log failure");
    },
  });
  expect(
    await reported.execute("storage-cleanup", input(), "service"),
  ).toMatchObject(succeeded);
  expect(calls).toBe(1);
});

function request(
  body: BodyInit,
  headers: HeadersInit = { "content-type": "application/json" },
) {
  return new Request("http://localhost/api/ops/maintenance/storage-cleanup", {
    method: "POST",
    headers,
    body,
  });
}

test("streamed JSON reader bounds size and validates the exact envelope", async () => {
  const envelope = input();
  const encoded = new TextEncoder().encode(JSON.stringify(envelope));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded.subarray(0, 10));
      controller.enqueue(encoded.subarray(10));
      controller.close();
    },
  });
  expect(await readRemoteCommandRequest(request(stream))).toEqual(envelope);
  for (const invalid of [
    request(JSON.stringify({ ...envelope, arguments: [] })),
    request(JSON.stringify(envelope), { "content-type": "text/plain" }),
    request(JSON.stringify(envelope), {
      "content-type": "application/json",
      "content-length": "2049",
    }),
    request(new Uint8Array([0xff])),
    request(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2049));
          controller.close();
        },
      }),
    ),
  ]) {
    await expect(readRemoteCommandRequest(invalid)).rejects.toMatchObject({
      status: 400,
      reason: "invalid-request",
    });
  }
});

test("streamed JSON deadline is not extended by a stuck cancellation", async () => {
  let cancelled = false;
  const waiting = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
      return new Promise(() => {});
    },
  });
  await expect(
    readRemoteCommandRequest(request(waiting)),
  ).rejects.toMatchObject({
    status: 400,
    reason: "invalid-request",
  });
  expect(cancelled).toBe(true);
}, 8_000);
