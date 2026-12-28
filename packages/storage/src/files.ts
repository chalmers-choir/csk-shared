import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { StorageError, type Storage } from "./index";

/** Reference liveId with an immediate foreign key. Retiring a referenced file then fails in PostgreSQL. */
export const storedFiles = pgTable(
  "storage_file",
  {
    id: uuid("id").primaryKey(),
    digest: text("digest").notNull(),
    deleteAfter: timestamp("delete_after", { withTimezone: true }),
    liveId: uuid("live_id")
      .generatedAlwaysAs(sql`case when delete_after is null then id end`)
      .unique(),
    retryAfter: timestamp("retry_after", { withTimezone: true }),
  },
  (t) => [
    index("storage_file_due")
      .on(t.deleteAfter)
      .where(sql`${t.deleteAfter} is not null`),
  ],
);

const key = (id: string) => "files/" + id;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
type Transaction = Parameters<
  Parameters<PostgresJsDatabase["transaction"]>[0]
>[0];

export function fileStorage(
  db: PostgresJsDatabase,
  objects: Storage,
  options: { retentionDays: number },
) {
  const { retentionDays } = options;
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1)
    throw Error("Invalid file retention");

  async function retire(tx: Transaction, id: string) {
    const [retired] = await tx
      .update(storedFiles)
      .set({
        deleteAfter: sql`now() + ${retentionDays}::int * interval '1 day'`,
      })
      .where(eq(storedFiles.liveId, id))
      .returning({ id: storedFiles.id });
    if (!retired) throw Error("File is not live");
  }

  /** Validate the request before calling. Attach runs only after the private copy is verified. */
  async function save<T>(
    input: Uint8Array,
    type: string,
    attach: (tx: Transaction, id: string) => Promise<T>,
  ) {
    const bytes = Uint8Array.from(input);
    const id = randomUUID();
    const hash = digest(bytes);
    await db
      .insert(storedFiles)
      .values({ id, digest: hash, deleteAfter: sql`now()+interval '1 day'` });
    await objects.write(key(id), bytes, type);
    const info = await objects.stat(key(id));
    if (
      info.type !== type ||
      info.size !== bytes.length ||
      digest(await objects.read(key(id))) !== hash
    )
      throw new StorageError("invalid");
    return db.transaction(async (tx) => {
      const [published] = await tx
        .update(storedFiles)
        .set({ deleteAfter: null })
        .where(
          and(
            eq(storedFiles.id, id),
            sql`${storedFiles.deleteAfter}>clock_timestamp()`,
            isNull(storedFiles.retryAfter),
          ),
        )
        .returning({ id: storedFiles.id });
      if (!published) throw Error("File upload expired");
      return attach(tx, id);
    });
  }

  async function read(id: string) {
    const [file] = await db
      .select({ id: storedFiles.id, digest: storedFiles.digest })
      .from(storedFiles)
      .where(eq(storedFiles.liveId, id));
    if (!file) throw new StorageError("missing");
    const bytes = await objects.read(key(file.id));
    if (digest(bytes) !== file.digest) throw new StorageError("invalid");
    return bytes;
  }

  /** Claim one bounded batch. A crash or failed delete leaves the row eligible for retry. */
  async function cleanup() {
    const due = await db.execute<{ id: string }>(sql`
     update storage_file set retry_after=now()+interval '1 hour'
     where id in (
       select id from storage_file
       where delete_after <= now() and (retry_after is null or retry_after <= now())
       order by delete_after, id limit 25 for update skip locked
     ) returning id`);
    let failed = 0;
    for (const { id } of due) {
      try {
        await objects.delete(key(id));
        await db.delete(storedFiles).where(eq(storedFiles.id, id));
      } catch {
        failed++;
      }
    }
    return { deleted: due.length - failed, failed };
  }

  let cursor: string | undefined;
  async function check() {
    await objects.ready();
    const overdue = await db
      .select({ id: storedFiles.id })
      .from(storedFiles)
      .where(sql`${storedFiles.deleteAfter}<now()-interval '1 day'`)
      .limit(1);
    if (overdue.length) throw Error("File cleanup overdue");
    const files = await db
      .select({ id: storedFiles.liveId })
      .from(storedFiles)
      .where(
        cursor
          ? sql`${storedFiles.liveId} > ${cursor}`
          : sql`${storedFiles.liveId} is not null`,
      )
      .orderBy(storedFiles.liveId)
      .limit(5);
    cursor = files.length === 5 ? (files.at(-1)?.id ?? undefined) : undefined;
    for (const { id } of files) if (id) await objects.stat(key(id));
  }
  return { save, read, retire, cleanup, check };
}
