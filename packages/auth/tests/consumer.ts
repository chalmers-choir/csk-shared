import assert from "node:assert/strict";
import { applicationRuntime } from "@chalmers-choir/runtime";
import {
  applicationAuth,
  loginClientAuth,
  createAuthCookies,
  cookieSessions,
} from "@chalmers-choir/auth";
import {
  authSessions,
  consumedLogins,
  logoutEvents,
  postgresSessions,
} from "@chalmers-choir/auth/db";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle as postgresDrizzle } from "drizzle-orm/postgres-js";
import { drizzle as nodeDrizzle } from "drizzle-orm/node-postgres";
import postgres from "postgres";
import pg from "pg";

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

assert.deepEqual(
  [authSessions, consumedLogins, logoutEvents].map(
    (table) => getTableConfig(table).name,
  ),
  ["auth_session", "auth_login", "auth_logout"],
);
const sqlClient = postgres({ host: "127.0.0.1", port: 1 });
const pool = new pg.Pool({ host: "127.0.0.1", port: 1 });
try {
  assert.equal(
    typeof postgresSessions(
      postgresDrizzle({ client: sqlClient }),
      (v): v is string => typeof v === "string",
    ).consumeLogin,
    "function",
  );
  assert.equal(
    typeof postgresSessions(
      nodeDrizzle({ client: pool }),
      (v): v is string => typeof v === "string",
    ).revokeFromHub,
    "function",
  );
} finally {
  await sqlClient.end();
  await pool.end();
}

const independent = loginClientAuth(
  "member-app",
  {
    ENVIRONMENT: "production",
    NODE_ENV: "production",
    APP_ORIGIN: "https://external.example.test",
    OIDC_CLIENT_ID: "fixture",
    OIDC_CLIENT_SECRET: "fixture-secret",
    OIDC_ISSUER: "https://portal.chalmerssangkor.se/api/auth",
    COOKIE_SECRET: "y".repeat(32),
  },
  { hub: "required" },
);
assert.ok(independent.config);

const runtime = applicationRuntime("csk-bookie", {
  NODE_ENV: "production",
  ENVIRONMENT: "development",
  APP_ORIGIN: "https://dev-bookie.chalmerssangkor.se",
  APP_VERSION: "dev-fixture",
});
const firstParty = applicationAuth(
  runtime,
  {
    NODE_ENV: "production",
    OIDC_CLIENT_ID: "fixture",
    OIDC_CLIENT_SECRET: "fixture-secret",
    COOKIE_SECRET: "z".repeat(32),
  },
  { hub: "required" },
);
assert.equal(firstParty.local, false);
assert.equal(firstParty.origin?.origin, runtime.origin);
assert.equal(firstParty.cookies?.name("session"), "__Host-csk-bookie_session");
assert.equal(
  firstParty.config?.expectedIssuer,
  "https://dev-portal.chalmerssangkor.se/api/auth",
);
