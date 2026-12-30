import { expect, test } from "bun:test";
import { applicationRuntime } from "@chalmers-choir/runtime";
import {
  applicationAuth,
  loginClientAuth,
  cookieSessions,
  createAuthCookies,
  databaseSessions,
  sessionLifetimeMs,
  loginLifetimeMs,
  type Session,
  type SessionStore,
} from "../src";

const binding = {
  ENVIRONMENT: "production",
  NODE_ENV: "production",
  APP_ORIGIN: "https://bookie.chalmerssangkor.se",
  OIDC_ISSUER: "https://portal.chalmerssangkor.se/api/auth",
  OIDC_CLIENT_ID: "synthetic-client",
  OIDC_CLIENT_SECRET: "synthetic-oidc-key",
  COOKIE_SECRET: "s".repeat(48),
};
const required = { hub: "required" } as const;
const optional = { hub: "optional", local: { hub: "optional" } } as const;
const isString = (value: unknown): value is string => typeof value === "string";

test("deployed clients bind to their own tier and origin, including the website apex", () => {
  const apps = [
    ["csk-bookie", "bookie"],
    ["csk-ops", "ops"],
    ["chalmers-sangkor", ""],
    ["klokkylen", "klokkylen"],
    ["utantill", "utantill"],
  ] as const;
  for (const [environment, prefix] of [
    ["production", ""],
    ["staging", "staging"],
    ["development", "dev"],
  ]) {
    for (const [app, host] of apps) {
      if (app === "csk-ops" && environment === "development") continue;
      const name = [prefix, host].filter(Boolean).join("-");
      const env = {
        ...binding,
        ENVIRONMENT: environment,
        APP_ORIGIN:
          "https://" + (name ? name + "." : "") + "chalmerssangkor.se",
        OIDC_ISSUER:
          "https://" +
          (prefix ? prefix + "-" : "") +
          "portal.chalmerssangkor.se/api/auth",
      };
      const auth = applicationAuth(app, env, required);
      expect(auth.local).toBe(false);
      expect(auth.config?.expectedIssuer).toBe(env.OIDC_ISSUER);
      expect(auth.origin?.origin).toBe(env.APP_ORIGIN);
      expect(auth.status).toBe("✓ Hub sign-in");
      expect(auth.cookies?.name("session")).toBe("__Host-" + app + "_session");
      expect(auth.signIn).toBeFunction();
      expect(() =>
        applicationAuth(
          app,
          { ...env, APP_ORIGIN: "https://other.chalmerssangkor.se" },
          required,
        ),
      ).toThrow("APP_ORIGIN");
      expect(() =>
        applicationAuth(
          app,
          { ...env, OIDC_ISSUER: "https://wrong.example.test" },
          required,
        ),
      ).toThrow("OIDC_ISSUER");
    }
  }
});

test("optional Hub is disabled only when the Login Client pair is entirely absent", () => {
  const env = {
    ...binding,
    OIDC_ISSUER: "",
    OIDC_CLIENT_ID: "",
    OIDC_CLIENT_SECRET: "",
    COOKIE_SECRET: "",
  };
  const auth = applicationAuth("csk-bookie", env, optional);
  expect(auth.config).toBeUndefined();
  expect(auth.cookies).toBeUndefined();
  expect(auth.status).toBe("✗ Hub sign-in disabled");
  expect(() => applicationAuth("csk-bookie", env, required)).toThrow(
    "OIDC_CLIENT_SECRET",
  );
  for (const name of [
    "OIDC_CLIENT_ID",
    "OIDC_CLIENT_SECRET",
    "COOKIE_SECRET",
  ] as const)
    expect(() =>
      applicationAuth("csk-bookie", { ...binding, [name]: "" }, optional),
    ).toThrow(name);
  expect(() =>
    applicationAuth(
      "csk-bookie",
      {
        ...binding,
        COOKIE_SECRET: binding.OIDC_CLIENT_SECRET.repeat(3),
        OIDC_CLIENT_SECRET: binding.OIDC_CLIENT_SECRET.repeat(3),
      },
      optional,
    ),
  ).toThrow("COOKIE_SECRET");
  for (const APP_ORIGIN of [
    "http://bookie.chalmerssangkor.se",
    "https://bookie.chalmerssangkor.se/other",
    "https://bookie.chalmerssangkor.se:3333",
    "https://bookie.chalmerssangkor.se/../",
  ]) {
    expect(() =>
      applicationAuth("csk-bookie", { ...binding, APP_ORIGIN }, required),
    ).toThrow("APP_ORIGIN");
  }
  for (const OIDC_ISSUER of [
    "http://portal.chalmerssangkor.se/api/auth",
    "https://staging-portal.chalmerssangkor.se/api/auth",
    "https://portal.chalmerssangkor.se/api/auth?secret=hidden",
    "https://portal.chalmerssangkor.se/api/auth/",
  ]) {
    expect(() =>
      applicationAuth("csk-bookie", { ...binding, OIDC_ISSUER }, required),
    ).toThrow("OIDC_ISSUER");
  }
  try {
    applicationAuth(
      "csk-bookie",
      { ...binding, OIDC_CLIENT_SECRET: " secret-that-must-not-leak " },
      required,
    );
    throw Error("Expected an error");
  } catch (error) {
    expect(String(error)).toContain("OIDC_CLIENT_SECRET");
    expect(String(error)).not.toContain("secret-that-must-not-leak");
  }
});

