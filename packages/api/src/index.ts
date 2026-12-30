import {
  applicationOrigin,
  configuredHubIssuer,
  hubIssuer,
  type ApplicationId,
  type ApplicationRuntime,
} from "@chalmers-choir/runtime";
import * as oauth from "openid-client";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";

type Access = { issuer: string; resource: string; scope: string };
type Audience = Access & { clientId?: string };
type Client = Access & { clientId: string; clientSecret: string };
type Mode = "service" | "delegated";
const exchangeGrant = "urn:ietf:params:oauth:grant-type:token-exchange";
const accessTokenType = "urn:ietf:params:oauth:token-type:access_token";

export class TokenVerificationError extends Error {
  constructor(
    readonly code: "invalid_token" | "insufficient_scope" | "hub_unavailable",
  ) {
    super(code);
    this.name = "TokenVerificationError";
  }
}

type Transport = (url: string, init: RequestInit) => Promise<Response>;
type Options = {
  fetch?: Transport;
  /** Permit HTTP only when both the issuer and resource are literal loopback URLs. */
  allowLoopbackHttp?: boolean;
  /** Additional opt-in for a disposable production-mode test fixture. */
  disposable?: boolean;
};

function loopback(value: string) {
  // Check the input, not only the parsed URL: URL accepts alternative IPv4 spellings.
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?(?:\/|$)/.test(
    value,
  );
}

function localHttpAllowed(issuer: string, resource: string, options: Options) {
  if (
    options.allowLoopbackHttp !== true ||
    !loopback(issuer) ||
    !loopback(resource)
  )
    return false;
  const { NODE_ENV, ENVIRONMENT } = process.env;
  const localTier =
    !ENVIRONMENT || ENVIRONMENT === "development" || ENVIRONMENT === "test";
  return (
    localTier &&
    (NODE_ENV === "development" ||
      NODE_ENV === "test" ||
      (NODE_ENV === "production" &&
        options.disposable === true &&
        (ENVIRONMENT === "development" || ENVIRONMENT === "test")))
  );
}

function secure(value: string, allowLoopbackHttp = false) {
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" &&
      !(allowLoopbackHttp && url.protocol === "http:" && loopback(value))) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol === "http:" && /[?#]/.test(value))
  )
    throw Error("Expected a secure Hub or API URL");
  return url;
}

function settings(
  { issuer, resource, scope }: Access,
  options: Options,
  mode: Mode,
) {
  const allowLoopbackHttp = localHttpAllowed(issuer, resource, options);
  const hub = secure(issuer, allowLoopbackHttp);
  const api = secure(resource, allowLoopbackHttp);
  if (mode === "delegated") {
    if (!/^user:(member|admin)\.[a-zA-Z0-9:._-]+$/.test(scope))
      throw Error("Expected one delegated Hub scope");
  } else if (!/^api:[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))
    throw Error("Expected one API scope");
  const send = options.fetch ?? fetch;
  const hubFetch: Transport = (input, init) => {
    if (secure(String(input), allowLoopbackHttp).origin !== hub.origin)
      throw Error("Unexpected Hub endpoint");
    return send(input, { ...init, redirect: "error" });
  };
  return { hub, api, send, hubFetch, allowLoopbackHttp };
}

function once<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () =>
    (pending ??= load().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
}

function clientSettings(config: Client, options: Options, mode: Mode) {
  const { clientId, clientSecret, issuer } = config;
  if (!clientId.trim() || !clientSecret.trim())
    throw Error("Missing Hub credentials");
  const { hub, api, send, hubFetch } = settings(config, options, mode);
  const discover = once(async () => {
    const server = await oauth.discovery(
      hub,
      clientId,
      { token_endpoint_auth_method: "client_secret_basic" },
      oauth.ClientSecretBasic(clientSecret),
      {
        [oauth.customFetch]: (url, init) =>
          hubFetch(url, {
            ...init,
            body:
              init.body instanceof Uint8Array
                ? new Uint8Array(init.body)
                : init.body,
          }),
        timeout: 10,
        ...(hub.protocol === "http:" && {
          execute: [oauth.allowInsecureRequests],
        }),
      },
    );
    if (server.serverMetadata().issuer !== issuer)
      throw Error("Unexpected Hub issuer");
    return server;
  });
  return { discover, api, send };
}

