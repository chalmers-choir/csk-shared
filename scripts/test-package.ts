// Packs every package, installs the archives in an empty project outside the
// workspace, then typechecks and runs each package's tests/consumer.ts there.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import root from "../package.json";
import auth from "../packages/auth/package.json";

const workspace = join(import.meta.dir, "..");
const project = mkdtempSync(join(tmpdir(), "csk-shared-consumer-"));
const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { cwd: project, stdio: "inherit" });

try {
  const dependencies: Record<string, string> = {};
  const overrides: Record<string, string> = {};
  const consumers: string[] = [];
  const manifests = new Bun.Glob("packages/*/package.json");
  for (const file of [...manifests.scanSync(workspace)].sort()) {
    const directory = join(workspace, file, "..");
    const manifest = await Bun.file(join(workspace, file)).json();
    if (manifest.private) continue;
    const consumer = join(directory, "tests/consumer.ts");
    if (!existsSync(consumer))
      throw Error("Add tests/consumer.ts to " + manifest.name);
    // Pack like the release workflow, which publishes this archive.
    const [archive] = JSON.parse(
      execFileSync(
        "npm",
        ["pack", "--json", "--ignore-scripts", "--pack-destination", project],
        { cwd: directory, encoding: "utf8" },
      ),
    );
    console.log(archive.id);
    for (const { path } of archive.files) console.log("  " + path);
    dependencies[manifest.name] = "file:./" + archive.filename;
    // Resolve exact dependencies on another candidate archive before its release.
    // Leave other versions (such as an older pinned runtime) on the registry.
    overrides[manifest.name + "@" + manifest.version] =
      dependencies[manifest.name]!;
    const name = manifest.name.split("/").at(-1) + ".ts";
    cpSync(consumer, join(project, name));
    consumers.push(name);
  }

  if (process.argv.includes("--auth-db")) {
    cpSync(
      join(workspace, "packages/auth/tests/database.ts"),
      join(project, "auth-db.ts"),
    );
    consumers.push("auth-db.ts");
  }

  const { "@types/bun": types, typescript } = root.devDependencies;
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies,
      overrides,
      devDependencies: {
        "@types/bun": types,
        typescript,
        ...auth.devDependencies,
      },
    }),
  );
  cpSync(join(workspace, "tsconfig.json"), join(project, "tsconfig.json"));
  run("bun", "install");
  run("bun", "run", "tsc");

  // Ops compiles the server package without DOM ambient declarations.
  // Verify the packed public API under those stricter Bun fetch types too.
  writeFileSync(
    join(project, "tsconfig.api.json"),
    JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: {
        target: "ES2022",
        lib: ["ES2023"],
        module: "ESNext",
        moduleResolution: "Bundler",
        verbatimModuleSyntax: true,
        isolatedModules: true,
      },
      include: ["api.ts"],
    }),
  );
  run("bun", "run", "tsc", "-p", "tsconfig.api.json");
  for (const consumer of consumers) run("bun", consumer);
  console.log(
    "Installed the archives and ran " + consumers.length + " consumer checks",
  );
} finally {
  rmSync(project, { recursive: true, force: true });
}
