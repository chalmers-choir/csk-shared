import { test, expect } from "bun:test";
import { applicationRuntime } from "@chalmers-choir/runtime";
import { applicationStorage, storageConfig, memoryStorage } from "../src";
const config = {
  S3_ENDPOINT: "http://localhost:3900",
  S3_REGION: "garage",
  S3_BUCKET: "files",
  S3_ACCESS_KEY_ID: "test",
  S3_SECRET_ACCESS_KEY: "private",
};
test("requires explicit path-style configuration", () => {
  expect(storageConfig(config).virtualHostedStyle).toBe(false);
  for (const name of Object.keys(config))
    expect(() => storageConfig({ ...config, [name]: " " })).toThrow(name);
  for (const endpoint of [
    "nonsense",
    "ftp://invalid",
    "https://invalid/path",
    "https://user:private@invalid",
  ])
    expect(() => storageConfig({ ...config, S3_ENDPOINT: endpoint })).toThrow(
      "Invalid S3_ENDPOINT",
    );
});
test("memory copies bytes and rejects bucket overrides", async () => {
  const api = memoryStorage();
  const bytes = new Uint8Array([1]);
  await api.write("x", bytes, "image/png");
  bytes[0] = 2;
  expect(await api.read("x")).toEqual(new Uint8Array([1]));
  await expect(api.read("s3://another/key")).rejects.toMatchObject({
    kind: "invalid",
  });
  await api.delete("x");
  await expect(api.read("x")).rejects.toMatchObject({ kind: "missing" });
});

test("binds the expected application bucket and deployment at startup", () => {
  for (const [tier, prefix] of [
    ["development", "dev-"],
    ["staging", "staging-"],
    ["production", ""],
  ]) {
    const env = {
      ...config,
      ENVIRONMENT: tier,
      S3_ENDPOINT: "https://" + prefix + "s3.chalmerssangkor.se:443/",
    };
    expect(applicationStorage("files", env).inventory).toBeFunction();
    expect(() => applicationStorage("other", env)).toThrow("S3_BUCKET");
    for (const invalid of [
      { ENVIRONMENT: "unknown" },
      { S3_REGION: "other" },
      { S3_ENDPOINT: config.S3_ENDPOINT },
      { S3_SECRET_ACCESS_KEY: "" },
      { ENVIRONMENT: tier === "production" ? "staging" : "production" },
    ])
      expect(() =>
        applicationStorage("files", { ...env, ...invalid }),
      ).toThrow();
  }
});

test("optionally omits local settings, but rejects partial or unsafe bindings", () => {
  const options = { local: "optional" } as const;
  const env = {
    ENVIRONMENT: "development",
    APP_ORIGIN: "http://localhost:3000",
  };
  expect(applicationStorage("bookie", env, options)).toBeUndefined();
  expect(() =>
    applicationStorage("bookie", { ...env, NODE_ENV: "production" }, options),
  ).toThrow("S3_ENDPOINT");
  expect(
    applicationStorage("bookie", { ...env, S3_BUCKET: "" }, options),
  ).toBeUndefined();
  for (const name of Object.keys(config))
    expect(() =>
      applicationStorage("bookie", { ...env, [name]: "configured" }, options),
    ).toThrow();
  expect(() =>
    applicationStorage("bookie", env, { local: "required" }),
  ).toThrow("S3_ENDPOINT");

  const local = { ...env, ...config, S3_BUCKET: "bookie-local" };
  expect(
    applicationStorage("bookie", local, options)?.inventory,
  ).toBeFunction();
  for (const invalid of [
    { S3_BUCKET: "bookie" },
    { S3_BUCKET: "other-local" },
    { S3_REGION: "other" },
    { S3_ENDPOINT: "http://example.test:3900" },
    { S3_ENDPOINT: "https://dev-s3.chalmerssangkor.se" },
    { S3_SECRET_ACCESS_KEY: "" },
  ])
    expect(() =>
      applicationStorage("bookie", { ...local, ...invalid }, options),
    ).toThrow();
});

