import { createMail, type SendMail } from "@chalmers-choir/mail";
import assert from "node:assert/strict";

const mail = createMail({
  env: {
    EMAIL_MODE: "smtp",
    SMTP_HOST: "mailpit",
    SMTP_PORT: "1025",
    SMTP_TLS: "plaintext",
    SMTP_FROM: "Choir <sender@example.test>",
  },
  transport: {
    async verify() {
      return true;
    },
    async sendMail({ to, from }) {
      assert.equal(from, "Choir <sender@example.test>");
      return { accepted: [to], rejected: [], messageId: "test" };
    },
  },
});
assert(mail.enabled);
await mail.verify();
const send: SendMail = mail.send;
assert.equal(
  (await send({ to: "member@example.test", subject: "Welcome", text: "Hello" }))
    .messageId,
  "test",
);
