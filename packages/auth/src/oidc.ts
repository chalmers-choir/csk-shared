import * as oidc from "openid-client";
import { createHash } from "node:crypto";
import { loginLifetimeMs, type HubConfig } from "./config";

export type HubIdentity = { issuer: string; subject: string; sid?: string };
export type LoginTransaction = {
  verifier: string;
  state: string;
  nonce: string;
  startedAt: number;
};
export type HubSignInResult = {
  identity: HubIdentity;
  claims: Record<string, unknown>;
  profile?: Record<string, unknown>;
  accessToken: string;
  accessTokenExpiresAt: Date;
};

export function createHubDiscovery(
  settings: HubConfig,
  fetchHub?: oidc.CustomFetch,
) {
  let discovery: Promise<oidc.Configuration> | undefined;
  return function discover() {
    discovery ??= oidc
      .discovery(
        settings.issuer,
        settings.clientId,
        { token_endpoint_auth_method: "client_secret_basic" },
        oidc.ClientSecretBasic(settings.clientSecret),
        {
          timeout: 10,
          execute: [oidc.enableNonRepudiationChecks],
          ...(fetchHub && { [oidc.customFetch]: fetchHub }),
        },
      )
      .then((config) => {
        if (config.serverMetadata().issuer !== settings.expectedIssuer)
          throw new Error("Hub discovery issuer mismatch");
        return config;
      })
      .catch((error: unknown) => {
        discovery = undefined;
        throw error;
      });
    return discovery;
  };
}

export function isLoginTransaction(value: unknown): value is LoginTransaction {
  if (!value || typeof value !== "object") return false;
  const t = value as Partial<LoginTransaction>;
  return (
    typeof t.startedAt === "number" &&
    Number.isSafeInteger(t.startedAt) &&
    [t.verifier, t.state, t.nonce].every(
      (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(v),
    )
  );
}

export function createHubSignIn(
  settings: HubConfig,
  options: {
    callbackPath: string;
    fetchHub?: oidc.CustomFetch;
    now?: () => number;
    /** Database-backed clients atomically insert a unique digest, returning false on replay. */
    consumeLogin?: (digest: string, expiresAt: number) => Promise<boolean>;
    /** Only Utantill uses this; no authorization may be granted from a failed profile request. */
    allowUnavailableUserInfo?: boolean;
  },
) {
  const now = options.now ?? Date.now;
  const redirect = new URL(options.callbackPath, settings.origin);
  if (
    !options.callbackPath.startsWith("/") ||
    redirect.origin !== settings.origin.origin ||
    redirect.search ||
    redirect.hash
  )
    throw new Error("Invalid OIDC callback path");
  const discover = createHubDiscovery(settings, options.fetchHub);
  async function begin(prompt?: "none") {
    const config = await discover();
    const transaction = {
      verifier: oidc.randomPKCECodeVerifier(),
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      startedAt: now(),
    };
    const authorization = oidc.buildAuthorizationUrl(config, {
      redirect_uri: redirect.href,
      scope: "openid profile",
      ...(prompt ? { prompt } : {}),
      code_challenge: await oidc.calculatePKCECodeChallenge(
        transaction.verifier,
      ),
      code_challenge_method: "S256",
      state: transaction.state,
      nonce: transaction.nonce,
    });
    return { authorization, transaction };
  }

  const fetchUserInfo = async (accessToken: string, subject: string) =>
    oidc.fetchUserInfo(await discover(), accessToken, subject);

  async function finish(
    search: string,
    transaction: LoginTransaction,
  ): Promise<HubSignInResult> {
    const time = now();
    if (
      !isLoginTransaction(transaction) ||
      transaction.startedAt > time ||
      time - transaction.startedAt >= loginLifetimeMs
    )
      throw new Error("Expired sign-in transaction");
    const callback = new URL(redirect);
    callback.search = search;
    if (
      callback.searchParams.getAll("state").length !== 1 ||
      callback.searchParams.get("state") !== transaction.state
    )
      throw new Error("Sign-in state mismatch");
    if (
      options.consumeLogin &&
      !(await options.consumeLogin(
        createHash("sha256").update(transaction.state).digest("hex"),
        transaction.startedAt + loginLifetimeMs,
      ))
    )
      throw new Error("Sign-in transaction already consumed");
    const tokens = await oidc.authorizationCodeGrant(
      await discover(),
      callback,
      {
        pkceCodeVerifier: transaction.verifier,
        expectedState: transaction.state,
        expectedNonce: transaction.nonce,
        idTokenExpected: true,
      },
    );
    const claims = tokens.claims();
    if (!claims?.sub || claims.iss !== settings.expectedIssuer)
      throw new Error("Invalid Hub identity");
    const identity = {
      issuer: claims.iss,
      subject: claims.sub,
      ...(typeof claims.sid === "string" && claims.sid
        ? { sid: claims.sid }
        : {}),
    };
    const profile = await fetchUserInfo(tokens.access_token, claims.sub).catch(
      (error: unknown) => {
        if (!options.allowUnavailableUserInfo) throw error;
        return undefined;
      },
    );
    return {
      identity,
      claims,
      profile,
      accessToken: tokens.access_token,
      accessTokenExpiresAt: new Date(now() + (tokens.expiresIn() ?? 0) * 1000),
    };
  }
  return { begin, finish, discover, fetchUserInfo };
}
