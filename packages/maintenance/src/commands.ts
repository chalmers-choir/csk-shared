import type { DiagnosticEnvironment, DiagnosticValue } from "./diagnostics";

const environments = ["development", "staging", "production"] as const;
const slug = /^[a-z][a-z0-9-]{0,63}$/;
const metricKey = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const version = /^[a-zA-Z0-9._+-]{1,128}$/;
const requestIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const actorPattern = /^github:[1-9][0-9]{0,19}$/;
const maximumCommands = 32;
const maximumMetrics = 16;
const maximumTimeoutMs = 60_000;
const maximumCapacity = 256;
const maximumRetentionMs = 10 * 60_000;
const maximumCatalogBytes = 64 * 1024;
const maximumRequestBytes = 2 * 1024;
const requestReadTimeoutMs = 5_000;

export type RemoteCommandRuntime = Readonly<{
  appId: string;
  environment: DiagnosticEnvironment;
  version: string;
}>;

/** A static, explicitly registered action. No parameters in the initial contract. */
export type RemoteCommandMetadata = Readonly<{
  id: string;
  group: string;
  label: string;
  effect: "read" | "write";
  change?: string;
  destructive: boolean;
  environments: readonly DiagnosticEnvironment[];
  parameters: readonly [];
  metricKeys: readonly string[];
}>;

export type RemoteCommandOutcome =
  | "succeeded"
  | "partial"
  | "failed"
  | "unknown";
export type RemoteCommandValues = Readonly<Record<string, DiagnosticValue>>;

/** The application selects its safe result fields; the runner checks the declared metric keys. */
export type RemoteCommandResult = Readonly<{
  outcome: Exclude<RemoteCommandOutcome, "unknown">;
  values: RemoteCommandValues;
}>;

export type RemoteCommand = RemoteCommandMetadata &
  Readonly<{
    /** Defaults to 20 seconds. This bounds the response, not the underlying operation. */
    timeoutMs?: number;
    run: () => PromiseLike<RemoteCommandResult> | RemoteCommandResult;
  }>;

export type RemoteCommandCatalog = Readonly<{
  runtime: RemoteCommandRuntime;
  commands: readonly RemoteCommandMetadata[];
}>;

export type RemoteCommandRequest = Readonly<{
  requestId: string;
  expectedVersion: string;
  /** Asserted by Ops from its authenticated operator, not a delegated Hub user. */
  actorId: string;
}>;

type ExecutionBase = Readonly<{
  runtime: RemoteCommandRuntime;
  commandId: string;
  requestId: string;
  startedAt: string;
  /** Time the outcome was reported, not necessarily when the operation finished. */
  reportedAt: string;
}>;

export type CommandExecution = ExecutionBase &
  (RemoteCommandResult | Readonly<{ outcome: "unknown" }>);

const rejectionStatuses = {
  "invalid-request": 400,
  "not-found": 404,
  "version-mismatch": 409,
  "request-conflict": 409,
  busy: 409,
  capacity: 503,
  "audit-unavailable": 503,
} as const;

export type RemoteCommandRejectionReason = keyof typeof rejectionStatuses;

export class RemoteCommandRejection extends Error {
  readonly status: (typeof rejectionStatuses)[RemoteCommandRejectionReason];

  constructor(readonly reason: RemoteCommandRejectionReason) {
    super(reason);
    this.name = "RemoteCommandRejection";
    this.status = rejectionStatuses[reason];
  }
}

type AuditBase = Readonly<{
  runtime: RemoteCommandRuntime;
  commandId: string;
  requestId: string;
  /** Obtained from the service verifier, never from the request body. */
  verifiedServiceId: string;
  /** The operator ID asserted by the verified service. */
  assertedActorId: string;
  effect: RemoteCommandMetadata["effect"];
  occurredAt: string;
}>;

export type RemoteCommandAudit = AuditBase &
  (
    | Readonly<{ phase: "started" }>
    | Readonly<{ phase: "reported"; outcome: RemoteCommandOutcome }>
  );

