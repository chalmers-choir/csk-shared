import {
  createRemoteJWKSet,
  jwtVerify,
  customFetch,
  type JWTVerifyGetKey,
  type FetchImplementation,
} from "jose";
import type { HubConfig } from "./config";

export const logoutEventName =
  "http://schemas.openid.net/event/backchannel-logout";
const logoutMaxAge = 10 * 60;
const clockTolerance = 30;
const asymmetricAlgorithms = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];
export type LogoutEvent = {
  issuer: string;
  subject?: string;
  sid?: string;
  jti: string;
  issuedAt: number;
};

/** Keep replay markers until a token's final accepted second has elapsed. */
export function logoutEventExpiry(event: LogoutEvent, now: number) {
  const text = (value: unknown) =>
    typeof value === "string" && value.length > 0;
  const second = Math.floor(now / 1000) * 1000;
  const expiresAt = event.issuedAt + (logoutMaxAge + clockTolerance + 1) * 1000;
  if (
    !text(event.issuer) ||
    !text(event.jti) ||
    (event.subject !== undefined && !text(event.subject)) ||
    (event.sid !== undefined && !text(event.sid)) ||
    (!event.subject && !event.sid) ||
    !Number.isSafeInteger(event.issuedAt) ||
    event.issuedAt % 1000 !== 0 ||
    event.issuedAt > second + clockTolerance * 1000 ||
    now >= expiresAt
  )
    throw new Error("Invalid or expired back-channel logout event");
  return expiresAt;
}

export function logoutVerifier(
  settings: Pick<HubConfig, "expectedIssuer" | "clientId">,
  key: JWTVerifyGetKey,
  algorithms: string[],
  now = Date.now,
) {
  const allowed = algorithms.filter((algorithm) =>
    asymmetricAlgorithms.includes(algorithm),
  );
  if (!allowed.length)
    throw new Error("No supported asymmetric logout signing algorithm");
  return async (token: string): Promise<LogoutEvent> => {
    const { payload } = await jwtVerify(token, key, {
      issuer: settings.expectedIssuer,
      audience: settings.clientId,
      algorithms: allowed,
      requiredClaims: ["iat", "jti", "events"],
      maxTokenAge: logoutMaxAge,
      clockTolerance,
      currentDate: new Date(now()),
    });
    const events = payload.events;
    const event =
      events &&
      typeof events === "object" &&
      (events as Record<string, unknown>)[logoutEventName];
    if (
      !event ||
      typeof event !== "object" ||
      Array.isArray(event) ||
      Object.keys(event).length ||
      "nonce" in payload ||
      typeof payload.jti !== "string" ||
      !payload.jti ||
      (payload.sub !== undefined &&
        (typeof payload.sub !== "string" || !payload.sub)) ||
      (payload.sid !== undefined &&
        (typeof payload.sid !== "string" || !payload.sid)) ||
      (!payload.sub && !payload.sid) ||
      !Number.isSafeInteger(payload.iat)
    )
      throw new Error("Invalid back-channel logout claims");
    const logout = {
      issuer: settings.expectedIssuer,
      ...(payload.sub ? { subject: payload.sub } : {}),
      ...(typeof payload.sid === "string" ? { sid: payload.sid } : {}),
      jti: payload.jti,
      issuedAt: payload.iat! * 1000,
    };
    logoutEventExpiry(logout, now());
    return logout;
  };
}

/** JWKS URI and algorithm list come only from validated issuer discovery, never from the token. */
export function remoteLogoutVerifier(
  settings: Pick<HubConfig, "expectedIssuer" | "clientId">,
  jwksUri: string,
  algorithms: string[],
  fetchHub: FetchImplementation = fetch,
) {
  const url = new URL(jwksUri);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error("Invalid Hub JWKS URI");
  const keys = createRemoteJWKSet(url, {
    timeoutDuration: 10_000,
    [customFetch]: fetchHub,
  });
  return logoutVerifier(settings, keys, algorithms);
}
