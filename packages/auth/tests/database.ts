// Run only against disposable PostgreSQL, with the same table contract for both drivers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql, type AnyRelations } from "drizzle-orm";
import {
  generateDrizzleJson,
  generateMigration,
} from "drizzle-kit/api-postgres";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { PgAsyncDatabase } from "drizzle-orm/pg-core/async";
import { drizzle as pgDrizzle } from "drizzle-orm/node-postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import pg from "pg";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  createAuthCookies,
  loginClientAuth,
  isLoginTransaction,
  databaseSessions,
  sessionDigest,
  sessionToken,
  logoutVerifier,
  logoutEventName,
} from "@chalmers-choir/auth";
import {
  authSessions,
  consumedLogins,
  logoutEvents,
  postgresSessions,
} from "@chalmers-choir/auth/db";

const host = process.env.PGHOST;
assert(
  host &&
    (host.startsWith("/") || host === "localhost" || host === "127.0.0.1"),
);
const isData = (value: unknown): value is { actorId: string } =>
  !!value &&
  typeof value === "object" &&
  "actorId" in value &&
  typeof value.actorId === "string";
const namespace = () => "fixture_" + randomUUID().replaceAll("-", "");

/** Independent app with an ordinary Login Client and optional logout receiver. */
async function exerciseLoginClient<
  HKT extends PgQueryResultHKT,
  Relations extends AnyRelations,
>(db: PgAsyncDatabase<HKT, Relations>) {
  const issuer = "https://portal.chalmerssangkor.se/api/auth";
  const origin = "https://independent.example.test";
  const auth = loginClientAuth(
    "member-app",
    {
      APP_ORIGIN: origin,
      OIDC_ISSUER: issuer,
      OIDC_CLIENT_ID: "member-app",
      OIDC_CLIENT_SECRET: "fixture-secret",
      COOKIE_SECRET: "a".repeat(32),
    },
    { hub: "required" },
  );
  if (!auth.config) throw Error("Missing test Login Client");
  const { cookies } = auth;
  const store = postgresSessions(db, isData);
  const sessions = databaseSessions(store, cookies);
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "hub", alg: "ES256" };
  let nonce = "";
  const hub = auth.signIn({
    callbackPath: "/auth/callback",
    consumeLogin: store.consumeLogin,
    fetchHub: async (raw) => {
      const url = new URL(raw);
      if (url.pathname.includes(".well-known"))
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/authorize",
          token_endpoint: issuer + "/token",
          jwks_uri: issuer + "/jwks",
          userinfo_endpoint: issuer + "/userinfo",
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      if (url.pathname.endsWith("/token"))
        return Response.json({
          token_type: "Bearer",
          access_token: "fixture-access",
          expires_in: 300,
          id_token: await new SignJWT({
            sub: "member",
            nonce,
            sid: "hub-session",
          })
            .setIssuer(issuer)
            .setAudience("member-app")
            .setIssuedAt()
            .setExpirationTime("5m")
            .setProtectedHeader({ alg: "ES256", kid: "hub" })
            .sign(privateKey),
        });
      if (url.pathname.endsWith("/jwks")) return Response.json({ keys: [jwk] });
      if (url.pathname.endsWith("/userinfo"))
        return Response.json({ sub: "member", name: "Example member" });
      throw Error("Unexpected test issuer request");
    },
  });

  async function login() {
    const { authorization, transaction } = await hub.begin();
    assert.equal(
      authorization.searchParams.get("redirect_uri"),
      origin + "/auth/callback",
    );
    assert.equal(authorization.searchParams.get("scope"), "openid profile");
    nonce = transaction.nonce;
    const loginCookie = cookies.set(
      "login",
      cookies.seal("login", transaction),
    );
    const received = cookies.open(
      "login",
      cookies.read("login", loginCookie),
      isLoginTransaction,
    );
    assert.ok(received);
    const callback = "?code=fixture&state=" + received.data.state;
    const result = await hub.finish(callback, received.data);
    assert.equal(result.profile?.name, "Example member");
    await assert.rejects(
      hub.finish(callback, received.data),
      /already consumed/,
    );
    return sessions.start(
      { actorId: result.identity.subject },
      result.identity,
    );
  }

  // Default: no receiver, ordinary browser sign-in/out works without logout configuration.
  const first = await login();
  const firstCookie = cookies.read("session", first.cookie);
  assert.equal((await sessions.read(firstCookie))?.data.actorId, "member");
  await sessions.end(firstCookie);
  assert.equal(await sessions.read(firstCookie), undefined);
  assert.equal((await db.select().from(logoutEvents)).length, 0);

  // Opt in by verifying an authenticated logout message, then passing the event to the same store.
  const second = await login();
  const secondCookie = cookies.read("session", second.cookie);
  const token = await new SignJWT({
    iss: issuer,
    aud: "member-app",
    sub: "member",
    sid: "hub-session",
    jti: "external-app-logout",
    events: { [logoutEventName]: {} },
  })
    .setIssuedAt()
    .setProtectedHeader({ alg: "ES256" })
    .sign(privateKey);
  const verify = logoutVerifier(auth.config, async () => publicKey, ["ES256"]);
  assert.ok(await sessions.read(secondCookie)); // no revocation merely from token creation
  await sessions.revokeFromHub(await verify(token));
  assert.equal(await sessions.read(secondCookie), undefined);
}

