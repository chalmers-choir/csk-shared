import semver from "semver";
import type { Announcement } from "./schema";

export type Options = {
  version: string;
  environment: "production" | "staging" | "preview" | "development" | "test";
  locale: string;
  defaultLocale: string;
  testVisibility?: { stable: boolean; prerelease: boolean };
};
export const compareVersions = (a: string, b: string) => semver.compare(a, b);
export const isPrerelease = (v: string) => !!semver.prerelease(v);

function localize({ version, date, locales }: Announcement, options: Options) {
  const locale = Object.hasOwn(locales, options.locale)
    ? options.locale
    : options.defaultLocale;
  if (!Object.hasOwn(locales, locale))
    throw Error("Missing fallback: " + locale);
  return {
    version,
    date,
    prerelease: isPrerelease(version),
    locale,
    ...locales[locale]!,
  };
}

function visible(version: string, o: Options) {
  if (!semver.valid(o.version) || semver.gt(version, o.version)) return false;
  if (o.environment === "test" && o.testVisibility)
    return isPrerelease(version)
      ? o.testVisibility.prerelease
      : o.testVisibility.stable;
  return (
    !isPrerelease(version) ||
    ["development", "staging", "preview", "test"].includes(o.environment)
  );
}

export function getCurrentRelease(
  releases: readonly Announcement[],
  options: Options,
) {
  const exact = releases.find((r) => r.version === options.version);
  return exact && visible(exact.version, options)
    ? localize(exact, options)
    : undefined;
}

export function getReleaseHistory(
  releases: readonly Announcement[],
  options: Options,
) {
  return releases
    .filter(
      (r) =>
        visible(r.version, options) &&
        (!isPrerelease(r.version) || r.version === options.version),
    )
    .sort((a, b) => semver.rcompare(a.version, b.version))
    .map((r) => localize(r, options));
}
