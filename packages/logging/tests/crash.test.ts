import { describe, expect, test } from "bun:test";

const source = new URL("../src/index.ts", import.meta.url).pathname;

/** Runs a server that crashes, since a crash ends the process. */
async function crash(statement: string) {
  const server = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { createLogger, logCrashes } from ${JSON.stringify(source)};
       logCrashes(createLogger({ service: "example", env: {} }));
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
