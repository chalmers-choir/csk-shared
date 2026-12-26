# @chalmers-choir/auth

Server-side Hub OIDC sign-in and application session primitives. No app-specific roles, redirects, database schema, or authorization.

## Installation

```sh
bun add --exact @chalmers-choir/auth
```

## Quick start

```ts
import {
  createHubSignIn,
  createAuthCookies,
  readHubConfig,
} from "@chalmers-choir/auth";

const config = readHubConfig(process.env);
if (!config) throw new Error("Hub sign-in is disabled");
const hub = createHubSignIn(config, { callbackPath: "/api/auth/callback" });
const cookies = createAuthCookies({ ...config, repository: "csk-example" });
const { authorization, transaction } = await hub.begin();
const loginCookie = cookies.set("login", cookies.seal("login", transaction));
```

Set the login cookie and redirect to the authorization URL. At callback, clear the login cookie (also on failure), read and validate it with `cookies.open("login", token, isLoginTransaction)`, and pass its transaction and the callback query to `hub.finish`. The provider authorization code is single-use; database-backed apps must supply the `consumeLogin` callback that atomically records the unique state digest until its expiration and rejects repeat consumption even with a different code. Cookie-only Ops clears the browser cookie and relies on the provider’s single-use authorization code. The app validates its own return path, checks its own roles from the verified UserInfo response, and starts a session.

## Sessions

Use `databaseSessions` with an application-provided `SessionStore` to store opaque token digests and expire/revoke sessions on the server. The database adapter owns transactional insertion and deletion. `cookieSessions` is only for database-less apps; never store access tokens or secrets in its readable, authenticated cookie. It cannot revoke an individual cookie before expiry. Both sessions expire after 12 hours, without sliding. Cookies use distinct keys per app, origin and purpose, with HttpOnly, SameSite=Lax, Path=/ and Secure/host-only prefixes on HTTPS. Login transactions expire in 10 minutes.

`remoteLogoutVerifier` accepts the verified provider JWKS URL and asymmetric signing algorithms from discovery. Verify the logout token before calling `revokeFromHub`. Store a replay marker for issuer+jti and revoke only matching issuer/subject/session ID in one transaction; an earlier logout must not revoke a subsequently created session. The adapter must make retries idempotent. The logout token cannot serve as an identity token.

Configuration follows the [application contract](https://github.com/chalmers-choir/.github/blob/main/docs/application-contract.md). Never use the OIDC client secret as the cookie signing secret. Log short reason codes at the application boundary, never serialize provider errors, tokens, credentials or user profiles.
