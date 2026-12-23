import { afterAll, beforeAll, expect, test } from "bun:test";
import { fetchWithRequestId, withLogContext } from "../src/index";

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (request) =>
      Response.json({
        method: request.method,
        requestId: request.headers.get("X-Request-ID"),
        authorization: request.headers.get("Authorization"),
      }),
  });
});
afterAll(() => server.stop(true));

test("sends the current request ID and keeps the caller's options", async () => {
  const response = await withLogContext({ requestId: "r1" }, () =>
    fetchWithRequestId(server.url, {
      method: "POST",
      headers: { Authorization: "Bearer t" },
    }),
  );
  expect(await response.json()).toEqual({
    method: "POST",
    requestId: "r1",
    authorization: "Bearer t",
  });
});

test("sends no request ID outside a request", async () => {
  const response = await fetchWithRequestId(server.url);
  expect(await response.json()).toMatchObject({ requestId: null });
});
