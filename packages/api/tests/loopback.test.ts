import { test, expect } from "bun:test";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import {
  createServiceClient,
  createServiceVerifier,
  createDelegatedClient,
  createDelegatedVerifier,
} from "../src";

const grant = "urn:ietf:params:oauth:grant-type:token-exchange";
const tokenType = "urn:ietf:params:oauth:token-type:access_token";
const optIn = { allowLoopbackHttp: true };
const machine = {
  issuer: "http://localhost:3000/api/auth",
  resource: "http://127.0.0.1:3001",
  clientId: "fixture",
  clientSecret: "test-secret",
  scope: "api:read",
};
const delegated = { ...machine, scope: "user:member.calendar" };

function settings(node: string, tier?: string) {
  process.env.NODE_ENV = node;
  if (tier === undefined) delete process.env.ENVIRONMENT;
  else process.env.ENVIRONMENT = tier;
}

test("plain HTTP requires explicit independent local opt-in for both literal loopback URLs", () => {
  const oldNode = process.env.NODE_ENV;
  const oldTier = process.env.ENVIRONMENT;
  try {
    settings("test");
    for (const create of [createServiceClient, createServiceVerifier]) {
      expect(() => create(machine)).toThrow("secure");
      for (const bad of [
        "http://127.1",
        "http://2130706433",
        "http://0177.0.0.1",
        "http://0x7f000001",
        "http://LOCALHOST",
        "http://localhost.",
        "http://localhost.evil.test",
        "http://evil.test",
        "http://user:pass@localhost",
        "http://localhost/#x",
        "http://localhost/?",
        "http://localhost/#",
        "http://localhost/?x=1",
        "http://localhost:1234@evil.test",
      ]) {
        expect(() => create({ ...machine, issuer: bad }, optIn)).toThrow(
          "secure",
        );
        expect(() => create({ ...machine, resource: bad }, optIn)).toThrow(
          "secure",
        );
      }
      for (const host of ["localhost", "127.0.0.1", "[::1]"])
        expect(() =>
          create(
            { ...machine, issuer: "http://" + host + ":1234/api/auth" },
            optIn,
          ),
        ).not.toThrow();
      expect(() =>
        create({ ...machine, resource: "https://hosted.example" }, optIn),
      ).toThrow("secure");
      expect(() =>
        create(
          { ...machine, issuer: "https://hosted.example/api/auth" },
          optIn,
        ),
      ).toThrow("secure");
    }
    for (const create of [createDelegatedClient, createDelegatedVerifier]) {
      expect(() => create(delegated)).toThrow("secure");
      expect(() =>
        create({ ...delegated, resource: "http://hosted.example" }, optIn),
      ).toThrow("secure");
    }
    settings("production", "development");
    expect(() => createServiceClient(machine, optIn)).toThrow("secure");
    expect(() => createDelegatedVerifier(delegated, optIn)).toThrow("secure");
    const fixture = { ...optIn, disposable: true };
    expect(() => createServiceClient(machine, fixture)).not.toThrow();
    expect(() => createDelegatedVerifier(delegated, fixture)).not.toThrow();
    expect(() =>
      createServiceClient(
        { ...machine, issuer: "http://dev-portal.chalmerssangkor.se/api/auth" },
        fixture,
      ),
    ).toThrow("secure");
    for (const tier of [undefined, "staging", "production"]) {
      settings("production", tier);
      expect(() => createServiceClient(machine, fixture)).toThrow("secure");
    }
    settings("development", "staging");
    expect(() => createServiceClient(machine, optIn)).toThrow("secure");
    settings("test", "production");
    expect(() => createServiceVerifier(machine, optIn)).toThrow("secure");
  } finally {
    if (oldNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNode;
    if (oldTier === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = oldTier;
  }
});

test("real loopback discovery, machine and delegated token transport and verification reject hostile redirects", async () => {
  const oldNode = process.env.NODE_ENV;
  const oldTier = process.env.ENVIRONMENT;
  settings("test");
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const key = { ...(await exportJWK(publicKey)), kid: "fixture" };
  let issuer = "",
    resource = "";
  let metadataOverride: Record<string, string> = {};
  let redirect = "";
  let foreignCalls = 0;
  const foreign = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      foreignCalls++;
      return new Response("unexpected");
    },
  });
  const foreignUrl = "http://127.0.0.1:" + foreign.port + "/foreign";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (redirect === path) return Response.redirect(foreignUrl, 302);
      if (path === "/api/auth/.well-known/openid-configuration")
        return Response.json({
          issuer,
          token_endpoint: issuer + "/token",
          jwks_uri: issuer + "/keys",
          grant_types_supported: [grant],
          ...metadataOverride,
        });
      if (path === "/api/auth/token") {
        expect(
          atob(request.headers.get("authorization")!.slice(6))
            .split(":")
            .map(decodeURIComponent),
        ).toEqual(["fixture", "test-secret"]);
        const form = new URLSearchParams(await request.text());
        expect(form.get("resource")).toBe(resource);
        const exchange = form.get("grant_type") === grant;
        if (exchange) expect(form.get("subject_token")).toBe("login-token");
        else expect(form.get("grant_type")).toBe("client_credentials");
        const scope = exchange ? delegated.scope : machine.scope;
        expect(form.get("scope")).toBe(scope);
        return Response.json({
          token_type: "Bearer",
          access_token: exchange ? "delegated-token" : "service-token",
          expires_in: 60,
          scope,
          ...(exchange && { issued_token_type: tokenType }),
        });
      }
      if (path === "/api/auth/keys") return Response.json({ keys: [key] });
      if (path === "/read") {
        expect(request.headers.get("authorization")).toBe(
          "Bearer service-token",
        );
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    resource = "http://127.0.0.1:" + server.port;
    issuer = resource + "/api/auth";
    const service = { ...machine, issuer, resource };
    const user = { ...delegated, issuer, resource };
    const client = createServiceClient(service, optIn);
    expect(await client.token()).toBe("service-token");
    expect(await (await client.request("/read")).json()).toEqual({ ok: true });
    expect(
      await createDelegatedClient(user, optIn).exchange("login-token"),
    ).toBe("delegated-token");
    const now = Math.floor(Date.now() / 1000);
    async function sign(scope: string, claims: Record<string, unknown> = {}) {
      return (
        "Bearer " +
        (await new SignJWT({
          iss: issuer,
          aud: resource,
          client_id: "fixture",
          sub: "fixture",
          scope,
          iat: now,
          exp: now + 60,
          jti: "id",
          ...claims,
        })
          .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid: "fixture" })
          .sign(privateKey))
      );
    }
    const machineBearer = await sign(machine.scope);
    const userBearer = await sign(delegated.scope, {
      sub: "member",
      sid: "session",
      act: { sub: "fixture" },
    });
    expect(await createServiceVerifier(service, optIn)(machineBearer)).toEqual({
      clientId: "fixture",
    });
    expect(await createDelegatedVerifier(user, optIn)(userBearer)).toEqual({
      clientId: "fixture",
      userId: "member",
    });
    await expect(
      createServiceVerifier(
        service,
        optIn,
      )(await sign(machine.scope, { aud: "http://wrong.example" })),
    ).rejects.toMatchObject({ code: "invalid_token" });
    await expect(
      createDelegatedVerifier(
        user,
        optIn,
      )(
        await sign("user:admin.wrong", {
          sub: "member",
          sid: "session",
          act: { sub: "fixture" },
        }),
      ),
    ).rejects.toMatchObject({ code: "insufficient_scope" });
    for (const path of [
      "/api/auth/.well-known/openid-configuration",
      "/api/auth/token",
    ]) {
      redirect = path;
      await expect(createServiceClient(service, optIn).token()).rejects.toThrow(
        "Hub service token request failed",
      );
      await expect(
        createDelegatedClient(user, optIn).exchange("login-token"),
      ).rejects.toThrow("Hub token exchange failed");
    }
    for (const path of [
      "/api/auth/.well-known/openid-configuration",
      "/api/auth/keys",
    ]) {
      redirect = path;
      await expect(
        createServiceVerifier(service, optIn)(machineBearer),
      ).rejects.toMatchObject({ code: "hub_unavailable" });
      await expect(
        createDelegatedVerifier(user, optIn)(userBearer),
      ).rejects.toMatchObject({ code: "hub_unavailable" });
    }
    redirect = "/read";
    await expect(client.request("/read")).rejects.toThrow();
    redirect = "";
    for (const bad of [
      foreignUrl,
      issuer.replace("http:", "https:") + "/token",
    ]) {
      metadataOverride = { token_endpoint: bad };
      await expect(
        createServiceClient(service, optIn).token(),
      ).rejects.toThrow();
      await expect(
        createDelegatedClient(user, optIn).exchange("login-token"),
      ).rejects.toThrow();
      metadataOverride = { jwks_uri: bad };
      await expect(
        createServiceVerifier(service, optIn)(machineBearer),
      ).rejects.toMatchObject({ code: "hub_unavailable" });
      await expect(
        createDelegatedVerifier(user, optIn)(userBearer),
      ).rejects.toMatchObject({ code: "hub_unavailable" });
    }
    expect(foreignCalls).toBe(0);
  } finally {
    server.stop(true);
    foreign.stop(true);
    if (oldNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNode;
    if (oldTier === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = oldTier;
  }
});

