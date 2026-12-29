import {
  createServiceClient,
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
