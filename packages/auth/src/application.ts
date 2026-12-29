import { randomBytes } from "node:crypto";
import type { ApplicationRuntime } from "@chalmers-choir/runtime";
import {
  type HubConfig,
  isLoopbackOrigin,
  parseOrigin,
  parseIssuer,
  validateCookieSecret,
  validateSessionLifetimeMs,
} from "./config";
import { createAuthCookies } from "./cookies";
import { createHubSignIn } from "./oidc";

type Env = Record<string, string | undefined>;
const hosts = {
  "csk-bookie": "bookie",
  "csk-ops": "ops",
  "chalmers-sangkor": "",
  klokkylen: "klokkylen",
  utantill: "utantill",
} as const;
type Repository = keyof typeof hosts;
const domain = "chalmerssangkor.se";
const oidcSettings = [
  "OIDC_ISSUER",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
] as const;

export type ApplicationAuthOptions = {
  hub: "required" | "optional";
  /** Require cookies even without Hub (for the website's emergency owner access). */
  cookies?: "required";
  sessionLifetimeMs?: number;
  /** Opt into loopback configuration; this does not authorize local sign-in. */
  local?: {
    hub: "required" | "optional";
    /** Only used in NODE_ENV=development when APP_ORIGIN is unset. */
    origin?: string;
    /** Only for disposable production-image tests with an explicit loopback APP_ORIGIN. */
    disposable?: boolean;
    /** Only NODE_ENV=development: generate a process-local cookie key when otherwise unset. */
    ephemeralCookies?: boolean;
  };
};

function validateOrigin(
  repository: Repository,
  origin: URL | undefined,
  environment: string | undefined,
) {
  if (!origin) throw new Error("Missing APP_ORIGIN");
  if (
    environment !== "development" &&
    environment !== "staging" &&
    environment !== "production"
  )
    throw new Error("Invalid ENVIRONMENT");
  const tier =
    environment === "production"
      ? ""
      : environment === "staging"
        ? "staging"
        : "dev";
  const host = [tier, hosts[repository]].filter(Boolean).join("-");
  if (origin.origin !== "https://" + (host ? host + "." : "") + domain)
    throw new Error("Unexpected APP_ORIGIN");
  return (
    "https://" + (tier ? tier + "-" : "") + "portal." + domain + "/api/auth"
  );
}

/** Registered third-party clients select their own origin and one of the CSK Hub issuers. */
export type LoginClientAuthOptions = ApplicationAuthOptions & {
  /** Optional extra pin; by default OIDC_ISSUER selects one of CSK Hub's exact issuers. */
  expectedIssuer?: string;
  local?: ApplicationAuthOptions["local"] & {
    /** Explicit HTTPS test issuer, only accepted for an opted-in loopback client. */
    issuer?: string;
  };
};

const hubIssuers = new Set(
  ["", "staging-", "dev-"].map(
    (prefix) => "https://" + prefix + "portal." + domain + "/api/auth",
  ),
);

type Cookies = ReturnType<typeof createAuthCookies>;
type SignIn = (
  settings: Parameters<typeof createHubSignIn>[1],
) => ReturnType<typeof createHubSignIn>;
type ApplicationAuth = {
  local: boolean;
  sessionLifetimeMs: number;
  status: string;
} & (
  | { origin: URL; config: HubConfig; cookies: Cookies; signIn: SignIn }
  | {
      origin: URL | undefined;
      config: undefined;
      cookies: Cookies | undefined;
      signIn: undefined;
    }
);

/** Assemble a CSK Login Client from validated applicationRuntime or legacy environment settings. */
export function applicationAuth(
  application: Repository | ApplicationRuntime,
  env: Env,
  options: ApplicationAuthOptions & { cookies: "required" },
): ApplicationAuth & { cookies: Cookies; origin: URL };
export function applicationAuth(
  application: Repository | ApplicationRuntime,
  env: Env,
  options: ApplicationAuthOptions,
): ApplicationAuth;
export function applicationAuth(
  application: Repository | ApplicationRuntime,
  env: Env,
  options: ApplicationAuthOptions,
): ApplicationAuth {
  const repository =
    typeof application === "string" ? application : application.appId;
  if (!Object.hasOwn(hosts, repository))
    throw new Error("Unknown auth application");
  if (typeof application === "string")
    return configureAuth(application, env, options, (origin, local) =>
      local ? undefined : validateOrigin(application, origin, env.ENVIRONMENT),
    );

  // Runtime has already resolved the app's tier and validated its origin.
  // Auth opt-in remains independent of the runtime classification.
  const origin = application.origin ? new URL(application.origin) : undefined;
  const loopback = !!origin && isLoopbackOrigin(origin);
  const local =
    !!options.local &&
    application.mode !== "deployed" &&
    (!origin || loopback) &&
    (env.NODE_ENV === "development" ||
      (env.NODE_ENV === "test" && application.mode === "test") ||
      (env.NODE_ENV === "production" &&
        application.mode === "test" &&
        loopback &&
        options.local.disposable === true));
  if (application.mode !== "deployed" && !local)
    throw new Error("Local auth configuration requires explicit opt-in");
  const expectedIssuer =
    application.mode === "deployed"
      ? "https://" +
        (application.environment === "production"
          ? ""
          : application.environment === "staging"
            ? "staging-"
            : "dev-") +
        "portal." +
        domain +
        "/api/auth"
      : undefined;
  return configureAuth(repository, env, options, () => expectedIssuer, {
    origin,
    local,
  });
}

