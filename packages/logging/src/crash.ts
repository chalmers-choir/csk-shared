import type { Logger } from "./index";

/**
 * Logs an error that nothing caught as `app.crashed` and exits with code 1. Otherwise the runtime
 * prints the whole error, with every object attached to it, outside the log format.
 */
export function logCrashes(log: Pick<Logger, "fatal">) {
  const crash = (error: unknown) => {
    try {
      log.fatal("app.crashed", { err: error });
    } finally {
      process.exit(1);
    }
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
}
