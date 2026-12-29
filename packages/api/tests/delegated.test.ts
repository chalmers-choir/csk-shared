import { test, expect } from "bun:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import {
  createDelegatedClient,
  createDelegatedVerifier,
  createServiceClient,
  createServiceVerifier,
  TokenVerificationError,
} from "../src";

const issuer = "https://hub.example/api/auth";
const config = {
  issuer,
  resource: "https://calendar.example",
  clientId: "planner",
  clientSecret: "fixture",
  scope: "user:member.calendar",
};
const grant = "urn:ietf:params:oauth:grant-type:token-exchange";
const type = "urn:ietf:params:oauth:token-type:access_token";
const metadata = {
  issuer,
  grant_types_supported: [grant],
  token_endpoint: issuer + "/token",
  jwks_uri: issuer + "/keys",
};
const response = {
  issued_token_type: type,
  token_type: "Bearer",
  scope: config.scope,
  expires_in: 90,
  access_token: "issued",
};

test("only discovery is shared across users and exchanges are never replayed automatically", async () => {
  let discoveries = 0;
  const requests: URLSearchParams[] = [];
  const client = createDelegatedClient(config, {
    fetch: async (url, init) => {
      expect(init.redirect).toBe("error");
      if (url === metadata.token_endpoint) {
        expect(new Headers(init.headers).get("authorization")).toBe(
          "Basic " + btoa("planner:fixture"),
        );
        const form = new URLSearchParams(String(init.body));
        requests.push(form);
        const subject = form.get("subject_token");
        if (requests.length > 2)
          return Response.json(
            { error: "invalid_grant", error_description: "secret details" },
            { status: 400 },
          );
        return Response.json({
          ...response,
          access_token: "issued-" + subject,
        });
      }
      discoveries++;
      return Response.json(metadata);
    },
  });
  expect(client.consentScope).toBe("user:delegate:member.calendar");
  expect(
    await Promise.all(["one", "two"].map((token) => client.exchange(token))),
  ).toEqual(["issued-one", "issued-two"]);
  expect(Object.fromEntries(requests[0]!)).toEqual({
    grant_type: grant,
    resource: config.resource,
    scope: config.scope,
    subject_token: "one",
    subject_token_type: type,
    requested_token_type: type,
  });
  await expect(client.exchange("one")).rejects.toThrow(
    /^Hub token exchange failed$/,
  );
  expect(discoveries).toBe(1);
  expect(requests).toHaveLength(3);
});

test("requires an advertised grant and trusted discovery before sending either credential", async () => {
  for (const override of [
    { issuer: "https://other.example" },
    { token_endpoint: "https://other.example/token" },
    { grant_types_supported: [] },
  ]) {
    let calls = 0;
    const client = createDelegatedClient(config, {
      fetch: async () => {
        calls++;
        return Response.json({ ...metadata, ...override });
      },
    });
    await expect(client.exchange("login")).rejects.toThrow(
      "Hub token exchange failed",
    );
    expect(calls).toBe(1);
  }
  expect(() => createServiceClient(config)).toThrow();
  for (const scope of [
    "api:write",
    "user:delegate:member.read",
    "user:admin.a user:member.b",
  ]) {
    expect(() => createDelegatedClient({ ...config, scope })).toThrow();
    expect(() => createDelegatedVerifier({ ...config, scope })).toThrow();
  }
});

test("rejects unexpected token exchange response types, lifetimes and grants", async () => {
  for (const override of [
    { issued_token_type: "id_token" },
    { token_type: "DPoP" },
    { expires_in: 0 },
    { scope: "user:admin.calendar" },
    { refresh_token: "unexpected" },
    { id_token: "unexpected" },
  ]) {
    const client = createDelegatedClient(config, {
      fetch: async (url) =>
        Response.json(
          url === metadata.token_endpoint
            ? { ...response, ...override }
            : metadata,
        ),
    });
    await expect(client.exchange("login")).rejects.toThrow(
      "Hub token exchange failed",
    );
  }
});

test("requires a Hub user, session and the expected acting client", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const keys = [await exportJWK(publicKey)];
  const options = {
    fetch: async (url: string) =>
      Response.json(url === metadata.jwks_uri ? { keys } : metadata),
  };
  const verify = createDelegatedVerifier(config, options);
  const now = Math.floor(Date.now() / 1000);
  async function issue(
    changes: Record<string, unknown> = {},
    typ = "at+jwt",
    key = privateKey,
  ) {
    const jwt = await new SignJWT({
      iss: issuer,
      aud: config.resource,
      sub: "singer",
      sid: "session",
      client_id: "planner",
      azp: "planner",
      act: { sub: "planner" },
      scope: config.scope,
      iat: now,
      jti: "token",
      exp: now + 60,
      ...changes,
    })
      .setProtectedHeader({ alg: "ES256", typ })
      .sign(key);
    return "Bearer " + jwt;
  }
  expect(await verify(await issue())).toEqual({
    userId: "singer",
    clientId: "planner",
  });
  for (const change of [
    { iss: "https://other.example" },
    { aud: "other" },
    { sub: "planner" },
    { sub: "" },
    { sid: undefined },
    { exp: now - 1 },
    { jti: undefined },
    { act: undefined },
    { act: { sub: "other" } },
    { act: { sub: "planner", act: { sub: "other" } } },
    { azp: "other" },
    { client_id: "other" },
    { cnf: {} },
  ]) {
    await expect(verify(await issue(change))).rejects.toMatchObject({
      code: "invalid_token",
    });
  }
  await expect(verify(await issue({}, "JWT"))).rejects.toThrow(
    TokenVerificationError,
  );
  await expect(
    verify(
      await issue({}, "at+jwt", (await generateKeyPair("ES256")).privateKey),
    ),
  ).rejects.toMatchObject({ code: "invalid_token" });
  await expect(
    verify(await issue({ scope: "user:member.calendar.more" })),
  ).rejects.toMatchObject({ code: "insufficient_scope" });
  const service = createServiceVerifier(
    { ...config, scope: "api:read" },
    options,
  );
  await expect(
    service(await issue({ scope: "api:read" })),
  ).rejects.toMatchObject({ code: "invalid_token" });
  await expect(
    verify(
      await issue({
        sub: "planner",
        scope: "api:read",
        act: undefined,
        sid: undefined,
      }),
    ),
  ).rejects.toMatchObject({ code: "invalid_token" });
  const noKeys = createDelegatedVerifier(config, {
    fetch: async (url) =>
      url === metadata.jwks_uri
        ? new Response(null, { status: 503 })
        : Response.json(metadata),
  });
  await expect(noKeys(await issue())).rejects.toMatchObject({
    code: "hub_unavailable",
  });
  const unavailable = createDelegatedVerifier(config, {
    fetch: async () => new Response(null, { status: 503 }),
  });
  await expect(unavailable(await issue())).rejects.toMatchObject({
    code: "hub_unavailable",
  });
});

test("rejects malformed discovery metadata without fetching keys", async () => {
  for (const body of [
    null,
    [],
    42,
    {},
    { issuer },
    { issuer: "https://wrong.example", jwks_uri: metadata.jwks_uri },
    { issuer, jwks_uri: 42 },
  ]) {
    let requests = 0;
    const verify = createDelegatedVerifier(config, {
      fetch: async () => {
        requests++;
        return Response.json(body);
      },
    });
    await expect(verify("Bearer token")).rejects.toMatchObject({
      code: "hub_unavailable",
    });
    expect(requests).toBe(1);
  }
});
