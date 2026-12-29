type Category =
  | "invalid_message"
  | "temporarily_rejected"
  | "recipient_rejected"
  | "message_rejected"
  | "authentication"
  | "connection"
  | "timeout"
  | "unknown";

export class MailError extends Error {
  readonly transient: boolean;
  constructor(readonly category: Category) {
    super("Mail delivery failed: " + category);
    this.name = "MailError";
    this.transient = [
      "temporarily_rejected",
      "connection",
      "timeout",
      "unknown",
    ].includes(category);
  }
}

// Server responses can quote addresses and message contents. Never retain the cause.
export function failure(error: unknown) {
  const { code, responseCode, command } = (error ?? {}) as {
    code?: unknown;
    responseCode?: unknown;
    command?: unknown;
  };
  if (
    typeof responseCode === "number" &&
    responseCode >= 400 &&
    responseCode < 500
  )
    return new MailError("temporarily_rejected");
  if (code === "ETLS" || command === "STARTTLS")
    return new MailError("connection");
  if (code === "EAUTH" || code === "ENOAUTH" || code === "EOAUTH2")
    return new MailError("authentication");
  if (code === "EENVELOPE" || command === "RCPT TO")
    return new MailError("recipient_rejected");
  if (
    code === "EMESSAGE" ||
    (typeof responseCode === "number" && responseCode >= 500)
  )
    return new MailError("message_rejected");
  if (code === "ETIMEDOUT") return new MailError("timeout");
  if (
    typeof code === "string" &&
    [
      "ECONNECTION",
      "ESOCKET",
      "EDNS",
      "EPROTOCOL",
      "ECONNREFUSED",
      "ECONNRESET",
    ].includes(code)
  )
    return new MailError("connection");
  return new MailError("unknown");
}
