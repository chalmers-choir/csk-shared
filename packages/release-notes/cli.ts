#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import semver from "semver";
import { z } from "zod";
import { validate } from "./index";

const [, , command, base, head, exemption] = process.argv;
if (command !== "validate" || !base || !head)
	throw Error("validate BASE HEAD [--skip]");
const git = (...args: string[]) =>
	execFileSync("git", args, { encoding: "utf8" }).trim();
const read = (ref: string, path: string) => git("show", ref + ":" + path);
const path = z
	.string()
	.regex(/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/)
	.transform((p) => p.replace(/^\.\//, ""));
const config = z
	.strictObject({
		directory: path,
		versionFile: path,
		locales: z.array(z.string().min(1)).min(1),
		defaultLocale: z.string().min(1),
		requireExplicitSkip: z.boolean().default(false),
	})
	.parse(JSON.parse(read(head, "release-notes.config.json")));
if (!config.locales.includes(config.defaultLocale))
	throw Error("Invalid default locale");
const files = (ref: string) =>
	git("ls-tree", "-r", "--name-only", ref, "--", config.directory)
		.split("\n")
		.filter((p) => p.endsWith(".json"));
const old = files(base);
const adopting = !git("ls-tree", base, "--", "release-notes.config.json");
const version = read(head, config.versionFile);
const changed =
	!git("ls-tree", base, "--", config.versionFile) ||
	read(base, config.versionFile) !== version;
let added = false;
for (const file of files(head)) {
	const fresh = !old.includes(file);
	const release = validate(
		JSON.parse(read(head, file)),
		[config.defaultLocale],
	);
	if (file !== config.directory + "/v" + release.version + ".json")
		throw Error("Wrong filename: " + file);
	if (fresh) {
		if (adopting && semver.lt(release.version, version)) continue;
		if (!changed || release.version !== version)
			throw Error("Announcement needs a matching VERSION bump");
		validate(release, config.locales);
		added = true;
		console.log(JSON.stringify(release, null, 2));
	}
}
if (changed && !added && config.requireExplicitSkip && exemption !== "--skip")
	throw Error("Add an announcement or the skip-whats-new label");
