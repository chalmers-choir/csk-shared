import { describe, expect, test } from "bun:test";
import { applicationRuntime } from "../../runtime/src/index";
import {
  createLogger,
  type RuntimeLogMetadata,
  withLogContext,
} from "../src/index";

function setup(env: Record<string, string> = {}) {
  const lines: string[] = [];
  const log = createLogger({
    service: "example",
    env,
    write: (line) => lines.push(line),
  });
  return { log, entries: () => lines.map((line) => JSON.parse(line)) };
}

describe("createLogger", () => {
  test("writes one flat JSON object per line", () => {
    const { log, entries } = setup({
      ENVIRONMENT: "production",
      APP_VERSION: "1.2.3",
    });
    log.info("groups.listed", { memberCount: 42 });
    expect(entries()).toEqual([
      {
        time: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
        level: "info",
        service: "example",
        environment: "production",
        version: "1.2.3",
        memberCount: 42,
        msg: "groups.listed",
      },
    ]);
  });

  test("leaves out an unknown environment and calls an unknown version dev", () => {
    const { log, entries } = setup({ ENVIRONMENT: "", APP_VERSION: "" });
    log.warn("api.slow");
    expect(entries()).toEqual([
      {
        time: expect.any(String),
        level: "warn",
        service: "example",
        version: "dev",
        msg: "api.slow",
      },
    ]);
  });

  test.each([
    [{ ENVIRONMENT: "development" }, ["debug", "info"]],
    [{ ENVIRONMENT: "staging" }, ["debug", "info"]],
    [{ ENVIRONMENT: "production" }, ["info"]],
    [{}, ["info"]],
    [{ ENVIRONMENT: "production", LOG_LEVEL: "debug" }, ["debug", "info"]],
    [{ ENVIRONMENT: "staging", LOG_LEVEL: "" }, ["debug", "info"]],
    [{ LOG_LEVEL: "warn" }, []],
  ])("chooses the level from %p", (env, expected) => {
    const { log, entries } = setup(env);
    log.debug("example");
    log.info("example");
    expect(entries().map(({ level }) => level)).toEqual(expected);
  });

  test("rejects an unknown LOG_LEVEL", () => {
    expect(() => setup({ LOG_LEVEL: "loud" })).toThrow("loud");
  });

  test("writes audit events whatever the level is", () => {
    const { log, entries } = setup({ LOG_LEVEL: "fatal" });
    log.audit("auth.signed_in", { actorId: "a1" });
    expect(entries()).toEqual([
      expect.objectContaining({ level: "info", audit: true, actorId: "a1" }),
    ]);
  });

  test("redacts credentials and email addresses", () => {
    const { log, entries } = setup();
    log.info("example", { email: "a@b.se", user: { password: "hunter2" } });
    expect(entries()[0]).toMatchObject({
      email: "[Redacted]",
      user: { password: "[Redacted]" },
    });
  });

  test("adds the context across awaits and only there", async () => {
    const { log, entries } = setup();
    await withLogContext({ requestId: "r1" }, async () => {
      await Bun.sleep(1);
      log.info("inside");
    });
    log.info("outside");
    expect(entries().map(({ requestId }) => requestId)).toEqual([
      "r1",
      undefined,
    ]);
  });
});

