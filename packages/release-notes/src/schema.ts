import semver from "semver";
import { z } from "zod";

const text = z.string().regex(/\S/);
const translation = z.strictObject({
  summary: text,
  changes: z.array(z.strictObject({ title: text, description: text })).min(1),
});

/** The source of schema.json. Run `bun run generate` after changing it. */
export const announcement = z.strictObject({
  version: z
    .string()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-zA-Z.-]+)?$/)
    .refine((v) => semver.valid(v) === v),
  date: z.iso.date(),
  locales: z
    .record(z.string().min(1), translation)
    .refine((l) => Object.keys(l).length > 0)
    // Refinements are not exported, so state this one for JSON Schema too.
    .meta({ minProperties: 1 }),
});
export type Announcement = z.infer<typeof announcement>;

export function validate(value: unknown, required: readonly string[]) {
  const release = announcement.parse(value);
  for (const locale of required) {
    if (!Object.hasOwn(release.locales, locale))
      throw Error("Missing translation: " + locale);
  }
  return release;
}
