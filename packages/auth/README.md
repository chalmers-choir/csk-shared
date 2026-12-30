# @chalmers-choir/auth

Server-side Hub OIDC sign-in, session cookies and optional shared PostgreSQL sessions. Applications own their roles, routes and authorization.

## Installation

```sh
bun add --exact @chalmers-choir/auth
```

## Quick start

```ts
import { applicationAuth } from "@chalmers-choir/auth";
import { applicationRuntime } from "@chalmers-choir/runtime";

const runtime = applicationRuntime("csk-bookie", process.env);
const auth = applicationAuth(runtime, process.env, {
  hub: "optional",
  local: { hub: "optional" },
  sessionLifetimeMs: 4 * 60 * 60 * 1000,
});

if (!auth.config) throw new Error("Hub sign-in is disabled");
const hub = auth.signIn({ callbackPath: "/api/staff/hub/callback" });
const { cookies } = auth;
const { authorization, transaction } = await hub.begin();
const loginCookie = cookies.set("login", cookies.seal("login", transaction));
```

Set the login cookie and redirect to the authorization URL. At callback, clear the login cookie (also on failure), read and validate it with `cookies.open("login", token, isLoginTransaction)`, and pass its transaction and the callback query to `hub.finish`. The provider authorization code is single-use; database-backed apps must supply the `consumeLogin` callback that atomically records the unique state digest until its expiration and rejects repeat consumption even with a different code. Cookie-only Ops clears the browser cookie and relies on the provider’s single-use authorization code. The app validates its own return path, checks its own roles from the verified UserInfo response, and starts a session.

## Configuration

Call `applicationAuth(runtime, env, options)` at startup for official CSK Login Clients. Pass the
validated result of `applicationRuntime` created at the app entry point; auth uses its identity, origin,
mode and deployment tier directly. Configure `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and
`COOKIE_SECRET`. The exact Hub issuer is derived from the deployed runtime; ordinary
deployments do not need an issuer variable. The existing `applicationAuth(repository, env, options)`
form remains supported. Both return validated configuration, cookies, sign-in factory and a safe status
for startup logs. Set `hub: "required"` for
apps that require Hub, or `hub: "optional"` when they can run without it. Both Login Client credentials
may be absent to disable optional sign-in; the issuer alone does not enable it.
Incomplete or invalid credentials fail startup. An explicitly configured `HUB_ISSUER` must
agree with the derived issuer; `OIDC_ISSUER` is accepted during configuration rollout only. Set
`cookies: "required"` for independent application cookies, including website emergency access.

Explicit `local: { hub: "optional" }` allows loopback development/test; local sign-in requires an
explicit HTTPS `HUB_ISSUER` instead of deriving a hosted DEV issuer.
For local Ops alone, set the loopback default via `applicationRuntime(..., { localOrigin: "http://127.0.0.1" })`
and `ephemeralCookies: true` inside the auth local policy to generate a temporary signing key during true development.
With the legacy auth form the default remains `local.origin` instead. The runtime form never substitutes
an origin from auth options, and disposable production-image tests require opt-in at both boundaries. For disposable
production-image tests only, the caller may enable `local.disposable` after verifying its existing
disposable-environment guard; it still requires an explicit loopback origin and development/test tier.
These settings do not grant a local sign-in or bypass application authorization. The lower-level
`readHubConfig`, `createAuthCookies` and `createHubSignIn` exports remain available.

## Independently registered Login Clients

To use Hub sign-in in your own server application, ask a Hub Admin to register a Login Client in Hub with the exact callback URL and give you its credentials (ordinary sign-in uses only the OpenID and profile scopes), for example `https://my-app.example.org/auth/callback`. Set these server-only environment variables:

- `APP_ORIGIN`: your application's HTTPS origin.
- `HUB_ISSUER`: the exact Hub issuer, normally `https://portal.chalmerssangkor.se/api/auth` (the dev and staging issuers are also accepted).
- `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`: your registered Login Client credentials.
- `COOKIE_SECRET`: a separate random secret of at least 32 characters.

Use `loginClientAuth` instead of the official application hostname policy:

