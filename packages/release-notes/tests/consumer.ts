import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  getCurrentRelease,
  getReleaseHistory,
  validate,
  type Options,
} from "@chalmers-choir/release-notes";

const file = {
  version: "1.0.0",
  date: "2026-12-20",
  locales: {
    sv: { summary: "Nytt", changes: [{ title: "A", description: "B" }] },
  },
};
const releases = [validate(file, ["sv"])];
const options: Options = {
  version: "1.0.0",
  environment: "production",
  locale: "en",
  defaultLocale: "sv",
};
assert.equal(getCurrentRelease(releases, options)?.summary, "Nytt");
assert.equal(getReleaseHistory(releases, options).length, 1);

const schema = "node_modules/@chalmers-choir/release-notes/schema.json";
assert.equal((await Bun.file(schema).json()).type, "object");

// Run the installed command against Git trees, as the release workflow does.
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();
git("init", "-q");
const base = git("write-tree");
mkdirSync("releases");
writeFileSync("VERSION", "1.0.0");
writeFileSync("releases/v1.0.0.json", JSON.stringify(file));
writeFileSync(
  "release-notes.config.json",
  JSON.stringify({
    directory: "releases",
    versionFile: "VERSION",
    locales: ["sv"],
    defaultLocale: "sv",
  }),
);
git("add", "VERSION", "releases", "release-notes.config.json");
const output = execFileSync(
  "node_modules/.bin/release-notes",
  ["validate", base, git("write-tree"), "--published-tags", "[]"],
  { encoding: "utf8" },
);
assert.deepEqual(JSON.parse(output), file);
