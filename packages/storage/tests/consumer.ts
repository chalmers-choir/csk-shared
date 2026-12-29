import { applicationStorage, memoryStorage } from "@chalmers-choir/storage";
import assert from "node:assert/strict";
const store = memoryStorage();
await store.write("file", new Uint8Array([42]), "application/octet-stream");
assert.equal((await store.read("file"))[0], 42);

assert.throws(() => applicationStorage("example", {}), /S3_ENDPOINT/);

assert.equal(
  applicationStorage(
    "example",
    { ENVIRONMENT: "development" },
    { local: "optional" },
  ),
  undefined,
);
assert.throws(
  () =>
    applicationStorage(
      "example",
      { ENVIRONMENT: "development", S3_BUCKET: "example-local" },
      { local: "optional" },
    ),
  /S3_ENDPOINT/,
);

const { applicationRuntime } = await import("@chalmers-choir/runtime");
const runtime = applicationRuntime("chalmers-sangkor", {
  NODE_ENV: "production",
  ENVIRONMENT: "production",
  APP_ORIGIN: "https://chalmerssangkor.se",
  APP_VERSION: "1.0.0",
});
assert.equal(
  typeof applicationStorage(
    "chalmers-sangkor",
    {
      S3_ENDPOINT: "https://s3.chalmerssangkor.se",
      S3_REGION: "garage",
      S3_BUCKET: "chalmers-sangkor",
      S3_ACCESS_KEY_ID: "fixture",
      S3_SECRET_ACCESS_KEY: "fixture",
    },
    { runtime, local: "required" },
  ).inventory,
  "function",
);
