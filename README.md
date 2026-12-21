# CSK shared packages

* [Maintenance](packages/maintenance) provides interactive and scripted CLI tools for Bun.
* [Release notes](packages/release-notes) validates and filters localized announcements.

Run `bun install --frozen-lockfile`, `bun run tsc` and `bun test` at the workspace root.
Register new packages in the publish.yml matrix. Bump only the intended package versions,
refresh bun.lock and review the release preview. Follow the
[package release guide](https://github.com/chalmers-choir/.github/blob/main/docs/releasing-packages.md)
for trusted publishing, initial setup and recovery. Consumers pin explicit npm versions.
