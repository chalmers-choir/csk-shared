import { expect, test } from "bun:test";
import { Hono } from "hono";
import {
  browserErrorPath,
  browserErrorMaxBytes,
} from "../src/browser-contract";
import { browserErrorHandler } from "../src/browser-report";
import { browserErrorReporter, requestLogger } from "../src/hono";
import { createLogger } from "../src/index";

const origin = "https://example.com";

function setup({ configured = true, principal = false } = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    service: "example",
    env: { ENVIRONMENT: "production", APP_VERSION: "1.2.3" },
    write: (line) => lines.push(line),
  });
  const app = new Hono().post(
    browserErrorPath,
    browserErrorReporter({
      logger,
      origin: configured ? origin : undefined,
      // For this test, emulate an authenticated principal already supplied by
      // app middleware. Real applications never derive it from the report.
      principal: principal ? () => "local-test-account" : undefined,
    }),
  );
  return {
    app,
    lines,
    send(body: string, headers: Record<string, string> = {}) {
      return app.request(origin + browserErrorPath, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          ...headers,
        },
        body,
      });
    },
  };
}

test("logs accepted sanitized browser events with receiving runtime metadata only", async () => {
  const { send, lines } = setup({ principal: true });
  const response = await send(
    '{"kind":"ReferenceError","asset":123,"line":4,"column":5}',
  );
  expect(response.status).toBe(204);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.text()).toBe("");
  expect(JSON.parse(lines[0]!)).toMatchObject({
    msg: "browser.error",
    level: "error",
    service: "example",
    environment: "production",
    version: "1.2.3",
    kind: "ReferenceError",
    asset: 123,
    line: 4,
    column: 5,
  });
  expect(lines[0]).not.toContain("local-test-account");
  expect((await send('{"kind":"Error"}')).status).toBe(204);
  expect(lines).toHaveLength(2);
});

test("strictly rejects unknown fields and types, logs no attacker content", async () => {
  const { send, lines } = setup();
  for (const body of [
    '{"kind":"Error","message":"personal email","token":"secret"}',
    '{"kind":"Error","stack":"https://example.com/private?secret=abc"}',
    '{"kind":"Error","service":"another-app"}',
    '{"kind":"my private error"}',
    '{"kind":"Error","asset":"a token","line":1,"column":1}',
    '{"kind":"Error","asset":1,"line":1}',
    '{"kind":"Error","asset":-1,"line":1,"column":1}',
    '{"kind":"Error","asset":1,"line":0,"column":1}',
    '{"kind":"Error","asset":1,"line":1,"column":100000001}',
    '{"kind":"Error","asset":1,"line":0.5,"column":1}',
    '{"kind":"Error","__proto__":{"email":"private"}}',
    "[]",
    "null",
    '{"kind":',
  ])
    expect((await send(body)).status).toBe(400);
  expect(lines).toEqual([]);
});

test("requires configured same-origin JSON POST, even for anonymous reports", async () => {
  const { app, send, lines } = setup();
  const body = '{"kind":"Error"}';
  expect(
    (await send(body, { Origin: "https://other.example.com" })).status,
  ).toBe(403);
  expect((await send(body, { "Sec-Fetch-Site": "same-site" })).status).toBe(
    403,
  );
  expect(
    (
      await app.request(origin + browserErrorPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      })
    ).status,
  ).toBe(403);
  expect((await send(body, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await setup({ configured: false }).send(body)).status).toBe(403);
  expect(lines).toEqual([]);
  expect(
    (
      await send(body, {
        "Content-Type": "application/json; charset=UTF-8",
        "Sec-Fetch-Site": "same-origin",
      })
    ).status,
  ).toBe(204);
});

test("rejects oversized declared and streamed bodies before logging", async () => {
  const { app, send, lines } = setup();
  expect(
    (
      await send('{"kind":"Error"}', {
        "Content-Length": String(browserErrorMaxBytes + 1),
      })
    ).status,
  ).toBe(413);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(" ".repeat(800)));
      controller.enqueue(encoder.encode(" ".repeat(800)));
      controller.close();
    },
  });
  expect(
    (
      await app.request(origin + browserErrorPath, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body,
      })
    ).status,
  ).toBe(413);
  expect(lines).toEqual([]);
});

