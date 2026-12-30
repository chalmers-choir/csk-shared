# Calling a CSK API from a server

Install with `bun add @chalmers-choir/api`. Keep the client secret on the server.
Use [auth](../auth) for browser sign-in. Signing in grants no API permissions.

## First-party CSK applications

Create the capability from the validated runtime once at server startup. Configure only
`API_CLIENT_ID` and `API_CLIENT_SECRET` for outbound machine calls; the package derives
the issuer and target origin from the runtime's deployment tier. Missing both credentials
disables outbound calls, while partial or reused Login Client credentials fail startup.

```ts
import { applicationApi } from "@chalmers-choir/api";
import { applicationRuntime } from "@chalmers-choir/runtime";

const runtime = applicationRuntime("csk-bookie");
const api = applicationApi(runtime);
const website = api.client({
  target: "chalmers-sangkor",
  scope: "api:website.revalidate",
});

await website?.request("/api/revalidate/concerts/", { method: "POST" });
```

The receiving website can independently create a verifier from its own runtime and required scope:
`applicationApi(runtime).verifier("api:website.revalidate")`. It requires no Login Client or
Service Client secret. Only mount the route when the application explicitly enables that feature.
Optional `HUB_ISSUER` must match the derived issuer; the legacy `OIDC_ISSUER` alias is accepted
only during deployment configuration rollout.

Local tests must explicitly opt into fixture configuration with `applicationApi(runtime, { local: {} })`,
supply a `HUB_ISSUER` and give `client()` a fixture `resource`. HTTP fixtures additionally need
`local.allowLoopbackHttp: true`; production-image fixtures also need `local.disposable: true`
after the application's own disposable-environment guard. No hosted issuer is derived in local mode.
Pass `{ env }` to inject synthetic settings in tests, or `{ fetch }` to either factory for transport injection.

For independent third-party applications and intentional cross-tier calls (e.g. Ops), use the
explicit low-level factories below. The caller selects the target's exact issuer, registered
resource, scope and separate identity.

## Register the two servers

