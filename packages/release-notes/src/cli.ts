#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { z } from "zod";
import { validateRevisions } from "./validation";

const [, , command, base, head, ...flags] = process.argv;
if (command !== "validate" || !base || !head)
  throw Error(
    "validate BASE HEAD [--published-tags JSON] [--proposed-version VERSION] [--skip]",
  );

let skip = false;
let publishedTags: string[] | undefined;
let proposedVersion: string | undefined;
for (let i = 0; i < flags.length; i++) {
  if (flags[i] === "--skip") skip = true;
  else if (flags[i] === "--published-tags" && publishedTags === undefined)
    publishedTags = z.array(z.string()).parse(JSON.parse(flags[++i]!));
  else if (
    flags[i] === "--proposed-version" &&
    proposedVersion === undefined &&
    i + 1 < flags.length
  )
    proposedVersion = flags[++i];
  else throw Error("Unknown validation option: " + flags[i]);
}

// CI supplies the release history it fetched with its own token. A local
// invocation can read the same list using the authenticated GitHub CLI.
if (publishedTags === undefined) {
  const tags = new Set(
    execFileSync("git", ["tag", "--list"], { encoding: "utf8" })
      .trim()
      .split("\n"),
  );
  publishedTags = execFileSync(
    "gh",
    [
      "api",
      "repos/{owner}/{repo}/releases?per_page=100",
      "--paginate",
      "--jq",
      ".[] | select(.draft == false and .published_at != null) | .tag_name",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .filter((tag) => tag && tags.has(tag));
}

const release = validateRevisions(
  base,
  head,
  new Set(publishedTags),
  skip,
  proposedVersion,
);
// The release workflow parses stdout, so print nothing else there.
if (release) console.log(JSON.stringify(release, null, 2));
