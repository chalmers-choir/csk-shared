export const sessionLifetimeMs = 12 * 60 * 60 * 1000;
export const loginLifetimeMs = 10 * 60 * 1000;

export type HubConfig = {
  issuer: URL;
  expectedIssuer: string;
  origin: URL;
  clientId: string;
  clientSecret: string;
  cookieSecret: string;
};

/** Missing settings disable Hub sign-in; malformed supplied settings fail closed. */
export function readHubConfig(
  env: Record<string, string | undefined>,
): HubConfig | undefined {
  const {
    OIDC_ISSUER,
    APP_ORIGIN,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET,
    COOKIE_SECRET,
  } = env;
  const issuer = OIDC_ISSUER ? URL.parse(OIDC_ISSUER) : null;
  const origin = APP_ORIGIN ? URL.parse(APP_ORIGIN) : null;
  const local =
    env.NODE_ENV === "development" &&
    origin?.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (
    OIDC_ISSUER &&
    (!issuer ||
      issuer.protocol !== "https:" ||
      issuer.username ||
      issuer.password ||
      issuer.search ||
      issuer.hash)
  )
    throw new Error("Invalid OIDC_ISSUER");
  if (
    APP_ORIGIN &&
    (!origin ||
      (origin.protocol !== "https:" && !local) ||
      origin.href !== origin.origin + "/")
  )
    throw new Error("Invalid APP_ORIGIN");
  if (
    COOKIE_SECRET &&
    (COOKIE_SECRET.length < 32 || COOKIE_SECRET === OIDC_CLIENT_SECRET)
  )
    throw new Error(
      "Invalid COOKIE_SECRET: use a separate random secret of at least 32 characters",
    );
  if (
    !issuer ||
    !origin ||
    !OIDC_ISSUER ||
    !OIDC_CLIENT_ID ||
    !OIDC_CLIENT_SECRET ||
    !COOKIE_SECRET
  )
    return undefined;
  return {
    issuer,
    expectedIssuer: OIDC_ISSUER,
    origin,
    clientId: OIDC_CLIENT_ID,
    clientSecret: OIDC_CLIENT_SECRET,
    cookieSecret: COOKIE_SECRET,
  };
}