async function exercise<
  HKT extends PgQueryResultHKT,
  Relations extends AnyRelations,
>(db: PgAsyncDatabase<HKT, Relations>, schema: string) {
  await db.execute(sql`create schema ${sql.identifier(schema)}`);
  try {
    // Generate exactly the schema that applications import, including constraints and indexes.
    const empty = await generateDrizzleJson({});
    const tables = await generateDrizzleJson({
      authSessions,
      consumedLogins,
      logoutEvents,
    });
    for (const statement of await generateMigration(empty, tables))
      await db.execute(sql.raw(statement));
    await db.execute(sql`create table example_session_data (
      token_digest text primary key references auth_session(token_digest) on delete cascade
    )`);

    let now = Math.floor(Date.now() / 1000) * 1000;
    const clock = () => now;
    const cookie = createAuthCookies(
      {
        origin: new URL("https://fixture.example.test"),
        repository: "fixture",
        cookieSecret: "test-secret".repeat(4),
        sessionLifetimeMs: 4 * 3600000,
      },
      clock,
    );
    const store = postgresSessions(db, isData, clock);
    const sessions = databaseSessions(store, cookie, clock);
    const identity = {
      issuer: "https://hub.example.test",
      subject: "member",
      sid: "session",
    };
    const data = { actorId: "fixture-actor" };
    const read = (s: { cookie: string }) =>
      sessions.read(cookie.read("session", s.cookie));

    const tokenSession = await db.transaction(async (tx) => {
      const s = await databaseSessions(
        postgresSessions(tx, isData, clock),
        cookie,
        clock,
      ).start(data, identity);
      await tx.execute(
        sql`insert into example_session_data values (${sessionDigest(s.token)})`,
      );
      return s;
    });
    const [first] = await db.select().from(authSessions);
    assert.equal(first?.tokenDigest, sessionDigest(tokenSession.token));
    assert.equal(first?.expiresAt.getTime(), now + 4 * 3600000);
    assert.equal(JSON.stringify(first).includes(tokenSession.token), false);
    assert.deepEqual((await read(tokenSession))?.identity, identity);
    assert.equal(
      await sessions.read(cookie.read("session", tokenSession.cookie) + "x"),
      undefined,
    );
    const sameSubject = await sessions.start(data, {
      ...identity,
      sid: "next-device",
    });
    const sameSid = await sessions.start(data, {
      ...identity,
      subject: "another-member",
    });
    const otherIssuer = await sessions.start(data, {
      ...identity,
      issuer: "https://another-hub.example.test",
    });
    const noSid = await sessions.start(data, {
      issuer: identity.issuer,
      subject: identity.subject,
    });
    const local = await sessions.start(data);

    // A real, signed back-channel token from a fixture provider. JWT iat has
    // second precision; sessions created within that same second must be revoked.
    now += 200;
    const sameSecond = await sessions.start(data, identity);
    now += 600;
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    const verifier = logoutVerifier(
      { expectedIssuer: identity.issuer, clientId: "app" },
      async () => publicKey,
      ["ES256"],
      clock,
    );
    const raw = await new SignJWT({
      iss: identity.issuer,
      aud: "app",
      sub: identity.subject,
      sid: identity.sid,
      jti: "fixture-jti",
      iat: Math.floor(now / 1000),
      events: { [logoutEventName]: {} },
    })
      .setProtectedHeader({ alg: "ES256" })
      .sign(privateKey);
    const event = await verifier(raw);
    await Promise.all([
      sessions.revokeFromHub(event),
      sessions.revokeFromHub(event),
    ]);
    assert.equal(await read(tokenSession), undefined);
    assert.equal(await read(sameSecond), undefined);
    await assert.rejects(
      db.execute(
        sql`insert into example_session_data values (${sessionDigest(tokenSession.token)})`,
      ),
    );
    for (const s of [sameSubject, sameSid, otherIssuer, noSid, local])
      assert.ok(await read(s));
    const [marker] = await db.select().from(logoutEvents);
    assert.equal(marker?.jtiDigest, sessionDigest(event.jti));
    assert.equal(JSON.stringify(marker).includes(event.jti), false);

    now = event.issuedAt + 1000; // exact next-second boundary
    const later = await sessions.start(data, identity);
    await sessions.revokeFromHub(event); // retries must not revoke a newer session
    assert.ok(await read(later));
    await sessions.revokeFromHub({
      issuer: identity.issuer,
      subject: identity.subject,
      jti: "all-devices",
      issuedAt: event.issuedAt,
    });
    for (const s of [sameSubject, noSid])
      assert.equal(await read(s), undefined);
    assert.ok(await read(later));
    assert.ok(await read(sameSid));
    await sessions.revokeFromHub({
      issuer: identity.issuer,
      sid: identity.sid,
      jti: "device",
      issuedAt: event.issuedAt,
    });
    assert.equal(await read(sameSid), undefined);
    assert.ok(await read(otherIssuer));
    assert.ok(await read(local));

    // Same jti from another issuer is independent, local/owner sessions are never affected.
    await sessions.revokeFromHub({
      ...event,
      issuer: "https://another-hub.example.test",
    });
    assert.equal(await read(otherIssuer), undefined);
    assert.ok(await read(local));

    // A failed delete cannot leave a committed replay marker behind. Retrying works.
    const retryIdentity = { ...identity, sid: "retry" };
    const retry = await sessions.start(data, retryIdentity);
    await db.execute(sql`create table blocking_session (
      token_digest text references auth_session(token_digest)
    )`);
    await db.execute(
      sql`insert into blocking_session values (${sessionDigest(retry.token)})`,
    );
    const retryEvent = {
      issuer: identity.issuer,
      sid: retryIdentity.sid,
      jti: "retry",
      issuedAt: now,
    };
    await assert.rejects(store.revokeFromHub(retryEvent));
    assert.ok(await read(retry));
    assert.equal(
      (
        await db
          .select()
          .from(logoutEvents)
          .where(eq(logoutEvents.jtiDigest, sessionDigest(retryEvent.jti)))
      ).length,
      0,
    );
    await db.execute(sql`delete from blocking_session`);
    await sessions.revokeFromHub(retryEvent);
    assert.equal(await read(retry), undefined);

    // Competing insert and logout, using a distinct identity and real concurrent transactions.
    const raceIdentity = { ...identity, sid: "race" };
    const raceDigest = sessionDigest(sessionToken());
    const raceSecond = now;
    now += 200;
    const race = await Promise.allSettled([
      store.insert(raceDigest, {
        data,
        identity: raceIdentity,
        issuedAt: now,
        expiresAt: now + 3600000,
      }),
      store.revokeFromHub({
        issuer: raceIdentity.issuer,
        sid: raceIdentity.sid,
        jti: "race",
        issuedAt: raceSecond,
      }),
    ]);
    assert.equal(race[1]?.status, "fulfilled");
    assert.equal(await store.find(raceDigest), undefined);
    await assert.rejects(
      store.insert(sessionDigest(sessionToken()), {
        data,
        identity: raceIdentity,
        issuedAt: now,
        expiresAt: now + 3600000,
      }),
      /logged out/,
    );
    now = raceSecond + 1000;
    const postRace = await sessions.start(data, raceIdentity);
    assert.ok(await read(postRace));
    await assert.rejects(
      store.revokeFromHub({ ...event, issuedAt: now + 60000 }),
      /expired|invalid/i,
    );
    await assert.rejects(
      store.revokeFromHub({ ...event, subject: undefined, sid: undefined }),
      /expired|invalid/i,
    );

    const login = sessionDigest("one-time-state");
    const results = await Promise.all([
      store.consumeLogin(login, now + 600000),
      store.consumeLogin(login, now + 600000),
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await store.consumeLogin(login, now - 1), false);
    await assert.rejects(
      store.insert(sessionToken(), {
        data,
        issuedAt: now,
        expiresAt: now + 1000,
      }),
    );
    await assert.rejects(
      db.insert(authSessions).values({
        tokenDigest: sessionDigest(sessionToken()),
        data,
        sid: "without-identity",
        issuedAt: new Date(now),
        expiresAt: new Date(now + 1000),
      }),
    );
    const malformed = await sessions.start(data);
    await db
      .update(authSessions)
      .set({ data: { unexpected: true } })
      .where(eq(authSessions.tokenDigest, sessionDigest(malformed.token)));
    assert.equal(await read(malformed), undefined);

    // Do not prune a logout marker until every accepted second has elapsed.
    now = event.issuedAt + 630999;
    await store.cleanup();
    assert.ok(
      (await db.select().from(logoutEvents)).some(
        (row) => row.jtiDigest === sessionDigest(event.jti),
      ),
    );
    await sessions.revokeFromHub(event);
    assert.ok(await read(later));
    now++;
    await store.cleanup();
    assert.equal(
      (await db.select().from(logoutEvents)).some(
        (row) => row.jtiDigest === sessionDigest(event.jti),
      ),
      false,
    );
    await assert.rejects(sessions.revokeFromHub(event), /expired/i);
    assert.equal((await db.select().from(consumedLogins)).length, 0);

    const copied = cookie.read("session", later.cookie);
    await sessions.end(copied);
    assert.equal(await sessions.read(copied), undefined);
    now += 4 * 3600000;
    assert.equal(await read(local), undefined);
    assert.ok((await store.cleanup()).sessions > 0);
    assert.equal((await db.select().from(authSessions)).length, 0);
    assert.equal((await db.select().from(logoutEvents)).length, 0);
    await exerciseLoginClient(db);
    console.log("Auth database contract passed for", schema);
  } finally {
    await db.execute(sql`drop schema ${sql.identifier(schema)} cascade`);
  }
}

const firstSchema = namespace();
const client = postgres({
  host,
  max: 4,
  connection: { search_path: firstSchema },
});
try {
  await exercise(drizzle({ client }), firstSchema);
} finally {
  await client.end();
}
const secondSchema = namespace();
const pool = new pg.Pool({
  host,
  max: 4,
  options: "-c search_path=" + secondSchema,
});
try {
  await exercise(pgDrizzle({ client: pool }), secondSchema);
} finally {
  await pool.end();
}
