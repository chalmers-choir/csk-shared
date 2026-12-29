import { expect, test } from "bun:test";
import {
  describeDiagnostics,
  diagnosticResult,
  diagnosticUnavailable,
  type DiagnosticValue,
  type ReadDiagnosticDescriptor,
} from "../src/diagnostics";
import type { Command } from "../src/index";

const configuration: ReadDiagnosticDescriptor = {
  id: "configuration",
  label: "Configuration",
  description: "Whether features are configured",
  effect: "read",
  environments: ["staging", "production"],
};

test("only explicit read-only descriptors in this environment are projected", () => {
  const privateCommand: Command = {
    group: "Diagnostics",
    id: "member list",
    label: "Member list",
    effect: "read",
    run: () => {
      throw Error("Should never execute");
    },
  };
  const chosen = {
    ...configuration,
    run: privateCommand.run,
    password: "synthetic-private-value",
  };
  const stagingOnly = {
    ...configuration,
    id: "storage",
    environments: ["staging"],
  } as const;
  const metadata = describeDiagnostics([chosen, stagingOnly], "production");
  expect(metadata).toEqual([{ ...configuration, parameters: [] }]);
  expect(JSON.stringify(metadata)).not.toContain("synthetic-private-value");
  expect(describeDiagnostics([chosen, stagingOnly], "development")).toEqual([]);
  expect(describeDiagnostics([chosen, stagingOnly], "staging")).toHaveLength(2);
});

test("CLI commands are not implicitly remote, and malformed or write descriptors are refused", () => {
  const local: Command = {
    group: "Diagnostics",
    id: "status",
    label: "Status",
    effect: "read",
    run: () => 0,
  };
  expect(() =>
    describeDiagnostics(
      [local as unknown as ReadDiagnosticDescriptor],
      "staging",
    ),
  ).toThrow();
  expect(() =>
    describeDiagnostics(
      [
        {
          ...configuration,
          effect: "write",
        } as unknown as ReadDiagnosticDescriptor,
      ],
      "staging",
    ),
  ).toThrow("read-only");
  expect(() =>
    describeDiagnostics([configuration, configuration], "staging"),
  ).toThrow("ID");
  expect(() =>
    describeDiagnostics([{ ...configuration, environments: [] }], "staging"),
  ).toThrow("environments");
  expect(() => describeDiagnostics([configuration], "test" as never)).toThrow(
    "environment",
  );
});

test("diagnostic results distinguish false, zero, unknown and unavailable without raw output", () => {
  const now = () => Date.UTC(2026, 0, 1);
  const checkedAt = new Date(now()).toISOString();
  expect(diagnosticResult({ configured: false, fileCount: 0 }, now)).toEqual({
    state: "ok",
    checkedAt,
    values: { configured: false, fileCount: 0 },
  });
  expect(diagnosticResult({ fileCount: 0, bytes: null }, now)).toEqual({
    state: "partial",
    checkedAt,
    values: { fileCount: 0, bytes: null },
  });
  expect(diagnosticUnavailable(now)).toEqual({
    state: "unavailable",
    checkedAt,
  });
});

test("the scalar shape rejects raw objects, strings and non-finite numbers without echoing values", () => {
  const secret = "synthetic-private-value";
  for (const value of [
    secret,
    { token: secret },
    [secret],
    Infinity,
    NaN,
    undefined,
  ]) {
    expect(() => diagnosticResult({ count: value as DiagnosticValue })).toThrow(
      /^Invalid diagnostic metric$/,
    );
  }
  expect(() => diagnosticResult({ "invalid key": 1 })).toThrow(
    /^Invalid diagnostic metric$/,
  );
});
