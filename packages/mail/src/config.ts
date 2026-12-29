import parse from "nodemailer/lib/addressparser";
import { isIP } from "node:net";

export function mailbox(value: string) {
  if (/[\r\n]/.test(value)) return false;
  const addresses = parse(value);
  const first = addresses[0];
  return (
    addresses.length === 1 &&
    first &&
    "address" in first &&
    /^[^\s@<>]+@[^\s@<>]+$/.test(first.address ?? "")
  );
}

export function settings(env: Record<string, string | undefined>) {
  const mode = env.EMAIL_MODE?.trim() || "log";
  if (mode === "log") return null;
  if (mode !== "smtp") throw new Error("EMAIL_MODE must be smtp or log");
  const host = env.SMTP_HOST?.trim();
  const rawPort = env.SMTP_PORT?.trim() ?? "";
  const port = Number(rawPort);
  const from = env.SMTP_FROM?.trim();
  if (
    !host ||
    !(
      isIP(host) ||
      (host.length <= 253 &&
        host
          .split(".")
          .every((label) =>
            /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
          ))
    )
  )
    throw new Error("SMTP_HOST must be a hostname or IP address");
  if (!/^\d+$/.test(rawPort) || port < 1 || port > 65535)
    throw new Error("SMTP_PORT must be between 1 and 65535");
  if (!from || !mailbox(from)) throw new Error("SMTP_FROM must be one mailbox");
  const user = env.SMTP_USERNAME?.trim();
  const pass = env.SMTP_PASSWORD;
  if (Boolean(user) !== Boolean(pass) || (pass && !pass.trim()))
    throw new Error("Set both SMTP_USERNAME and SMTP_PASSWORD or neither");
  const auth = user && pass ? { user, pass } : undefined;
  const tls = env.SMTP_TLS?.trim() || (port === 465 ? "implicit" : "starttls");
  if (tls !== "implicit" && tls !== "starttls" && tls !== "plaintext")
    throw new Error("Invalid SMTP_TLS policy");
  if (
    tls === "plaintext" &&
    (auth ||
      port !== 1025 ||
      !["mailpit", "localhost", "127.0.0.1", "::1"].includes(host))
  )
    throw new Error(
      "SMTP_TLS=plaintext requires credential-free Mailpit on port 1025",
    );
  return {
    from,
    options: {
      host,
      port,
      auth,
      secure: tls === "implicit",
      requireTLS: tls === "starttls",
      ignoreTLS: tls === "plaintext",
      forceAuth: !!auth,
      disableFileAccess: true,
      disableUrlAccess: true,
      dnsTimeout: 15000,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    },
  };
}
