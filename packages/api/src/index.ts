import * as oauth from "openid-client";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

type Access = { issuer: string; resource: string; scope: string };
type Client = Access & { clientId: string; clientSecret: string };
type Transport = (url: string, init: RequestInit) => Promise<Response>;
type Options = { fetch?: Transport };

function secure(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  )
    throw Error("Expected a secure Hub or API URL");
  return url;
}

function settings({ issuer, resource, scope }: Access, options: Options) {
  const hub = secure(issuer);
  const api = secure(resource);
  if (!/^api:[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope))
    throw Error("Expected one API scope");
  const send = options.fetch ?? fetch;
  const hubFetch: Transport = (input, init) => {
    if (secure(String(input)).origin !== hub.origin)
      throw Error("Unexpected Hub endpoint");
    return send(input, { ...init, redirect: "error" });
  };
  return { hub, api, send, hubFetch };
}

function once<T>(load: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () =>
    (pending ??= load().catch((error: unknown) => {
      pending = undefined;
      throw error;
    }));
}

export function createServiceClient(config: Client, options: Options = {}) {
  const { clientId, clientSecret, resource, scope, issuer } = config;
  if (!clientId.trim() || !clientSecret.trim())
    throw Error("Missing Hub credentials");
  const { hub, api, send, hubFetch } = settings(config, options);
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
      },
    );
    if (server.serverMetadata().issuer !== issuer)
      throw Error("Unexpected Hub issuer");
    return server;
  });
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

export function createServiceVerifier(
  config: Access & { clientId: string },
  options: Options = {},
) {
  const { issuer, resource, scope, clientId } = config;
  if (!clientId.trim()) throw Error("Missing client ID");
  const { hub, hubFetch } = settings(config, options);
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
    const metadata = await discovery.json();
    if (metadata.issuer !== issuer || typeof metadata.jwks_uri !== "string")
      throw Error("Invalid Hub metadata");
    return createRemoteJWKSet(secure(metadata.jwks_uri), {
      [customFetch]: hubFetch,
    });
  });
  return async (authorization: string | null) => {
    const jwt = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!jwt) throw Error("Missing bearer token");
    const { payload } = await jwtVerify(jwt, await keys(), {
      issuer,
      audience: resource,
      typ: "at+jwt",
      requiredClaims: ["exp", "iat", "jti"],
    });
    if (
      payload.client_id !== clientId ||
      payload.sub !== clientId ||
      (payload.azp !== undefined && payload.azp !== clientId) ||
      payload.act !== undefined ||
      payload.sid !== undefined ||
      payload.cnf !== undefined ||
      typeof payload.scope !== "string" ||
      !payload.scope.split(" ").includes(scope)
    )
      throw Error("Service access denied");
    return { clientId };
  };
}