test("bounds anonymous reporting globally, including concurrent and malformed attempts", async () => {
  const { send, lines } = setup();
  // Malformed attempts also spend budget.
  for (let i = 0; i < 10; i++) expect((await send("{}")).status).toBe(400);
  const statuses = await Promise.all(
    Array.from(
      { length: 100 },
      async () => (await send('{"kind":"Error"}')).status,
    ),
  );
  expect(statuses.filter((status) => status === 204)).toHaveLength(50);
  expect(statuses.filter((status) => status === 429)).toHaveLength(50);
  expect(lines).toHaveLength(50);
});

test("bounds an authenticated principal without logging its identity", async () => {
  const { send, lines } = setup({ principal: true });
  for (let i = 0; i < 6; i++)
    expect((await send('{"kind":"Error"}')).status).toBe(204);
  expect((await send('{"kind":"Error"}')).status).toBe(429);
  expect(lines).toHaveLength(6);
  expect(lines.join("")).not.toContain("local-test-account");
});

test("times out an unfinished body and releases its reader", async () => {
  const { app, lines } = setup();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const response = await app.request(origin + browserErrorPath, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body,
  });
  expect(response.status).toBe(408);
  expect(cancelled).toBe(true);
  expect(lines).toEqual([]);
}, 8000);

test("platform-neutral Request handler guards and logs without Hono", async () => {
  const lines: string[] = [];
  const logger = createLogger({
    service: "example",
    env: { ENVIRONMENT: "staging", APP_VERSION: "1.2.3" },
    write: (line) => lines.push(line),
  });
  const handle = browserErrorHandler({ logger, origin });
  const request = (
    body = '{"kind":"TypeError","asset":2,"line":3,"column":4}',
    headers: Record<string, string> = {},
  ) =>
    new Request(origin + browserErrorPath + "/", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...headers,
      },
      body,
    });
  const wrongMethod = await handle(new Request(origin + browserErrorPath));
  expect(wrongMethod.status).toBe(405);
  expect(wrongMethod.headers.get("Allow")).toBe("POST");
  expect(
    (await handle(request(undefined, { Origin: "https://elsewhere.test" })))
      .status,
  ).toBe(403);
  expect(
    (await handle(request('{"kind":"Error","message":"private"}'))).status,
  ).toBe(400);
  expect((await handle(request("x".repeat(1025)))).status).toBe(413);
  expect(lines).toEqual([]);
  for (let index = 0; index < 6; index++) {
    const response = await handle(request(), "local-account");
    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  expect((await handle(request(), "local-account")).status).toBe(429);
  expect(lines).toHaveLength(6);
  expect(JSON.parse(lines[0]!)).toMatchObject({
    msg: "browser.error",
    service: "example",
    environment: "staging",
    version: "1.2.3",
    kind: "TypeError",
    asset: 2,
    line: 3,
    column: 4,
  });
  expect(lines.join("")).not.toContain("local-account");
});

test("Hono wrapper preserves logging request context", async () => {
  const lines: string[] = [];
  const logger = createLogger({
    service: "example",
    env: {},
    write: (line) => lines.push(line),
  });
  const app = new Hono()
    .use(requestLogger(logger))
    .post(browserErrorPath, browserErrorReporter({ logger, origin }));
  const response = await app.request(origin + browserErrorPath, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: '{"kind":"Error"}',
  });
  expect(response.status).toBe(204);
  const requestId = response.headers.get("X-Request-ID");
  expect(requestId).toBeTruthy();
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ msg: "browser.error", kind: "Error", requestId }),
    expect.objectContaining({
      msg: "request.completed",
      route: browserErrorPath,
      status: 204,
      requestId,
    }),
  ]);
});
