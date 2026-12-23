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
  /** How long `reportChecks` repeats a successful result before it runs the check again. */
  reuseMs?: number;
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

async function runCheck({
  feature,
  run,
  timeoutMs = 10_000,
}: Check): Promise<CheckResult> {
  if (!run) return { feature, state: "off" };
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
  try {
    await Promise.race([(async () => run(controller.signal))(), timeout]);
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
}

/** Runs every check side by side. One that fails or hangs doesn't affect the others. */
export function runChecks(checks: readonly Check[]) {
  return Promise.all(checks.map(runCheck));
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
 * Doesn't keep the process running.
 */
export function reportChecks(
  checks: readonly Check[],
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
    if (check.reuseMs && result.state === "ok")
      reusable.set(check, {
        result,
        until: performance.now() + check.reuseMs,
      });
    return result;
  }

  async function round() {
    const results = await Promise.all(checks.map(resultOf));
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
