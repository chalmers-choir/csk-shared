# Mail

Send transactional email from a Bun server. Configure delivery once at startup and pass the sender to features that need it.

## Installation

```sh
bun add @chalmers-choir/mail
```

## Quick start

Run a local capture inbox with Docker.

```sh
docker run --rm -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
```

Put these settings in the server's local `.env`.

```dotenv
EMAIL_MODE=smtp
SMTP_HOST=127.0.0.1
SMTP_PORT=1025
SMTP_TLS=plaintext
SMTP_FROM="Choir <choir@example.test>"
```

Run this example with Bun and open [Mailpit](http://127.0.0.1:8025) to inspect the message.

```ts
import { createMail } from "@chalmers-choir/mail";

const mail = createMail();
await mail.send({
  to: "member@example.test",
  subject: "Rehearsal",
  text: "We start at six.",
});
```

## Usage

Create the client once. Call `mail.send(message)` directly when disabled delivery can be skipped. For queued work, start the worker only if `mail.enabled`. Inside that branch, TypeScript knows that a resolved send means acceptance. Otherwise leave tickets queued. SMTP acceptance does not guarantee inbox delivery.

Keep templates, translations, recipients and retry scheduling in the application. Remove sender configuration from templates. Each `Message` takes one recipient, a subject and a plain text body. Add `html`, `replyTo` or attachments as needed.

```ts
import type { SendMail } from "@chalmers-choir/mail";

async function sendTicket(send: SendMail, to: string, pdf: Uint8Array) {
  return send({
    to,
    replyTo: "support@example.test",
    subject: "Your ticket",
    text: "Your ticket is attached.",
    attachments: [
      { filename: "ticket.pdf", contentType: "application/pdf", content: pdf },
    ],
  });
}
```

## Configuration

`createMail()` reads the process environment. Set these variables in the deployment. Applications need no SMTP configuration code.

- With `EMAIL_MODE=log` or an absent or blank mode, `mail.enabled` is false. Nothing is printed or sent. Other unknown modes throw.
- With `EMAIL_MODE=smtp`, supply `SMTP_HOST`, `SMTP_PORT` and `SMTP_FROM`. Missing or invalid settings stop initialization. Use a sender authorized by your provider, optionally with a display name.
- Set both `SMTP_USERNAME` and `SMTP_PASSWORD` for authentication. Omit both for capture or a relay that authorizes the server by IP.
- `SMTP_TLS` defaults to `implicit` on 465 and mandatory `starttls` elsewhere. Set either explicitly for a custom port. Both verify the server certificate.
- Use `SMTP_TLS=plaintext` only for isolated Mailpit capture without credentials on port 1025. Allowed hosts are `mailpit` on a private container network and loopback (`localhost`, `127.0.0.1`, `::1`). Keep the inbox private. It contains real message bodies and links.

## Reference

- When enabled, `verify()` checks connectivity and any configured login without sending. It cannot verify sender authorization. DNS, connection and greeting each time out after 15 seconds, socket inactivity after 30 seconds.
- `send(message)` resolves with `{ status: "accepted", messageId }` on acceptance or `{ status: "disabled" }` when skipped. On failure, use `MailError.category` and `MailError.transient` for diagnostics and retry decisions. Keep recipient data and message contents out of logs.
- `sendBatch(messages, concurrency = 5)` returns settled results in input order. Disabled batches return a disabled result for each message. A rejection leaves the other sends independent.
- For tests, inject `createMail({ env, transport })` with synthetic SMTP settings and a `MailTransport` fake. Its `verify` resolves to true on success and `sendMail` returns a message ID and accepted and rejected recipient lists.
