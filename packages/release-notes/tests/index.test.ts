import { expect, test } from "bun:test";
import { z } from "zod";
import schema from "../schema.json";
import {
  announcement,
  getCurrentRelease,
  getReleaseHistory,
  validate,
} from "../src/index";
const options = {
  version: "0.2.0-rc.10",
  environment: "staging",
  locale: "sv",
  defaultLocale: "en",
} as const;
const releases = ["0.1.0", "0.2.0-rc.2", "0.2.0", "0.2.0-rc.10"].map(
  (version) =>
    validate(
      {
        version,
        date: "2026-12-20",
        locales: {
          en: { summary: "New", changes: [{ title: "A", description: "B" }] },
        },
      },
      ["en"],
    ),
);
test("exact match and fallback", () => {
  expect(getCurrentRelease(releases, options)?.locale).toBe("en");
  expect(
    getCurrentRelease(releases, { ...options, version: "0.3.0" }),
  ).toBeUndefined();
  expect(
    getCurrentRelease(releases, { ...options, environment: "production" }),
  ).toBeUndefined();
});
test("future and superseded changes", () => {
  expect(getReleaseHistory(releases, options).map((r) => r.version)).toEqual([
    options.version,
    "0.1.0",
  ]);
  expect(
    getReleaseHistory(releases, { ...options, version: "0.2.0" }).map(
      (r) => r.version,
    ),
  ).toEqual(["0.2.0", "0.1.0"]);
});
test("validation", () => {
  expect(() => validate(releases[0], ["sv"])).toThrow();
  expect(() => validate({ ...releases[0], version: "v1.0.0" }, [])).toThrow();
});
test("schema.json matches the runtime schema, else run bun run generate", () => {
  expect<unknown>(schema).toEqual(z.toJSONSchema(announcement));
});
