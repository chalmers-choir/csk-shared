import {
  and,
  eq,
  gt,
  gte,
  isNull,
  lt,
  lte,
  or,
  sql,
  type AnyRelations,
} from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  type PgQueryResultHKT,
} from "drizzle-orm/pg-core";
import type {
  PgAsyncDatabase,
  PgAsyncTransaction,
} from "drizzle-orm/pg-core/async";
import { loginLifetimeMs } from "./config";
import { logoutEventExpiry, type LogoutEvent } from "./logout";
import { sessionDigest, type SessionStore } from "./sessions";

const time = (name: string) => timestamp(name, { withTimezone: true });

/** An app can store a small JSON payload or reference this digest from its own domain tables. */
export const authSessions = pgTable(
  "auth_session",
  {
    tokenDigest: text("token_digest").primaryKey(),
    data: jsonb("data").$type<unknown>().notNull(),
    issuer: text("issuer"),
    subject: text("subject"),
    sid: text("sid"),
    issuedAt: time("issued_at").notNull(),
    expiresAt: time("expires_at").notNull(),
  },
  (t) => [
    check("auth_session_digest", sql`${t.tokenDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      "auth_session_identity",
      sql`
    (${t.issuer} is null and ${t.subject} is null and ${t.sid} is null)
    or (${t.issuer} is not null and ${t.issuer} <> '' and ${t.subject} is not null and ${t.subject} <> '' and (${t.sid} is null or ${t.sid} <> ''))
  `,
    ),
    check("auth_session_expiry", sql`${t.expiresAt} > ${t.issuedAt}`),
    index("auth_session_expires").on(t.expiresAt),
    index("auth_session_subject").on(t.issuer, t.subject, t.issuedAt),
    index("auth_session_sid").on(t.issuer, t.sid, t.issuedAt),
  ],
);

export const consumedLogins = pgTable(
  "auth_login",
  {
    digest: text("digest").primaryKey(),
    expiresAt: time("expires_at").notNull(),
  },
  (t) => [
    check("auth_login_digest", sql`${t.digest} ~ '^[0-9a-f]{64}$'`),
    index("auth_login_expires").on(t.expiresAt),
  ],
);

/** Keep the matching identity and cutoff as well as the replay marker for in-flight inserts. */
export const logoutEvents = pgTable(
  "auth_logout",
  {
    issuer: text("issuer").notNull(),
    jtiDigest: text("jti_digest").notNull(),
    subject: text("subject"),
    sid: text("sid"),
    issuedAt: time("issued_at").notNull(),
    expiresAt: time("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.issuer, t.jtiDigest] }),
    check("auth_logout_digest", sql`${t.jtiDigest} ~ '^[0-9a-f]{64}$'`),
    check(
      "auth_logout_identity",
      sql`
    ${t.issuer} <> '' and (${t.subject} is not null or ${t.sid} is not null)
    and (${t.subject} is null or ${t.subject} <> '') and (${t.sid} is null or ${t.sid} <> '')
  `,
    ),
    check("auth_logout_expiry", sql`${t.expiresAt} > ${t.issuedAt}`),
    index("auth_logout_expires").on(t.expiresAt),
    index("auth_logout_issuer").on(t.issuer, t.issuedAt),
  ],
);

const validDigest = (value: string) => /^[a-f0-9]{64}$/.test(value);

/** A store for databaseSessions, with login consumption and expired-row cleanup. */
export function postgresSessions<
  T,
  HKT extends PgQueryResultHKT,
  Relations extends AnyRelations,
>(
  db: PgAsyncDatabase<HKT, Relations>,
  validate: (value: unknown) => value is T,
  now = Date.now,
) {
  type Transaction = PgAsyncTransaction<HKT, Relations>;

  // Serialize Hub session insertion and logout for the same issuer, even across processes.
  async function lockIssuer(tx: Transaction, issuer: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"csk-auth:" + issuer}, 0))`,
    );
  }

  const store: SessionStore<T> = {
    async insert(tokenDigest, session) {
      if (
        !validDigest(tokenDigest) ||
        !validate(session.data) ||
        session.data == null ||
        !Number.isSafeInteger(session.issuedAt) ||
        !Number.isSafeInteger(session.expiresAt) ||
        session.issuedAt > now() ||
        session.expiresAt <= Math.max(session.issuedAt, now())
      )
        throw Error("Invalid auth session");
      const { identity } = session;
      const row = {
        tokenDigest,
        data: session.data,
        issuer: identity?.issuer ?? null,
        subject: identity?.subject ?? null,
        sid: identity?.sid ?? null,
        issuedAt: new Date(session.issuedAt),
        expiresAt: new Date(session.expiresAt),
      };
      if (!identity) {
        await db.insert(authSessions).values(row);
        return;
      }
      await db.transaction(async (tx) => {
        await lockIssuer(tx, identity.issuer);
        if (session.expiresAt <= now()) throw Error("Expired auth session");
        const [revoked] = await tx
          .select({ issuer: logoutEvents.issuer })
          .from(logoutEvents)
          .where(
            and(
              eq(logoutEvents.issuer, identity.issuer),
              // Logout iat has second precision: include the whole issuance second.
              gte(
                logoutEvents.issuedAt,
                new Date(Math.floor(session.issuedAt / 1000) * 1000),
              ),
              or(
                isNull(logoutEvents.subject),
                eq(logoutEvents.subject, identity.subject),
              ),
              identity.sid
                ? or(
                    isNull(logoutEvents.sid),
                    eq(logoutEvents.sid, identity.sid),
                  )
                : isNull(logoutEvents.sid),
              gt(logoutEvents.expiresAt, new Date(now())),
            ),
          )
          .limit(1);
        if (revoked) throw Error("Hub session logged out");
        await tx.insert(authSessions).values(row);
      });
    },
    async find(tokenDigest) {
      if (!validDigest(tokenDigest)) return undefined;
      const at = new Date(now());
      const [row] = await db
        .select()
        .from(authSessions)
        .where(
          and(
            eq(authSessions.tokenDigest, tokenDigest),
            lte(authSessions.issuedAt, at),
            gt(authSessions.expiresAt, at),
          ),
        );
      if (
        !row ||
        !validate(row.data) ||
        row.data == null ||
        row.expiresAt.getTime() <= now()
      )
        return undefined;
      return {
        data: row.data,
        ...(row.issuer && row.subject
          ? {
              identity: {
                issuer: row.issuer,
                subject: row.subject,
                ...(row.sid ? { sid: row.sid } : {}),
              },
            }
          : {}),
        issuedAt: row.issuedAt.getTime(),
        expiresAt: row.expiresAt.getTime(),
      };
    },
    async delete(tokenDigest) {
      if (validDigest(tokenDigest))
        await db
          .delete(authSessions)
          .where(eq(authSessions.tokenDigest, tokenDigest));
    },
    /** Accept only events produced by the application's verified logout-token handler. */
    async revokeFromHub(event: LogoutEvent) {
      logoutEventExpiry(event, now());
      await db.transaction(async (tx) => {
        await lockIssuer(tx, event.issuer);
        const expiresAt = logoutEventExpiry(event, now());
        const [recorded] = await tx
          .insert(logoutEvents)
          .values({
            issuer: event.issuer,
            jtiDigest: sessionDigest(event.jti),
            subject: event.subject ?? null,
            sid: event.sid ?? null,
            issuedAt: new Date(event.issuedAt),
            expiresAt: new Date(expiresAt),
          })
          .onConflictDoNothing()
          .returning({ issuer: logoutEvents.issuer });
        if (!recorded) return;
        await tx
          .delete(authSessions)
          .where(
            and(
              eq(authSessions.issuer, event.issuer),
              event.subject === undefined
                ? undefined
                : eq(authSessions.subject, event.subject),
              event.sid === undefined
                ? undefined
                : eq(authSessions.sid, event.sid),
              lt(authSessions.issuedAt, new Date(event.issuedAt + 1000)),
            ),
          );
      });
    },
  };

  async function consumeLogin(digest: string, expiresAt: number) {
    const at = now();
    if (
      !validDigest(digest) ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= at ||
      expiresAt > at + loginLifetimeMs
    )
      return false;
    const [recorded] = await db
      .insert(consumedLogins)
      .values({ digest, expiresAt: new Date(expiresAt) })
      .onConflictDoNothing()
      .returning({ digest: consumedLogins.digest });
    return !!recorded && expiresAt > now();
  }

  async function cleanup() {
    const at = new Date(now());
    const sessions = await db
      .delete(authSessions)
      .where(lte(authSessions.expiresAt, at))
      .returning({ digest: authSessions.tokenDigest });
    const logins = await db
      .delete(consumedLogins)
      .where(lte(consumedLogins.expiresAt, at))
      .returning({ digest: consumedLogins.digest });
    const logouts = await db
      .delete(logoutEvents)
      .where(lte(logoutEvents.expiresAt, at))
      .returning({ digest: logoutEvents.jtiDigest });
    return {
      sessions: sessions.length,
      logins: logins.length,
      logouts: logouts.length,
    };
  }

  return { ...store, consumeLogin, cleanup };
}
