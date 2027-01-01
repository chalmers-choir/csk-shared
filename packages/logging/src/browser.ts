import {
  browserErrorLimit,
  browserErrorPath,
  browserErrorWindowMs,
  validLocation,
  type BrowserErrorKind,
  type BrowserErrorReport,
} from "./browser-contract";

export type { BrowserErrorKind, BrowserErrorReport } from "./browser-contract";

// Only recognize deployed JS bundles (Vite and Next.js), never arbitrary app
// routes, source URLs, extension scripts, queries or fragments.
const buildAsset =
  /^\/(?:assets\/|_next\/static\/chunks\/)(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.js$/;

/** Numeric fingerprint of a built asset pathname; also usable when inspecting a build. */
export function browserAssetId(path: string): number | undefined {
  if (
    path.length > 160 ||
    !buildAsset.test(path) ||
    path.split("/").some((part) => part === "." || part === "..")
  )
    return;
  let hash = 0x811c9dc5;
  for (let index = 0; index < path.length; index++)
    hash = Math.imul(hash ^ path.charCodeAt(index), 0x01000193);
  return hash >>> 0;
}

function nativeKind(error: unknown): BrowserErrorKind | undefined {
  // Custom errors often represent expected domain/API refusals; never use
  // the user-controlled Error.name or an arbitrary promise rejection.
  if (!(error instanceof Error)) return;
  const prototype = Object.getPrototypeOf(error);
  for (const constructor of [
    Error,
    TypeError,
    ReferenceError,
    RangeError,
    SyntaxError,
    EvalError,
    URIError,
    AggregateError,
  ]) {
    if (prototype === constructor.prototype) {
      // Browsers use native TypeError for ordinary failed fetches. Aborted
      // fetches throw DOMException, which isn't one of the exact types above.
      if (
        constructor === TypeError &&
        [
          "Failed to fetch",
          "Load failed",
          "NetworkError when attempting to fetch resource.",
          "Network request failed",
        ].includes(error.message)
      )
        return;
      return constructor.name as BrowserErrorKind;
    }
  }
}

function location(
  origin: string,
  filename: string,
  line: number,
  column: number,
) {
  try {
    const url = new URL(filename);
    if (
      url.origin !== origin ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      return;
    return validLocation(browserAssetId(url.pathname), line, column);
  } catch {
    return;
  }
}

function stackLocation(error: Error, origin: string) {
  // Read bounded stack text locally only. Pick a deployed same-origin JS
  // frame; discard all names, messages, queries and stack text.
  if (typeof error.stack !== "string") return;
  for (const frame of error.stack.slice(0, 8192).split("\n").slice(0, 20)) {
    const match = frame.match(
      /(?:\bat |\(|@)(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/,
    );
    if (!match?.[1]) continue;
    const result = location(
      origin,
      match[1],
      Number(match[2]),
      Number(match[3]),
    );
    if (result) return result;
  }
}

export type BrowserErrorReporting = {
  /** Report an unexpected exception caught by a framework error boundary. */
  report(error: unknown): void;
  dispose(): void;
};

/** Install once in the browser entry point (safe to call in SSR too). */
export function installBrowserErrorReporting({
  ignore,
  credentials = "omit",
  trailingSlash = false,
}: {
  ignore?: (error: unknown) => boolean;
  /** Only use same-origin for an explicitly authenticated reporting route. */
  credentials?: "omit" | "same-origin";
  /** For applications that serve the canonical endpoint with a trailing slash. */
  trailingSlash?: boolean;
} = {}): BrowserErrorReporting {
  if (typeof window === "undefined") return { report() {}, dispose() {} };

  const browser = window;
  let disposed = false;
  let started = Date.now();
  const seen = new Set<string>();

  function send(error: unknown, event?: ErrorEvent) {
    // Reporting must never interfere with the application or report itself.
    if (disposed) return;
    try {
      if (ignore?.(error)) return;
      const kind = nativeKind(error);
      if (!kind) return;
      const origin = browser.location.origin;
      const source =
        (event &&
          location(origin, event.filename, event.lineno, event.colno)) ||
        stackLocation(error as Error, origin);
      const report: BrowserErrorReport = source
        ? { kind, ...source }
        : { kind };
      const now = Date.now();
      if (now - started >= browserErrorWindowMs) {
        seen.clear();
        started = now;
      }
      const key = JSON.stringify(report);
      if (seen.size >= browserErrorLimit || seen.has(key)) return;
      seen.add(key);
      // No retry or response parsing; keepalive also covers a page leaving.
      void browser
        .fetch(browserErrorPath + (trailingSlash ? "/" : ""), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials,
          mode: "same-origin",
          redirect: "error",
          referrerPolicy: "origin",
          body: key,
          keepalive: true,
        })
        .catch(() => {});
    } catch {
      // Errors in telemetry cannot escape into the global handlers.
    }
  }

  function onError(event: ErrorEvent) {
    send(event.error, event);
  }
  function onRejection(event: PromiseRejectionEvent) {
    send(event.reason);
  }
  browser.addEventListener("error", onError);
  browser.addEventListener("unhandledrejection", onRejection);
  return {
    report: (error) => send(error),
    dispose() {
      disposed = true;
      browser.removeEventListener("error", onError);
      browser.removeEventListener("unhandledrejection", onRejection);
      seen.clear();
    },
  };
}
