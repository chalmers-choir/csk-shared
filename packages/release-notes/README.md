# @chalmers-choir/release-notes

Install an exact published version with Bun. The package exports TypeScript source for Bun and bundlers.
Use schema.json for editor completion. Keep public files at releases/vX.Y.Z.json with version,
ISO date and locales. Each locale has a summary and a nonempty changes array of title and description.
Never include private data. Consolidate candidate changes in the stable announcement.

    import { validate, getCurrentRelease, getReleaseHistory } from "@chalmers-choir/release-notes"
    const releases = files.map(file => validate(file, ["sv"]))
    const options = { version, environment, locale, defaultLocale: "sv" } as const
    const current = getCurrentRelease(releases, options)
    const history = getReleaseHistory(releases, options)

A missing exact match returns undefined. History includes stable releases through the running
version and only the running candidate outside production. Test visibility can override stable
and prerelease separately via testVisibility. Each result includes the selected locale, summary,
changes, date, version and prerelease flag. Apps load files, render and persist dismissal by version.

Configure release-notes.config.json with directory, versionFile, locales, defaultLocale and optional
requireExplicitSkip. Run `bunx @chalmers-choir/release-notes@0.1.2 validate BASE HEAD` with Git
revisions. Pass --skip only for an approved exemption. Historical files need the default language,
new files require all configured languages and a matching version bump.
When the base has no release-notes.config.json, new files older than VERSION count as history. Only the current announcement is printed and satisfies the bump requirement.
