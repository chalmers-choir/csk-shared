import { createHmac, timingSafeEqual } from "node:crypto";
import {
  isLoopbackOrigin,
  loginLifetimeMs,
  validateSessionLifetimeMs,
} from "./config";

export type CookiePurpose = "login" | "session";

export function createAuthCookies(
  settings: {
    origin: URL;
    cookieSecret: string;
    repository: string;
    sessionLifetimeMs?: number;
  },
  now = Date.now,
) {
  const { origin, cookieSecret, repository } = settings;
  const sessionLifetimeMs = validateSessionLifetimeMs(
    settings.sessionLifetimeMs,
  );
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repository) || cookieSecret.length < 32)
    throw new Error("Invalid auth cookie configuration");
  const secure = origin.protocol === "https:";
  if (!secure && (origin.protocol !== "http:" || !isLoopbackOrigin(origin)))
    throw new Error("Auth cookies require HTTPS except on loopback");
  const name = (purpose: CookiePurpose) =>
    `${secure ? "__Host-" : ""}${repository}_${purpose}`;
  const lifetime = (purpose: CookiePurpose) =>
    purpose === "login" ? loginLifetimeMs : sessionLifetimeMs;
  const key = (purpose: CookiePurpose) =>
    createHmac("sha256", cookieSecret)
      .update(`csk-auth:v1:${repository}:${origin.origin}:${purpose}`)
      .digest();
  const signature = (purpose: CookiePurpose, data: string) =>
    createHmac("sha256", key(purpose)).update(data).digest();
  const attributes = (maxAge: number) =>
    `Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  function seal<T>(purpose: CookiePurpose, data: T, issuedAt = now()): string {
    if (
      !Number.isSafeInteger(issuedAt) ||
      issuedAt > now() ||
      now() - issuedAt >= lifetime(purpose)
    )
      throw new Error("Invalid cookie issuance time");
    const payload = Buffer.from(JSON.stringify({ issuedAt, data })).toString(
      "base64url",
    );
    const token =
      payload + "." + signature(purpose, payload).toString("base64url");
    if (token.length > 3800)
      throw new Error("Authentication cookie is too large");
    return token;
  }
  function open<T>(
    purpose: CookiePurpose,
    token: string | undefined,
    validate: (value: unknown) => value is T,
  ) {
    if (!token || token.length > 3800) return undefined;
    const parts = token.split(".");
    if (
      parts.length !== 2 ||
      !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
    )
      return undefined;
    const [payload, mac] = parts;
    if (!payload || !mac) return undefined;
    const expected = signature(purpose, payload);
    const supplied = Buffer.from(mac, "base64url");
    if (
      supplied.toString("base64url") !== mac ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      return undefined;
    try {
      const decoded: { issuedAt?: unknown; data?: unknown } = JSON.parse(
        Buffer.from(payload, "base64url").toString(),
      );
      const started = decoded.issuedAt;
      if (
        typeof started !== "number" ||
        !Number.isSafeInteger(started) ||
        started > now() ||
        now() - started >= lifetime(purpose) ||
        !validate(decoded.data)
      )
        return undefined;
      return { issuedAt: started, data: decoded.data };
    } catch {
      return undefined;
    }
  }
  return {
    sessionLifetimeMs,
    name,
    seal,
    open,
    set(purpose: CookiePurpose, token: string, issuedAt = now()) {
      const age = Math.floor((issuedAt + lifetime(purpose) - now()) / 1000);
      if (
        age <= 0 ||
        age > lifetime(purpose) / 1000 ||
        !/^[A-Za-z0-9_.-]+$/.test(token)
      )
        throw new Error("Invalid authentication cookie");
      return `${name(purpose)}=${token}; ${attributes(age)}`;
    },
    clear: (purpose: CookiePurpose) => `${name(purpose)}=; ${attributes(0)}`,
    read(purpose: CookiePurpose, header: string | null | undefined) {
      const prefix = name(purpose) + "=";
      const values =
        header
          ?.split(";")
          .map((part) => part.trim())
          .filter((part) => part.startsWith(prefix)) ?? [];
      return values.length === 1 ? values[0]?.slice(prefix.length) : undefined;
    },
  };
}
