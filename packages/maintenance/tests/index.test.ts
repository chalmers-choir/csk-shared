import { expect, spyOn, test } from "bun:test";
import {
  maintenance,
  targetLabel,
  type Command,
  type Options,
} from "../src/index";

function run(args: string[], input = "", origin = "http://localhost") {
  const result = Bun.spawnSync([process.execPath, "fixture.ts", ...args], {
    cwd: import.meta.dir,
    stdin: Buffer.from(input),
    env: { ...process.env, TEST_ORIGIN: origin },
  });
  return {
    code: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

test("scripted writes require validated input and confirmation and preserve status", () => {
  expect(run([]).output).toContain("change ID --yes");
  expect(run(["change", "42"]).code).toBe(2);
  expect(run(["change", "bad", "--yes"]).code).toBe(2);
  expect(run(["change", "42", "--yes"]).code).toBe(7);
  expect(run(["fail"]).output).not.toContain("private details");
  expect(run(["fail"]).code).toBe(1);
});

test("plain menu validates input and cancels on blank, refusal or EOF", () => {
  for (const end of ["", "n\n", "\n"]) {
    const result = run(["--simple"], "1\n1\nwrong\n42\n" + end);
    expect(result.output).toContain("Invalid ID");
    expect(result.output).not.toContain("Applied");
    expect(result.output).not.toContain("\x1b");
  }
  expect(run(["--simple"], "1\n1\n42\ny\n2\n").output).toContain("Applied 42");
});

test("target labels use exact host matches", () => {
  const label = (url?: string) =>
    targetLabel(url, ["example.org"], "stage.example.org");
  expect(label()).toStartWith("UNKNOWN");
  expect(targetLabel(undefined, [""], "")).toStartWith("UNKNOWN");
  expect(label("https://example.org.invalid")).toStartWith("UNKNOWN");
  expect(label("https://example.org")).toBe("PRODUCTION");
  expect(label("https://stage.example.org")).toBe("STAGING");
});

const read: Command = {
  group: "Data",
  id: "check",
  label: "Check",
  effect: "read",
  run() {},
};
const write: Command = {
  ...read,
  id: "clear",
  label: "Clear",
  effect: "write",
  change: "Remove everything",
};

/** Runs commands in this process and captures what an operator would see. */
async function inject(
  commands: Command[],
  options: Options,
  target = targetLabel("http://localhost", [], ""),
) {
  const output: string[] = [];
  const capture = (...values: unknown[]) => void output.push(values.join(" "));
  const log = spyOn(console, "log").mockImplementation(capture);
  const error = spyOn(console, "error").mockImplementation(capture);
  try {
    const code = await maintenance("Example", target, commands, options);
    return { code, output: output.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

test("registration rejects ambiguous and unclassified commands", async () => {
  const register = (...commands: unknown[]) =>
    maintenance("Example", "LOCAL", commands as Command[], {
      args: ["--help"],
    });
  await expect(register(read, { ...write, id: "check" })).rejects.toThrow(
    "registered twice",
  );
  await expect(register({ ...read, effect: undefined })).rejects.toThrow(
    "effect",
  );
  // Version 0.1 used effect for the description of a write.
  await expect(register({ ...read, effect: "Clear data" })).rejects.toThrow(
    "effect",
  );
  await expect(register({ ...write, change: " " })).rejects.toThrow("change");
  for (const id of ["", "--simple", "db  check", " db", "db --yes"])
    await expect(register({ ...read, id })).rejects.toThrow("needs an ID");
});

test("injected arguments are used and left unchanged", async () => {
  const args = Object.freeze(["clear", "--yes"]);
  let runs = 0;
  const command = { ...write, run: () => void runs++ };
  expect((await inject([command], { args })).code).toBe(0);
  expect(runs).toBe(1);
  expect((await inject([command], { args: ["clear"] })).code).toBe(2);
  expect((await inject([read], { args: ["check", "--yes"] })).code).toBe(2);
  expect(runs).toBe(1);
});

test("unknown targets block writes unless the operator overrides", async () => {
  const unknown = targetLabel(undefined, [], "");
  let runs = 0;
  const commands = [read, { ...write, run: () => void runs++ }];
  const go = (...args: string[]) => inject(commands, { args }, unknown);
  const blocked = await go("clear", "--yes");
  expect(blocked.code).toBe(1);
  expect(blocked.output).toContain("blocked because the target is unknown");
  expect((await go("clear", "--allow-unknown-target")).code).toBe(2);
  expect(runs).toBe(0);
  expect((await go("check")).code).toBe(0);
  expect((await go("--help")).output).toContain("Changes are blocked");
  expect((await go("clear", "--allow-unknown-target", "--yes")).code).toBe(0);
  expect(runs).toBe(1);
});

test("the menu blocks writes to unknown targets before asking for input", () => {
  const result = run(["--simple"], "1\n1\n42\ny\n", "https://other.example");
  expect(result.output).toContain("Change is blocked");
  expect(result.output).not.toContain("Record");
  expect(result.output).not.toContain("Applied");
});

test("errors reach the app's handler but not the operator", async () => {
  const failure = new Error("private details");
  const command: Command = {
    ...read,
    run() {
      throw failure;
    },
  };
  const received: unknown[] = [];
  const handled = await inject([command], {
    args: ["check"],
    onError: (...values) => void received.push(...values),
  });
  expect(received).toEqual([failure, { id: "check", label: "Check" }]);
  expect(handled.code).toBe(1);
  expect(handled.output).not.toContain("private details");

  const broken = await inject([command], {
    args: ["check"],
    onError: () => Promise.reject(new Error("logger details")),
  });
  expect(broken.code).toBe(1);
  expect(broken.output).toContain("could not be logged");
  expect(broken.output).not.toContain("details");
});
