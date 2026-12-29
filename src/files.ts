import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, sql, type AnyRelations } from "drizzle-orm";
import {
  index,
  pgTable,
  text,
  timestamp,
  uuid,
  type PgQueryResultHKT,
} from "drizzle-orm/pg-core";
import type {
  PgAsyncDatabase,
  PgAsyncTransaction,
} from "drizzle-orm/pg-core/async";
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

// Small claims let concurrent callers share work; the cap bounds startup work.
const CLEANUP_BATCH_SIZE = 25;
const MAX_FILES_PER_CLEANUP = 1000;
const HEALTH_SAMPLE_SIZE = 5;

const key = (id: string) => "files/" + id;
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export function fileStorage<
  HKT extends PgQueryResultHKT,
  Relations extends AnyRelations,
>(
  db: PgAsyncDatabase<HKT, Relations>,
  objects: Storage,
  options: { retentionDays: number },
) {
  const { retentionDays } = options;
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1)
    throw Error("Invalid file retention");

  async function retire(tx: PgAsyncTransaction<HKT, Relations>, id: string) {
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
    attach: (tx: PgAsyncTransaction<HKT, Relations>, id: string) => Promise<T>,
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

  /** Drain up to 1,000 due files in bounded claims. Failed deletes may retry on a later invocation. */
  async function cleanup() {
    // A fixed cutoff excludes files that become due (or eligible for retry) during this run.
    const [run] = await db
      .select({ cutoff: sql<string>`now()::text` })
      .from(sql`(values (1)) as cleanup_run`);
    if (!run) throw Error("Missing database cleanup cutoff");
    const { cutoff } = run;
    let deleted = 0;
    let failed = 0;
    while (deleted + failed < MAX_FILES_PER_CLEANUP) {
      const batchSize = Math.min(
        CLEANUP_BATCH_SIZE,
        MAX_FILES_PER_CLEANUP - deleted - failed,
      );
      const due = await db
        .update(storedFiles)
        .set({ retryAfter: sql`now()+interval '1 hour'` })
        .where(
          inArray(
            storedFiles.id,
            db
              .select({ id: storedFiles.id })
              .from(storedFiles)
              .where(
                sql`${storedFiles.deleteAfter} <= ${cutoff}::timestamptz and (${storedFiles.retryAfter} is null or ${storedFiles.retryAfter} <= ${cutoff}::timestamptz)`,
              )
              .orderBy(storedFiles.deleteAfter, storedFiles.id)
              .limit(batchSize)
              .for("update", { skipLocked: true }),
          ),
        )
        .returning({ id: storedFiles.id });
      for (const { id } of due) {
        try {
          await objects.delete(key(id));
          await db.delete(storedFiles).where(eq(storedFiles.id, id));
          deleted++;
        } catch {
          failed++;
        }
      }
      if (due.length < batchSize) break;
    }
    return { deleted, failed };
  }

  let cursor: string | undefined;
  async function check() {
    await objects.ready();
    const files = await db
      .select({ id: storedFiles.liveId })
      .from(storedFiles)
      .where(
        cursor
          ? sql`${storedFiles.liveId} > ${cursor}`
          : sql`${storedFiles.liveId} is not null`,
      )
      .orderBy(storedFiles.liveId)
      .limit(HEALTH_SAMPLE_SIZE);
    cursor =
      files.length === HEALTH_SAMPLE_SIZE
        ? (files.at(-1)?.id ?? undefined)
        : undefined;
    for (const { id } of files) if (id) await objects.stat(key(id));
  }
  return { save, read, retire, cleanup, check };
}
