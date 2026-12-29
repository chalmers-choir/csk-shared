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
import { memoryStorage, type Inventory, type Storage } from "../src";

export async function exerciseFiles(objects: Storage & Inventory) {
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
>(db: PgAsyncDatabase<HKT, Relations>, objects: Storage & Inventory) {
  await db.execute(sql`create temporary table storage_file (
 id uuid primary key, digest text not null, delete_after timestamptz,
 live_id uuid generated always as (case when delete_after is null then id end) stored unique,
 retry_after timestamptz)`);
  await db.execute(
    sql`create temporary table receipt (file_id uuid references storage_file(live_id))`,
  );
  await exerciseDiagnostics(db);
  const files = fileStorage(db, objects, { retentionDays: 90 });
  const bytes = new Uint8Array([1, 2, 3]);
  const id = await files.save(bytes, "image/png", async (tx, id) => {
    await tx.execute(sql`insert into receipt values (${id})`);
    return id;
  });
  assert.deepEqual(await files.read(id), bytes);
  const diagnostics = await files.diagnostics({ scanInventory: true });
  assert.equal(diagnostics.database.live, 1);
  assert.equal(diagnostics.inventory.status, "complete");
  if (diagnostics.inventory.status !== "complete")
    assert.fail("Incomplete fixture inventory");
  assert.deepEqual(diagnostics.inventory.live, { count: 1, bytes: 3 });
  assert.ok(!JSON.stringify(diagnostics).includes(id));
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

/** Real PostgreSQL rows; inventory metadata fixtures cannot read/write/delete objects. */
async function exerciseDiagnostics<
  HKT extends PgQueryResultHKT,
  Relations extends AnyRelations,
>(db: PgAsyncDatabase<HKT, Relations>) {
  const live = randomUUID();
  const future = randomUUID();
  const due = randomUUID();
  const previousRetry = randomUUID();
  const deferred = randomUUID();
  const absent = randomUUID();
  await db.execute(sql`insert into storage_file (id, digest, delete_after, retry_after) values
    (${live}, 'unused', null, null),
    (${future}, 'unused', now()+interval '1 day', null),
    (${due}, 'unused', now()-interval '1 day', null),
    (${previousRetry}, 'unused', now()-interval '1 day', now()-interval '1 hour'),
    (${deferred}, 'unused', now()-interval '1 day', now()+interval '1 hour')`);
  const objects = memoryStorage();
  let calls = 0;
  const item = (id: string, size: number) => ({
    key: id,
    size,
    lastModified: "2026-01-01T00:00:00Z",
  });
  const first = [item("files/" + live, 5), item("files/" + future, 7)];
  const second = [
    item("files/" + due, 11),
    item("files/" + absent, 13),
    item("legacy/private.jpg", 17),
  ];
  const files = fileStorage(
    db,
    {
      ...objects,
      ready: async () =>
        assert.fail("Inventory diagnostic checked storage readiness"),
      read: async () => assert.fail("Inventory diagnostic read a file"),
      stat: async () =>
        assert.fail("Inventory diagnostic requested object contents"),
      write: async () => assert.fail("Inventory diagnostic wrote a file"),
      delete: async () => assert.fail("Inventory diagnostic deleted a file"),
      inventory: async (prefix, limit, cursor) => {
        assert.equal(prefix, "");
        assert.equal(limit, 100);
        calls++;
        return cursor
          ? { items: second }
          : { items: first, next: "fixture-cursor" };
      },
    },
    { retentionDays: 90 },
  );
  const result = await files.diagnostics();
  const { cutoff, ...counts } = result.database;
  assert.ok(Number.isFinite(Date.parse(cutoff)));
  assert.deepEqual(counts, {
    live: 1,
    nonLive: 4,
    awaitingEligibility: 1,
    eligible: 2,
    retryDeferred: 1,
  });
  assert.deepEqual(result.inventory, { status: "not-requested" });
  assert.equal(calls, 0);
  const inventory = (await files.diagnostics({ scanInventory: true }))
    .inventory;
  assert.deepEqual(inventory, {
    status: "complete",
    total: { count: 5, bytes: 53 },
    live: { count: 1, bytes: 5 },
    nonLive: { count: 2, bytes: 18 },
    unmatched: { count: 1, bytes: 13 },
    unmanaged: { count: 1, bytes: 17 },
  });
  assert.equal(calls, 2);
  const output = JSON.stringify(inventory);
  for (const privateValue of [
    live,
    future,
    due,
    absent,
    "legacy/private.jpg",
    "fixture-cursor",
  ])
    assert.ok(!output.includes(privateValue));
  const unavailable = fileStorage(db, objects, { retentionDays: 90 });
  assert.deepEqual(
    (await unavailable.diagnostics({ scanInventory: true })).inventory,
    { status: "unavailable" },
  );
  const fail = fileStorage(
    db,
    {
      ...objects,
      inventory: async () => {
        throw Error("private-provider-error");
      },
    },
    { retentionDays: 90 },
  );
  assert.deepEqual(
    (await fail.diagnostics({ scanInventory: true })).inventory,
    { status: "unavailable" },
  );
  const partial = fileStorage(
    db,
    {
      ...objects,
      inventory: async (_, __, cursor) => {
        if (cursor) throw Error("private-provider-error");
        return { items: first, next: "fixture-cursor" };
      },
    },
    { retentionDays: 90 },
  );
  assert.deepEqual(
    (await partial.diagnostics({ scanInventory: true })).inventory,
    {
      status: "partial",
      reason: "failed",
      total: { count: 2, bytes: 12 },
      live: { count: 1, bytes: 5 },
      nonLive: { count: 1, bytes: 7 },
      unmatched: { count: 0, bytes: 0 },
      unmanaged: { count: 0, bytes: 0 },
    },
  );
  const repeated = fileStorage(
    db,
    {
      ...objects,
      inventory: async () => ({ items: first, next: "fixture-cursor" }),
    },
    { retentionDays: 90 },
  );
  const changed = (await repeated.diagnostics({ scanInventory: true }))
    .inventory;
  assert.equal(changed.status, "partial");
  if (changed.status === "partial") {
    assert.equal(changed.reason, "changed");
    assert.deepEqual(changed.total, { count: 2, bytes: 12 });
  }
  let pages = 0;
  const limited = fileStorage(
    db,
    {
      ...objects,
      inventory: async () => {
        pages++;
        return {
          items: Array.from({ length: 100 }, (_, i) =>
            item("legacy/" + pages + "/" + i, 1),
          ),
          next: String(pages),
        };
      },
    },
    { retentionDays: 90 },
  );
  const bounded = (await limited.diagnostics({ scanInventory: true }))
    .inventory;
  assert.equal(bounded.status, "partial");
  if (bounded.status === "partial") {
    assert.equal(bounded.reason, "limit");
    assert.deepEqual(bounded.total, { count: 1000, bytes: 1000 });
    assert.deepEqual(bounded.unmanaged, bounded.total);
  }
  assert.equal(pages, 10);
  const { cutoff: _laterCutoff, ...after } = (await files.diagnostics())
    .database;
  assert.deepEqual(after, counts);
  await db.execute(sql`delete from storage_file`);
  const empty = fileStorage(
    db,
    {
      ...objects,
      inventory: async () => ({ items: [] }),
    },
    { retentionDays: 90 },
  );
  const emptyResult = await empty.diagnostics({ scanInventory: true });
  assert.equal(emptyResult.database.live, 0);
  assert.equal(emptyResult.database.nonLive, 0);
  assert.equal(emptyResult.inventory.status, "complete");
  if (emptyResult.inventory.status === "complete") {
    assert.deepEqual(emptyResult.inventory.total, { count: 0, bytes: 0 });
  }
}
