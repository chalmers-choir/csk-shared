import { describe, expect, test } from "bun:test";
import { SignJWT, generateKeyPair } from "jose";
import {
  createAuthCookies,
  readHubConfig,
  sessionLifetimeMs,
  loginLifetimeMs,
  databaseSessions,
  cookieSessions,
  type Session,
  type SessionStore,
  type LogoutEvent,
  logoutVerifier,
  logoutEventName,
  createHubSignIn,
  isLoginTransaction,
} from "../src";

const environment = {
  OIDC_ISSUER: "https://hub.example.test/api/auth",
  OIDC_CLIENT_ID: "test-client",
  OIDC_CLIENT_SECRET: "client-secret",
  COOKIE_SECRET: "a".repeat(48),
  APP_ORIGIN: "https://app.example.test",
};
const settings = readHubConfig(environment)!;
const isString = (value: unknown): value is string => typeof value === "string";
const identity = {
  issuer: environment.OIDC_ISSUER,
  subject: "member",
  sid: "session",
};

describe("configuration and cookies", () => {
  test("incomplete is disabled; invalid settings fail closed", () => {
    expect(readHubConfig({})).toBeUndefined();
    expect(
      readHubConfig({ ...environment, COOKIE_SECRET: undefined }),
    ).toBeUndefined();
    expect(() =>
      readHubConfig({
        ...environment,
        COOKIE_SECRET: environment.OIDC_CLIENT_SECRET,
      }),
    ).toThrow();
    expect(() =>
      readHubConfig({
        ...environment,
        APP_ORIGIN: "https://app.example.test/other",
      }),
    ).toThrow();
    expect(() =>
      readHubConfig({ ...environment, OIDC_ISSUER: "http://hub.example.test" }),
    ).toThrow();
    expect(() =>
      readHubConfig({ ...environment, APP_ORIGIN: "http://localhost:1234" }),
    ).toThrow();
    expect(
      readHubConfig({
        ...environment,
        APP_ORIGIN: "http://localhost:1234",
        NODE_ENV: "development",
      }),
    ).toBeDefined();
  });
  test("purpose, repository, origin, secret, expiry and cookie attributes", () => {
    let time = 1000000;
    const cookies = createAuthCookies(
      { ...settings, repository: "test-app" },
      () => time,
    );
    const value = cookies.seal("login", "payload");
    expect(cookies.open("login", value, isString)?.data).toBe("payload");
    expect(cookies.open("session", value, isString)).toBeUndefined();
    expect(cookies.open("login", value + "x", isString)).toBeUndefined();
    expect(
      createAuthCookies({ ...settings, repository: "other" }, () => time).open(
        "login",
        value,
        isString,
      ),
    ).toBeUndefined();
    expect(
      createAuthCookies(
        { ...settings, cookieSecret: "b".repeat(48), repository: "test-app" },
        () => time,
      ).open("login", value, isString),
    ).toBeUndefined();
    const header = cookies.set("login", value);
    expect(header).toStartWith("__Host-test-app_login=");
    expect(header).toContain(
      "Max-Age=600; Path=/; HttpOnly; SameSite=Lax; Secure",
    );
    expect(cookies.read("login", header)).toBe(value);
    expect(cookies.read("login", header + ";" + header)).toBeUndefined();
    expect(cookies.clear("login")).toContain("Max-Age=0");
    time += loginLifetimeMs;
    expect(cookies.open("login", value, isString)).toBeUndefined();
  });
});

