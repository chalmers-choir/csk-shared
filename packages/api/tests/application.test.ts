import { expect, test } from "bun:test";
import {
  applicationRuntime,
  type DeploymentTier,
} from "@chalmers-choir/runtime";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { applicationApi } from "../src";

const scope = "api:website.revalidate";
const login = {
  OIDC_CLIENT_ID: "login",
  OIDC_CLIENT_SECRET: "login-secret",
  COOKIE_SECRET: "cookie-secret",
};
const service = {
  API_CLIENT_ID: "service",
  API_CLIENT_SECRET: "service-secret",
};

function deployed(environment: DeploymentTier, prefix: string) {
  const env = {
    NODE_ENV: "production",
    ENVIRONMENT: environment,
    APP_ORIGIN: "https://" + prefix + "bookie.chalmerssangkor.se",
    APP_VERSION: "fixture",
    ...login,
    ...service,
  };
  return { env, runtime: applicationRuntime("csk-bookie", env) };
}

test("first-party outbound binds exact same-tier resource and derived issuer; the Service Client carries its own credentials", async () => {
  for (const [tier, prefix, sitePrefix] of [
    ["production", "", ""],
    ["staging", "staging-", "staging."],
    ["development", "dev-", "dev."],
  ] as const) {
    const { env, runtime } = deployed(tier, prefix);
    const issuer = "https://" + prefix + "portal.chalmerssangkor.se/api/auth";
    const resource = "https://" + sitePrefix + "chalmerssangkor.se";
    const calls: string[] = [];
    const client = applicationApi(runtime, { env }).client(
      { target: "chalmers-sangkor", scope },
      {
        fetch: async (url, init) => {
          calls.push(url);
          if (url === issuer + "/.well-known/openid-configuration")
            return Response.json({ issuer, token_endpoint: issuer + "/token" });
          if (url === issuer + "/token") {
            const credentials = new Headers(init.headers).get("authorization");
            expect(
              atob(credentials!.slice(6)).split(":").map(decodeURIComponent),
            ).toEqual(["service", "service-secret"]);
            const form = new URLSearchParams(String(init.body));
            expect(form.get("resource")).toBe(resource);
            expect(form.get("scope")).toBe(scope);
            return Response.json({
              token_type: "Bearer",
              access_token: "fixture",
              expires_in: 60,
            });
          }
          expect(url).toBe(resource + "/api/revalidate/concerts/");
          expect(new Headers(init.headers).get("authorization")).toBe(
            "Bearer fixture",
          );
          expect(init.redirect).toBe("error");
          return new Response(null, { status: 204 });
        },
      },
    );
    expect(
      (await client!.request("/api/revalidate/concerts/", { method: "POST" }))
        .status,
    ).toBe(204);
    expect(
      (await client!.request("/api/revalidate/concerts/", { method: "POST" }))
        .status,
    ).toBe(204);
    expect(calls).toHaveLength(4);
    expect(() =>
      applicationApi(runtime, { env: { ...env, HUB_ISSUER: issuer + "/" } }),
    ).toThrow("HUB_ISSUER");
    expect(() =>
      applicationApi(runtime, {
        env: { ...env, HUB_ISSUER: issuer, OIDC_ISSUER: issuer + "/" },
      }),
    ).toThrow("HUB_ISSUER");
    expect(
      applicationApi(runtime, { env: { ...env, OIDC_ISSUER: issuer } }).client({
        target: "chalmers-sangkor",
        scope,
      }),
    ).toBeDefined();
    expect(() =>
      applicationApi(runtime, { env }).client({
        target: "chalmers-sangkor",
        scope,
        resource: "https://wrong.example.test",
      }),
    ).toThrow("Unexpected API resource");
  }
});

