import { applicationRuntime } from "@chalmers-choir/runtime";
import {
  createServiceClient,
  applicationApi,
  createDelegatedClient,
  createDelegatedVerifier,
  TokenVerificationError,
  createServiceVerifier,
} from "@chalmers-choir/api";
import assert from "node:assert/strict";
const config = {
  issuer: "https://hub.example/api/auth",
  resource: "https://api.example",
  clientId: "sample",
  clientSecret: "fixture",
  scope: "api:sample.read",
};
const client = createServiceClient(config, {
  fetch: async (url) =>
    Response.json(
      url.endsWith("/token")
        ? { access_token: "fixture", token_type: "Bearer" }
        : { issuer: config.issuer, token_endpoint: config.issuer + "/token" },
    ),
});
assert.equal(await client.token(), "fixture");
await assert.rejects(createServiceVerifier(config)(null));
const access = {
  issuer: config.issuer,
  resource: config.resource,
  scope: config.scope,
};
await assert.rejects(
  createServiceVerifier(access)(null),
  TokenVerificationError,
);

const delegated = { ...config, scope: "user:admin.sample" };
const exchange = createDelegatedClient(delegated, {
  fetch: async (url) =>
    Response.json(
      url.endsWith("/token")
        ? {
            access_token: "delegated",
            token_type: "Bearer",
            expires_in: 60,
            scope: delegated.scope,
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          }
        : {
            issuer: config.issuer,
            token_endpoint: config.issuer + "/token",
            grant_types_supported: [
              "urn:ietf:params:oauth:grant-type:token-exchange",
            ],
          },
    ),
});
assert.equal(exchange.consentScope, "user:delegate:admin.sample");
assert.equal(await exchange.exchange("login"), "delegated");
await assert.rejects(
  createDelegatedVerifier({ ...access, scope: delegated.scope })(null),
  TokenVerificationError,
);

// A packed package supports an explicitly enabled disposable loopback fixture.
const previousNodeEnv = process.env.NODE_ENV;
const previousTier = process.env.ENVIRONMENT;
try {
  process.env.NODE_ENV = "production";
  process.env.ENVIRONMENT = "test";
  const local = {
    ...config,
    issuer: "http://127.0.0.1:3010/api/auth",
    resource: "http://127.0.0.1:3011",
  };
  assert.throws(() => createServiceClient(local, { allowLoopbackHttp: true }));
  const localClient = createServiceClient(local, {
    allowLoopbackHttp: true,
    disposable: true,
    fetch: async (url) =>
      Response.json(
        url.endsWith("/token")
          ? { access_token: "local", token_type: "Bearer" }
          : { issuer: local.issuer, token_endpoint: local.issuer + "/token" },
      ),
  });
  assert.equal(await localClient.token(), "local");
} finally {
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousTier === undefined) delete process.env.ENVIRONMENT;
  else process.env.ENVIRONMENT = previousTier;
}

const env = {
  NODE_ENV: "production",
  ENVIRONMENT: "staging",
  APP_ORIGIN: "https://staging-bookie.chalmerssangkor.se",
  APP_VERSION: "fixture",
  API_CLIENT_ID: "service",
  API_CLIENT_SECRET: "fixture",
};
const runtime = applicationRuntime("csk-bookie", env);
const api = applicationApi(runtime, { env });
const site = api.client(
  { target: "chalmers-sangkor", scope: "api:website.revalidate" },
  {
    fetch: async (url) =>
      Response.json(
        url.endsWith("/token")
          ? { access_token: "fixture", token_type: "Bearer" }
          : {
              issuer: "https://staging-portal.chalmerssangkor.se/api/auth",
              token_endpoint:
                "https://staging-portal.chalmerssangkor.se/api/auth/token",
            },
      ),
  },
);
assert.equal(await site?.token(), "fixture");
await assert.rejects(
  applicationApi(runtime, { env: {} }).verifier("api:website.revalidate")(null),
  TokenVerificationError,
);
