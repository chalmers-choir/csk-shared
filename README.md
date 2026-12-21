# CSK shared packages

[Maintenance](packages/maintenance) provides an interactive and scripted CLI for Bun.
Keep application logic and deployment configuration in their respective repositories.

Run `bun install --frozen-lockfile`, `bun run tsc` and `bun test` at the workspace root.
Each package owns its dependencies, public exports, changelog and SemVer version.

## Releasing maintenance

Open a release PR changing the version in packages/maintenance/package.json and
document changes and any breaking migration steps in its CHANGELOG.md.
Run `bun install` to refresh bun.lock. Review the npm pack listing in CI.
On merge to main, publish.yml publishes the tested archive with provenance,
then creates maintenance-vX.Y.Z and a GitHub Release. Prereleases use npm's next tag.
Never move a tag or reuse a published version. If publishing fails before upload,
rerun the failed job. If npm succeeded but GitHub failed, verify npm provenance
against the merged SHA and create the missing release at that SHA manually.

The initial 0.1.0 release uses an authenticated maintainer's npm CLI to bootstrap
the package. Configure npm trusted publishing for GitHub Actions, organization
chalmers-choir, repository csk-shared, workflow publish.yml, no environment.
No npm token belongs in repository secrets.

Applications pin exact npm versions. [Renovate support](https://github.com/chalmers-choir/csk-shared/issues/1) is planned.
Library releases never trigger application releases or deployments.
