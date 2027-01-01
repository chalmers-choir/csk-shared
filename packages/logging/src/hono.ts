import type { MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import type { RequestIdVariables } from "hono/request-id";
import { withLogContext } from "./context";
import type { Logger } from "./index";

const header = "X-Request-ID";
const acceptedId = /^[\w-]{1,64}$/;

/**
 * Logs `request.completed` for every answered request and gives everything logged meanwhile its request ID.
 * Mount it before all other middleware.
 */
export function requestLogger(
  logger: Logger,
): MiddlewareHandler<{ Variables: RequestIdVariables }> {
  return async (c, next) => {
    const received = c.req.header(header);
    const requestId =
      received && acceptedId.test(received) ? received : crypto.randomUUID();
    const start = performance.now();
    c.set("requestId", requestId);

    await withLogContext({ requestId }, async () => {
      await next();
      c.header(header, requestId);

      const { status } = c.res;
      if (c.req.path === "/api/health" && c.res.ok) return;
      // A stream's duration would only measure how long the client stayed.
      if (c.res.headers.get("Content-Type")?.startsWith("text/event-stream"))
        return;
      const routes = matchedRoutes(c);
      logger.info("request.completed", {
        method: c.req.method,
        // The registered pattern, never the URL: paths and query strings can carry tokens.
        // Middleware patterns end in *, so they only count when nothing more specific matched.
        route: (
          routes.filter(({ path }) => !path.endsWith("*")).at(-1) ??
          routes.at(-1)
        )?.path,
        status,
        durationMs: Math.round(performance.now() - start),
      });
    });
  };
}

export {
  browserErrorReporter,
  type BrowserErrorReporterOptions,
} from "./browser-report";
