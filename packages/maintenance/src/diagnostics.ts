/** The deployed environments in which a caller may explicitly expose read-only diagnostics. */
const environments = ["development", "staging", "production"] as const;
export type DiagnosticEnvironment = (typeof environments)[number];

/** App-owned static allowlist entry. It deliberately contains no CLI callback or argument. */
export type ReadDiagnosticDescriptor = Readonly<{
  id: string;
  label: string;
  description: string;
  effect: "read";
  environments: readonly DiagnosticEnvironment[];
}>;

export type DiagnosticMetadata = ReadDiagnosticDescriptor & {
  parameters: readonly [];
};

/**
 * Describe only explicitly registered read-only diagnostics for the application's own environment.
 * This is metadata, not authentication or an executor. The application authorizes each request.
 */
export function describeDiagnostics(
  descriptors: readonly ReadDiagnosticDescriptor[],
  environment: DiagnosticEnvironment,
): DiagnosticMetadata[] {
  if (!environments.some((value) => value === environment))
    throw Error("Invalid diagnostic environment");
  const ids = new Set<string>();
  const metadata: DiagnosticMetadata[] = [];
  for (const descriptor of descriptors) {
    if (!descriptor || typeof descriptor !== "object")
      throw Error("Invalid diagnostic descriptor");
    const {
      id,
      label,
      description,
      effect,
      environments: allowed,
    } = descriptor;
    if (
      typeof id !== "string" ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(id) ||
      ids.has(id)
    )
      throw Error("Invalid or duplicate diagnostic ID");
    if (effect !== "read")
      throw Error("Only read-only diagnostics may be described");
    if (
      typeof label !== "string" ||
      !label.trim() ||
      typeof description !== "string" ||
      !description.trim()
    )
      throw Error("Missing diagnostic label or description");
    if (
      !Array.isArray(allowed) ||
      !allowed.length ||
      !allowed.every((entry) =>
        environments.some((value) => value === entry),
      ) ||
      new Set(allowed).size !== allowed.length
    )
      throw Error("Invalid diagnostic environments");
    ids.add(id);
    if (allowed.includes(environment))
      metadata.push({
        id,
        label,
        description,
        effect,
        environments: [...allowed],
        parameters: [],
      });
  }
  return metadata;
}

/** No free-text values: applications select known safe metrics/flags; null means unknown, not zero. */
export type DiagnosticValue = number | boolean | null;
export type DiagnosticResult =
  | Readonly<{
      state: "ok" | "partial";
      checkedAt: string;
      values: Readonly<Record<string, DiagnosticValue>>;
    }>
  | Readonly<{ state: "unavailable"; checkedAt: string }>;

/** Validate the initial scalar metrics shape, not the sensitivity of app-selected names/values. */
export function diagnosticResult(
  values: Readonly<Record<string, DiagnosticValue>>,
  now = Date.now,
): DiagnosticResult {
  if (
    !values ||
    typeof values !== "object" ||
    Array.isArray(values) ||
    (Object.getPrototypeOf(values) !== Object.prototype &&
      Object.getPrototypeOf(values) !== null)
  )
    throw Error("Invalid diagnostic metrics");
  const entries = Object.entries(values);
  for (const [key, value] of entries) {
    if (
      !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) ||
      (value !== null &&
        typeof value !== "boolean" &&
        (typeof value !== "number" || !Number.isFinite(value)))
    )
      throw Error("Invalid diagnostic metric");
  }
  return {
    state: entries.some(([, value]) => value === null) ? "partial" : "ok",
    checkedAt: new Date(now()).toISOString(),
    values: Object.fromEntries(entries),
  };
}

/** A generic unavailable result. Never pass a raw exception or command output across the API. */
export function diagnosticUnavailable(now = Date.now): DiagnosticResult {
  return { state: "unavailable", checkedAt: new Date(now()).toISOString() };
}