For this example a choir member runs a rehearsal calendar and a separate programme generator.
Ask a Hub Admin to register the calendar's HTTPS origin as its audience, with the display name
“Rehearsal calendar” and the machine scope `api:calendar.read`. Register the generator as a
service client with only that scope, no sign-in and no redirects. Give the generator its client ID
and secret. The calendar authorizes by registered scope, with no client configuration. See the
[Hub integration guide](https://github.com/chalmers-choir/csk-hub/blob/master/apps/api/src/core/auth/oauth/README.md).

Repeat registration separately in each environment. Set HUB_ISSUER to the exact HTTPS issuer
including its path, CALENDAR_ORIGIN to the registered audience and API_CLIENT_ID to the client ID.
Only the generator needs API_CLIENT_SECRET. Hub endpoints must share the issuer's origin.

## Read rehearsals

Create one client per grant at server startup. Both servers use these settings.

```ts
const access = {
  issuer: process.env.HUB_ISSUER!,
  resource: process.env.CALENDAR_ORIGIN!,
  scope: "api:calendar.read",
};
```

In the generator, use a fixed route. Requests stay on the registered origin and reject redirects.
Handle failures in the application. A 401 clears the cached token for the next call.

```ts
import { createServiceClient } from "@chalmers-choir/api";
const calendar = createServiceClient({
  ...access,
  clientId: process.env.API_CLIENT_ID!,
  clientSecret: process.env.API_CLIENT_SECRET!,
});
export async function rehearsals() {
  const response = await calendar.request("/rehearsals");
  if (!response.ok) throw Error("Calendar unavailable");
  return response.json();
}
```

In the calendar, mount this handler on GET /rehearsals. Only return data the generator may read.

```ts
import { createServiceVerifier } from "@chalmers-choir/api";
const verify = createServiceVerifier(access);
export async function list(request: Request) {
  try {
    await verify(request.headers.get("authorization"));
  } catch {
    return new Response(null, { status: 401 });
  }
  return Response.json([{ title: "Open rehearsal" }]);
}
```

The verifier accepts Hub machine access tokens only, issued for the exact audience with
the required scope and a consistent signed client identity. Any Hub client granted that
scope is accepted. To additionally require a specific caller, set `clientId` on the
verifier configuration. An empty pin is invalid. Bearer tokens are reusable until expiry.
Local signature checks cannot detect revocation immediately. Rotate secrets in Hub and recreate
clients with the new credentials. Never log tokens, secrets or Authorization headers.

## Calling an API on behalf of a user

Use a confidential sign-in client with an exact callback URL. Ask a Hub Admin to register
`user:member.calendar` on the calendar API and grant that delegated scope to the client.
Hub checks for an active user at exchange time. A `user:admin.` scope also requires a current
Hub Admin. A machine grant cannot stand in for a user's consent.

```ts
import { createDelegatedClient } from "@chalmers-choir/api";

const calendar = createDelegatedClient({
  ...access,
  scope: "user:member.calendar",
  clientId: process.env.OIDC_CLIENT_ID!,
  clientSecret: process.env.OIDC_CLIENT_SECRET!,
});

// Pass this scope string to the OIDC authorization request with PKCE.
const scope = `openid profile ${calendar.consentScope}`;

// Call once after the sign-in callback has validated state, nonce and PKCE.
export async function calendarToken(loginAccessToken: string) {
  return calendar.exchange(loginAccessToken);
}
```

The authorization request must explicitly include `user:delegate:member.calendar`.
The default sign-in flow in `@chalmers-choir/auth` 0.3.0 requests only `openid profile`.
For a delegated flow, add the consent scope when building the authorization URL in the
sign-in layer. Pass the resulting **access token** to the same client's exchange. An ID
token, session cookie or user ID cannot replace it.

Hub accepts each login access token for one exchange. The client shares discovery only.
It never stores the user's token, coalesces exchanges or retries a failed exchange.
If the outcome is uncertain, obtain a fresh authorization. Use the returned bearer token
only for the registered API over HTTPS. Reject redirects and keep tokens out of logs.

On the calendar server, verify the Authorization header before reading any data.

```ts
import { createDelegatedVerifier } from "@chalmers-choir/api";

const verifyCalendar = createDelegatedVerifier({
  ...access,
  scope: "user:member.calendar",
});

export async function caller(request: Request) {
  const { userId, clientId } = await verifyCalendar(
    request.headers.get("authorization"),
  );
  return { userId, clientId };
}
```

The verified user comes from `sub` and the actor from `act.sub`, which must match
`client_id`; when a caller pin is configured, both must match it. The calendar still decides which objects the user
can read. Record both identities for audit. A delegated bearer token remains reusable
until expiry. Local JWT checks cannot observe later changes to a Hub session or role.

## Verification failures

Both verifiers throw `TokenVerificationError`. Use its `code` to choose an application response.

| Code                 | Suggested response                                  |
| -------------------- | --------------------------------------------------- |
| `invalid_token`      | 401 for a missing or inappropriate bearer token     |
| `insufficient_scope` | 403 for a token lacking the required permission     |
| `hub_unavailable`    | 503 when discovery or signing keys cannot be loaded |

A verification failure never grants access. Treat configuration errors separately at startup.

## Disposable local development and tests

HTTPS is required by default, including hosted DEV. For a local Hub fixture and local API
only, pass `{ allowLoopbackHttp: true }` as the second argument to any of the four factories.
Both configured URLs must use literal loopback hosts (`localhost`, `127.0.0.1`, or `[::1]`);
non-loopback HTTP, mixed local/hosted endpoints, credentials, query strings and fragments are
not allowed. The process must run with `NODE_ENV=development` or `NODE_ENV=test` and an unset,
development or test deployment tier.

For disposable production-image tests (such as the website's local Bookie/Hub HTTP stub),
the fixture must independently opt in and pass `{ allowLoopbackHttp: true, disposable: true }`.
This additionally requires explicit development or test tier and the same literal loopback
restrictions. Never set these options based only on `ENVIRONMENT=development`; use the
application's explicit local/disposable-fixture guard. Use only synthetic credentials and data.
Discovery, token requests and signing-key requests remain restricted to the exact issuer
origin; an HTTPS issuer cannot downgrade to HTTP, and redirects are always rejected.