```ts
import { loginClientAuth } from "@chalmers-choir/auth";

const auth = loginClientAuth("my-app", process.env, { hub: "required" });
if (!auth.config) throw new Error("Hub sign-in is disabled");
const hub = auth.signIn({ callbackPath: "/auth/callback" });
```

The namespace identifies the application's cookies. This factory accepts an arbitrary configured HTTPS origin, but binds the issuer to one of the exact CSK Hub issuers. Optionally pin a particular one with `expectedIssuer`. For an explicitly opted-in loopback development or test client, `local: { hub: "required", issuer: "https://test-issuer.example.test" }` permits that exact HTTPS test issuer. It does not allow other origins or bypass Hub's Login Client registration or your app's authorization.

## Sessions

Both session models have an absolute lifetime (12 hours by default, set per app with `sessionLifetimeMs`). They use HttpOnly, SameSite=Lax and Path=/ cookies with distinct signing keys per application, origin and purpose; HTTPS cookies are Secure and host-only. Login transactions expire in 10 minutes. Use `cookieSessions` only where server-side state is not needed: its signed payload is readable and cannot be revoked individually before expiry. Never store credentials there.

### PostgreSQL

Apps using Drizzle can import the shared tables and generate migrations in their own checkout (the optional `drizzle-orm` peer dependency is needed only for `@chalmers-choir/auth/db`).

```ts
// db/schema.ts
export {
  authSessions,
  consumedLogins,
  logoutEvents,
} from "@chalmers-choir/auth/db";
```

Use the shared adapter with the application's authorization payload. Wire `consumeLogin` into the sign-in factory so login transactions are single-use, and pass the **verified** Hub identity when starting a session. For an independent local sign-in or emergency owner account, omit the Hub identity.

```ts
import { databaseSessions } from "@chalmers-choir/auth";
import { postgresSessions } from "@chalmers-choir/auth/db";

const store = postgresSessions(
  db,
  (value): value is { actorId: string } =>
    !!value &&
    typeof value === "object" &&
    "actorId" in value &&
    typeof value.actorId === "string",
);
const hub = auth.signIn({
  callbackPath: "/auth/callback",
  consumeLogin: store.consumeLogin,
});
const sessions = databaseSessions(store, auth.cookies);
// After hub.finish() and application-specific authorization:
// await sessions.start({ actorId }, result.identity);
```

Persist only a small validated JSON payload; application tables still own accounts, roles, grants and encrypted credentials. For app-specific session details, reference `authSessions.tokenDigest` with an `ON DELETE CASCADE` foreign key and write both rows in a transaction. The adapter uses PostgreSQL's default read-committed isolation. Run `store.cleanup()` once at server startup as best-effort, nonblocking housekeeping, or from a manual maintenance command. Expiry is enforced by the session store regardless of when cleanup runs; do not perform a full cleanup in the sign-in transaction. You can still supply your own `SessionStore` to `databaseSessions`.

### Opt-in back-channel logout

The shared schema includes the replay table even if an app does not enable Hub-initiated logout. When Hub supports and registers a receiver, create a `remoteLogoutVerifier` from the verified provider discovery metadata (`jwks_uri` and asymmetric ID-token signing algorithms). At the registered server-to-server endpoint, verify the POST's `logout_token` and then call `await sessions.revokeFromHub(event)`. Never use the logout token as an identity token or call the adapter with unverified claims.

The adapter records each issuer+JTI digest and removes matching sessions in one transaction. If the token includes both subject and Hub session ID, both must match; Because JWT `iat` has second precision, revocation includes the whole issuance second; sessions started from the next second onward are unaffected. A subject-only event may also revoke a fresh login in that same second, while a distinct Hub session ID protects a new session from SID-specific logout. An issuer-scoped transaction lock and the retained marker also protect against a matching session being inserted concurrently with logout. Markers expire after the token's accepted age and clock-tolerance window. Independent local sessions have no Hub identity and are not revoked by these events.

Configuration follows the [application contract](https://github.com/chalmers-choir/.github/blob/main/docs/application-contract.md). Never use the OIDC client secret as the cookie signing secret. Log short reason codes at the application boundary, never serialize provider errors, tokens, credentials or user profiles.
