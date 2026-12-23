import { expect, test } from "bun:test";
import { Hono } from "hono";
import { requestLogger } from "../src/hono";
import { createLogger } from "../src/index";

function setup(healthy = true) {
  const lines: string[] = [];
  const log = createLogger({
    service: "example",
    env: {},
    write: (line) => lines.push(line),
  });
  const app = new Hono()
    .use(requestLogger(log))
    .get("/api/health", (c) => c.json({}, healthy ? 200 : 503))
    .get("/api/groups/:id", (c) => {
      log.info("group.read");
      return c.text("ok");
    })
    .get("/api/failure", () => {
      throw new Error("failed");
    })
    .all("/api/auth/*", (c) => c.text("ok"))
    .get("/api/events", (c) =>
      c.body("", 200, { "Content-Type": "text/event-stream" }),
    );
  app.onError((err, c) => {
    log.error("request.failed", { err });
    return c.text("error", 500);
  });
  return { app, entries: () => lines.map((line) => JSON.parse(line)) };
}

test("logs the route pattern and shares the request ID", async () => {
  const { app, entries } = setup();
  const response = await app.request("/api/groups/secret?token=secret");
  const requestId = response.headers.get("X-Request-ID");
  expect(requestId).toBeTruthy();
  expect(entries()).toEqual([
    expect.objectContaining({ msg: "group.read", requestId }),
    expect.objectContaining({
      msg: "request.completed",
      requestId,
      method: "GET",
      route: "/api/groups/:id",
      status: 200,
      durationMs: expect.any(Number),
    }),
  ]);
  expect(JSON.stringify(entries())).not.toContain("secret");
});

test("logs failed, wildcard and unmatched requests", async () => {
  const { app, entries } = setup();
  const response = await app.request("/api/failure");
  await app.request("/api/auth/callback?code=secret");
  await app.request("/elsewhere");
  expect(response.headers.get("X-Request-ID")).toBe(entries()[0].requestId);
  expect(entries()).toEqual([
    expect.objectContaining({ msg: "request.failed" }),
    expect.objectContaining({ route: "/api/failure", status: 500 }),
    expect.objectContaining({ route: "/api/auth/*", status: 200 }),
    expect.objectContaining({ route: "/*", status: 404 }),
  ]);
});

test("keeps a plain incoming request ID and replaces any other", async () => {
  const { app } = setup();
  const send = async (id: string) =>
    (
      await app.request("/elsewhere", { headers: { "X-Request-ID": id } })
    ).headers.get("X-Request-ID");
  expect(await send("from-bookie_1")).toBe("from-bookie_1");
  expect(await send('"injected"')).not.toContain("injected");
  expect(await send("a".repeat(65))).toHaveLength(36);
});

test("leaves out event streams and successful health checks", async () => {
  const healthy = setup();
  await healthy.app.request("/api/health");
  await healthy.app.request("/api/events");
  expect(healthy.entries()).toEqual([]);

  const unhealthy = setup(false);
  await unhealthy.app.request("/api/health");
  expect(unhealthy.entries()).toEqual([
    expect.objectContaining({ route: "/api/health", status: 503 }),
  ]);
});