test("website standalone cookies do not require or enable Hub", () => {
  const env = {
    ENVIRONMENT: "staging",
    NODE_ENV: "production",
    APP_ORIGIN: "https://staging.chalmerssangkor.se",
    COOKIE_SECRET: binding.COOKIE_SECRET,
  };
  const auth = applicationAuth("chalmers-sangkor", env, {
    hub: "optional",
    cookies: "required",
    sessionLifetimeMs: 8 * 3600000,
  });
  expect(auth.config).toBeUndefined();
  expect(auth.signIn).toBeUndefined();
  expect(auth.cookies.name("session")).toBe("__Host-chalmers-sangkor_session");
  expect(auth.cookies.sessionLifetimeMs).toBe(8 * 3600000);
  expect(() =>
    applicationAuth(
      "chalmers-sangkor",
      { ...env, COOKIE_SECRET: "" },
      { hub: "optional", cookies: "required" },
    ),
  ).toThrow("COOKIE_SECRET");
});

test("local and disposable image testing are opted in and cannot relax hosted settings", async () => {
  const env = {
    ...binding,
    ENVIRONMENT: "test",
    NODE_ENV: "test",
    APP_ORIGIN: "http://127.0.0.1:5174",
    OIDC_ISSUER: "https://synthetic.example.test/api/auth",
  };
  expect(
    applicationAuth("csk-bookie", { NODE_ENV: "development" }, optional).config,
  ).toBeUndefined();
  expect(() => applicationAuth("csk-bookie", env, required)).toThrow(
    "ENVIRONMENT",
  );
  const auth = applicationAuth("csk-bookie", env, optional);
  expect(auth.local).toBe(true);
  expect(auth.cookies?.name("session")).toBe("csk-bookie_session");
  if (!auth.config) throw new Error("Expected Hub configuration");
  const hub = auth.signIn({
    callbackPath: "/api/staff/hub/callback",
    fetchHub: async () =>
      Response.json({
        issuer: env.OIDC_ISSUER,
        authorization_endpoint: "https://synthetic.example.test/authorize",
        token_endpoint: "https://synthetic.example.test/token",
        jwks_uri: "https://synthetic.example.test/jwks",
        userinfo_endpoint: "https://synthetic.example.test/userinfo",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
      }),
  });
  expect(
    (await hub.begin()).authorization.searchParams.get("redirect_uri"),
  ).toBe(env.APP_ORIGIN + "/api/staff/hub/callback");
  const disposable = {
    hub: "optional",
    local: { hub: "optional", disposable: true },
  } as const;
  expect(
    applicationAuth(
      "csk-bookie",
      { ...env, NODE_ENV: "production" },
      disposable,
    ).local,
  ).toBe(true);
  expect(() =>
    applicationAuth("csk-bookie", { ...env, NODE_ENV: "production" }, optional),
  ).toThrow();
  for (const ENVIRONMENT of ["production", "staging", "preview", ""])
    expect(() =>
      applicationAuth(
        "csk-bookie",
        { ...env, ENVIRONMENT, NODE_ENV: "production" },
        disposable,
      ),
    ).toThrow();
  expect(() =>
    applicationAuth(
      "csk-bookie",
      { ...env, APP_ORIGIN: "https://evil.example.test" },
      disposable,
    ),
  ).toThrow();
  expect(() =>
    applicationAuth(
      "csk-bookie",
      { ...env, OIDC_ISSUER: "http://synthetic.example.test" },
      optional,
    ),
  ).toThrow("OIDC_ISSUER");
  expect(env.NODE_ENV).toBe("test");
});

