# CSK shared packages

* [Maintenance](packages/maintenance) provides interactive and scripted CLI tools for Bun.
* [Release notes](packages/release-notes) validates and filters localized announcements.

Run `bun install --frozen-lockfile`, `bun run tsc` and `bun test` at the workspace root.
Register new packages in the publish.yml matrix. Bump only the intended package versions,
refresh bun.lock and review the release preview. Follow the
[package release guide](https://github.com/chalmers-choir/.github/blob/main/docs/releasing-packages.md)
for trusted publishing, initial setup and recovery. Consumers pin explicit npm versions.

## npm publisher identity

Both packages authorize GitHub Actions from `chalmers-choir/csk-shared`,
workflow `publish.yml`, without an environment. Keep this filename stable.
Changing it requires updating each npm trusted publisher. The job uses GitHub
OIDC on a hosted runner after merge. Keep `id-token: write` on the reusable
workflow call and its publication job. No npm credentials belong in this repository.

Verify a release by comparing `npm view @chalmers-choir/release-notes@VERSION dist.integrity`
with the npm pack output for the tag. Rerun the failed job to finish a missing
GitHub Release. See the package release guide above for setup and recovery.
