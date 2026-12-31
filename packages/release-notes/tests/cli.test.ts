import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

// These tests start Git and the CLI many times, which can take more than Bun's 5 seconds.
setDefaultTimeout(30_000);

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
    function run(from: string, skip = false, proposed?: string) {
      git("add", ".");
      const args = [
        process.execPath,
        import.meta.dir + "/../src/cli.ts",
        "validate",
        from,
        git("write-tree"),
        "--published-tags",
        JSON.stringify(["v0.1.0"]),
      ];
      if (skip) args.push("--skip");
      if (proposed !== undefined) args.push("--proposed-version", proposed);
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
    git(
      "rm",
      "-q",
      "-f",
      "releases/v0.2.0.json",
      "releases/v0.2.0-beta.1.json",
    );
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
    const noProposal = run(base, false, "");
    expect(noProposal.exitCode).not.toBe(0);
    expect(noProposal.stderr.toString()).toContain(
      "No published GitHub release for releases/v0.2.0.json",
    );
    const mismatch = run(base, false, "0.2.1");
    expect(mismatch.exitCode).not.toBe(0);
    expect(mismatch.stderr.toString()).toContain(
      "Configured version does not match",
    );
    expect(run(base, false, "0.2.0").exitCode).toBe(0);
    writeFileSync(cwd + "/VERSION", "0.2.1");
    expect(check()).not.toBe(0);
    writeFileSync(cwd + "/VERSION", "0.1.0");
    expect(check()).not.toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("published announcements can be added, corrected, moved or removed", () => {
  const cwd = mkdtempSync(tmpdir() + "/announcement-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const translation = {
    summary: "Updates",
    changes: [{ title: "New", description: "Example" }],
  };
  type Tree = {
    config?: object | string;
    versions: string[];
    summary?: string;
  };
  /** Writes a complete tree and returns its ID. */
  function tree({ config, versions, summary = "Updates" }: Tree) {
    git("rm", "-rqf", "--ignore-unmatch", ".");
    const settings = {
      directory: "releases",
      versionFile: "VERSION",
      locales: ["en"],
      defaultLocale: "en",
      ...(typeof config === "object" ? config : {}),
    };
    mkdirSync(cwd + "/" + settings.directory, { recursive: true });
    writeFileSync(cwd + "/" + settings.versionFile, "0.2.0");
    writeFileSync(
      cwd + "/release-notes.config.json",
      typeof config === "string" ? config : JSON.stringify(settings),
    );
    for (const version of versions)
      writeFileSync(
        cwd + "/" + settings.directory + "/v" + version + ".json",
        JSON.stringify({
          version,
          date: "2026-12-21",
          locales: { en: { ...translation, summary } },
        }),
      );
    git("add", ".");
    return git("write-tree");
  }
  function check(
    from: string,
    to: string,
    published = ["v0.1.0", "v0.2.0-rc.1", "v0.2.0", "v0.0.9"],
  ) {
    const args = [
      import.meta.dir + "/../src/cli.ts",
      "validate",
      from,
      to,
      "--published-tags",
      JSON.stringify(published),
    ];
    const result = Bun.spawnSync([process.execPath, ...args], { cwd });
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  }
  try {
    git("init", "-q");
    const versions = ["0.1.0", "0.2.0-rc.1", "0.2.0"];
    const base = tree({ versions });

    const edited = check(base, tree({ versions, summary: "Corrected" }));
    expect(edited.code).toBe(0);
    expect(edited.stdout).toBe("");
    expect(edited.stderr).toContain("edited: releases/v0.1.0.json");

    expect(check(base, tree({ versions: ["0.1.0", "0.2.0"] })).code).toBe(0);
    const removed = check(base, tree({ versions: ["0.2.0-rc.1", "0.2.0"] }));
    expect(removed.code).toBe(0);
    expect(removed.stdout).toBe("");
    const retro = check(base, tree({ versions: [...versions, "0.0.9"] }));
    expect(retro.code).toBe(0);
    expect(retro.stdout).toBe("");
    const missing = check(base, tree({ versions: [...versions, "0.0.8"] }));
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain(
      "No published GitHub release for releases/v0.0.8.json",
    );
    const existingMissing = check(base, base, ["v0.2.0-rc.1", "v0.2.0"]);
    expect(existingMissing.code).not.toBe(0);
    expect(existingMissing.stderr).toContain(
      "No published GitHub release for releases/v0.1.0.json",
    );
    expect(check(base, tree({ versions: [] })).code).toBe(0);

    const config = {
      directory: "news",
      versionFile: "RELEASE",
      locales: ["en", "sv"],
    };
    const moved = check(base, tree({ config, versions }));
    expect(moved.stderr).toBe("");
    expect(moved.code).toBe(0);
    expect(check(base, tree({ config, versions: ["0.2.0"] })).code).toBe(0);

    const invalid = tree({ config: "{", versions });
    expect(check(invalid, base).code).toBe(0);
    expect(check(base, invalid).code).not.toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
