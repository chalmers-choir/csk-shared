import { expect, test } from "bun:test";
import {
  applicationOrigin,
  applicationRuntime,
  hubIssuer,
  type ApplicationId,
} from "../src";

const production = {
  NODE_ENV: "production",
  ENVIRONMENT: "production",
  APP_VERSION: "1.2.3",
  APP_ORIGIN: "https://bookie.chalmerssangkor.se",
};

test("first-party origins match the repository and deployment tier", () => {
  const cases = [
    ["csk-hub", "portal", "dev-portal", "staging-portal"],
    ["chalmers-sangkor", "", "dev", "staging"],
    ["csk-bookie", "bookie", "dev-bookie", "staging-bookie"],
    ["csk-ops", "ops", "dev-ops", "staging-ops"],
    ["klokkylen", "klokkylen", "dev-klokkylen", "staging-klokkylen"],
    ["utantill", "utantill", "dev-utantill", "staging-utantill"],
  ] as const;
  for (const [appId, prod, dev, staging] of cases) {
    for (const [tier, host] of [
      ["production", prod],
      ["development", dev],
      ["staging", staging],
    ] as const) {
      const origin =
        "https://" + (host ? host + "." : "") + "chalmerssangkor.se";
      const runtime = applicationRuntime(
        appId,
        { ...production, ENVIRONMENT: tier, APP_ORIGIN: origin },
        { disposable: true, localOrigin: "http://localhost" },
      );
      expect(runtime.mode).toBe("deployed");
      expect(runtime.origin).toBe(origin);
      expect(applicationOrigin(appId, tier)).toBe(origin);
      if (appId === "csk-hub")
        expect(hubIssuer(tier)).toBe(origin + "/api/auth");
      expect(runtime.public).toEqual({
        appId,
        environment: tier,
        version: "1.2.3",
      });
    }
  }
  expect(() =>
    applicationRuntime("other" as ApplicationId, production),
  ).toThrow("application ID");
});

test("rejects incomplete or inconsistent deployments without logging values", () => {
  for (const [key, values] of Object.entries({
    NODE_ENV: ["", "prod", "development", "test"],
    ENVIRONMENT: ["", "dev", "test", "staging", "development"],
    APP_VERSION: ["", "   ", " v1"],
    APP_ORIGIN: [
      "",
      "http://localhost",
      "http://bookie.chalmerssangkor.se",
      "https://ops.chalmerssangkor.se",
      "https://secret@bookie.chalmerssangkor.se",
      ...["/", "/path", "?secret", "#secret", ":444", ".example.com"].map(
        (s) => production.APP_ORIGIN + s,
      ),
    ],
  })) {
    for (const value of values) {
      const run = () =>
        applicationRuntime("csk-bookie", { ...production, [key]: value });
      expect(run).toThrow();
      expect(run).not.toThrow(/secret/);
    }
  }
  expect(() => applicationRuntime("csk-hub", {})).toThrow("NODE_ENV");
});

test("local defaults are development-only and empty Compose values are absent", () => {
  const env = {
    NODE_ENV: "development",
    APP_ORIGIN: "",
    ENVIRONMENT: "",
    PORT: "",
    APP_VERSION: "",
  };
  const options = { localOrigin: "http://localhost:3000" };
  const local = applicationRuntime("csk-hub", env, options);
  expect(local.mode).toBe("local");
  expect(local.origin).toBe(options.localOrigin);
  expect(local.port).toBeUndefined();
  expect(local.version).toBe("dev");
  expect(applicationRuntime("csk-hub", env).origin).toBeUndefined();
  const runner = applicationRuntime("csk-hub", { NODE_ENV: "test" }, options);
  expect(runner.mode).toBe("test");
  expect(runner.origin).toBeUndefined();
  for (const origin of [
    "https://example.com",
    "http://localhost/path",
    "http://127.1",
    "ftp://localhost",
    "http://localhost.evil",
    "http://user@localhost",
  ])
    expect(() =>
      applicationRuntime("csk-hub", { ...env, APP_ORIGIN: origin }, options),
    ).toThrow("APP_ORIGIN");
});

test("production-image tests require explicit opt-in, tier and loopback", () => {
  const options = { disposable: true, localOrigin: "http://localhost" };
  for (const tier of ["development", "test"]) {
    for (const origin of [
      "http://localhost",
      "https://127.0.0.1:3102",
      "http://[::1]",
    ]) {
      const env = {
        NODE_ENV: "production",
        ENVIRONMENT: tier,
        APP_ORIGIN: origin,
      };
      expect(applicationRuntime("csk-bookie", env, options).mode).toBe("test");
      expect(() => applicationRuntime("csk-bookie", env)).toThrow();
      expect(() =>
        applicationRuntime("csk-bookie", { ...env, APP_ORIGIN: "" }, options),
      ).toThrow("APP_ORIGIN");
    }
  }
  for (const tier of ["", "production", "staging"])
    expect(() =>
      applicationRuntime(
        "csk-bookie",
        { ...production, ENVIRONMENT: tier, APP_ORIGIN: "http://localhost" },
        options,
      ),
    ).toThrow();
});

test("port must be a decimal integer in range", () => {
  const parse = (PORT: string) =>
    applicationRuntime("csk-bookie", { ...production, PORT }).port;
  expect(parse("1")).toBe(1);
  expect(parse("65535")).toBe(65535);
  for (const value of [
    "0",
    "65536",
    "-1",
    "+1",
    " 1",
    "1.0",
    "1e2",
    "0xff",
    "abc",
  ])
    expect(() => parse(value)).toThrow("PORT");
});