test("Ops can generate isolated local cookies but never supplies a missing deployed secret", () => {
  const options = {
    ...required,
    cookies: "required",
    local: {
      hub: "optional",
      origin: "http://127.0.0.1",
      ephemeralCookies: true,
    },
  } as const;
  const local = { ENVIRONMENT: "development", NODE_ENV: "development" };
  const auth = applicationAuth("csk-ops", local, options);
  expect(auth.local).toBe(true);
  expect(auth.config).toBeUndefined();
  const token = auth.cookies.seal("session", "member");
  expect(
    applicationAuth("csk-ops", local, options).cookies.open(
      "session",
      token,
      isString,
    ),
  ).toBeUndefined();
  expect(() =>
    applicationAuth("csk-ops", { ...local, NODE_ENV: "production" }, options),
  ).toThrow();
  expect(() =>
    applicationAuth(
      "csk-ops",
      {
        ...binding,
        APP_ORIGIN: "https://ops.chalmerssangkor.se",
        COOKIE_SECRET: "",
      },
      options,
    ),
  ).toThrow("COOKIE_SECRET");
  expect(() =>
    applicationAuth(
      "csk-ops",
      { ...local, OIDC_CLIENT_ID: "partial" },
      options,
    ),
  ).toThrow("OIDC_CLIENT_SECRET");
  expect(() =>
    applicationAuth("csk-ops", { ...local, COOKIE_SECRET: "short" }, options),
  ).toThrow("COOKIE_SECRET");
});

test("cookie signatures and defaults survive the additive lifetime option", () => {
  let now = 123456789;
  const settings = {
    origin: new URL(binding.APP_ORIGIN),
    repository: "csk-bookie",
    cookieSecret: binding.COOKIE_SECRET,
  };
  const original = createAuthCookies(settings, () => now);
  const shorter = createAuthCookies(
    { ...settings, sessionLifetimeMs: 6 * 3600000 },
    () => now,
  );
  expect(original.sessionLifetimeMs).toBe(sessionLifetimeMs);
  // Fixed token produced by 0.1.1, before the session lifetime option existed.
  expect(original.seal("session", "member")).toBe(
    "eyJpc3N1ZWRBdCI6MTIzNDU2Nzg5LCJkYXRhIjoibWVtYmVyIn0.E7jwGP50FhLQ2HY4DnoOlhkdUQV-6rjIODDmKVSzeaQ",
  );
  expect(original.seal("session", "member")).toBe(
    shorter.seal("session", "member"),
  );
  expect(shorter.set("session", original.seal("session", "member"))).toContain(
    "Max-Age=21600;",
  );
  expect(shorter.set("login", original.seal("login", "transaction"))).toContain(
    "Max-Age=600;",
  );
  const token = original.seal("session", "member");
  now += 6 * 3600000;
  expect(shorter.open("session", token, isString)).toBeUndefined();
  expect(original.open("session", token, isString)?.data).toBe("member");
  for (const sessionLifetimeMs of [
    0,
    -1,
    999,
    1500,
    Infinity,
    NaN,
    401 * 86400000,
  ])
    expect(() => createAuthCookies({ ...settings, sessionLifetimeMs })).toThrow(
      "sessionLifetimeMs",
    );
});

