import { randomUUID } from "node:crypto";
import { sql, type AnyRelations } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { PgAsyncDatabase } from "drizzle-orm/pg-core/async";
import { drizzle as nodeDrizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { fileStorage, storedFiles } from "../src/files";
import type { Storage } from "../src";

export async function exerciseFiles(objects: Storage) {
  const host = process.env.PGHOST;
  assert(
    host &&
      (host.startsWith("/") || host === "localhost" || host === "127.0.0.1"),
  );
  const client = postgres({ host, max: 1 });
  try {
    await exerciseDriver(drizzle({ client }), objects);
  } finally {
    await client.end();
  }
  const pool = new pg.Pool({ host, max: 1 });
  try {
    await exerciseDriver(nodeDrizzle({ client: pool }), objects);
  } finally {
    await pool.end();
  }
}

async function exerciseDriver<
  HKT extends PgQueryResultHKT,
  Relations extends AnyRelations,
>(db: PgAsyncDatabase<HKT, Relations>, objects: Storage) {
  await db.execute(sql`create temporary table storage_file (
 id uuid primary key, digest text not null, delete_after timestamptz,
 live_id uuid generated always as (case when delete_after is null then id end) stored unique,
 retry_after timestamptz)`);
  await db.execute(
    sql`create temporary table receipt (file_id uuid references storage_file(live_id))`,
  );
  const files = fileStorage(db, objects, { retentionDays: 90 });
  const bytes = new Uint8Array([1, 2, 3]);
  const id = await files.save(bytes, "image/png", async (tx, id) => {
    await tx.execute(sql`insert into receipt values (${id})`);
    return id;
  });
  assert.deepEqual(await files.read(id), bytes);
  await files.check();
  await assert.rejects(
    db.transaction((tx) => files.retire(tx, id)),
    /update/i,
  );
  assert.deepEqual(await files.read(id), bytes);
  await assert.rejects(
    files.save(bytes, "image/png", async () => {
      throw Error("purchase changed");
    }),
    /purchase changed/,
  );
  const damaged = fileStorage(
    db,
    { ...objects, read: async () => new Uint8Array([4, 5, 6]) },
    { retentionDays: 90 },
  );
  await assert.rejects(
    damaged.save(bytes, "image/png", async () => assert.fail()),
    { kind: "invalid" },
  );
  await assert.rejects(damaged.read(id), { kind: "invalid" });
  await db.transaction(async (tx) => {
    await tx.execute(sql`delete from receipt`);
    await files.retire(tx, id);
  });
  await assert.rejects(files.read(id), { kind: "missing" });
  assert.deepEqual(await files.cleanup(), { deleted: 0, failed: 0 });
  assert.equal(
    (
      await db
        .select({ id: storedFiles.id })
        .from(storedFiles)
        .where(sql`${storedFiles.deleteAfter} > now()+interval '89 days'`)
    ).length,
    1,
  );
  await db.execute(
    sql`update storage_file set delete_after=now()-interval '2 days'`,
  );
  await files.check();
  const flaky = fileStorage(
    db,
    {
      ...objects,
      delete: async (name) => {
        if (name === "files/" + id) throw Error("offline");
        await objects.delete(name);
      },
    },
    { retentionDays: 90 },
  );
  assert.deepEqual(await flaky.cleanup(), { deleted: 2, failed: 1 });
  assert.deepEqual(await files.cleanup(), { deleted: 0, failed: 0 });
  await db.execute(sql`update storage_file set retry_after=now()`);
  assert.deepEqual(await files.cleanup(), { deleted: 1, failed: 0 });
  assert.deepEqual((await objects.list("files/")).keys, []);
  // Drain beyond one batch. A failure whose retry time elapses during a run must not
  // be attempted again until a new invocation.
  const retryId = randomUUID();
  await db.execute(sql`insert into storage_file (id, digest, delete_after)
    select gen_random_uuid(), 'unused', now()-interval '2 days' from generate_series(1, 30)`);
  await db.execute(sql`insert into storage_file (id, digest, delete_after)
    values (${retryId}, 'unused', now()-interval '3 days')`);
  let attempts = 0;
  const delayedFailure = fileStorage(
    db,
    {
      ...objects,
      delete: async (name) => {
        if (name === "files/" + retryId) {
          attempts++;
          await db.execute(
            sql`update storage_file set retry_after=clock_timestamp() where id=${retryId}`,
          );
          throw Error("offline");
        }
        await objects.delete(name);
      },
    },
    { retentionDays: 90 },
  );
  assert.deepEqual(await delayedFailure.cleanup(), { deleted: 30, failed: 1 });
  assert.equal(attempts, 1);
  assert.deepEqual(await files.cleanup(), { deleted: 1, failed: 0 });

  // The limit applies to the entire invocation, not just each database claim.
  await db.execute(sql`insert into storage_file (id, digest, delete_after)
    select gen_random_uuid(), 'unused', now()-interval '2 days' from generate_series(1, 1001)`);
  const bulk = fileStorage(
    db,
    { ...objects, delete: async () => {} },
    { retentionDays: 90 },
  );
  assert.deepEqual(await bulk.cleanup(), { deleted: 1000, failed: 0 });
  assert.deepEqual(await bulk.cleanup(), { deleted: 1, failed: 0 });
  assert.deepEqual(await bulk.cleanup(), { deleted: 0, failed: 0 });
  await files.check();
}
