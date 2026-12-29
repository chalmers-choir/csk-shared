# CSK Shared

Reusable TypeScript packages for Chalmers Sångkör applications.

## Available packages

### [API](packages/api)

Service tokens and authenticated requests between CSK servers.

### [Auth](packages/auth)

Hub sign-in, session cookies, shared PostgreSQL sessions and opt-in back-channel logout for applications.

### [Logging](packages/logging)

Structured JSON logs in the format shared by every server application.

### [Mail](packages/mail)

Transactional email with SMTP and local Mailpit capture.

### [Maintenance](packages/maintenance)

Interactive and scripted maintenance commands for Bun applications.

### [Release notes](packages/release-notes)

Localized, version-aware application announcements.

### [Runtime](packages/runtime)

Validated server settings and public metadata for CSK applications.

### [Storage](packages/storage)

Private Garage objects and optional file attachments for Drizzle applications.

Each package README covers installation, a working example and the API.

## Developing packages

```bash
bun install
bun run lint
bun run format
bun run typecheck
bun run test
bun run test:package
bun audit
```

`test:package` installs the packed archives in an empty project and runs each package's `tests/consumer.ts` against them. It needs network access. CI runs all of these checks, with `format:check` in place of `format`. Run `pg_virtualenv bun run test:package --auth-db` to include the PostgreSQL session contract against the packed auth archive.

### Try a change in an application

Before you publish, install your version of a package in an application on your computer. Pack it from the
root of this repository, here with `logging`:

```bash
cd packages/logging
bun pm pack --destination /tmp/csk-packages
```

Then add the archive in the application's workspace that uses the package, such as `apps/api`, and start the
application:

```bash
bun add /tmp/csk-packages/chalmers-choir-logging-*.tgz
```

After another change, pack and add it again. `bun add` writes the path of the archive to `package.json` and
`bun.lock`, so don't commit them. To go back to the published version:

```bash
git restore package.json ../../bun.lock
bun install
```

### Package structure

```plaintext
packages/<name>/
├── src/            Published source, exported from src/index.ts
├── tests/          Tests, fixtures and consumer.ts
├── README.md
└── package.json
```

- Name the package `@chalmers-choir/<name>`, matching its directory.
- List the published files in `files`. Keep public paths and exports stable.
- Keep tool configuration at the workspace root until a package needs an override.
- Start each README with the package's purpose, then use Installation, Quick start, Usage, Configuration and Reference where they apply.

## Publishing packages

Follow the organization-wide [package release guide](https://github.com/chalmers-choir/.github/blob/main/docs/releasing-packages.md). [GitHub Releases](https://github.com/chalmers-choir/csk-shared/releases) hold the release history.

`publish.yml` includes every workspace package that is not marked `private`. npm trusts that workflow filename, so renaming it requires updating the trusted publisher of every package.
