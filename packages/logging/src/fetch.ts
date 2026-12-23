import { currentLogContext } from "./context";

/**
 * `fetch` that sends the current request ID along, so the receiving application logs the same one.
 * Only for calls to other CSK applications.
 */
export function fetchWithRequestId(
  url: string | URL,
  init?: RequestInit,
): Promise<Response> {
  const requestId = currentLogContext()?.requestId;
  if (!requestId) return fetch(url, init);

  const headers = new Headers(init?.headers);
  headers.set("X-Request-ID", requestId);
  return fetch(url, { ...init, headers });
}