test("both session models enforce the configured absolute expiry, without changing login lifetime", async () => {
  for (const lifetime of [4, 6, 8, 12].map((hours) => hours * 3600000)) {
    let now = 100000;
    const cookies = createAuthCookies(
      {
        origin: new URL(binding.APP_ORIGIN),
        repository: "csk-bookie",
        cookieSecret: binding.COOKIE_SECRET,
        sessionLifetimeMs: lifetime,
      },
      () => now,
    );
    const rows = new Map<string, Session<string>>();
    const store: SessionStore<string> = {
      async insert(key, value) {
        rows.set(key, value);
      },
      async find(key) {
        return rows.get(key);
      },
      async delete(key) {
        rows.delete(key);
      },
      async revokeFromHub() {},
    };
    const database = databaseSessions(store, cookies, () => now);
    const cookie = cookieSessions(cookies, isString, () => now);
    const first = await database.start("member");
    const second = await cookie.start("member");
    expect(first.expiresAt).toBe(now + lifetime);
    expect(second.expiresAt).toBe(first.expiresAt);
    expect(first.cookie).toContain("Max-Age=" + lifetime / 1000 + ";");
    expect(second.cookie).toContain("Max-Age=" + lifetime / 1000 + ";");
    const login = cookies.seal("login", "transaction");
    now += loginLifetimeMs;
    expect(cookies.open("login", login, isString)).toBeUndefined();
    now = first.expiresAt - 1;
    expect(
      (await database.read(cookies.read("session", first.cookie)))?.expiresAt,
    ).toBe(first.expiresAt);
    expect(
      (await cookie.read(cookies.read("session", second.cookie)))?.expiresAt,
    ).toBe(first.expiresAt);
    now++;
    expect(
      await database.read(cookies.read("session", first.cookie)),
    ).toBeUndefined();
    expect(
      await cookie.read(cookies.read("session", second.cookie)),
    ).toBeUndefined();
  }
});

test("independent Login Clients use any configured HTTPS origin with an exact trusted Hub issuer", async () => {
  const env = { ...binding, APP_ORIGIN: "https://member-app.example.org" };
  const auth = loginClientAuth("member-app", env, required);
  if (!auth.config) throw Error("Hub not configured");
  expect(auth.config.expectedIssuer).toBe(binding.OIDC_ISSUER);
  expect(auth.cookies.name("session")).toBe("__Host-member-app_session");
  const hub = auth.signIn({
    callbackPath: "/auth/callback",
    fetchHub: async () =>
      Response.json({
        issuer: env.OIDC_ISSUER,
        authorization_endpoint: "https://portal.chalmerssangkor.se/authorize",
        token_endpoint: "https://portal.chalmerssangkor.se/token",
        jwks_uri: "https://portal.chalmerssangkor.se/jwks",
        userinfo_endpoint: "https://portal.chalmerssangkor.se/userinfo",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
      }),
  });
  expect(
    (await hub.begin()).authorization.searchParams.get("redirect_uri"),
  ).toBe(env.APP_ORIGIN + "/auth/callback");
  expect(() =>
    loginClientAuth(
      "member-app",
      { ...env, OIDC_ISSUER: "https://evil.example.org" },
      required,
    ),
  ).toThrow("OIDC_ISSUER");
  expect(() =>
    loginClientAuth("member-app", env, {
      ...required,
      expectedIssuer: "https://dev-portal.chalmerssangkor.se/api/auth",
    }),
  ).toThrow("OIDC_ISSUER");
  for (const APP_ORIGIN of [
    "http://member-app.example.org",
    "http://localhost:3000",
    "https://localhost:3000",
    "https://member-app.example.org/path",
  ]) {
    expect(() =>
      loginClientAuth("member-app", { ...env, APP_ORIGIN }, required),
    ).toThrow("APP_ORIGIN");
  }
  expect(() => loginClientAuth("bad;cookie-name", env, required)).toThrow(
    "namespace",
  );
  expect(() => applicationAuth("csk-bookie", env, required)).toThrow(
    "APP_ORIGIN",
  );
  const local = {
    ...env,
    ENVIRONMENT: "test",
    NODE_ENV: "test",
    APP_ORIGIN: "http://localhost:3000",
    OIDC_ISSUER: "https://test-hub.example.test/api/auth",
  };
  expect(() => loginClientAuth("member-app", local, optional)).toThrow(
    "OIDC_ISSUER",
  );
  const testing = {
    ...required,
    local: { ...required, issuer: local.OIDC_ISSUER },
  };
  expect(
    loginClientAuth("member-app", local, testing).config?.expectedIssuer,
  ).toBe(local.OIDC_ISSUER);
  expect(() =>
    loginClientAuth(
      "member-app",
      { ...local, ENVIRONMENT: "production" },
      testing,
    ),
  ).toThrow();
  expect(() =>
    loginClientAuth(
      "member-app",
      { ...local, APP_ORIGIN: env.APP_ORIGIN },
      testing,
    ),
  ).toThrow("OIDC_ISSUER");
});

