import assert from "node:assert/strict";
import {
  applicationAuth,
  createAuthCookies,
  cookieSessions,
} from "@chalmers-choir/auth";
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

const auth = applicationAuth(
  "chalmers-sangkor",
  {
    ENVIRONMENT: "production",
    NODE_ENV: "production",
    APP_ORIGIN: "https://chalmerssangkor.se",
    COOKIE_SECRET: "s".repeat(32),
  },
  { hub: "optional", cookies: "required", sessionLifetimeMs: 8 * 3600000 },
);
const owner = auth.cookies.seal("session", "owner");
assert.equal(auth.config, undefined);
assert.match(auth.cookies.set("session", owner), /Max-Age=28[78]\d\d;/);