test("loopback option cannot downgrade HTTPS discovery to HTTP endpoints", async () => {
  const oldNode = process.env.NODE_ENV;
  const oldTier = process.env.ENVIRONMENT;
  try {
    settings("test");
    const issuer = "https://localhost:3000/api/auth";
    const resource = "https://127.0.0.1:3001";
    const service = { ...machine, issuer, resource };
    const user = { ...delegated, issuer, resource };
    const { privateKey } = await generateKeyPair("ES256");
    const now = Math.floor(Date.now() / 1000);
    const token =
      "Bearer " +
      (await new SignJWT({
        iss: issuer,
        aud: resource,
        sub: "fixture",
        client_id: "fixture",
        scope: machine.scope,
        iat: now,
        exp: now + 60,
        jti: "id",
      })
        .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
        .sign(privateKey));
    let calls = 0;
    const options = {
      ...optIn,
      async fetch(url: string) {
        calls++;
        expect(url).toBe(issuer + "/.well-known/openid-configuration");
        return Response.json({
          issuer,
          token_endpoint: issuer.replace("https:", "http:") + "/token",
          jwks_uri: issuer.replace("https:", "http:") + "/keys",
          grant_types_supported: [grant],
        });
      },
    };
    await expect(
      createServiceClient(service, options).token(),
    ).rejects.toThrow();
    await expect(
      createDelegatedClient(user, options).exchange("login-token"),
    ).rejects.toThrow();
    await expect(
      createServiceVerifier(service, options)(token),
    ).rejects.toMatchObject({ code: "hub_unavailable" });
    expect(calls).toBe(3);
  } finally {
    if (oldNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNode;
    if (oldTier === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = oldTier;
  }
});
