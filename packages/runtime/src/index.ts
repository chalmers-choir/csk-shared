const hosts = {
  "csk-hub": "portal",
  "csk-bookie": "bookie",
  "csk-ops": "ops",
  "chalmers-sangkor": "",
  klokkylen: "klokkylen",
  utantill: "utantill",
} as const;

export type ApplicationId = keyof typeof hosts;
export type DeploymentTier = "development" | "staging" | "production";
type Tier = DeploymentTier;
type Env = Record<string, string | undefined>;

export type PublicRuntime = Readonly<{
  appId: ApplicationId;
  environment: Tier | "test";
  version: string;
}>;

type Context =
  | { mode: "deployed"; environment: Tier; origin: string }
  | { mode: "local"; environment: "development"; origin: string | undefined }
  | {
      mode: "test";
      environment: "development" | "test";
      origin: string | undefined;
    };

export type ApplicationRuntime = Readonly<
  Context & {
    appId: ApplicationId;
    version: string;
    port: number | undefined;
    public: PublicRuntime;
  }
>;

/** Canonical first-party origin for a deliberate deployment tier (including Ops targets). */
export function applicationOrigin(
  appId: ApplicationId,
  environment: DeploymentTier,
) {
  if (!Object.hasOwn(hosts, appId)) throw Error("Invalid application ID");
  if (!["development", "staging", "production"].includes(environment))
    throw Error("Invalid ENVIRONMENT");
  const prefix =
    environment === "development"
      ? "dev"
      : environment === "staging"
        ? "staging"
        : "";
  const host = [prefix, hosts[appId]].filter(Boolean).join("-");
  return "https://" + (host ? host + "." : "") + "chalmerssangkor.se";
}

/** The one exact Hub token issuer for a deployed application or a deliberate target tier. */
export function hubIssuer(environment: DeploymentTier) {
  return applicationOrigin("csk-hub", environment) + "/api/auth";
}

/** Explicit issuer for independently registered/local clients, with a rollout-only old-name alias. */
export function configuredHubIssuer(env: Env = process.env) {
  const { HUB_ISSUER, OIDC_ISSUER } = env;
  for (const value of [HUB_ISSUER, OIDC_ISSUER])
    if (value && value.trim() !== value)
      throw Error("Invalid HUB_ISSUER (OIDC_ISSUER)");
  if (HUB_ISSUER && OIDC_ISSUER && HUB_ISSUER !== OIDC_ISSUER)
    throw Error("Conflicting HUB_ISSUER and OIDC_ISSUER");
  return HUB_ISSUER || OIDC_ISSUER || undefined;
}

export type RuntimeOptions = {
  localOrigin?: string;
  disposable?: boolean;
};

function isLoopback(value: string) {
  const url = URL.parse(value);
  return (
    url?.origin === value &&
    (url.protocol === "http:" || url.protocol === "https:") &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  );
}

function context(
  appId: ApplicationId,
  env: Env,
  options: RuntimeOptions,
): Context {
  const tier = env.ENVIRONMENT || undefined;
  const origin = env.APP_ORIGIN || undefined;
  if (env.NODE_ENV === "development" || env.NODE_ENV === "test") {
    if (tier !== undefined && tier !== "test" && tier !== "development")
      throw Error("Invalid ENVIRONMENT");
    const fallback =
      env.NODE_ENV === "development" ? options.localOrigin : undefined;
    const value = origin ?? fallback;
    if (value && !isLoopback(value)) throw Error("Invalid APP_ORIGIN");
    if (env.NODE_ENV === "test" || tier === "test")
      return {
        mode: "test",
        environment: tier ?? "test",
        origin: value || undefined,
      };
    return {
      mode: "local",
      environment: "development",
      origin: value || undefined,
    };
  }

  if (env.NODE_ENV !== "production") throw Error("Invalid NODE_ENV");
  if (!origin) throw Error("Missing APP_ORIGIN");
  if (
    options.disposable === true &&
    (tier === "development" || tier === "test") &&
    isLoopback(origin)
  )
    return { mode: "test", environment: tier, origin };

  if (tier !== "development" && tier !== "staging" && tier !== "production")
    throw Error("Invalid ENVIRONMENT");
  if (origin !== applicationOrigin(appId, tier))
    throw Error("Unexpected APP_ORIGIN");
  return { mode: "deployed", environment: tier, origin };
}

export function applicationRuntime(
  appId: ApplicationId,
  env: Env = process.env,
  options: RuntimeOptions = {},
): ApplicationRuntime {
  if (!Object.hasOwn(hosts, appId)) throw Error("Invalid application ID");
  const settings = context(appId, env, options);
  const version =
    env.APP_VERSION || (settings.mode === "deployed" ? undefined : "dev");
  if (!version || version.trim() !== version)
    throw Error("Invalid APP_VERSION");
  let port: number | undefined;
  if (env.PORT) {
    port = Number(env.PORT);
    if (!/^[0-9]+$/.test(env.PORT) || port < 1 || port > 65535)
      throw Error("Invalid PORT");
  }
  return {
    ...settings,
    appId,
    version,
    port,
    public: { appId, environment: settings.environment, version },
  };
}
