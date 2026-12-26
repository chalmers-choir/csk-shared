import { test, expect } from "bun:test";
import { storageConfig, memoryStorage } from "../src";
const config = {
  S3_ENDPOINT: "http://localhost:3900",
  S3_REGION: "garage",
  S3_BUCKET: "files",
  S3_ACCESS_KEY_ID: "test",
  S3_SECRET_ACCESS_KEY: "private",
};
test("requires explicit path-style configuration", () => {
  expect(storageConfig(config).virtualHostedStyle).toBe(false);
  for (const name of Object.keys(config))
    expect(() => storageConfig({ ...config, [name]: " " })).toThrow(name);
  for (const endpoint of [
    "nonsense",
    "ftp://invalid",
    "https://invalid/path",
    "https://user:private@invalid",
  ])
    expect(() => storageConfig({ ...config, S3_ENDPOINT: endpoint })).toThrow(
      "Invalid S3_ENDPOINT",
    );
});
test("memory copies bytes and rejects bucket overrides", async () => {
  const api = memoryStorage();
  const bytes = new Uint8Array([1]);
  await api.write("x", bytes, "image/png");
  bytes[0] = 2;
  expect(await api.read("x")).toEqual(new Uint8Array([1]));
  await expect(api.read("s3://another/key")).rejects.toMatchObject({
    kind: "invalid",
  });
  await api.delete("x");
  await expect(api.read("x")).rejects.toMatchObject({ kind: "missing" });
});
