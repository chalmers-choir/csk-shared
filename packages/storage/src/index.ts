import type { ApplicationRuntime } from "@chalmers-choir/runtime";

type Env = Record<string, string | undefined>;
const storageSettings = [
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
] as const;
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function storageConfig(env: Env) {
  function required(name: string) {
    const value = env[name];
    if (!value || value.trim() !== value) throw Error("Invalid " + name);
    return value;
  }
  const url = URL.parse(required("S3_ENDPOINT"));
  if (
    !url ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw Error("Invalid S3_ENDPOINT");
  const bucket = required("S3_BUCKET");
  if (
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    bucket.includes("..")
  )
    throw Error("Invalid S3_BUCKET");
  return {
    endpoint: url.origin,
    bucket,
    region: required("S3_REGION"),
    accessKeyId: required("S3_ACCESS_KEY_ID"),
    secretAccessKey: required("S3_SECRET_ACCESS_KEY"),
    virtualHostedStyle: false,
  };
}
export class StorageError extends Error {
  constructor(
    readonly kind:
      | "missing"
      | "forbidden"
      | "timeout"
      | "unavailable"
      | "invalid",
  ) {
    super("Storage: " + kind);
  }
}
function failure(error: unknown) {
  if (error instanceof StorageError) return error;
  const code = String((error as { code?: string })?.code);
  if (["NoSuchKey", "NotFound", "ENOENT"].includes(code))
    return new StorageError("missing");
  if (
    [
      "AccessDenied",
      "Forbidden",
      "InvalidAccessKeyId",
      "SignatureDoesNotMatch",
    ].includes(code)
  )
    return new StorageError("forbidden");
  if (["ETIMEDOUT", "RequestTimeout", "TimeoutError"].includes(code))
    return new StorageError("timeout");
  return new StorageError("unavailable");
}
async function safe<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (e) {
    throw failure(e);
  }
}
export interface Storage {
  write(key: string, bytes: Uint8Array, type: string): Promise<void>;
  read(key: string): Promise<Uint8Array>;
  stream(key: string): Promise<ReadableStream<Uint8Array>>;
  stat(key: string): Promise<{ size: number; type: string; etag?: string }>;
  delete(key: string): Promise<void>;
  list(
    prefix: string,
    limit?: number,
    cursor?: string,
  ): Promise<{ keys: string[]; next?: string }>;
  ready(): Promise<void>;
}
function key(value: string) {
  if (
    !value ||
    value.startsWith("/") ||
    value.includes(":") ||
    value.includes("\\") ||
    value.split("/").some((part) => part === ".." || part === ".")
  )
    throw new StorageError("invalid");
  return value;
}
function nextPage(next?: string) {
  return next ? { next } : {};
}
function pageSize(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new StorageError("invalid");
  return limit;
}
type ApplicationStorageOptions = {
  local: "required" | "optional";
  /** Validated first-party runtime; the selected bucket must match this application. */
  runtime?: ApplicationRuntime;
  /** Legacy hostname stem validation when not using a runtime context. */
  publicHost?: string;
};

function localApplication(env: Env) {
  if (env.ENVIRONMENT !== "development" && env.ENVIRONMENT !== "test") {
    if (env.ENVIRONMENT || env.NODE_ENV === "production") return false;
  }
  if (env.APP_ORIGIN)
    return loopback.has(URL.parse(env.APP_ORIGIN)?.hostname ?? "");
  return (
    env.NODE_ENV !== "production" && !env.S3_ENDPOINT?.startsWith("https:")
  );
}