export type RemoteCommandOptions = Readonly<{
  /** Synchronous app audit hook, required for writes. */
  audit?: (event: RemoteCommandAudit) => void;
  /** Per-process replay capacity. Defaults to 256; unexpired records are never evicted. */
  capacity?: number;
  /** Reuse a reported outcome for ten minutes after the operation has settled. */
  retentionMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
}>;

function boundedInteger(value: unknown, maximum: number) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= maximum
  );
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function label(value: unknown, maximum: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    value.trim() === value &&
    ![...value].some((character) => character < " " || character === "\u007f")
  );
}

function requestFrom(input: unknown): RemoteCommandRequest {
  if (
    !plainRecord(input) ||
    Object.keys(input).length !== 3 ||
    !["requestId", "expectedVersion", "actorId"].every((key) =>
      Object.hasOwn(input, key),
    ) ||
    typeof input.requestId !== "string" ||
    !requestIdPattern.test(input.requestId) ||
    typeof input.expectedVersion !== "string" ||
    !version.test(input.expectedVersion) ||
    typeof input.actorId !== "string" ||
    !actorPattern.test(input.actorId)
  )
    throw new RemoteCommandRejection("invalid-request");
  return {
    requestId: input.requestId,
    expectedVersion: input.expectedVersion,
    actorId: input.actorId,
  };
}

/**
 * Read a bounded JSON request after the application has authenticated and authorized the
 * service. Never rely on Content-Length for the actual body size; bound the streaming read.
 */
export async function readRemoteCommandRequest(
  request: Request,
): Promise<RemoteCommandRequest> {
  const contentType = request.headers.get("content-type");
  const contentLength = request.headers.get("content-length");
  if (
    contentType?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
    (contentLength !== null &&
      (!/^\d+$/.test(contentLength) ||
        Number(contentLength) > maximumRequestBytes)) ||
    !request.body ||
    request.signal.aborted
  )
    throw new RemoteCommandRejection("invalid-request");

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    reader = request.body.getReader();
    const stream = reader;
    const buffer = new Uint8Array(maximumRequestBytes);
    let size = 0;
    const deadline = performance.now() + requestReadTimeoutMs;
    const read = async () => {
      while (true) {
        if (performance.now() >= deadline)
          throw new RemoteCommandRejection("invalid-request");
        const { done, value } = await stream.read();
        if (done)
          return requestFrom(
            JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(
                buffer.subarray(0, size),
              ),
            ),
          );
        if (value.byteLength > maximumRequestBytes - size)
          throw new RemoteCommandRejection("invalid-request");
        buffer.set(value, size);
        size += value.byteLength;
      }
    };
    const interrupted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new RemoteCommandRejection("invalid-request"));
      request.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(onAbort, requestReadTimeoutMs);
      if (request.signal.aborted) onAbort();
    });
    return await Promise.race([read(), interrupted]);
  } catch {
    throw new RemoteCommandRejection("invalid-request");
  } finally {
    clearTimeout(timer);
    if (onAbort) request.signal.removeEventListener("abort", onAbort);
    // Cancellation can itself hang. Do not extend the response deadline to wait for it.
    if (reader) void reader.cancel().catch(() => {});
  }
}

