/** Standard success reuse for checks that can safely run frequently. */
export const checkReuseMs = 15_000;

/** Avoid SMTP authentication throttling, including after a failed login. */
export const smtpCheckPolicy = {
  reuseMs: 30 * 60_000,
  failureReuseMs: 5 * 60_000,
} as const;

export interface Check {
  /** A fixed name, such as `email`. */
  feature: string;
  /**
   * Rejects when the feature doesn't work. Must not change anything or send messages. Leave it out
   * when the feature is turned off.
   */
  run?: (signal: AbortSignal) => PromiseLike<unknown>;
  /** Defaults to 10 seconds. */
  timeoutMs?: number;
  /** How long `reportChecks` or an on-demand runner repeats a successful result. */
  reuseMs?: number;
  /** Optional failure cooldown. Ordinary failures are not cached by default. */
  failureReuseMs?: number;
}

export type CheckResult =
  | { feature: string; state: "off" }
  | { feature: string; state: "ok"; durationMs: number }
  | { feature: string; state: "failed"; durationMs: number; reason: string };

/** A failure with a reason that is safe to log. */
export class CheckError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
    this.name = "CheckError";
  }
}

/** Only codes, because messages can contain addresses, credentials or personal data. */
function reasonFor(error: unknown): string {
  for (let depth = 0; error instanceof Error && depth < 5; depth++) {
    if (error instanceof CheckError) return error.reason;
    if (error.name === "TimeoutError") return "timeout";
    const { code } = error as { code?: unknown };
    if (typeof code === "string" && /^\w{1,40}$/.test(code)) return code;
    error = error.cause;
  }
  return "error";
}

type RunningCheck = { result: Promise<CheckResult>; settled: Promise<void> };

// The outcome is bounded by a timeout. The work's separate settlement matters for on-demand
// callers: an adapter that ignores abort must not be started again while the first call is stuck.
function startCheck({ feature, run, timeoutMs = 10_000 }: Check): RunningCheck {
  if (!run)
    return {
      result: Promise.resolve({ feature, state: "off" }),
      settled: Promise.resolve(),
    };
  const started = performance.now();
  const durationMs = () => Math.round(performance.now() - started);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new CheckError("timeout"));
      controller.abort();
    }, timeoutMs);
  });
  const work = (async () => run(controller.signal))();
  const settled = work.then(
    () => undefined,
    () => undefined,
  );
  const result = (async (): Promise<CheckResult> => {
    try {
      await Promise.race([work, timeout]);
      return { feature, state: "ok", durationMs: durationMs() };
    } catch (error) {
      return {
        feature,
        state: "failed",
        durationMs: durationMs(),
        reason: reasonFor(error),
      };
    } finally {
      clearTimeout(timer);
    }
  })();
  return { result, settled };
}

function runCheck(check: Check): Promise<CheckResult> {
  return startCheck(check).result;
}

/** Runs every check side by side. One that fails or hangs doesn't affect the others. */
export function runChecks(checks: readonly Check[]) {
  return Promise.all(checks.map(runCheck));
}

/** Remote observations deliberately expose only generic failure reasons, not error messages/codes. */
export type ObservedCheckResult = Readonly<
  (
    | Exclude<CheckResult, { state: "failed" }>
    | {
        feature: string;
        state: "failed";
        durationMs: number;
        reason: "timeout" | "error";
      }
  ) & {
    checkedAt: string;
    /** Reuse duration for this outcome, if reported by the producing runner. */
    reuseMs?: number;
  }
>;

export interface CheckRunnerOptions {
  /** Wall clock for the actual observation timestamp. */
  now?: () => number;
  /** Monotonic clock for reuse expiry. */
  monotonicNow?: () => number;
}

// JavaScript timers accept a signed 32-bit millisecond delay.
const maxTimerMs = 2_147_483_647;
type CheckObservation = {
  result: CheckResult;
  checkedAt: string;
  reuseMs: number;
};

function reuseDuration(check: Check, result: CheckResult) {
  if (result.state === "ok") return check.reuseMs ?? 0;
  if (result.state === "failed") return check.failureReuseMs ?? 0;
  return 0;
}

const logResults = Symbol("logResults");

/** A callable remote-safe reader. Pass the same instance to reportChecks during migration. */
export type CheckRunner = (() => Promise<ObservedCheckResult[]>) & {
  [logResults]: () => Promise<CheckResult[]>;
};

type CheckState = {
  check: Check;
  inFlight?: Promise<CheckObservation>;
  cached?: { observation: CheckObservation; until: number };
};

/**
 * Create one app-owned on-demand runner. It schedules nothing between requests. Concurrent calls
 * share each outstanding check, and each result honors its configured reuse duration without
 * changing checkedAt.
 * Authentication and which checks are safe to expose remain the application's responsibility.
 */