/** Only Hub may bind an authenticated user to the client. Each login token is single-use. */
export function createDelegatedClient(config: Client, options: Options = {}) {
  const { resource, scope } = config;
  const { discover } = clientSettings(config, options, "delegated");
  return {
    consentScope: scope.replace("user:", "user:delegate:"),
    async exchange(subjectToken: string): Promise<string> {
      if (
        typeof subjectToken !== "string" ||
        !subjectToken ||
        /\s/.test(subjectToken)
      )
        throw Error("Expected a Hub login access token");
      try {
        const server = await discover();
        if (
          !server
            .serverMetadata()
            .grant_types_supported?.includes(exchangeGrant)
        )
          throw Error();
        const start = Date.now();
        const result = await oauth.genericGrantRequest(server, exchangeGrant, {
          resource,
          scope,
          subject_token: subjectToken,
          subject_token_type: accessTokenType,
          requested_token_type: accessTokenType,
        });
        if (
          result.issued_token_type !== accessTokenType ||
          result.token_type.toLowerCase() !== "bearer" ||
          result.scope !== scope ||
          !result.expires_in ||
          start + result.expires_in * 1000 <= Date.now() ||
          result.refresh_token !== undefined ||
          result.id_token !== undefined
        )
          throw Error();
        return result.access_token;
      } catch {
        // OAuth error bodies and transport errors may contain credentials.
        throw Error("Hub token exchange failed");
      }
    },
  };
}

export function createServiceClient(config: Client, options: Options = {}) {
  const { resource, scope } = config;
  const { discover, api, send } = clientSettings(config, options, "service");
  let cached: { value: string; until: number } | undefined;
  let pending: Promise<string> | undefined;
  async function acquire() {
    try {
      const server = await discover();
      const start = Date.now();
      const result = await oauth.clientCredentialsGrant(server, {
        resource,
        scope,
      });
      if (
        result.token_type.toLowerCase() !== "bearer" ||
        (result.scope !== undefined && result.scope !== scope)
      )
        throw Error();
      if (result.expires_in !== undefined) {
        const ms = result.expires_in * 1000;
        if (!(ms > 0) || start + ms <= Date.now()) throw Error();
        cached = {
          value: result.access_token,
          until: start + ms - Math.min(60000, ms / 2),
        };
      }
      return result.access_token;
    } catch {
      throw Error("Hub service token request failed");
    }
  }
  async function token() {
    if (cached && Date.now() < cached.until) return cached.value;
    return (pending ??= acquire().finally(() => {
      pending = undefined;
    }));
  }
  return {
    token,
    async request(path: string, init: RequestInit = {}) {
      const url = new URL(path, api);
      if (url.origin !== api.origin || url.username || url.password)
        throw Error("Unexpected API origin");
      const headers = new Headers(init.headers);
      headers.delete("host");
      const value = await token();
      headers.set("authorization", "Bearer " + value);
      const response = await send(url.href, {
        ...init,
        headers,
        redirect: "error",
      });
      if (response.status === 401 && cached?.value === value)
        cached = undefined;
      return response;
    },
  };
}

function verifier(config: Audience, options: Options, mode: Mode) {
  const { issuer, resource, clientId } = config;
  if (clientId !== undefined && !clientId.trim())
    throw Error("Missing client ID");
  const { hub, hubFetch, allowLoopbackHttp } = settings(config, options, mode);
  const keys = once(async () => {
    const discovery = await hubFetch(
      hub.href.replace(/\/$/, "") + "/.well-known/openid-configuration",
      {
        method: "GET",
        headers: {},
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!discovery.ok) throw Error("Hub discovery failed");
    const metadata: unknown = await discovery.json();
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      !("issuer" in metadata) ||
      metadata.issuer !== issuer ||
      !("jwks_uri" in metadata) ||
      typeof metadata.jwks_uri !== "string"
    )
      throw Error("Invalid Hub metadata");
    return createRemoteJWKSet(secure(metadata.jwks_uri, allowLoopbackHttp), {
      [customFetch]: hubFetch,
    });
  });
  return async (authorization: string | null) => {
    const jwt = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!jwt) throw new TokenVerificationError("invalid_token");
    const keySet = await keys().catch(() => {
      throw new TokenVerificationError("hub_unavailable");
    });
    const { payload } = await jwtVerify(jwt, keySet, {
      issuer,
      audience: resource,
      typ: "at+jwt",
      requiredClaims: ["exp", "iat", "jti"],
    }).catch((error: unknown) => {
      if (
        error instanceof errors.JOSEError &&
        !(error instanceof errors.JWKSTimeout) &&
        !(error instanceof errors.JWKSInvalid) &&
        !(error instanceof errors.JWKInvalid) &&
        error.code !== errors.JOSEError.code
      )
        throw new TokenVerificationError("invalid_token");
      throw new TokenVerificationError("hub_unavailable");
    });
    if (
      typeof payload.client_id !== "string" ||
      !payload.client_id.trim() ||
      (clientId !== undefined && payload.client_id !== clientId) ||
      (payload.azp !== undefined && payload.azp !== payload.client_id) ||
      payload.cnf !== undefined ||
      typeof payload.jti !== "string" ||
      !payload.jti.trim() ||
      typeof payload.iat !== "number" ||
      payload.iat > Math.floor(Date.now() / 1000)
    )
      throw new TokenVerificationError("invalid_token");
    return {
      sub: payload.sub,
      client_id: payload.client_id,
      act: payload.act,
      sid: payload.sid,
      scope: payload.scope,
    };
  };
}