test("local Compose and fixture buckets are available only to an isolated local application", () => {
  const options = { local: "required", publicHost: "portal" } as const;
  const env = {
    ...config,
    ENVIRONMENT: "test",
    APP_ORIGIN: "http://localhost:3000",
    S3_BUCKET: "fixture-example",
  };
  expect(applicationStorage("csk-hub", env, options).inventory).toBeFunction();
  expect(
    applicationStorage(
      "csk-hub",
      { ...env, S3_ENDPOINT: "http://[::1]:3900" },
      options,
    ).inventory,
  ).toBeFunction();
  const compose = {
    ...env,
    NODE_ENV: "production",
    ENVIRONMENT: "development",
    S3_BUCKET: "csk-hub-local",
    S3_ENDPOINT: "http://garage:3900",
  };
  expect(
    applicationStorage("csk-hub", compose, options).inventory,
  ).toBeFunction();
  expect(() =>
    applicationStorage(
      "csk-hub",
      { ...compose, APP_ORIGIN: "https://dev-portal.chalmerssangkor.se" },
      options,
    ),
  ).toThrow();
  expect(() =>
    applicationStorage(
      "csk-hub",
      { ...compose, APP_ORIGIN: undefined },
      options,
    ),
  ).toThrow();
  expect(() =>
    applicationStorage(
      "csk-hub",
      { ...compose, ENVIRONMENT: "production" },
      options,
    ),
  ).toThrow();
});

test("deployed bindings stay strict even when local storage is optional", () => {
  const options = { local: "optional", publicHost: "portal" } as const;
  for (const [tier, prefix] of [
    ["development", "dev-"],
    ["staging", "staging-"],
    ["production", ""],
  ]) {
    const env = {
      ENVIRONMENT: tier,
      NODE_ENV: "production",
      APP_ORIGIN: "https://" + prefix + "portal.chalmerssangkor.se",
    };
    expect(() => applicationStorage("csk-hub", env, options)).toThrow(
      "S3_ENDPOINT",
    );
    const deployed = {
      ...env,
      ...config,
      S3_ENDPOINT: "https://" + prefix + "s3.chalmerssangkor.se",
      S3_BUCKET: "csk-hub",
    };
    expect(
      applicationStorage("csk-hub", deployed, options)?.inventory,
    ).toBeFunction();
    for (const invalid of [
      { APP_ORIGIN: "https://other.chalmerssangkor.se" },
      { S3_BUCKET: "fixture-foo" },
      { S3_ENDPOINT: config.S3_ENDPOINT },
      { S3_REGION: "other" },
      { S3_ACCESS_KEY_ID: "" },
    ])
      expect(() =>
        applicationStorage("csk-hub", { ...deployed, ...invalid }, options),
      ).toThrow();
  }
  expect(() =>
    applicationStorage(
      "csk-hub",
      { NODE_ENV: "production", ENVIRONMENT: "development" },
      { local: "optional" },
    ),
  ).toThrow("S3_ENDPOINT");
});

test("first-party runtime supplies canonical deployed origin and tier, including website apex", () => {
  for (const [ENVIRONMENT, prefix, website] of [
    ["development", "dev-", "dev."],
    ["staging", "staging-", "staging."],
    ["production", "", ""],
  ]) {
    const env = {
      NODE_ENV: "production",
      APP_VERSION: "1.0.0",
      ENVIRONMENT,
      APP_ORIGIN: "https://" + prefix + "portal.chalmerssangkor.se",
    };
    const runtime = applicationRuntime("csk-hub", env, { disposable: true });
    const options = { runtime, local: "optional" } as const;
    // The storage settings are independent; no second origin/tier parser runs.
    const storageEnv = {
      ...config,
      NODE_ENV: "production",
      S3_ENDPOINT: "https://" + prefix + "s3.chalmerssangkor.se",
      S3_BUCKET: "csk-hub",
    };
    expect(
      applicationStorage("csk-hub", storageEnv, options)?.inventory,
    ).toBeFunction();
    expect(() => applicationStorage("csk-hub", {}, options)).toThrow(
      "S3_ENDPOINT",
    );
    expect(() =>
      applicationStorage(
        "csk-bookie",
        { ...storageEnv, S3_BUCKET: "csk-bookie" },
        options,
      ),
    ).toThrow("application");
    for (const invalid of [
      { S3_ENDPOINT: "http://127.0.0.1:3900" },
      { S3_ENDPOINT: "http://garage:3900" },
      {
        S3_ENDPOINT:
          "https://" +
          (prefix === "dev-" ? "staging-" : "dev-") +
          "s3.chalmerssangkor.se",
      },
      { S3_BUCKET: "fixture-local" },
      { S3_REGION: "other" },
    ])
      expect(() =>
        applicationStorage("csk-hub", { ...storageEnv, ...invalid }, options),
      ).toThrow();
    const websiteRuntime = applicationRuntime("chalmers-sangkor", {
      ...env,
      APP_ORIGIN: "https://" + website + "chalmerssangkor.se",
    });
    expect(
      applicationStorage(
        "chalmers-sangkor",
        { ...storageEnv, S3_BUCKET: "chalmers-sangkor" },
        { runtime: websiteRuntime, local: "required" },
      ).inventory,
    ).toBeFunction();
  }
});

