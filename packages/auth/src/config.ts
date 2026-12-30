import { configuredHubIssuer } from "@chalmers-choir/runtime";

export const sessionLifetimeMs = 12 * 60 * 60 * 1000;
/** Cookie Max-Age uses whole seconds; cap at 400 days so browser and server expiry agree. */
export function validateSessionLifetimeMs(value = sessionLifetimeMs) {
  if (
    !Number.isSafeInteger(value) ||
    value < 1000 ||
    value % 1000 ||
    value > 400 * 24 * 60 * 60 * 1000
  )
    throw new Error("Invalid sessionLifetimeMs");
  return value;
}
export const loginLifetimeMs = 10 * 60 * 1000;

export type HubConfig = {
  issuer: URL;
  expectedIssuer: string;
  origin: URL;
  clientId: string;
  clientSecret: string;
  cookieSecret: string;
};

export function isLoopbackOrigin(origin: URL) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
}

export function parseIssuer(value: string) {
  const issuer = URL.parse(value);
  if (
    !issuer ||
    issuer.protocol !== "https:" ||
    issuer.username ||
    issuer.password ||
    issuer.search ||
    issuer.hash
  )
    throw new Error("Invalid HUB_ISSUER (OIDC_ISSUER)");
  return issuer;
}

export function parseOrigin(value: string, allowLoopback: boolean) {
  const origin = URL.parse(value);
  const local =
    allowLoopback && origin?.protocol === "http:" && isLoopbackOrigin(origin);
  if (
    !origin ||
    (origin.protocol !== "https:" && !local) ||
    origin.href !== origin.origin + "/"
  )
    throw new Error("Invalid APP_ORIGIN");
  return origin;
}

export function validateCookieSecret(
  cookieSecret: string | undefined,
  clientSecret: string | undefined,
) {
  if (
    cookieSecret &&
    (cookieSecret.length < 32 || cookieSecret === clientSecret)
  )
    throw new Error(
      "Invalid COOKIE_SECRET: use a separate random secret of at least 32 characters",
    );
}

/** Missing settings disable Hub sign-in; malformed supplied settings fail closed. */
export function readHubConfig(
  env: Record<string, string | undefined>,
): HubConfig | undefined {
  const { APP_ORIGIN, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, COOKIE_SECRET } = env;
  const configuredIssuer = configuredHubIssuer(env);
  const issuer = configuredIssuer ? parseIssuer(configuredIssuer) : undefined;
  const origin = APP_ORIGIN
    ? parseOrigin(APP_ORIGIN, env.NODE_ENV === "development")
    : undefined;
  validateCookieSecret(COOKIE_SECRET, OIDC_CLIENT_SECRET);
  if (
    !issuer ||
    !origin ||
    !configuredIssuer ||
    !OIDC_CLIENT_ID ||
    !OIDC_CLIENT_SECRET ||
    !COOKIE_SECRET
  )
    return undefined;
  return {
    issuer,
    expectedIssuer: configuredIssuer,
    origin,
    clientId: OIDC_CLIENT_ID,
    clientSecret: OIDC_CLIENT_SECRET,
    cookieSecret: COOKIE_SECRET,
  };
}