test("validated first-party context owns origin and tier; issuer remains exact", () => {
  for (const [environment, prefix] of [
    ["production", ""],
    ["staging", "staging-"],
    ["development", "dev-"],
  ]) {
    const env = {
      ...binding,
      ENVIRONMENT: environment,
      APP_VERSION: "1.0.0",
      APP_ORIGIN: "https://" + prefix + "bookie.chalmerssangkor.se",
      OIDC_ISSUER: "https://" + prefix + "portal.chalmerssangkor.se/api/auth",
    };
    const runtime = applicationRuntime("csk-bookie", env, { disposable: true });
    const auth = applicationAuth(
      runtime,
      { ...env, ENVIRONMENT: "test", APP_ORIGIN: "http://localhost" },
      optional,
    );
    expect(auth.local).toBe(false);
    expect(auth.config?.expectedIssuer).toBe(env.OIDC_ISSUER);
    expect(auth.origin?.origin).toBe(env.APP_ORIGIN);
    expect(auth.cookies?.name("session")).toBe("__Host-csk-bookie_session");
    expect(() =>
      applicationAuth(
        runtime,
        { ...env, OIDC_ISSUER: env.OIDC_ISSUER + "/" },
        required,
      ),
    ).toThrow("OIDC_ISSUER");
    expect(() =>
      applicationAuth(runtime, { ...env, COOKIE_SECRET: "" }, required),
    ).toThrow("COOKIE_SECRET");
  }
  const hub = applicationRuntime("csk-hub", {
    ...binding,
    APP_VERSION: "1",
    APP_ORIGIN: "https://portal.chalmerssangkor.se",
  });
  expect(() => applicationAuth(hub, binding, required)).toThrow(
    "Unknown auth application",
  );
});

test("runtime local and test contexts still require independent auth policy opt-ins", () => {
  const env = { NODE_ENV: "development" };
  const runtime = applicationRuntime("csk-ops", env, {
    localOrigin: "http://127.0.0.1:5176",
  });
  const localPolicy = {
    hub: "required",
    cookies: "required",
    local: { hub: "optional", ephemeralCookies: true },
  } as const;
  const auth = applicationAuth(runtime, env, localPolicy);
  expect(auth.local).toBe(true);
  expect(auth.config).toBeUndefined();
  expect(auth.cookies.name("login")).toBe("csk-ops_login");
  expect(auth.origin.origin).toBe("http://127.0.0.1:5176");
  expect(() => applicationAuth(runtime, env, required)).toThrow("opt-in");

  const testEnv = { NODE_ENV: "test", APP_ORIGIN: "http://localhost:5176" };
  const testRuntime = applicationRuntime("csk-ops", testEnv);
  expect(() => applicationAuth(testRuntime, testEnv, required)).toThrow(
    "opt-in",
  );
  expect(() => applicationAuth(testRuntime, testEnv, localPolicy)).toThrow(
    "COOKIE_SECRET",
  );
  const explicit = applicationAuth(
    testRuntime,
    { ...testEnv, COOKIE_SECRET: binding.COOKIE_SECRET },
    localPolicy,
  );
  expect(explicit.local).toBe(true);
  expect(explicit.config).toBeUndefined();

  const disposableEnv = {
    ...testEnv,
    NODE_ENV: "production",
    ENVIRONMENT: "development",
  };
  const disposableRuntime = applicationRuntime("csk-ops", disposableEnv, {
    disposable: true,
  });
  expect(() =>
    applicationAuth(disposableRuntime, disposableEnv, localPolicy),
  ).toThrow("opt-in");
  const disposablePolicy = {
    ...localPolicy,
    local: { ...localPolicy.local, disposable: true },
  };
  expect(() =>
    applicationAuth(disposableRuntime, disposableEnv, disposablePolicy),
  ).toThrow("COOKIE_SECRET");
  expect(
    applicationAuth(
      disposableRuntime,
      { ...disposableEnv, COOKIE_SECRET: binding.COOKIE_SECRET },
      disposablePolicy,
    ).local,
  ).toBe(true);

  // Generic clients keep accepting independently chosen HTTPS origins (and trailing slash).
  expect(
    loginClientAuth(
      "independent",
      { ...binding, APP_ORIGIN: "https://independent.example.org/" },
      required,
    ).origin?.origin,
  ).toBe("https://independent.example.org");
});