test("runtime does not itself grant local Garage access", () => {
  const runtime = applicationRuntime("csk-bookie", { NODE_ENV: "development" });
  const options = { runtime, local: "optional" } as const;
  const env = {
    NODE_ENV: "development",
    ...config,
    S3_BUCKET: "csk-bookie-local",
  };
  expect(applicationStorage("csk-bookie", {}, options)).toBeUndefined();
  expect(
    applicationStorage("csk-bookie", env, options)?.inventory,
  ).toBeFunction();
  for (const invalid of [
    { S3_ENDPOINT: "http://garage:3900" },
    { S3_ENDPOINT: "http://garage:3901" },
    { S3_ENDPOINT: "http://untrusted:3900" },
    { S3_ENDPOINT: "https://localhost:3900" },
    { S3_BUCKET: "csk-bookie" },
    { S3_REGION: "other" },
    { S3_ACCESS_KEY_ID: "" },
  ])
    expect(() =>
      applicationStorage("csk-bookie", { ...env, ...invalid }, options),
    ).toThrow();
  const testRuntime = applicationRuntime("csk-bookie", { NODE_ENV: "test" });
  expect(
    applicationStorage(
      "csk-bookie",
      {},
      { runtime: testRuntime, local: "optional" },
    ),
  ).toBeUndefined();
  expect(() =>
    applicationStorage(
      "csk-bookie",
      { ...env, S3_ENDPOINT: "http://garage:3900" },
      { runtime: testRuntime, local: "required" },
    ),
  ).toThrow("S3_ENDPOINT");
  expect(() =>
    applicationStorage(
      "csk-bookie",
      { ...env, NODE_ENV: "production" },
      options,
    ),
  ).toThrow("runtime");
  expect(() =>
    applicationStorage(
      "csk-bookie",
      { ...env, NODE_ENV: "production" },
      { runtime: testRuntime, local: "required" },
    ),
  ).toThrow("APP_ORIGIN");
});

test("explicitly disposable production-image fixtures need storage and loopback origin for private Compose Garage", () => {
  const env = {
    NODE_ENV: "production",
    ENVIRONMENT: "test",
    APP_ORIGIN: "http://localhost:3000",
  };
  expect(() => applicationRuntime("csk-hub", env)).toThrow("ENVIRONMENT");
  const runtime = applicationRuntime("csk-hub", env, { disposable: true });
  const options = { runtime, local: "optional" } as const;
  expect(() =>
    applicationStorage("csk-hub", { NODE_ENV: "production" }, options),
  ).toThrow("S3_ENDPOINT");
  for (const S3_ENDPOINT of [
    "http://127.0.0.1:3900",
    "http://[::1]:3900",
    "http://garage:3900",
  ]) {
    expect(
      applicationStorage(
        "csk-hub",
        { ...env, ...config, S3_ENDPOINT, S3_BUCKET: "fixture-example" },
        options,
      )?.inventory,
    ).toBeFunction();
  }
  expect(() =>
    applicationStorage(
      "csk-hub",
      {
        ...env,
        ...config,
        S3_ENDPOINT: "http://garage:3901",
        S3_BUCKET: "fixture-example",
      },
      options,
    ),
  ).toThrow("S3_ENDPOINT");
  expect(() =>
    applicationStorage(
      "csk-hub",
      {
        ...env,
        ...config,
        S3_ENDPOINT: "http://garage:3900",
        S3_BUCKET: "csk-hub",
      },
      options,
    ),
  ).toThrow("S3_BUCKET");
});