/** Bind a deployed CSK application to its own bucket. Local Garage is explicitly opt-in. */
export function applicationStorage(app: string, env?: Env): Storage & Inventory;
export function applicationStorage(
  app: string,
  env: Env,
  options: ApplicationStorageOptions & { local: "required" },
): Storage & Inventory;
export function applicationStorage(
  app: string,
  env: Env,
  options: ApplicationStorageOptions,
): (Storage & Inventory) | undefined;
export function applicationStorage(
  app: string,
  env: Env = process.env,
  options?: ApplicationStorageOptions,
) {
  const runtime = options?.runtime;
  if (runtime && app !== runtime.appId)
    throw Error("Unexpected storage application");
  const origin = runtime ? runtime.origin : env.APP_ORIGIN;
  const local = runtime ? runtime.mode !== "deployed" : localApplication(env);
  if (options && local) {
    // A production-image fixture must have been classified as a test, not local development.
    if (runtime && env.NODE_ENV === "production" && runtime.mode !== "test")
      throw Error("Unexpected local runtime");
    // Production-image fixtures can only use local storage with an explicit loopback origin.
    if (
      runtime &&
      (origin || env.NODE_ENV === "production") &&
      !loopback.has(URL.parse(origin ?? "")?.hostname ?? "")
    )
      throw Error("Unexpected local APP_ORIGIN");
    if (
      options.local === "optional" &&
      env.NODE_ENV !== "production" &&
      storageSettings.every((name) => !env[name])
    )
      return undefined;

    const { endpoint, bucket, region } = storageConfig(env);
    const url = new URL(endpoint);
    // The local Compose stack uses a private Garage service instead of a loopback port.
    const localCompose =
      endpoint === "http://garage:3900" &&
      loopback.has(URL.parse(origin ?? "")?.hostname ?? "");
    if (
      url.protocol !== "http:" ||
      (!loopback.has(url.hostname) && !localCompose)
    )
      throw Error("Unexpected local S3_ENDPOINT");
    if (bucket !== app + "-local" && !/^fixture-[a-z0-9-]+$/.test(bucket))
      throw Error("Unexpected local S3_BUCKET");
    if (region !== "garage") throw Error("Unexpected S3_REGION");
    return storage(env);
  }

  const { endpoint, bucket, region } = storageConfig(env);
  const tier = runtime ? runtime.environment : env.ENVIRONMENT;
  if (tier !== "development" && tier !== "staging" && tier !== "production")
    throw Error("Invalid ENVIRONMENT");
  const prefix =
    tier === "production" ? "" : tier === "staging" ? "staging-" : "dev-";
  if (
    !runtime &&
    options?.publicHost &&
    URL.parse(origin ?? "")?.hostname !==
      prefix + options.publicHost + ".chalmerssangkor.se"
  )
    throw Error("Unexpected APP_ORIGIN");
  if (endpoint !== "https://" + prefix + "s3.chalmerssangkor.se")
    throw Error("Unexpected S3_ENDPOINT");
  if (bucket !== app) throw Error("Unexpected S3_BUCKET");
  if (region !== "garage") throw Error("Unexpected S3_REGION");
  return storage(env);
}

export interface Inventory {
  inventory(
    prefix: string,
    limit?: number,
    cursor?: string,
  ): Promise<{
    items: { key: string; size: number; lastModified: string }[];
    next?: string;
  }>;
}

export function storage(env: Env): Storage & Inventory {
  const client = new Bun.S3Client(storageConfig(env));
  const file = (name: string) => client.file(key(name));
  const page = (prefix: string, limit: number, cursor?: string) =>
    client.list({
      prefix,
      maxKeys: pageSize(limit),
      ...(cursor ? { continuationToken: cursor } : {}),
    });
  return {
    inventory: (prefix, limit = 100, cursor) =>
      safe(async () => {
        const result = await page(prefix, limit, cursor);
        const items = (result.contents ?? []).map(
          ({ key, size, lastModified }) => {
            if (!key || size === undefined || !lastModified)
              throw new StorageError("invalid");
            return { key, size, lastModified };
          },
        );
        return { items, ...nextPage(result.nextContinuationToken) };
      }),
    write: (name, bytes, type) =>
      safe(async () => {
        await file(name).write(bytes, { type });
      }),
    read: (name) =>
      safe(async () => new Uint8Array(await file(name).arrayBuffer())),
    stat: (name) => safe(() => file(name).stat()),
    stream: (name) =>
      safe(async () => {
        const source = file(name);
        await source.stat();
        const reader = source.stream().getReader();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) controller.close();
              else controller.enqueue(chunk.value);
            } catch (e) {
              controller.error(failure(e));
            }
          },
          cancel: (reason) => safe(() => reader.cancel(reason)),
        });
      }),
    delete: async (name) => {
      try {
        await file(name).delete();
      } catch (e) {
        const err = failure(e);
        if (err.kind !== "missing") throw err;
      }
    },
    list: (prefix, limit = 1000, cursor) =>
      safe(async () => {
        const result = await page(prefix, limit, cursor);
        return {
          keys: (result.contents ?? []).flatMap((item) =>
            item.key ? [item.key] : [],
          ),
          ...nextPage(result.nextContinuationToken),
        };
      }),
    ready: () =>
      safe(async () => {
        await client.list({ maxKeys: 1 });
      }),
  };
}
export function memoryStorage(): Storage {
  const objects = new Map<string, { bytes: Uint8Array; type: string }>();
  function get(name: string) {
    const value = objects.get(key(name));
    if (!value) throw new StorageError("missing");
    return value;
  }
  return {
    async write(name, bytes, type) {
      objects.set(key(name), { bytes: new Uint8Array(bytes), type });
    },
    async read(name) {
      return get(name).bytes.slice();
    },
    async stat(name) {
      const { bytes, type } = get(name);
      return { size: bytes.length, type };
    },
    async stream(name) {
      return new Blob([get(name).bytes.slice()]).stream();
    },
    async delete(name) {
      objects.delete(key(name));
    },
    async list(prefix, limit = 1000, cursor) {
      const keys = [...objects.keys()]
        .filter((k) => k.startsWith(prefix) && (!cursor || k > cursor))
        .sort();
      const page = keys.slice(0, pageSize(limit));
      return {
        keys: page,
        ...nextPage(keys.length > limit ? page.at(-1) : undefined),
      };
    },
    async ready() {},
  };
}
