import assert from "node:assert/strict";
import {
  applicationRuntime,
  hubIssuer,
  type PublicRuntime,
} from "@chalmers-choir/runtime";

function health(metadata: PublicRuntime) {
  return { status: "ok", ...metadata };
}

const runtime = applicationRuntime("csk-bookie", {
  NODE_ENV: "production",
  ENVIRONMENT: "development",
  APP_ORIGIN: "https://dev-bookie.chalmerssangkor.se",
  APP_VERSION: "dev-a123456",
  PORT: "3102",
  COOKIE_SECRET: "fixture",
});
assert.equal(runtime.port, 3102);
assert.deepEqual(health(runtime.public), {
  status: "ok",
  appId: "csk-bookie",
  environment: "development",
  version: "dev-a123456",
});
assert.equal(
  hubIssuer("development"),
  "https://dev-portal.chalmerssangkor.se/api/auth",
);
