import type { Context, Env, MiddlewareHandler } from "hono";
import {
  browserErrorLimit,
  browserErrorMaxBytes,
  browserErrorWindowMs,
  parseBrowserError,
} from "./browser-contract";
import type { Logger } from "./index";

const globalLimit = 60;
const readTimeoutMs = 5_000;

type BodyResult =
  | { status: "ok"; value: unknown }
  | { status: "invalid" | "too-large" | "timeout" };

async function readReport(request: Request): Promise<BodyResult> {
  const length = request.headers.get("Content-Length");
  if (length !== null) {
    if (!/^\d+$/.test(length)) return { status: "invalid" };
    if (Number(length) > browserErrorMaxBytes) return { status: "too-large" };
  }
  if (!request.body) return { status: "invalid" };
  const reader = request.body.getReader();
  const bytes = new Uint8Array(browserErrorMaxBytes);
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<BodyResult>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), readTimeoutMs);
  });

  const read = async (): Promise<BodyResult> => {
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        if (size + result.value.length > bytes.length)
          return { status: "too-large" };
        bytes.set(result.value, size);
        size += result.value.length;
      }
      return {
        status: "ok",
        value: JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            bytes.subarray(0, size),
          ),
        ),
      };
    } catch {
      return { status: "invalid" };
    }
  };
  try {
    return await Promise.race([read(), timeout]);
  } finally {
    clearTimeout(timer);
    // Do not await cancellation of a client-controlled stream.
    void reader.cancel().catch(() => {});
  }
}

export type BrowserErrorReporterOptions<E extends Env = Env> = {
  logger: Logger;
  /** Configured external origin; never derive this from untrusted request headers. Missing = disabled. */
  origin: string | undefined;
  /** Optional trusted local principal from application auth middleware. Never logged. */
  principal?: (c: Context<E>) => string | undefined;
};

/**
 * Mount once as POST /api/browser-errors. Public startup/sign-in reporting is
 * allowed; an authenticated app can additionally pass its current principal.
 * This is diagnostic telemetry, not an authorization or audit event.
 */
export function browserErrorReporter<E extends Env = Env>({
  logger,
  origin,
  principal,
}: BrowserErrorReporterOptions<E>): MiddlewareHandler<E> {
  const url = origin ? new URL(origin) : undefined;
  const expectedOrigin =
    url && ["https:", "http:"].includes(url.protocol) ? url.origin : undefined;
  let started = performance.now();
  let received = 0;
  // All keys expire together, and the global budget bounds map size.
  const perPrincipal = new Map<string, number>();

  return async (c) => {
    const request = c.req.raw;
    c.header("Cache-Control", "no-store");
    if (
      !expectedOrigin ||
      request.headers.get("Origin") !== expectedOrigin ||
      (request.headers.has("Sec-Fetch-Site") &&
        request.headers.get("Sec-Fetch-Site") !== "same-origin")
    )
      return c.body(null, 403);
    if (
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
        request.headers.get("Content-Type") ?? "",
      )
    )
      return c.body(null, 415);
    const now = performance.now();
    if (now - started >= browserErrorWindowMs) {
      started = now;
      received = 0;
      perPrincipal.clear();
    }
    // Bound parse attempts as well as accepted logs. No identity from the
    // request body/headers; the global cap also covers anonymous callers.
    if (received >= globalLimit) return c.body(null, 429);
    const key = principal?.(c);
    if (key) {
      const count = perPrincipal.get(key) ?? 0;
      if (count >= browserErrorLimit) return c.body(null, 429);
      perPrincipal.set(key, count + 1);
    }
    received++;

    const body = await readReport(request);
    if (body.status === "too-large") return c.body(null, 413);
    if (body.status === "timeout") return c.body(null, 408);
    if (body.status !== "ok") return c.body(null, 400);
    const report = parseBrowserError(body.value);
    if (!report) return c.body(null, 400);

    // All fields are fixed categories or bounded numeric values. The logger
    // owns service/environment/version and attaches its ordinary request ID.
    logger.error("browser.error", report);
    return c.body(null, 204);
  };
}