test("database sessions store digest, expire absolutely and revoke on logout", async () => {
  const rows = new Map<string, Session<string>>();
  const seen = new Set<string>();
  const store: SessionStore<string> = {
    async insert(digest, row) {
      rows.set(digest, row);
    },
    async find(digest) {
      return rows.get(digest);
    },
    async delete(digest) {
      rows.delete(digest);
    },
    async revokeFromHub(event) {
      const id = event.issuer + ":" + event.jti;
      if (seen.has(id)) return;
      seen.add(id);
      for (const [digest, row] of rows) {
        if (
          row.issuedAt <= event.issuedAt &&
          row.identity?.issuer === event.issuer &&
          (!event.subject || row.identity.subject === event.subject) &&
          (!event.sid || row.identity.sid === event.sid)
        )
          rows.delete(digest);
      }
    },
  };
  let now = 100000;
  const cookies = createAuthCookies(
    { ...settings, repository: "test-app" },
    () => now,
  );
  const sessions = databaseSessions(store, cookies, () => now);
  const a = await sessions.start("a", identity);
  const b = await sessions.start("b", { ...identity, sid: "different" });
  const c = await sessions.start("local");
  expect(rows.has(a.token)).toBe(false);
  expect(rows.size).toBe(3);
  const cookie = (session: { cookie: string }) =>
    cookies.read("session", session.cookie);
  expect((await sessions.read(cookie(a)))?.data).toBe("a");
  const logout: LogoutEvent = {
    issuer: identity.issuer,
    sid: identity.sid,
    jti: "1",
    issuedAt: now,
  };
  await sessions.revokeFromHub(logout);
  expect(await sessions.read(cookie(a))).toBeUndefined();
  expect((await sessions.read(cookie(b)))?.data).toBe("b");
  expect((await sessions.read(cookie(c)))?.data).toBe("local");
  now += 1000;
  const d = await sessions.start("d", identity);
  await sessions.revokeFromHub(logout);
  expect((await sessions.read(cookie(d)))?.data).toBe("d");
  await sessions.end(cookie(b));
  expect(await sessions.read(cookie(b))).toBeUndefined();
  now += sessionLifetimeMs;
  expect(await sessions.read(cookie(c))).toBeUndefined();
  expect(await sessions.read(cookie(d))).toBeUndefined();
});

test("cookie-only sessions validate the data and expire without sliding", async () => {
  let now = 100000;
  const cookies = createAuthCookies(
    { ...settings, repository: "ops" },
    () => now,
  );
  const sessions = cookieSessions(cookies, isString, () => now);
  const started = await sessions.start("member");
  const token = cookies.read("session", started.cookie);
  expect((await sessions.read(token))?.data).toBe("member");
  now += sessionLifetimeMs - 1;
  expect((await sessions.read(token))?.expiresAt).toBe(started.expiresAt);
  now += 1;
  expect(await sessions.read(token)).toBeUndefined();
  expect(await sessions.end()).toContain("Max-Age=0");
});

test("logout signature, issuer, audience, event, time, identity and nonce are checked", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const now = Date.now();
  const verify = logoutVerifier(
    settings,
    async () => publicKey,
    ["ES256"],
    () => now,
  );
  const event = { [logoutEventName]: {} };
  const good = {
    iss: settings.expectedIssuer,
    aud: settings.clientId,
    sub: "member",
    sid: "sid",
    jti: "id",
    iat: Math.floor(now / 1000),
    events: event,
  };
  const sign = (payload: Record<string, unknown>) =>
    new SignJWT(payload).setProtectedHeader({ alg: "ES256" }).sign(privateKey);
  expect(await verify(await sign(good))).toMatchObject({
    issuer: settings.expectedIssuer,
    subject: "member",
    sid: "sid",
    jti: "id",
  });
  for (const bad of [
    { ...good, iss: "https://other.test" },
    { ...good, aud: "other" },
    { ...good, nonce: "no" },
    { ...good, jti: "" },
    { ...good, events: {} },
    { ...good, events: { [logoutEventName]: true } },
    { ...good, sub: undefined, sid: undefined },
    { ...good, iat: good.iat - 1000 },
    { ...good, iat: good.iat + 1000 },
  ])
    await expect(verify(await sign(bad))).rejects.toThrow();
  const wrong = await generateKeyPair("ES256");
  await expect(
    verify(
      await new SignJWT(good)
        .setProtectedHeader({ alg: "ES256" })
        .sign(wrong.privateKey),
    ),
  ).rejects.toThrow();
});