/** Bind an independently registered Login Client without assuming a CSK application hostname. */
export function loginClientAuth(
  repository: string,
  env: Env,
  options: LoginClientAuthOptions & { cookies: "required" },
): ApplicationAuth & { cookies: Cookies; origin: URL };
export function loginClientAuth(
  repository: string,
  env: Env,
  options: LoginClientAuthOptions,
): ApplicationAuth;
export function loginClientAuth(
  repository: string,
  env: Env,
  options: LoginClientAuthOptions,
): ApplicationAuth {
  if (options.expectedIssuer && !hubIssuers.has(options.expectedIssuer))
    throw new Error("Invalid expectedIssuer");
  if (options.local?.issuer) parseIssuer(options.local.issuer);
  return configureAuth(repository, env, options, (origin, local) => {
    if (!local) {
      if (!origin) throw new Error("Missing APP_ORIGIN");
      if (origin.protocol !== "https:" || isLoopbackOrigin(origin))
        throw new Error("Invalid APP_ORIGIN");
    }
    const expected =
      local && options.local?.issuer
        ? options.local.issuer
        : (options.expectedIssuer ?? env.OIDC_ISSUER);
    if (
      expected &&
      !hubIssuers.has(expected) &&
      !(local && expected === options.local?.issuer)
    )
      throw new Error("Unexpected OIDC_ISSUER");
    return expected;
  });
}

// Preserve the original policy for callers that have not adopted applicationRuntime,
// including independently registered Login Clients with arbitrary HTTPS origins.
function legacyAuthContext(env: Env, options: ApplicationAuthOptions) {
  const localTier =
    !env.ENVIRONMENT || ["development", "test"].includes(env.ENVIRONMENT);
  const localRuntime =
    localTier && (env.NODE_ENV === "development" || env.NODE_ENV === "test");
  const originSetting =
    env.APP_ORIGIN ||
    (localRuntime && env.NODE_ENV === "development"
      ? options.local?.origin
      : undefined);
  const origin = originSetting ? parseOrigin(originSetting, true) : undefined;
  if (
    origin &&
    originSetting !== origin.origin &&
    originSetting !== origin.origin + "/"
  )
    throw new Error("Invalid APP_ORIGIN");
  const localOrigin = !!origin && isLoopbackOrigin(origin);
  const disposable =
    options.local?.disposable === true &&
    !!env.APP_ORIGIN &&
    localOrigin &&
    ["development", "test"].includes(env.ENVIRONMENT ?? "") &&
    env.NODE_ENV === "production";
  const local =
    !!options.local &&
    ((localRuntime && (!origin || localOrigin)) || disposable);
  return { origin, local };
}

function configureAuth(
  repository: string,
  env: Env,
  options: ApplicationAuthOptions,
  issuerForOrigin: (
    origin: URL | undefined,
    local: boolean,
  ) => string | undefined,
  resolved?: { origin: URL | undefined; local: boolean },
): ApplicationAuth {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(repository))
    throw new Error("Invalid auth application namespace");
  const lifetime = validateSessionLifetimeMs(options.sessionLifetimeMs);
  const { origin, local } = resolved ?? legacyAuthContext(env, options);
  const expectedIssuer = issuerForOrigin(origin, local);
  const hubRequired = (local ? options.local!.hub : options.hub) === "required";
  const hubSupplied = oidcSettings.some((name) => !!env[name]);

  for (const name of [...oidcSettings, "COOKIE_SECRET"] as const) {
    if (env[name] && env[name]!.trim() !== env[name])
      throw new Error("Invalid " + name);
  }
  let cookieSecret = env.COOKIE_SECRET || undefined;
  validateCookieSecret(cookieSecret, env.OIDC_CLIENT_SECRET);

  // A local-only generated key is never used for Hub sign-in or a deployed runtime.
  if (
    !cookieSecret &&
    !hubSupplied &&
    local &&
    env.NODE_ENV === "development" &&
    options.local?.ephemeralCookies
  )
    cookieSecret = randomBytes(32).toString("hex");

  let config: HubConfig | undefined;
  if (hubSupplied || hubRequired) {
    const missing = [
      ...oidcSettings.filter((name) => !env[name]),
      ...(!origin ? ["APP_ORIGIN"] : []),
      ...(!cookieSecret ? ["COOKIE_SECRET"] : []),
    ];
    if (missing.length) throw new Error("Missing " + missing.join(", "));
    const issuer = parseIssuer(env.OIDC_ISSUER!);
    if (expectedIssuer && env.OIDC_ISSUER !== expectedIssuer)
      throw new Error("Unexpected OIDC_ISSUER");
    config = {
      issuer,
      expectedIssuer: env.OIDC_ISSUER!,
      origin: origin!,
      clientId: env.OIDC_CLIENT_ID!,
      clientSecret: env.OIDC_CLIENT_SECRET!,
      cookieSecret: cookieSecret!,
    };
  }
  if (options.cookies === "required" && !cookieSecret)
    throw new Error("Missing COOKIE_SECRET");
  if (cookieSecret && !origin) throw new Error("Missing APP_ORIGIN");
  const cookies =
    cookieSecret && origin
      ? createAuthCookies({
          origin,
          cookieSecret,
          repository,
          sessionLifetimeMs: lifetime,
        })
      : undefined;
  const common = { local, sessionLifetimeMs: lifetime };
  if (config && cookies)
    return {
      ...common,
      origin: config.origin,
      config,
      cookies,
      status: "✓ Hub sign-in",
      signIn: (settings) => createHubSignIn(config, settings),
    };
  return {
    ...common,
    origin,
    config: undefined,
    cookies,
    status: "✗ Hub sign-in disabled",
    signIn: undefined,
  };
}
