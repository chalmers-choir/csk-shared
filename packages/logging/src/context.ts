import { AsyncLocalStorage } from "node:async_hooks";

type LogContext = { requestId: string };

const storage = new AsyncLocalStorage<LogContext>();

export const currentLogContext = () => storage.getStore();

/** Adds `context` to everything logged while `work` runs, including after an await. */
export function withLogContext<T>(context: LogContext, work: () => T): T {
  return storage.run(context, work);
}