function metadataOf(command: RemoteCommand): RemoteCommandMetadata {
  const {
    id,
    group,
    label: title,
    effect,
    change,
    destructive,
    environments: allowed,
    parameters,
    metricKeys,
    run,
    timeoutMs,
  } = command;
  if (
    typeof id !== "string" ||
    !slug.test(id) ||
    !label(group, 64) ||
    !label(title, 160) ||
    (effect !== "read" && effect !== "write") ||
    typeof destructive !== "boolean" ||
    (effect === "write"
      ? !label(change, 512)
      : change !== undefined || destructive) ||
    !Array.isArray(allowed) ||
    !allowed.length ||
    !allowed.every((entry) => environments.some((value) => value === entry)) ||
    new Set(allowed).size !== allowed.length ||
    !Array.isArray(parameters) ||
    parameters.length !== 0 ||
    !Array.isArray(metricKeys) ||
    !metricKeys.length ||
    metricKeys.length > maximumMetrics ||
    !metricKeys.every(
      (key) => typeof key === "string" && metricKey.test(key),
    ) ||
    new Set(metricKeys).size !== metricKeys.length ||
    typeof run !== "function" ||
    (timeoutMs !== undefined && !boundedInteger(timeoutMs, maximumTimeoutMs))
  )
    throw Error("Invalid remote command registration");

  return Object.freeze({
    id,
    group,
    label: title,
    effect,
    ...(change !== undefined && { change }),
    destructive,
    environments: Object.freeze([...allowed]),
    parameters: Object.freeze([] as const),
    metricKeys: Object.freeze([...metricKeys]),
  });
}

function safeResult(
  output: unknown,
  keys: readonly string[],
): RemoteCommandResult {
  if (
    !plainRecord(output) ||
    Object.keys(output).length !== 2 ||
    !Object.hasOwn(output, "outcome") ||
    !Object.hasOwn(output, "values") ||
    (output.outcome !== "succeeded" &&
      output.outcome !== "partial" &&
      output.outcome !== "failed") ||
    !plainRecord(output.values)
  )
    throw Error("Invalid remote command result");

  const entries = Object.entries(output.values);
  if (
    entries.length !== keys.length ||
    !entries.every(
      ([key, value]) =>
        keys.includes(key) &&
        (value === null ||
          typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))),
    )
  )
    throw Error("Invalid remote command metrics");
  return {
    outcome: output.outcome,
    values: Object.freeze(
      Object.fromEntries(entries) as Record<string, DiagnosticValue>,
    ),
  };
}

type Registration = {
  metadata: RemoteCommandMetadata;
  run: RemoteCommand["run"];
  timeoutMs: number;
};

type Replay = {
  commandId: string;
  request: RemoteCommandRequest;
  result: Promise<CommandExecution>;
  expiresAt?: number;
};

/**
 * Instantiate once per application process. It neither authenticates nor authorizes requests,
 * and never dispatches the CLI. A receiver must verify the exact service scope and actual
 * environment before calling execute; the authenticated service ID is a separate argument.
 */
