# @chalmers-choir/release-notes

Lets an application tell its users what changed in each version, in their own language. The package validates announcement files and selects the ones to show. Your application loads the files, renders them and remembers what a user has dismissed.

## Installation

```bash
bun add --exact @chalmers-choir/release-notes
```

The package ships TypeScript source for Bun and bundlers. Next.js applications must add it to `transpilePackages`.

## Quick start

**1. Configure the repository.** Create `release-notes.config.json` in its root:

```json
{
  "directory": "releases",
  "versionFile": "VERSION",
  "locales": ["sv", "en"],
  "defaultLocale": "sv"
}
```

**2. Write an announcement.** Set `VERSION` to `1.0.0` and create `releases/v1.0.0.json`:

```json
{
  "version": "1.0.0",
  "date": "2026-12-20",
  "locales": {
    "sv": {
      "summary": "Nu kan du välja mörkt läge.",
      "changes": [
        {
          "title": "Mörkt läge",
          "description": "Välj utseende under Inställningar."
        }
      ]
    },
    "en": {
      "summary": "You can now choose dark mode.",
      "changes": [
        {
          "title": "Dark mode",
          "description": "Choose the appearance in Settings."
        }
      ]
    }
  }
}
```

Announcements are public. Never include private data.

**3. Load the announcements.** Create `releases.ts`:

```typescript
import { readdirSync, readFileSync } from "node:fs";
import {
  getCurrentRelease,
  getReleaseHistory,
  validate,
  type Options,
} from "@chalmers-choir/release-notes";

const releases = readdirSync("releases")
  .filter((file) => file.endsWith(".json"))
  .map((file) =>
    validate(JSON.parse(readFileSync(`releases/${file}`, "utf8")), ["sv"]),
  );

const options: Options = {
  version: readFileSync("VERSION", "utf8").trim(),
  environment: "production",
  locale: "en",
  defaultLocale: "sv",
};

console.log(getCurrentRelease(releases, options)?.summary);
console.log(getReleaseHistory(releases, options).length);
```

**4. Check the result.**

```bash
bun releases.ts
```

This prints `You can now choose dark mode.` and `1`. Commit the files on a branch and [validate them](#validation) before opening a pull request.

## Usage

### Showing the current release

`getCurrentRelease` returns the announcement for exactly the running version, or `undefined` if there is none. Store the dismissed `version` to avoid showing it again.

### Showing the history

`getReleaseHistory` returns stable releases up to the running version, newest first. A running prerelease is included outside production. Other prereleases are left out, so repeat their changes in the stable announcement.

### Browser applications

Browsers cannot read the files, so let the build embed the parsed JSON and the version. Pass each file through `validate` as in the quick start.

### Localization

Results use `locale` when the announcement has it, and otherwise `defaultLocale`. They throw if both are missing, so pass the default language to `validate` when loading files.

### Environment visibility

| Environment                                 | Stable | Running prerelease |
| ------------------------------------------- | ------ | ------------------ |
| `production`                                | Shown  | Hidden             |
| `staging`, `preview`, `development`, `test` | Shown  | Shown              |

In `test`, set `testVisibility: { stable, prerelease }` to control each kind. Versions later than the running one are always hidden.

### Editor completion

For VS Code, add this to `.vscode/settings.json`:

```json
{
  "json.schemas": [
    {
      "fileMatch": ["/releases/v*.json"],
      "url": "./node_modules/@chalmers-choir/release-notes/schema.json"
    }
  ]
}
```

## Configuration

`release-notes.config.json` configures validation:

| Setting               | Required | Purpose                                                         |
| --------------------- | -------- | --------------------------------------------------------------- |
| `directory`           | Yes      | Directory holding `vX.Y.Z.json` files                           |
| `versionFile`         | Yes      | File holding only the application version                       |
| `locales`             | Yes      | Languages every new announcement must include                   |
| `defaultLocale`       | Yes      | Language every announcement must include, one of `locales`      |
| `requireExplicitSkip` | No       | Require an announcement for every version bump, or an exemption |

## Validation

Compare committed changes with the main branch:

```bash
git fetch origin main --tags
bunx release-notes validate origin/main HEAD
```

The command uses the authenticated GitHub CLI to find published releases in this repository. It prints
the proposed version's announcement, if any, and exits with 0 when everything is valid.

### CI integration

Applications using the organization's [release workflow](https://github.com/chalmers-choir/.github/blob/main/docs/releasing-applications.md) need no extra step. It validates announcements once `release-notes.config.json` exists, and the `skip-whats-new` label grants an exemption.

In other workflows, check out the full history and run the command with the pull request's base and head commits.
Pass `--published-tags` with a JSON array of verified published release tags if the workflow has already fetched
them (so the package itself needs no GitHub token). Only include tags that exist.
The release workflow also passes the exact version it intends to publish (or an empty string for an ordinary PR)
with `--proposed-version`. Pass `--skip` only for an approved exemption from `requireExplicitSkip`.

### Validation rules

- Filenames match the version, such as `v1.2.0.json` or `v1.2.0-rc.1.json`.
- Every announcement must match a published GitHub Release. A tag alone or a draft release is not enough.
- The proposed new version is the only exception. Its announcement must include every configured language.
- Historical announcements need only the default language. Add, correct or remove them without a version bump,
  whether stable or prerelease. A published release does not need an announcement.

### Changing the configuration

The new configuration applies to every announcement, including old ones. Before changing `defaultLocale`, translate the existing announcements to the new language. Files can move to another `directory` in the same change without counting as new.

## Reference

| Export                                 | Purpose                                                        |
| -------------------------------------- | -------------------------------------------------------------- |
| `validate(value, requiredLocales)`     | Returns a typed announcement, or throws                        |
| `getCurrentRelease(releases, options)` | Returns the running version's localized release or `undefined` |
| `getReleaseHistory(releases, options)` | Returns localized releases, newest first                       |
| `compareVersions(a, b)`                | Compares two versions for sorting, oldest first                |
| `isPrerelease(version)`                | Tells whether a version has a prerelease suffix                |
| `announcement`                         | Zod schema for an announcement file                            |
| `Announcement`, `Options`              | Types for an announcement and the selection options            |

A localized release has `version`, `date`, `prerelease`, `locale`, `summary` and `changes`.

An announcement file has a `version`, an ISO `date` and at least one entry in `locales`. Each language has a `summary` and at least one change with a `title` and `description`. Unknown properties are rejected. [`schema.json`](schema.json) describes the same format.