test("OIDC discovery retries after failure and login uses PKCE, state and nonce", async () => {
  let fail = true,
    requests = 0;
  const hub = createHubSignIn(settings, {
    callbackPath: "/auth/callback",
    fetchHub: async () => {
      requests++;
      if (fail) return new Response(null, { status: 503 });
      return Response.json({
        issuer: settings.expectedIssuer,
        authorization_endpoint: "https://hub.example.test/authorize",
        token_endpoint: "https://hub.example.test/token",
        jwks_uri: "https://hub.example.test/jwks",
        userinfo_endpoint: "https://hub.example.test/userinfo",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
      });
    },
  });
  await expect(hub.begin()).rejects.toThrow();
  fail = false;
  const { authorization, transaction } = await hub.begin("none");
  expect(isLoginTransaction(transaction)).toBe(true);
  expect(authorization.searchParams.get("state")).toBe(transaction.state);
  expect(authorization.searchParams.get("nonce")).toBe(transaction.nonce);
  expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorization.searchParams.get("prompt")).toBe("none");
  expect(authorization.searchParams.get("redirect_uri")).toBe(
    "https://app.example.test/auth/callback",
  );
  await hub.begin();
  expect(requests).toBe(2);
  await expect(
    hub.finish("?code=not-used&state=wrong", transaction),
  ).rejects.toThrow();
  await expect(
    hub.finish("?code=not-used", { ...transaction, startedAt: 0 }),
  ).rejects.toThrow();
});

test("verified callback binds identity and userinfo, with explicit reduced privilege fallback", async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const { exportJWK } = await import("jose");
  const jwk = { ...(await exportJWK(publicKey)), kid: "hub", alg: "ES256" };
  let nonce = "";
  let subject = "member";
  let roleUnavailable = false;
  let idTokenIssuer = settings.expectedIssuer;
  const consumed = new Set<string>();
  const hub = createHubSignIn(settings, {
    callbackPath: "/auth/callback",
    allowUnavailableUserInfo: true,
    consumeLogin: async (digest) => {
      if (consumed.has(digest)) return false;
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      consumed.add(digest);
      return true;
    },
    fetchHub: async (raw, request) => {
      const url = new URL(raw);
      if (url.pathname.includes(".well-known"))
        return Response.json({
          issuer: settings.expectedIssuer,
          authorization_endpoint: "https://hub.example.test/authorize",
          token_endpoint: "https://hub.example.test/token",
          jwks_uri: "https://hub.example.test/jwks",
          userinfo_endpoint: "https://hub.example.test/userinfo",
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      if (url.pathname === "/token") {
        expect(request.method).toBe("POST");
        const idToken = await new SignJWT({
          sub: "member",
          nonce,
          sid: "hub-session",
        })
          .setIssuer(idTokenIssuer)
          .setAudience(settings.clientId)
          .setIssuedAt()
          .setExpirationTime("5m")
          .setProtectedHeader({ alg: "ES256", kid: "hub" })
          .sign(privateKey);
        return Response.json({
          token_type: "Bearer",
          access_token: "access",
          expires_in: 300,
          id_token: idToken,
        });
      }
      if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
      if (url.pathname === "/userinfo")
        return roleUnavailable
          ? new Response(null, { status: 503 })
          : Response.json({ sub: subject, roles: ["editor"] });
      throw Error("Unexpected Hub endpoint");
    },
  });
  async function attempt() {
    const { transaction } = await hub.begin();
    nonce = transaction.nonce;
    return hub.finish(
      "?code=synthetic&state=" + transaction.state,
      transaction,
    );
  }
  const first = await attempt();
  expect(first.identity).toEqual({
    issuer: settings.expectedIssuer,
    subject: "member",
    sid: "hub-session",
  });
  expect(first.profile?.roles).toEqual(["editor"]);
  roleUnavailable = true;
  expect((await attempt()).profile).toBeUndefined();
  roleUnavailable = false;
  subject = "somebody-else";
  expect((await attempt()).profile).toBeUndefined();
  const { transaction } = await hub.begin();
  nonce = transaction.nonce;
  const callback = "?code=synthetic&state=" + transaction.state;
  await hub.finish(callback, transaction);
  await expect(hub.finish(callback, transaction)).rejects.toThrow(
    "already consumed",
  );
  idTokenIssuer = "https://evil.example.test";
  await expect(attempt()).rejects.toThrow();
});
