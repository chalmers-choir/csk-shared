import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

test("release PR policy uses Git trees and only requires new translations on new announcements", () => {
	const cwd = mkdtempSync(tmpdir() + "/announcement-");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	const write = (file: string, value: unknown) =>
		writeFileSync(cwd + "/" + file, JSON.stringify(value));
	const translation = {
		summary: "Updates",
		changes: [{ title: "New", description: "Example" }],
	};
	function note(version: string, translated: boolean) {
		write("releases/v" + version + ".json", {
			version,
			date: "2026-12-21",
			locales: translated
				? { en: translation, sv: translation }
				: { en: translation },
		});
	}
	try {
		git("init", "-q");
		const empty = git("write-tree");
		mkdirSync(cwd + "/releases");
		write("release-notes.config.json", {
			directory: "./releases",
			versionFile: "./VERSION",
			locales: ["en", "sv"],
			defaultLocale: "en",
			requireExplicitSkip: true,
		});
		note("0.1.0", false);
		writeFileSync(cwd + "/VERSION", "0.1.0");
		git("add", ".");
		const base = git("write-tree");
		function run(from: string, skip = false) {
			git("add", ".");
			const args = [
				process.execPath,
				import.meta.dir + "/cli.ts",
				"validate",
				from,
				git("write-tree"),
			];
			if (skip) args.push("--skip");
			return Bun.spawnSync(args, { cwd });
		}
		function check(skip = false) {
			return run(base, skip).exitCode;
		}
		expect(check()).toBe(0);
		writeFileSync(cwd + "/VERSION", "0.2.0-beta.1");
		expect(run(empty).exitCode).not.toBe(0);
		expect(run(empty, true).stdout.toString()).toBe("");
		note("0.2.0-beta.1", true);
		const adoption = run(empty);
		expect(adoption.exitCode).toBe(0);
		expect(JSON.parse(adoption.stdout.toString()).version).toBe("0.2.0-beta.1");
		note("0.2.0", true);
		expect(run(empty, true).exitCode).not.toBe(0);
		git("rm", "-q", "-f", "releases/v0.2.0.json", "releases/v0.2.0-beta.1.json");
		writeFileSync(cwd + "/VERSION", "0.1.0");
		note("0.1.0", true);
		expect(check()).toBe(0);
		writeFileSync(cwd + "/VERSION", "0.2.0");
		expect(check()).not.toBe(0);
		expect(check(true)).toBe(0);
		note("0.2.0", false);
		expect(check(true)).not.toBe(0);
		note("0.2.0", true);
		expect(check()).toBe(0);
		writeFileSync(cwd + "/VERSION", "0.2.1");
		expect(check()).not.toBe(0);
		writeFileSync(cwd + "/VERSION", "0.1.0");
		expect(check()).not.toBe(0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
