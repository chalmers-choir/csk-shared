# Calling a CSK API from a server

Install with `bun add @chalmers-choir/api`. Keep the client secret on the server.
Use [auth](../auth) for browser sign-in. Signing in grants no API permissions.

## Register the two servers

For this example a choir member runs a rehearsal calendar and a separate programme generator.
Ask a Hub Admin to register the calendar's HTTPS origin as its audience, with the display name
“Rehearsal calendar” and the machine scope `api:calendar.read`. Register the generator as a
service client with only that scope, no sign-in and no redirects. Give the generator its client ID
and secret, and give the calendar the expected client ID. Generic resource registration requires
the [Hub changes in #41](https://github.com/chalmers-choir/csk-shared/issues/41).

Repeat registration separately in each environment. Set HUB_ISSUER to the exact HTTPS issuer
including its path, CALENDAR_ORIGIN to the registered audience and GENERATOR_ID to the client ID.
Only the generator needs GENERATOR_SECRET. Hub endpoints must share the issuer's origin.

## Read rehearsals

Create one client per grant at server startup. Both servers use these settings.

```ts
const access = {
  issuer: process.env.HUB_ISSUER!,
  resource: process.env.CALENDAR_ORIGIN!,
  clientId: process.env.GENERATOR_ID!,
  scope: "api:calendar.read",
};
```

In the generator, use a fixed route. Requests stay on the registered origin and reject redirects.
Handle failures in the application. A 401 clears the cached token for the next call.

```ts
import { createServiceClient } from "@chalmers-choir/api";
const calendar = createServiceClient({
  ...access,
  clientSecret: process.env.GENERATOR_SECRET!,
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

The verifier accepts Hub machine access tokens only. Bearer tokens are reusable until expiry.
Local signature checks cannot detect revocation immediately. Rotate secrets in Hub and recreate
clients with the new credentials. Never log tokens, secrets or Authorization headers.
