import { sql } from "drizzle-orm";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { fileStorage } from "../src/files";
import type { Storage } from "../src";

export async function exerciseFiles(objects: Storage) {
  const host = process.env.PGHOST;
  assert(
    host &&
      (host.startsWith("/") || host === "localhost" || host === "127.0.0.1"),
  );
  const client = postgres({ host, max: 1 });
  try {
    await client`create temporary table storage_file (
 id uuid primary key, digest text not null, delete_after timestamptz,
 live_id uuid generated always as (case when delete_after is null then id end) stored unique,
 retry_after timestamptz)`;
    await client`create temporary table receipt (file_id uuid references storage_file(live_id))`;
    const db = drizzle({ client });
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
        await client`select id from storage_file where delete_after > now()+interval '89 days'`
      ).length,
      1,
    );
    await client`update storage_file set delete_after=now()-interval '2 days'`;
    await assert.rejects(files.check(), /overdue/);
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
    await client`update storage_file set retry_after=now()`;
    assert.deepEqual(await files.cleanup(), { deleted: 1, failed: 0 });
    assert.deepEqual((await objects.list("files/")).keys, []);
    await files.check();
  } finally {
    await client.end();
  }
}
