export type LoggedError = {
  type: string;
  message?: string;
  code?: string;
  stack?: string;
  cause?: LoggedError;
};

const maxCauses = 5;
const sqlState = /^(?=.*\d)[0-9A-Z]{5}$/;

function errorCode(error: Error) {
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** Database errors repeat the values of the query that failed, and errors wrapping them repeat their message. */
function carriesQueryValues(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > maxCauses) return false;
  const code = errorCode(error);
  return (
    "query" in error ||
    (code !== undefined &&
      (sqlState.test(code) || code.startsWith("ERR_POSTGRES"))) ||
    carriesQueryValues(error.cause, depth + 1)
  );
}

/** The part of an error that is safe to log. Anything thrown that is not an Error is reduced to its type. */
export function serializeError(error: unknown, depth = 0): LoggedError {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = errorCode(error);
  // The stack starts with the message, which may span lines, so only the frames after it are kept.
  const stack = error.stack
    ?.replace(error.message, "")
    .match(/^\s+at [\s\S]*/m)?.[0]
    .trim();
  return {
    type: error.constructor.name || error.name,
    ...(!carriesQueryValues(error) && { message: error.message }),
    ...(code !== undefined && { code }),
    ...(stack && { stack }),
    ...(error.cause !== undefined &&
      depth < maxCauses && { cause: serializeError(error.cause, depth + 1) }),
  };
}
