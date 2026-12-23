# CSK Shared

Reusable TypeScript packages for Chalmers Sångkör applications.

## Available packages

### [Logging](packages/logging)

Structured JSON logs in the format shared by every server application.

### [Maintenance](packages/maintenance)

Interactive and scripted maintenance commands for Bun applications.

### [Release notes](packages/release-notes)

Localized, version-aware application announcements.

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

`test:package` installs the packed archives in an empty project and runs each package's `tests/consumer.ts` against them. It needs network access. CI runs all of these checks, with `format:check` in place of `format`.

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