function requireScope(granted: unknown, required: string) {
  if (typeof granted !== "string" || !granted.split(" ").includes(required))
    throw new TokenVerificationError("insufficient_scope");
}

export function createServiceVerifier(config: Audience, options: Options = {}) {
  const { scope } = config;
  const verify = verifier(config, options, "service");
  return async (authorization: string | null) => {
    const payload = await verify(authorization);
    if (
      payload.sub !== payload.client_id ||
      payload.act !== undefined ||
      payload.sid !== undefined
    )
      throw new TokenVerificationError("invalid_token");
    requireScope(payload.scope, scope);
    return { clientId: payload.client_id };
  };
}

export function createDelegatedVerifier(
  config: Audience,
  options: Options = {},
) {
  const { scope } = config;
  const verify = verifier(config, options, "delegated");
  return async (authorization: string | null) => {
    const {
      sub,
      act,
      sid,
      scope: granted,
      client_id: clientId,
    } = await verify(authorization);
    if (
      typeof sub !== "string" ||
      !sub.trim() ||
      sub === clientId ||
      typeof sid !== "string" ||
      !sid.trim() ||
      typeof act !== "object" ||
      act === null ||
      !("sub" in act) ||
      act.sub !== clientId ||
      "act" in act
    )
      throw new TokenVerificationError("invalid_token");
    requireScope(granted, scope);
    return { userId: sub, clientId };
  };
}

type Env = Record<string, string | undefined>;
type ApplicationApiOptions = {
  env?: Env;
  /** Independent opt-in for local/test configuration; never changes deployed bindings. */
  local?: { allowLoopbackHttp?: boolean; disposable?: boolean };
};
type ApplicationTarget = {
  target: ApplicationId;
  scope: string;
  /** Explicit fixture destination. If deployed, it must match the canonical target origin. */
  resource?: string;
};

/** First-party API capability. Login credentials never stand in for a Service Client. */
export function applicationApi(
  runtime: ApplicationRuntime,
  { env = process.env, local }: ApplicationApiOptions = {},
) {
  const {
    API_CLIENT_ID,
    API_CLIENT_SECRET,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET,
    COOKIE_SECRET,
  } = env;
  for (const [name, value] of Object.entries({
    API_CLIENT_ID,
    API_CLIENT_SECRET,
  }))
    if (value && value.trim() !== value) throw Error("Invalid " + name);
  if (!!API_CLIENT_ID !== !!API_CLIENT_SECRET)
    throw Error(
      "API_CLIENT_ID and API_CLIENT_SECRET must be configured together",
    );
  if (
    API_CLIENT_ID &&
    (API_CLIENT_ID === OIDC_CLIENT_ID ||
      API_CLIENT_SECRET === OIDC_CLIENT_SECRET ||
      API_CLIENT_SECRET === COOKIE_SECRET)
  )
    throw Error("Service Client credentials must be separate");
  const deployed = runtime.mode === "deployed";
  const configuredIssuer = configuredHubIssuer(env);
  const issuer = deployed ? hubIssuer(runtime.environment) : configuredIssuer;
  if (deployed && configuredIssuer && configuredIssuer !== issuer)
    throw Error("Unexpected HUB_ISSUER (OIDC_ISSUER)");

  function binding(options: Pick<Options, "fetch">) {
    if (!issuer) throw Error("Missing HUB_ISSUER");
    if (
      !deployed &&
      (!local ||
        (env.NODE_ENV === "production" &&
          (runtime.mode !== "test" || !local.disposable)))
    )
      throw Error("Local API configuration requires explicit opt-in");
    return {
      issuer,
      options: {
        ...options,
        allowLoopbackHttp: !deployed && local?.allowLoopbackHttp === true,
        disposable: !deployed && local?.disposable === true,
      },
    };
  }

  return {
    /** Missing both service credentials disables outbound calls, not verification. */
    client(
      { target, scope, resource }: ApplicationTarget,
      options: Pick<Options, "fetch"> = {},
    ) {
      if (!API_CLIENT_ID || !API_CLIENT_SECRET) return undefined;
      const access = binding(options);
      const destination = deployed
        ? applicationOrigin(target, runtime.environment)
        : resource;
      if (!destination) throw Error("Missing local API resource");
      if (deployed && resource && resource !== destination)
        throw Error("Unexpected API resource");
      return createServiceClient(
        {
          issuer: access.issuer,
          resource: destination,
          scope,
          clientId: API_CLIENT_ID,
          clientSecret: API_CLIENT_SECRET,
        },
        access.options,
      );
    },
    /** The receiver owns this scope. Verifying a machine token needs no credentials. */
    verifier(scope: string, options: Pick<Options, "fetch"> = {}) {
      const access = binding(options);
      if (!runtime.origin) throw Error("Missing APP_ORIGIN");
      return createServiceVerifier(
        {
          issuer: access.issuer,
          resource: runtime.origin,
          scope,
        },
        access.options,
      );
    },
  };
}