export function createCheckRunner(
  checks: readonly Check[],
  {
    now = Date.now,
    monotonicNow = () => performance.now(),
  }: CheckRunnerOptions = {},
): CheckRunner {
  const names = new Set<string>();
  const states: CheckState[] = checks.map((check) => {
    if (
      !/^[a-z][a-z0-9-]{0,63}$/.test(check.feature) ||
      names.has(check.feature)
    )
      throw Error("Invalid or duplicate check feature");
    if (
      check.timeoutMs !== undefined &&
      (!Number.isSafeInteger(check.timeoutMs) ||
        check.timeoutMs < 1 ||
        check.timeoutMs > maxTimerMs)
    )
      throw Error("Invalid check timeoutMs");
    if (
      check.reuseMs !== undefined &&
      (!Number.isSafeInteger(check.reuseMs) || check.reuseMs < 0)
    )
      throw Error("Invalid check reuseMs");
    if (
      check.failureReuseMs !== undefined &&
      (!Number.isSafeInteger(check.failureReuseMs) || check.failureReuseMs < 0)
    )
      throw Error("Invalid check failureReuseMs");
    names.add(check.feature);
    return { check: { ...check } };
  });

  function resultOf(state: CheckState): Promise<CheckObservation> {
    if (state.inFlight) return state.inFlight;
    if (state.cached && monotonicNow() < state.cached.until)
      return Promise.resolve(state.cached.observation);
    state.cached = undefined;
    const started = startCheck(state.check);
    const result = started.result.then((outcome): CheckObservation => {
      const reuseMs = reuseDuration(state.check, outcome);
      const observation = {
        result: outcome,
        checkedAt: new Date(now()).toISOString(),
        reuseMs,
      };
      if (reuseMs)
        state.cached = {
          observation,
          until: monotonicNow() + reuseMs,
        };
      return observation;
    });
    state.inFlight = result;
    // A timeout returns immediately. Keep its completed observation until the underlying task
    // settles: callers can identify stale checkedAt, without waiting indefinitely or stacking work.
    void Promise.allSettled([result, started.settled]).then(() => {
      state.inFlight = undefined;
    });
    return result;
  }

  const observe = () => Promise.all(states.map(resultOf));
  const read = async (): Promise<ObservedCheckResult[]> =>
    (await observe()).map(({ result, checkedAt, reuseMs }) =>
      result.state === "failed"
        ? {
            ...result,
            reason: result.reason === "timeout" ? "timeout" : "error",
            checkedAt,
            reuseMs,
          }
        : { ...result, checkedAt, reuseMs },
    );
  // The scheduled reporter preserves its existing local result shape/reason codes. Only the public
  // callable reader is intended for a remote endpoint; the reporter bridge is not externally named.
  return Object.assign(read, {
    [logResults]: async () =>
      (await observe()).map(({ result }) => ({ ...result })),
  });
}

/** Checks that an address answers with a successful status. */
export function answers(url: string | URL, init?: RequestInit) {
  return async (signal: AbortSignal) => {
    const response = await fetch(url, { ...init, signal });
    await response.body?.cancel();
    if (!response.ok) throw new CheckError(`http_${response.status}`);
  };
}

export interface ReportOptions {
  /** Time between two rounds. Defaults to 5 minutes. */
  everyMs?: number;
  /**
   * Time before the first round. Defaults to 30 seconds, so that a new container is reachable on
   * its public address.
   */
  delayMs?: number;
}

/**
 * Runs the checks in the background and passes on each result. Returns a function that stops it.
 * Doesn't keep the process running. Pass a CheckRunner to share its in-flight work and cache.
 */
export function reportChecks(
  checks: readonly Check[] | CheckRunner,
  report: (result: CheckResult) => void,
  { everyMs = 300_000, delayMs = 30_000 }: ReportOptions = {},
) {
  const reusable = new Map<Check, { result: CheckResult; until: number }>();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;

  async function resultOf(check: Check) {
    const earlier = reusable.get(check);
    if (earlier && performance.now() < earlier.until) return earlier.result;
    const result = await runCheck(check);
    const reuseMs = reuseDuration(check, result);
    if (reuseMs)
      reusable.set(check, {
        result,
        until: performance.now() + reuseMs,
      });
    return result;
  }

  async function round() {
    const results =
      typeof checks === "function"
        ? await checks[logResults]()
        : await Promise.all(checks.map(resultOf));
    if (stopped) return;
    schedule(everyMs);
    for (const result of results) report(result);
  }

  function schedule(ms: number) {
    timer = setTimeout(round, ms);
    timer.unref();
  }

  schedule(delayMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