export function createRemoteCommands(
  runtime: RemoteCommandRuntime,
  registrations: readonly RemoteCommand[],
  {
    audit,
    capacity = maximumCapacity,
    retentionMs = maximumRetentionMs,
    now = Date.now,
    monotonicNow = () => performance.now(),
  }: RemoteCommandOptions = {},
) {
  if (
    typeof runtime.appId !== "string" ||
    !slug.test(runtime.appId) ||
    !environments.some((value) => value === runtime.environment) ||
    typeof runtime.version !== "string" ||
    !version.test(runtime.version) ||
    !boundedInteger(capacity, maximumCapacity) ||
    !boundedInteger(retentionMs, maximumRetentionMs) ||
    registrations.length > maximumCommands
  )
    throw Error("Invalid remote command runtime or limits");

  const actual = Object.freeze({
    appId: runtime.appId,
    environment: runtime.environment,
    version: runtime.version,
  });
  const commands = new Map<string, Registration>();
  for (const command of registrations) {
    const metadata = metadataOf(command);
    if (commands.has(metadata.id)) throw Error("Duplicate remote command ID");
    if (metadata.effect === "write" && typeof audit !== "function")
      throw Error("Remote writes require an audit hook");
    commands.set(metadata.id, {
      metadata,
      run: command.run,
      timeoutMs: command.timeoutMs ?? 20_000,
    });
  }

  const available = Object.freeze({
    runtime: actual,
    commands: Object.freeze(
      [...commands.values()]
        .map(({ metadata }) => metadata)
        .filter(({ environments: allowed }) =>
          allowed.includes(actual.environment),
        ),
    ),
  });
  if (
    new TextEncoder().encode(JSON.stringify(available)).length >
    maximumCatalogBytes
  )
    throw Error("Remote command catalog too large");

  const catalog = (): RemoteCommandCatalog => available;
  const replays = new Map<string, Replay>();
  const busy = new Set<string>();
  const timestamp = () => new Date(now()).toISOString();

  function auditEvent(event: RemoteCommandAudit) {
    const returned: unknown = audit?.(event);
    if (
      returned &&
      typeof (returned as PromiseLike<unknown>).then === "function"
    ) {
      void Promise.resolve(returned).catch(() => {});
      throw Error("Remote command audit must be synchronous");
    }
  }

  async function execute(
    commandId: string,
    input: unknown,
    verifiedServiceId: string,
  ): Promise<CommandExecution> {
    if (
      !label(verifiedServiceId, 512) ||
      typeof commandId !== "string" ||
      !slug.test(commandId)
    )
      throw new RemoteCommandRejection("invalid-request");

    const request = requestFrom(input);
    const time = monotonicNow();
    // No eviction of live or unexpired requests; expired entries are removed on demand.
    for (const [key, replay] of replays)
      if (replay.expiresAt !== undefined && replay.expiresAt <= time)
        replays.delete(key);

    const key = JSON.stringify([verifiedServiceId, request.requestId]);
    const previous = replays.get(key);
    if (previous) {
      if (
        previous.commandId !== commandId ||
        previous.request.actorId !== request.actorId ||
        previous.request.expectedVersion !== request.expectedVersion
      )
        throw new RemoteCommandRejection("request-conflict");
      return previous.result;
    }

    if (request.expectedVersion !== actual.version)
      throw new RemoteCommandRejection("version-mismatch");
    const command = commands.get(commandId);
    if (!command || !command.metadata.environments.includes(actual.environment))
      throw new RemoteCommandRejection("not-found");
    if (busy.has(commandId)) throw new RemoteCommandRejection("busy");
    if (replays.size >= capacity) throw new RemoteCommandRejection("capacity");

    const startedAt = timestamp();
    const auditBase = {
      runtime: actual,
      commandId,
      requestId: request.requestId,
      verifiedServiceId,
      assertedActorId: request.actorId,
      effect: command.metadata.effect,
    };
    busy.add(commandId);
    // The start audit must succeed before dispatching a write.
    try {
      auditEvent({ ...auditBase, occurredAt: startedAt, phase: "started" });
    } catch {
      busy.delete(commandId);
      throw new RemoteCommandRejection("audit-unavailable");
    }

    // A microtask defers dispatch until the replay record and per-command lock are installed.
    const work = Promise.resolve()
      .then(() => command.run())
      .then((output) => safeResult(output, command.metadata.metricKeys))
      .catch(() => ({ outcome: "unknown" as const }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ outcome: "unknown" }>((resolve) => {
      timer = setTimeout(
        () => resolve({ outcome: "unknown" }),
        command.timeoutMs,
      );
    });
    const result = Promise.race([work, timeout]).then(
      (outcome): CommandExecution => {
        clearTimeout(timer);
        const reportedAt = timestamp();
        const answer = Object.freeze({
          runtime: actual,
          commandId,
          requestId: request.requestId,
          startedAt,
          reportedAt,
          ...outcome,
        });
        try {
          auditEvent({
            ...auditBase,
            occurredAt: reportedAt,
            phase: "reported",
            outcome: answer.outcome,
          });
        } catch {
          // A post-execution logging failure cannot undo the operation.
        }
        return answer;
      },
    );
    const entry: Replay = { commandId, request, result };
    replays.set(key, entry);

    // Even if the response timed out, retain the single-flight lock and replay entry until
    // the underlying handler actually settles. The reported outcome never changes afterwards.
    void work.then(() => {
      busy.delete(commandId);
      entry.expiresAt = monotonicNow() + retentionMs;
    });
    return result;
  }

  return { catalog, execute };
}
