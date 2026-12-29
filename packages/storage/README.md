# Garage storage for Bun servers

Use the object client for streams or immutable archives. For small, bounded files attached to
database records, the optional files module handles verification, replacement and delayed removal.

## Installation

```sh
bun add --exact @chalmers-choir/storage
```

## Quick start

Create the client once in the server's startup code. Pass only the operations a feature needs.

```ts
import { applicationStorage, type Inventory } from "@chalmers-choir/storage";

const objects = applicationStorage("klokkylen");
await objects.ready();

async function firstPage(viewer: Inventory) {
  return viewer.inventory("files/", 50);
}
```

Inventory returns keys, byte sizes, last-modified timestamps and an optional next cursor. Pass
the cursor as the third argument with the same prefix and page size. It lists metadata without
downloading files. Treat keys as private. A TypeScript interface alone does not restrict a key's
permissions. Keep credentials server-side and use scoped grants. Only the app knows which files
are still in use.

## Attach small files with Drizzle

Use Drizzle ORM with postgres.js or node-postgres (tested with Drizzle 1.0.0-rc.6).
Export the shared table from your application's Drizzle schema and generate a normal migration.
Reserve the files/ prefix for this module. Use the default PostgreSQL search path.

```ts
import { pgTable, uuid } from "drizzle-orm/pg-core";
import { storedFiles } from "@chalmers-choir/storage/files";

export { storedFiles };
export const receipt = pgTable("receipt", {
  id: uuid("id").primaryKey(),
  fileId: uuid("file_id").references(() => storedFiles.liveId),
});
```

Reference **liveId** with the default immediate foreign key. It equals the file ID while the file
is live and becomes null on retirement. PostgreSQL rejects retirement while any reference remains.
Keep those constraints in place. Changing the table directly bypasses the lifecycle.

```ts
import { fileStorage } from "@chalmers-choir/storage/files";
import { eq } from "drizzle-orm";

const files = fileStorage(db, objects, { retentionDays: 90 });

// Authorize first, limit the body and decode the image before calling save.
await files.save(bytes, "image/png", async (tx, fileId) => {
  const [current] = await tx
    .select()
    .from(receipt)
    .where(eq(receipt.id, receiptId))
    .for("update");
  if (!current || current.fileId !== expectedFileId)
    throw Error("Receipt changed");
  // Recheck permission here if it can change during upload.
  await tx.update(receipt).set({ fileId }).where(eq(receipt.id, receiptId));
  if (current.fileId) await files.retire(tx, current.fileId);
});
```

The callback runs after a single private write and a verified readback. It must attach the ID
or throw. Its transaction rolls back on failure. Reconcile the domain record after an uncertain
commit before retrying. Failed uploads have a one-day cleanup deadline. Bound request and storage
timeouts well below one day. Files are buffered in memory. After authorizing against the domain
record, use `files.read(fileId)` to verify and return the bytes. The app sets response headers.

For removal, clear the reference and call `files.retire(tx, fileId)` in the same transaction.
Choose retention to cover the application's paired backup and restore window. Use one owner per file,
or retire only after removing its last reference.

### Maintenance

Call `files.cleanup()` once at server startup after the database is available, or from an
explicit maintenance command. It attempts up to 1,000 files due at the start of the call in
claims of at most 25, and returns deleted and failed counts. Failed deletes become eligible
again in an hour; another run can retry them. Log failures and rerun the maintenance command
if work remains or the limit is reached. A startup failure should be logged without preventing
the app from serving requests. The package starts no timers.

Register `files.check` as a read-only storage feature check. It checks bucket access and up to
five live objects in rotation, not whether retired files await the next cleanup. A sample cannot
establish full integrity. Keep database health separate.

## Configuration

Deployment supplies ENVIRONMENT (development, staging or production), S3_ENDPOINT, S3_REGION,
S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY. The startup helper validates the environment's
HTTPS endpoint, Garage region and application bucket. Pass an explicit environment as its second
argument in tests. Applications with a validated runtime can pass that context instead of repeating hostname and
tier checks, and opt into isolated local Garage:

```ts
import { applicationRuntime } from "@chalmers-choir/runtime";

const runtime = applicationRuntime("csk-bookie");
const objects = applicationStorage("csk-bookie", process.env, {
  runtime,
  local: "optional",
});
```

Use `local: "required"` when the local feature needs storage to run. Only local development or
test environments may use an HTTP loopback endpoint, with an `<app>-local` or `fixture-*` bucket
and the Garage region. A local Compose stack can use `http://garage:3900` with a loopback
`APP_ORIGIN`. Deployed environments always require all five S3 settings and their exact HTTPS
Garage host and application bucket. The runtime context must belong to the same application as
the selected bucket. A disposable production-image fixture must use the runtime's explicit
fixture opt-in and a loopback origin; its storage settings are required. For legacy callers
without a runtime context, pass `publicHost` (for example `"portal"` for Hub) when needed to
validate the deployed application origin's hostname.

Optional local storage is disabled only in non-production builds when all five settings are empty or absent. Partial,
incorrect or cross-environment settings fail at startup. With no third argument,
`applicationStorage` retains its strict deployed-only behavior. Low-level `storage(env)` remains
available for explicitly configured fixtures; inject `memoryStorage()` in unit tests.

## Object client

Authorize before reading. Use stream for large responses and read only for bounded files.
Streams forward cancellation. Errors after headers terminate the stream. StorageError.kind identifies
missing, forbidden, timeout, unavailable or invalid operations. ETags are opaque. Low-level writes
need application-owned durable intent, verification and cleanup. An interrupted multipart upload can
leave parts or a completed object.

Follow the [contract](https://github.com/chalmers-choir/.github/blob/main/docs/storage.md)
and [runbook](https://github.com/chalmers-choir/csk-infra/blob/main/docs/storage.md).
From the workspace root with Garage 2.6.0 and PostgreSQL's pg_virtualenv on PATH, run
`pg_virtualenv python3 ../csk-infra/scripts/garage-test.py bun run test:storage`.