test("service credential presence is the outbound opt-in; partial, malformed or shared credentials fail", () => {
  const { env, runtime } = deployed("production", "");
  const target = { target: "chalmers-sangkor", scope } as const;
  expect(
    applicationApi(runtime, { env: { ...login } }).client(target),
  ).toBeUndefined();
  expect(
    applicationApi(runtime, {
      env: { ...login, API_CLIENT_ID: "", API_CLIENT_SECRET: "" },
    }).client(target),
  ).toBeUndefined();
  for (const bad of [
    { API_CLIENT_ID: "" },
    { API_CLIENT_SECRET: "" },
    { API_CLIENT_SECRET: " bad-secret " },
    { API_CLIENT_ID: login.OIDC_CLIENT_ID },
    { API_CLIENT_SECRET: login.OIDC_CLIENT_SECRET },
    { API_CLIENT_SECRET: login.COOKIE_SECRET },
  ])
    expect(() =>
      applicationApi(runtime, { env: { ...env, ...bad } }),
    ).toThrow();
});

test("receiver requires no login or service credentials and verifies the exact own issuer, audience and scope", async () => {
  const { env, runtime } = deployed("staging", "staging-");
  const issuer = "https://staging-portal.chalmerssangkor.se/api/auth";
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const key = { ...(await exportJWK(publicKey)), kid: "fixture" };
  const receive = applicationApi(runtime, {
    env: { NODE_ENV: env.NODE_ENV, ENVIRONMENT: env.ENVIRONMENT },
  }).verifier(scope, {
    async fetch(url) {
      if (url === issuer + "/.well-known/openid-configuration")
        return Response.json({ issuer, jwks_uri: issuer + "/keys" });
      expect(url).toBe(issuer + "/keys");
      return Response.json({ keys: [key] });
    },
  });
  const now = Math.floor(Date.now() / 1000);
  async function bearer(overrides: Record<string, unknown> = {}) {
    return (
      "Bearer " +
      (await new SignJWT({
        iss: issuer,
        aud: runtime.origin,
        sub: "caller",
        client_id: "caller",
        scope,
        iat: now,
        exp: now + 60,
        jti: "fixture",
        ...overrides,
      })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: "fixture" })
        .sign(privateKey))
    );
  }
  expect(await receive(await bearer())).toEqual({ clientId: "caller" });
  await expect(
    receive(await bearer({ aud: "https://bookie.chalmerssangkor.se" })),
  ).rejects.toMatchObject({ code: "invalid_token" });
  await expect(
    receive(await bearer({ scope: "api:other" })),
  ).rejects.toMatchObject({ code: "insufficient_scope" });
});

test("local DEV is not hosted DEV; explicit issuer, resource, and independent fixture opt-in are required", () => {
  const env = {
    ...service,
    NODE_ENV: "development",
    ENVIRONMENT: "development",
    APP_ORIGIN: "http://localhost:3001",
  };
  const runtime = applicationRuntime("csk-bookie", env);
  const target = {
    target: "chalmers-sangkor",
    scope,
    resource: "https://fixture.example.test",
  } as const;
  const explicit = {
    ...env,
    HUB_ISSUER: "https://fixture-hub.example.test/api/auth",
  };
  expect(() =>
    applicationApi(runtime, { env, local: {} }).client(target),
  ).toThrow("HUB_ISSUER");
  expect(() =>
    applicationApi(runtime, { env: explicit }).client(target),
  ).toThrow("opt-in");
  expect(() =>
    applicationApi(runtime, { env: explicit, local: {} }).client({
      target: "chalmers-sangkor",
      scope,
    }),
  ).toThrow("resource");
  expect(
    applicationApi(runtime, { env: explicit, local: {} }).client(target),
  ).toBeDefined();
  const disposable = {
    ...explicit,
    NODE_ENV: "production",
    APP_ORIGIN: "http://localhost:3001",
  };
  const disposableRuntime = applicationRuntime("csk-bookie", disposable, {
    disposable: true,
  });
  expect(() =>
    applicationApi(disposableRuntime, { env: disposable, local: {} }).client(
      target,
    ),
  ).toThrow("opt-in");
  expect(
    applicationApi(disposableRuntime, {
      env: disposable,
      local: { disposable: true },
    }).client(target),
  ).toBeDefined();
});
