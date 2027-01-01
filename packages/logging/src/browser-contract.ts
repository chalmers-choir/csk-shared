// Intentionally browser-safe. This is a lossy diagnostic signal, never an Error serializer.
export const browserErrorKinds = [
  "Error",
  "TypeError",
  "ReferenceError",
  "RangeError",
  "SyntaxError",
  "EvalError",
  "URIError",
  "AggregateError",
] as const;

export type BrowserErrorKind = (typeof browserErrorKinds)[number];

type Location = {
  asset: number;
  line: number;
  column: number;
};

export type BrowserErrorReport = { kind: BrowserErrorKind } & (
  | Location
  | { asset?: never; line?: never; column?: never }
);

export const browserErrorPath = "/api/browser-errors";
export const browserErrorMaxBytes = 1024;
export const browserErrorWindowMs = 60_000;
export const browserErrorLimit = 6;

function integer(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

export function validLocation(
  asset: unknown,
  line: unknown,
  column: unknown,
): { asset: number; line: number; column: number } | undefined {
  if (
    integer(asset, 0, 0xffffffff) &&
    integer(line, 1, 1_000_000) &&
    integer(column, 1, 100_000_000)
  )
    return { asset, line, column };
}

/** Strictly reject unknown fields; never forward client-provided objects to the logger. */
export function parseBrowserError(
  value: unknown,
): BrowserErrorReport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { kind, asset, line, column } = value as Record<string, unknown>;
  if (
    typeof kind !== "string" ||
    !browserErrorKinds.includes(kind as BrowserErrorKind)
  )
    return;
  const key = kind as BrowserErrorKind;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "kind") return { kind: key };
  if (
    keys.length !== 4 ||
    !keys.every((k) => ["kind", "asset", "line", "column"].includes(k))
  )
    return;
  const location = validLocation(asset, line, column);
  if (location) return { kind: key, ...location };
}