describe("runtime metadata", () => {
  const runtime = applicationRuntime("csk-ops", {
    NODE_ENV: "production",
    ENVIRONMENT: "staging",
    APP_ORIGIN: "https://staging-ops.chalmerssangkor.se",
    APP_VERSION: "1.2.3",
  });

  test("derives service and overrides raw env metadata without logging the runtime object", () => {
    const lines: string[] = [];
    const metadata = {
      ...runtime.public,
      origin: "https://example.test/private",
      cookieSecret: "never-log-this",
    };
    const log = createLogger({
      runtime: metadata,
      env: { ENVIRONMENT: "production", APP_VERSION: "old" },
      write: (line) => lines.push(line),
    });
    log.debug("example");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      time: expect.any(String),
      level: "debug",
      service: "csk-ops",
      environment: "staging",
      version: "1.2.3",
      msg: "example",
    });
    expect(lines[0]).not.toContain("never-log-this");
    expect(lines[0]).not.toContain("example.test/private");
  });

  test.each([
    ["development", ["debug", "info"]],
    ["staging", ["debug", "info"]],
    ["production", ["info"]],
    ["test", ["info"]],
  ] as const)(
    "uses effective %s for default levels",
    (environment, expected) => {
      const lines: string[] = [];
      const log = createLogger({
        runtime: { ...runtime.public, environment },
        env: { ENVIRONMENT: "development", LOG_LEVEL: "" },
        write: (line) => lines.push(line),
      });
      log.debug("example");
      log.info("example");
      expect(lines.map((line) => JSON.parse(line).level)).toEqual([
        ...expected,
      ]);
    },
  );

  test("explicit LOG_LEVEL still applies; audit, context and redaction remain intact", async () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "csk-ops",
      runtime: runtime.public,
      env: { LOG_LEVEL: "fatal" },
      write: (line) => lines.push(line),
    });
    log.info("hidden");
    await withLogContext({ requestId: "r1" }, async () => {
      await Bun.sleep(1);
      log.audit("auth.signed_in", {
        actorId: "a1",
        token: "example-secret",
        user: { password: "example-password" },
      });
    });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "info",
      audit: true,
      requestId: "r1",
      service: "csk-ops",
      environment: "staging",
      version: "1.2.3",
      actorId: "a1",
      token: "[Redacted]",
      user: { password: "[Redacted]" },
    });
    expect(lines[0]).not.toContain("example-secret");
    expect(lines[0]).not.toContain("example-password");
    expect(() =>
      createLogger({ runtime: runtime.public, env: { LOG_LEVEL: "loud" } }),
    ).toThrow("loud");
  });

  test("rejects inconsistent service and malformed metadata without echoing the values", () => {
    expect(() =>
      createLogger({
        service: "another-app",
        runtime: runtime.public,
        env: {},
      }),
    ).toThrow("Logger service must match runtime appId");
    for (const metadata of [
      { ...runtime.public, appId: " secret-value " },
      { ...runtime.public, environment: "secret-value" },
      { ...runtime.public, version: " secret-value " },
    ]) {
      expect(() =>
        createLogger({ runtime: metadata as RuntimeLogMetadata, env: {} }),
      ).toThrow(/^Invalid runtime (appId|environment|version)$/);
    }
  });
});

describe("err", () => {
  function logged(err: unknown) {
    const { log, entries } = setup();
    log.error("example", { err });
    return entries()[0].err;
  }

  test("keeps the type, message, code, stack and cause", () => {
    const cause = Object.assign(new TypeError("refused"), {
      code: "ECONNREFUSED",
    });
    expect(logged(new Error("two\nlines", { cause }))).toEqual({
      type: "Error",
      message: "two\nlines",
      stack: expect.stringMatching(/^at /),
      cause: {
        type: "TypeError",
        message: "refused",
        code: "ECONNREFUSED",
        stack: expect.stringMatching(/^at /),
      },
    });
  });

  test("keeps no message or bound value of a database error", () => {
    const postgres = Object.assign(new Error("bad uuid: secret-value"), {
      code: "22P02",
      detail: "secret-value",
    });
    const query = Object.assign(
      new Error("Failed query\nparams: secret-value", { cause: postgres }),
      { query: "select $1", params: ["secret-value"] },
    );
    const wrapper = new Error("Saving failed: secret-value", { cause: query });
    const err = logged(wrapper);
    expect(JSON.stringify(err)).not.toContain("secret-value");
    expect(err.cause.cause.code).toBe("22P02");
  });

  test("reduces other thrown values to their type", () => {
    expect(logged("secret-value")).toEqual({ type: "string" });
  });

  test("ends a circular chain of causes", () => {
    const error = new Error("loop");
    error.cause = error;
    expect(logged(error).type).toBe("Error");
  });
});
