# Runtime

Validate [CSK application settings](https://github.com/chalmers-choir/.github/blob/main/docs/application-contract.md) at server startup and pass typed values to features.

## Installation

```sh
bun add --exact @chalmers-choir/runtime
```

## Quick start

```ts
import { applicationRuntime } from "@chalmers-choir/runtime";
import type { PublicRuntime } from "@chalmers-choir/runtime";

function health({ environment, version }: PublicRuntime) {
  return { status: "ok", environment, version };
}

const runtime = applicationRuntime("csk-bookie", process.env, {
  localOrigin: "http://127.0.0.1:5174",
});
const port = runtime.port ?? 3102;
const response = health(runtime.public);
```

Keep the bind address and default port in the server entry point. Pass only the fields each feature
needs. Browser code can use `import type` for `PublicRuntime`. The server builds `runtime.public` from
`appId`, `environment` and `version` only. Pick the fields that belong in each existing response.

## Configuration

`applicationRuntime(appId, env?, options?)` reads `process.env` on each call unless you supply a
settings object. Use the repository name as the application ID. Empty strings count as unset.

- **Deployed** applications use `NODE_ENV=production`, including shared DEV. Set `ENVIRONMENT` to
  `development`, `staging` or `production`. Supply the exact HTTPS origin without a trailing slash.
  For example, Bookie on DEV uses `https://dev-bookie.chalmerssangkor.se`. Hub uses the portal
  hostname and the production website uses the apex domain.
- **Local** development uses `NODE_ENV=development` with `ENVIRONMENT` unset or `development`.
  If `APP_ORIGIN` is absent, only development builds use the optional `localOrigin` default.
- **Tests** use `NODE_ENV=test` or a development build with `ENVIRONMENT=test`. Test runners default
  to the test tier. For disposable production images, pass `{ disposable: true }` and explicitly set
  both a loopback `APP_ORIGIN` and a `development` or `test` tier.

Local and test origins must be canonical HTTP or HTTPS origins on `localhost`, `127.0.0.1` or `[::1]`.
Without an origin, local tools and test runners receive `origin: undefined`. Check for a validated
loopback origin and apply the capability's own safeguards before enabling local sign-in or insecure
endpoints. Neither the mode nor the tier grants permission. Third-party Login Clients use auth's
own origin and issuer checks.

Supply the image's build identifier as `APP_VERSION` on deployments, preserving the baked value
when assembling settings. Release versions and DEV identifiers are both accepted. Local and test
runs default to `dev`. Optional `PORT` accepts decimal digits from 1 through 65535.

Use `applicationOrigin(appId, tier)` and `hubIssuer(tier)` for the exact origin and Hub
issuer of a deliberate deployed target. The auth and API packages use this shared mapping.
Local runtime classification is separate from hosted DEV: never derive a hosted issuer
just because a local runtime says `development`. An explicit external or local Hub
issuer uses `HUB_ISSUER`; `configuredHubIssuer(env?)` reads it, accepts the old
`OIDC_ISSUER` during rollout and rejects conflicting values.
