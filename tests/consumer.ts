import assert from "node:assert/strict";
import { createAuthCookies, cookieSessions } from "@chalmers-choir/auth";
const cookies = createAuthCookies({
  origin: new URL("https://app.example.test"),
  cookieSecret: "x".repeat(32),
  repository: "example",
});
const sessions = cookieSessions(
  cookies,
  (v): v is string => typeof v === "string",
);
const result = await sessions.start("member");
assert.equal(
  (await sessions.read(cookies.read("session", result.cookie)))?.data,
  "member",
);
