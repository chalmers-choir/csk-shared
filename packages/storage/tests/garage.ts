import { exerciseFiles } from "./files";
import assert from "node:assert/strict";
import { applicationStorage, storage } from "../src";
const env = process.env;
assert.match(env.S3_ENDPOINT ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
for (const bucket of [env.S3_BUCKET, env.OTHER_S3_BUCKET])
  assert.match(bucket ?? "", /^fixture-[a-f0-9]{16}$/);
const other = {
  ...env,
  S3_BUCKET: env.OTHER_S3_BUCKET,
  S3_ACCESS_KEY_ID: env.OTHER_S3_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY: env.OTHER_S3_SECRET_ACCESS_KEY,
};
for (const [own, foreign] of [
  [env, other],
  [other, env],
] as const) {
  const api = applicationStorage(
    "fixture-app",
    { ...own, ENVIRONMENT: "test", APP_ORIGIN: "http://localhost:3000" },
    { local: "required" },
  );
  await api.ready();
  const bytes = new Uint8Array([0, 1, 255]);
  for (const name of ["p/a", "p/b"]) await api.write(name, bytes, "image/png");
  assert.deepEqual(await api.read("p/a"), bytes);
  assert.deepEqual(
    new Uint8Array(await new Response(await api.stream("p/a")).arrayBuffer()),
    bytes,
  );
  const stat = await api.stat("p/a");
  assert.equal(stat.type, "image/png");
  assert.equal(stat.size, 3);
  const inventory = await api.inventory("p/", 1);
  assert.equal(inventory.items[0]?.key, "p/a");
  assert.equal(inventory.items[0]?.size, 3);
  assert.ok(inventory.items[0]?.lastModified);
  assert.ok(inventory.next);
  assert.equal(
    (await api.inventory("p/", 1, inventory.next)).items[0]?.key,
    "p/b",
  );
  const page = await api.list("p/", 1);
  assert.deepEqual(page.keys, ["p/a"]);
  assert.ok(page.next);
  assert.deepEqual((await api.list("p/", 1, page.next)).keys, ["p/b"]);
  const denied = storage({ ...foreign, S3_BUCKET: own.S3_BUCKET });
  await assert.rejects(denied.inventory("p/"), { kind: "forbidden" });
  await assert.rejects(denied.read("p/a"), { kind: "forbidden" });
  await assert.rejects(denied.write("p/a", bytes, "image/png"), {
    kind: "forbidden",
  });
  await api.delete("p/a");
  await api.delete("p/a");
  await assert.rejects(api.read("p/a"), { kind: "missing" });
  await assert.rejects(api.stat("p/a"), { kind: "missing" });
}
await assert.rejects(
  storage({ ...env, S3_ENDPOINT: "http://127.0.0.1:1" }).ready(),
  { kind: "unavailable" },
);
await exerciseFiles(storage(env));
