import { describe, expect, test } from "bun:test";

const source = new URL("../src/index.ts", import.meta.url).pathname;
const runtimeSource = new URL("../../runtime/src/index.ts", import.meta.url)
  .pathname;

/** Runs a server that crashes, since a crash ends the process. */
async function crash(
  statement: string,
  env: Record<string, string> = {},
  service = "example",
) {
  const server = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { createLogger, logCrashes } from ${JSON.stringify(source)};
       logCrashes(createLogger({ service: ${JSON.stringify(service)}, env: ${JSON.stringify(env)} }));
       setInterval(() => {}, 1000);
       const error = Object.assign(new Error("Connection lost"), {
         client: { connectionString: "postgres://app:hunter2@db/app" },
       });
       ${statement}`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(server.stdout).text(),
    new Response(server.stderr).text(),
    server.exited,
  ]);
  return { stdout, stderr, code };
}

describe("logCrashes", () => {
  test.each([
    ["an uncaught error", "setTimeout(() => { throw error; });"],
    ["an unhandled rejection", "void Promise.reject(error);"],
  ])("logs %s once and exits", async (_name, statement) => {
    const { stdout, stderr, code } = await crash(statement);

    expect(code).toBe(1);
    expect(stderr).toBe("");
    const lines = stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      level: "fatal",
      msg: "app.crashed",
      err: { type: "Error", message: "Connection lost" },
    });
    expect(stdout).not.toContain("hunter2");
  });
});

test("bootstrap logs a startup configuration failure before a runtime-aware logger can exist", async () => {
  const env = {
    NODE_ENV: "production",
    ENVIRONMENT: "staging",
    APP_VERSION: "1.2.3",
    APP_ORIGIN:
      "https://staging-ops.chalmerssangkor.se/path?token=synthetic-private-value",
  };
  const { stdout, stderr, code } = await crash(
    `import { applicationRuntime } from ${JSON.stringify(runtimeSource)};
     setTimeout(() => applicationRuntime("csk-ops", ${JSON.stringify(env)}));`,
    env,
    "csk-ops",
  );
  expect(code).toBe(1);
  expect(stderr).toBe("");
  const lines = stdout.trim().split("\n");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({
    level: "fatal",
    msg: "app.crashed",
    service: "csk-ops",
    environment: "staging",
    version: "1.2.3",
    err: { type: "Error", message: "Unexpected APP_ORIGIN" },
  });
  expect(stdout).not.toContain("synthetic-private-value");
});
