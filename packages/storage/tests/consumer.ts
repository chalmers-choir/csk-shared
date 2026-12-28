import { applicationStorage, memoryStorage } from "@chalmers-choir/storage";
import assert from "node:assert/strict";
const store = memoryStorage();
await store.write("file", new Uint8Array([42]), "application/octet-stream");
assert.equal((await store.read("file"))[0], 42);

assert.throws(() => applicationStorage("example", {}), /S3_ENDPOINT/);
