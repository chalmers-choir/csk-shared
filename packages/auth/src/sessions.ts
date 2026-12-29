import { createHash, randomBytes } from "node:crypto";
import { sessionLifetimeMs } from "./config";
import { createAuthCookies } from "./cookies";
import type { HubIdentity } from "./oidc";
import type { LogoutEvent } from "./logout";

export interface Session<T> {
  data: T;
  identity?: HubIdentity;
  issuedAt: number;
  expiresAt: number;
}

/** Database adapter stores the digest instead of the raw token. The app owns authorization. */
export interface SessionStore<T> {
  insert(digest: string, session: Session<T>): Promise<void>;
  find(digest: string): Promise<Session<T> | undefined>;
  delete(digest: string): Promise<void>;
  /** Atomically deduplicate issuer+jti and revoke matching sessions issued no later than the logout.
   * An adapter must enforce both subject and sid if both are supplied. */
  revokeFromHub(event: LogoutEvent): Promise<void>;
}

export const sessionToken = () => randomBytes(32).toString("base64url");
export const sessionDigest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const validToken = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
type Cookies = Omit<
  ReturnType<typeof createAuthCookies>,
  "sessionLifetimeMs"
> & { sessionLifetimeMs?: number };

export function databaseSessions<T>(
  store: SessionStore<T>,
  cookies: Cookies,
  now = Date.now,
) {
  const lifetime = cookies.sessionLifetimeMs ?? sessionLifetimeMs;
  return {
    async start(data: T, identity?: HubIdentity) {
      const issuedAt = now();
      const session = {
        data,
        identity,
        issuedAt,
        expiresAt: issuedAt + lifetime,
      };
      const token = sessionToken();
      const cookie = cookies.set(
        "session",
        cookies.seal("session", token, issuedAt),
        issuedAt,
      );
      await store.insert(sessionDigest(token), session);
      return { ...session, token, cookie };
    },
    async read(value: string | undefined) {
      const decoded = cookies.open("session", value, validToken);
      if (!decoded) return undefined;
      const session = await store.find(sessionDigest(decoded.data));
      if (
        !session ||
        session.issuedAt > now() ||
        session.expiresAt <= now() ||
        session.expiresAt > session.issuedAt + lifetime ||
        session.issuedAt !== decoded.issuedAt
      )
        return undefined;
      return session;
    },
    async end(value: string | undefined) {
      const decoded = cookies.open("session", value, validToken);
      if (decoded) await store.delete(sessionDigest(decoded.data));
      return cookies.clear("session");
    },
    revokeFromHub: (event: LogoutEvent) => store.revokeFromHub(event),
  };
}

/** For cookie-only clients: authenticated but readable cookie, no individual early revocation. */
export function cookieSessions<T>(
  cookies: Cookies,
  validate: (value: unknown) => value is T,
  now = Date.now,
) {
  const lifetime = cookies.sessionLifetimeMs ?? sessionLifetimeMs;
  return {
    async start(data: T) {
      const issuedAt = now();
      const cookie = cookies.set(
        "session",
        cookies.seal("session", data, issuedAt),
        issuedAt,
      );
      return {
        data,
        issuedAt,
        expiresAt: issuedAt + lifetime,
        cookie,
      };
    },
    async read(value: string | undefined): Promise<Session<T> | undefined> {
      const decoded = cookies.open("session", value, validate);
      return (
        decoded && {
          ...decoded,
          expiresAt: decoded.issuedAt + lifetime,
        }
      );
    },
    async end() {
      return cookies.clear("session");
    },
  };
}