test("deployed login derives issuer without an env setting; API-only or cookie-only does not opt into login", async () => {
  for (const [environment, prefix] of [
    ["production", ""],
    ["staging", "staging-"],
    ["development", "dev-"],
  ] as const) {
    const env = {
      ...binding,
      ENVIRONMENT: environment,
      APP_ORIGIN: "https://" + prefix + "bookie.chalmerssangkor.se",
      APP_VERSION: "1",
      OIDC_ISSUER: "",
    };
    const issuer = "https://" + prefix + "portal.chalmerssangkor.se/api/auth";
    const runtime = applicationRuntime("csk-bookie", env);
    const auth = applicationAuth(runtime, env, required);
    expect(auth.config?.expectedIssuer).toBe(issuer);
    expect(
      applicationAuth("csk-bookie", env, required).config?.expectedIssuer,
    ).toBe(issuer);
    if (!auth.config) throw Error("Expected auth");
    expect(auth.config.clientId).toBe(env.OIDC_CLIENT_ID);
    const signIn = auth.signIn({
      callbackPath: "/auth/callback",
      fetchHub: async () =>
        Response.json({
          issuer,
          authorization_endpoint: issuer + "/authorize",
          token_endpoint: issuer + "/token",
          jwks_uri: issuer + "/jwks",
          userinfo_endpoint: issuer + "/userinfo",
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
        }),
    });
    expect((await signIn.begin()).authorization.origin).toBe(
      new URL(issuer).origin,
    );
    const cookieOnly = {
      ...env,
      OIDC_CLIENT_ID: "",
      OIDC_CLIENT_SECRET: "",
      API_CLIENT_ID: "service",
      API_CLIENT_SECRET: "service-secret",
      HUB_ISSUER: issuer,
    };
    const disabled = applicationAuth(runtime, cookieOnly, {
      hub: "optional",
      cookies: "required",
    });
    expect(disabled.config).toBeUndefined();
    expect(disabled.cookies).toBeDefined();
    expect(() =>
      applicationAuth(runtime, { ...env, HUB_ISSUER: issuer + "/" }, required),
    ).toThrow("HUB_ISSUER");
    expect(() =>
      applicationAuth(
        runtime,
        { ...env, HUB_ISSUER: issuer, OIDC_ISSUER: issuer + "/" },
        required,
      ),
    ).toThrow("HUB_ISSUER");
  }
});

test("explicit HUB_ISSUER works for external and local Login Clients; local never derives hosted DEV", () => {
  const external = {
    ...binding,
    APP_ORIGIN: "https://example.org",
    HUB_ISSUER: binding.OIDC_ISSUER,
    OIDC_ISSUER: "",
  };
  expect(
    loginClientAuth("external", external, required).config?.expectedIssuer,
  ).toBe(binding.OIDC_ISSUER);
  const local = {
    ...external,
    ENVIRONMENT: "development",
    NODE_ENV: "development",
    APP_ORIGIN: "http://localhost:3000",
    HUB_ISSUER: "https://fixture.example.test/api/auth",
  };
  const runtime = applicationRuntime("csk-bookie", local);
  expect(applicationAuth(runtime, local, optional).config?.expectedIssuer).toBe(
    local.HUB_ISSUER,
  );
  expect(() =>
    applicationAuth(runtime, { ...local, HUB_ISSUER: "" }, optional),
  ).toThrow("HUB_ISSUER");
});
