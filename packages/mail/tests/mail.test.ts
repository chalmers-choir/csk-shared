import { expect, test } from "bun:test";
import { createMail, MailError, type MailTransport } from "../src";
import { settings } from "../src/config";

const env = {
  EMAIL_MODE: "smtp",
  SMTP_HOST: "relay.example.test",
  SMTP_PORT: "587",
  SMTP_FROM: "Chalmers Sångkör <sender@example.test>",
};
const message = {
  to: "member@example.test",
  replyTo: "help@example.test",
  subject: "Ticket",
  text: "private link",
  html: "<p>private link</p>",
  attachments: [
    {
      filename: "ticket.pdf",
      contentType: "application/pdf",
      content: new Uint8Array([37, 80, 68, 70]),
    },
  ],
};
const receipt = { accepted: [message.to], rejected: [], messageId: "id" };
function setup(
  sendMail: MailTransport["sendMail"],
  verify: MailTransport["verify"] = async () => true,
) {
  const mail = createMail({ env, transport: { sendMail, verify } });
  if (!mail.enabled) throw Error("Expected sender");
  return mail;
}

test("disabled sends never contact the transport or report acceptance", async () => {
  let calls = 0;
  const transport = {
    async verify() {
      calls++;
      return true;
    },
    async sendMail() {
      calls++;
      return receipt;
    },
  };
  for (const config of [{}, { ...env, EMAIL_MODE: "log" }]) {
    const mail = createMail({ env: config, transport });
    expect(mail.enabled).toBe(false);
    expect(await mail.send(message)).toEqual({ status: "disabled" });
    expect(await mail.sendBatch([message, message])).toEqual([
      { status: "fulfilled", value: { status: "disabled" } },
      { status: "fulfilled", value: { status: "disabled" } },
    ]);
  }
  expect(calls).toBe(0);
});

test("invalid configuration fails before connecting", () => {
  for (const override of [
    { EMAIL_MODE: "other" },
    { SMTP_HOST: "" },
    { SMTP_HOST: "https://example.test" },
    { SMTP_FROM: "bad" },
    { SMTP_FROM: "a@example.test,b@example.test" },
    { SMTP_PORT: "" },
    { SMTP_PORT: "65536" },
    { SMTP_PORT: "1e2" },
    { SMTP_USERNAME: "user" },
    { SMTP_PASSWORD: "secret" },
    { SMTP_TLS: "none" },
    { SMTP_TLS: "plaintext", SMTP_PORT: "1025" },
    {
      SMTP_TLS: "plaintext",
      SMTP_HOST: "mailpit",
      SMTP_PORT: "1025",
      SMTP_USERNAME: "user",
      SMTP_PASSWORD: "secret",
    },
  ]) {
    expect(() => createMail({ env: { ...env, ...override } })).toThrow(
      /EMAIL_MODE|SMTP_/,
    );
  }
});

test("TLS is mandatory for relays, with or without authentication", () => {
  expect(settings(env)?.options).toMatchObject({
    secure: false,
    requireTLS: true,
  });
  expect(
    settings({
      ...env,
      SMTP_PORT: "465",
      SMTP_USERNAME: "user",
      SMTP_PASSWORD: "pass",
    })?.options,
  ).toMatchObject({
    secure: true,
    requireTLS: false,
    forceAuth: true,
    auth: { user: "user", pass: "pass" },
  });
  expect(
    settings({
      ...env,
      SMTP_HOST: "mailpit",
      SMTP_PORT: "1025",
      SMTP_TLS: "plaintext",
    })?.options,
  ).toMatchObject({ secure: false, ignoreTLS: true, auth: undefined });
});

test("preserves message fields and ignores app-specific or transport fields", async () => {
  const seen: unknown[] = [];
  const mail = setup(async (outgoing) => {
    seen.push(outgoing);
    return receipt;
  });
  const ticket = {
    ...message,
    type: "ticket",
    from: "other@example.test",
    bcc: "other@example.test",
  };
  expect(await mail.send(ticket)).toEqual({
    status: "accepted",
    messageId: "id",
  });
  expect(seen).toEqual([{ ...message, from: env.SMTP_FROM }]);
});

test("batch keeps order and failures independent", async () => {
  let calls = 0;
  const mail = setup(async () =>
    ++calls === 1
      ? { ...receipt, accepted: [] }
      : calls === 2
        ? { ...receipt, rejected: ["private"] }
        : receipt,
  );
  const results = await mail.sendBatch(
    [message, { ...message, to: "" }, message, message],
    2,
  );
  expect(
    results.map((r) =>
      r.status === "fulfilled" ? r.value.messageId : r.reason.category,
    ),
  ).toEqual([
    "recipient_rejected",
    "invalid_message",
    "recipient_rejected",
    "id",
  ]);
  expect(calls).toBe(3);
});

test("send and readiness expose only safe retry information", async () => {
  for (const [code, responseCode, category, transient] of [
    ["ETLS", 500, "connection", true],
    ["EAUTH", 535, "authentication", false],
    ["EENVELOPE", 450, "temporarily_rejected", true],
    ["EENVELOPE", 550, "recipient_rejected", false],
    ["ETIMEDOUT", undefined, "timeout", true],
    ["ECONNECTION", undefined, "connection", true],
    ["private", undefined, "unknown", true],
  ] as const) {
    const fail = async () => {
      throw { code, responseCode, command: "private", message: "private" };
    };
    const mail = setup(fail, fail);
    for (const operation of [mail.verify, () => mail.send(message)]) {
      const error = await operation().catch((e) => e);
      expect(error).toBeInstanceOf(MailError);
      expect(error).toMatchObject({ category, transient });
      expect(String(error) + JSON.stringify(error)).not.toContain("private");
    }
  }
});
