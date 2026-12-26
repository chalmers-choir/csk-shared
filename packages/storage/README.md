# Garage storage for Bun servers

Install with `bun add @chalmers-choir/storage` after publication. Validate the deployment's
expected endpoint and bucket before constructing the client. Supply S3_ENDPOINT, S3_REGION,
S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY explicitly. Use HTTPS outside local tests.

```ts
import { storage, StorageError } from "@chalmers-choir/storage";
const objects = storage(process.env);
await objects.ready(); // list one, without writing

async function download(key: string) {
  try {
    return new Response(await objects.stream(key));
  } catch (error) {
    if (error instanceof StorageError && error.kind === "missing")
      return new Response(null, { status: 404 });
    throw error;
  }
}
```

Authorize before calling, then set response headers and caching in the application. Streams forward
cancellation. Failures after headers terminate the stream. Use read only for bounded objects.
Pass validated bytes and MIME type to write. Bun may use multipart uploads. An interrupted write
may leave parts or a completed object. Record intent, verify bytes before publishing, and reconcile
before deleting. ETags are opaque. Keep metadata in PostgreSQL. Pass list's next token back as
the third argument with the same prefix and page size. Inject memoryStorage() for unit tests.

Follow the [contract](https://github.com/chalmers-choir/.github/blob/main/docs/storage.md)
and [runbook](https://github.com/chalmers-choir/csk-infra/blob/main/docs/storage.md).
From the workspace root, with Garage 2.6.0 on PATH, run
`python3 ../csk-infra/scripts/garage-test.py bun run test:storage`.
