import { test, expect } from "bun:test";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { createServiceClient, createServiceVerifier } from "../src";
const issuer = "https://hub.example/api/auth";
const config = {
  issuer,
  resource: "https://api.example",
  clientId: "reader",
  clientSecret: "fixture",
  scope: "api:sample.read",
};
const metadata = {
  issuer,
  token_endpoint: issuer + "/token",
  jwks_uri: issuer + "/keys",
};
test("one grant per client instance, no forwarding or automatic retries", async () => {
  let grants = 0,
    calls = 0;
  const transport = async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url === metadata.token_endpoint) {
      expect(new URLSearchParams(String(init.body)).get("resource")).toBe(
        config.resource,
      );
      return Response.json({
        token_type: "Bearer",
        access_token: "token" + ++grants,
        expires_in: 300,
      });
    }
    if (url === config.resource + "/read") {
      calls++;
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer token1",
      );
      return new Response(null, { status: 401 });
    }
    return Response.json(metadata);
  };
  const client = createServiceClient(config, { fetch: transport });
  await expect(client.request("//other.example")).rejects.toThrow();
  expect(grants).toBe(0);
  expect(await Promise.all([client.token(), client.token()])).toEqual([
    "token1",
    "token1",
  ]);
  await client.request("/read", { method: "POST" });
  expect(calls).toBe(1);
  expect(await client.token()).toBe("token2");
  expect(
    await createServiceClient(
      { ...config, clientId: "other" },
      { fetch: transport },
    ).token(),
  ).toBe("token3");
});
test("reject mismatched discovery or foreign endpoints before sending secrets", async () => {
  for (const changes of [
    { issuer: "https://wrong.example" },
    { token_endpoint: "https://wrong.example/token" },
  ]) {
    let calls = 0;
    const client = createServiceClient(config, {
      fetch: async () => {
        calls++;
        return Response.json({ ...metadata, ...changes });
      },
    });
    await expect(client.token()).rejects.toThrow(
      "Hub service token request failed",
    );
    expect(calls).toBe(1);
  }
});
test("only signed service access tokens for this client and API", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = await exportJWK(publicKey);
  const verify = createServiceVerifier(config, {
    fetch: async (url) =>
      Response.json(url === metadata.jwks_uri ? { keys: [jwk] } : metadata),
  });
  const now = Math.floor(Date.now() / 1000);
  async function check(changes: Record<string, unknown>, typ = "at+jwt") {
    const token = await new SignJWT({
      iss: issuer,
      aud: config.resource,
      scope: config.scope,
      sub: "reader",
      client_id: "reader",
      iat: now,
      jti: "fixture",
      exp: now + 60,
      ...changes,
    })
      .setProtectedHeader({ alg: "ES256", typ })
      .sign(privateKey);
    return verify("Bearer " + token);
  }
  expect(await check({})).toEqual({ clientId: "reader" });
  for (const change of [
    { iss: "https://other.example" },
    { aud: "other" },
    { scope: "api:sample.readmore" },
    { exp: now - 1 },
    { client_id: "other" },
    { sub: "user" },
    { act: { sub: "other" } },
  ])
    await expect(check(change)).rejects.toThrow();
  await expect(check({}, "JWT")).rejects.toThrow();
});
