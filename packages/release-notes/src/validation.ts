import { execFileSync } from "node:child_process";
import semver from "semver";
import { z } from "zod";
import { isPrerelease } from "./releases";
import { type Announcement, validate } from "./schema";

const configFile = "release-notes.config.json";
const path = z
  .string()
  .regex(/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/)
  .transform((p) => p.replace(/^\.\//, ""));
const configSchema = z
  .strictObject({
    directory: path,
    versionFile: path,
    locales: z.array(z.string().min(1)).min(1),
    defaultLocale: z.string().min(1),
    requireExplicitSkip: z.boolean().default(false),
  })
  .refine((c) => c.locales.includes(c.defaultLocale), "Invalid default locale");

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();
const read = (ref: string, file: string) => git("show", ref + ":" + file);
const exists = (ref: string, file: string) =>
  git("ls-tree", ref, "--", file) !== "";
const readConfig = (ref: string) =>
  configSchema.parse(JSON.parse(read(ref, configFile)));

/** Maps announcement paths, relative to their directory, to Git blob IDs. */
function announcements(ref: string, directory: string) {
  const files = new Map<string, string>();
  for (const line of git("ls-tree", "-r", ref, "--", directory).split("\n")) {
    const [meta, file] = line.split("\t");
    if (file?.endsWith(".json"))
      files.set(file.slice(directory.length + 1), meta!.split(" ")[2]!);
  }
  return files;
}

/** Validates the announcements at head and returns the one added since base. */
export function validateRevisions(
  base: string,
  head: string,
  skip = false,
): Announcement | undefined {
  const config = readConfig(head);
  const adopting = !exists(base, configFile);
  let previous = config;
  if (!adopting) {
    // The base configuration only locates existing files. The head
    // configuration decides how every announcement is validated.
    try {
      previous = readConfig(base);
    } catch {
      console.error("Ignoring the invalid configuration in " + base);
    }
  }

  const version = read(head, config.versionFile);
  const changed =
    !exists(base, previous.versionFile) ||
    read(base, previous.versionFile) !== version;
  const old = announcements(base, previous.directory);
  const current = announcements(head, config.directory);

  if (!adopting) {
    for (const file of old.keys()) {
      const removed = /^v(.+)\.json$/.exec(file)?.[1];
      if (
        removed &&
        semver.valid(removed) &&
        !isPrerelease(removed) &&
        !current.has(file)
      )
        throw Error("Stable announcements cannot be removed: " + file);
    }
  }

  let added: Announcement | undefined;
  for (const [file, blob] of current) {
    const location = config.directory + "/" + file;
    const release = validate(JSON.parse(read(head, location)), [
      config.defaultLocale,
    ]);
    if (file !== "v" + release.version + ".json")
      throw Error("Wrong filename: " + location);
    if (old.has(file)) {
      if (old.get(file) !== blob)
        console.error("Existing announcement edited: " + location);
      continue;
    }
    if (adopting && semver.lt(release.version, version)) continue;
    if (!changed || release.version !== version)
      throw Error("Announcement needs a matching VERSION bump");
    added = validate(release, config.locales);
  }
  if (changed && !added && config.requireExplicitSkip && !skip)
    throw Error("Add an announcement or the skip-whats-new label");
  return added;
}
