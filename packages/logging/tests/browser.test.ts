import { expect, test } from "bun:test";
import { browserAssetId, installBrowserErrorReporting } from "../src/browser";
import { browserErrorPath } from "../src/browser-contract";

test("browser bundle has a standalone client entry point", async () => {
  const result = await Bun.build({
    entrypoints: [import.meta.dir + "/../src/browser.ts"],
    target: "browser",
  });
  expect(result.success).toBe(true);
  expect(result.outputs).toHaveLength(1);
});

test("asset identifiers accept only known built paths, never URLs or data", () => {
  const asset = browserAssetId("/assets/index-Ka123.js");
  expect(typeof asset).toBe("number");
  expect(browserAssetId("/assets/index-Ka123.js")).toBe(asset);
  expect(browserAssetId("/assets/index-Ka124.js")).not.toBe(asset);
  expect(browserAssetId("/_next/static/chunks/123-abcd.js")).toBeDefined();
  for (const path of [
    "https://example.com/assets/main.js?token=secret",
    "/assets/main.js?token=secret",
    "/assets/main.js#private",
    "/api/user/private.js",
    "/assets/../private.js",
    "/assets/a@member.se.js",
    "/assets/" + "a".repeat(200) + ".js",
  ])
    expect(browserAssetId(path)).toBeUndefined();
});

type SentReport = { request: Request; init: RequestInit };

function withBrowser(run: (browser: EventTarget, sent: SentReport[]) => void) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const sent: SentReport[] = [];
  const browser = Object.assign(new EventTarget(), {
    location: { origin: "https://example.com" },
    fetch: (input: string, init: RequestInit) => {
      sent.push({
        request: new Request(new URL(input, "https://example.com"), init),
        init,
      });
      // Failure must not cause an unhandled rejection, retry or reporting loop.
      return Promise.reject(Error("report rejected"));
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: browser,
  });
  try {
    run(browser, sent);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

function exceptionEvent(error: Error, filename: string, line = 3, col = 45) {
  return Object.assign(new Event("error"), {
    error,
    filename,
    lineno: line,
    colno: col,
  });
}

test("reports native exceptions through real event hooks without leaking messages or URLs", async () => {
  let requests: SentReport[] = [];
  withBrowser((browser, sent) => {
    requests = sent;
    const reporter = installBrowserErrorReporting();
    const error = new TypeError("personal email and cookie secret");
    browser.dispatchEvent(
      exceptionEvent(error, "https://example.com/assets/index-Ka123.js"),
    );
    // A caught copy from a boundary with the same frame is deduplicated.
    error.stack =
      "TypeError: sensitive\n    at fn (https://example.com/assets/index-Ka123.js:3:45)";
    reporter.report(error);
    browser.dispatchEvent(
      Object.assign(new Event("unhandledrejection"), {
        reason: new RangeError("personal message"),
      }),
    );
    const third = new Error("never send this");
    third.stack =
      "Error: private\n    at fn (https://example.com/assets/index-Ka123.js?token=secret:2:3)";
    browser.dispatchEvent(
      exceptionEvent(third, "https://example.com/private/member@example.com"),
    );
    reporter.dispose();
    reporter.report(new ReferenceError("ignored"));
    browser.dispatchEvent(
      exceptionEvent(
        new ReferenceError("ignored"),
        "https://example.com/assets/index-Ka123.js",
      ),
    );
  });
  expect(requests).toHaveLength(3);
  for (const { request, init } of requests) {
    expect(new URL(request.url).pathname).toBe(browserErrorPath);
    expect(request.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(init.keepalive).toBe(true);
    expect(init.mode).toBe("same-origin");
    expect(init.redirect).toBe("error");
    expect(init.referrerPolicy).toBe("origin");
  }
  expect(
    await Promise.all(requests.map(({ request }) => request.json())),
  ).toEqual([
    {
      kind: "TypeError",
      asset: browserAssetId("/assets/index-Ka123.js"),
      line: 3,
      column: 45,
    },
    { kind: "RangeError" },
    { kind: "Error" },
  ]);
});

test("ignores ordinary API, abort, network, asset and non-error failures and bounds reports", () => {
  class ApiError extends Error {}
  withBrowser((browser, sent) => {
    const ignored = new Error("known recovery");
    const reporter = installBrowserErrorReporting({
      ignore: (error) => error === ignored,
    });
    reporter.report(ignored);
    reporter.report(new ApiError("not authorized"));
    reporter.report(new DOMException("cancelled", "AbortError"));
    reporter.report(new TypeError("Failed to fetch"));
    reporter.report("arbitrary private string");
    browser.dispatchEvent(new Event("error")); // failed image/script load without Error
    browser.dispatchEvent(
      Object.assign(new Event("unhandledrejection"), {
        reason: { token: "secret" },
      }),
    );
    expect(sent).toHaveLength(0);
    for (let i = 1; i <= 15; i++)
      browser.dispatchEvent(
        exceptionEvent(
          new Error("unknown failure"),
          "https://example.com/assets/main.js",
          i,
        ),
      );
    expect(sent).toHaveLength(6);
    reporter.dispose();
  });
});

test("explicit authenticated reporting may opt in to same-origin credentials", () => {
  withBrowser((_, sent) => {
    const reporter = installBrowserErrorReporting({
      credentials: "same-origin",
    });
    reporter.report(new Error("unexpected"));
    expect(sent[0]?.init.credentials).toBe("same-origin");
    reporter.dispose();
  });
});

test("framework trailing-slash routing uses the fixed endpoint without a redirect", () => {
  withBrowser((_, sent) => {
    const reporter = installBrowserErrorReporting({ trailingSlash: true });
    reporter.report(new Error("unexpected"));
    expect(new URL(sent[0]!.request.url).pathname).toBe(browserErrorPath + "/");
    expect(sent[0]?.init.redirect).toBe("error");
    reporter.dispose();
  });
});
