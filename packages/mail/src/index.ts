import nodemailer from "nodemailer";
import { mailbox, settings } from "./config";
import { MailError, failure } from "./error";
export { MailError };

export interface Message {
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: readonly {
    filename: string;
    contentType: string;
    content: Uint8Array;
  }[];
}

export interface MailTransport {
  verify(): Promise<boolean>;
  sendMail(message: Message & { from: string }): Promise<{
    messageId: string;
    accepted: readonly unknown[];
    rejected: readonly unknown[];
  }>;
}

type Accepted = { status: "accepted"; messageId: string };
type Disabled = { status: "disabled" };
export type SendResult = Accepted | Disabled;
export type SendMail<T extends SendResult = SendResult> = (
  message: Message,
) => Promise<T>;

interface Sender<T extends SendResult> {
  send: SendMail<T>;
  sendBatch(
    messages: readonly Message[],
    concurrency?: number,
  ): Promise<PromiseSettledResult<T>[]>;
}

export type Mail =
  | (Sender<Disabled> & { enabled: false })
  | (Sender<Accepted> & { enabled: true; verify(): Promise<void> });

function batchSender<T extends SendResult>(
  send: SendMail<T>,
): Sender<T>["sendBatch"] {
  return async (messages, concurrency = 5) => {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      throw new RangeError("Expected positive integer concurrency");
    const results: PromiseSettledResult<T>[] = [];
    for (let i = 0; i < messages.length; i += concurrency) {
      results.push(
        ...(await Promise.allSettled(
          messages.slice(i, i + concurrency).map(send),
        )),
      );
    }
    return results;
  };
}

export function createMail({
  env = process.env,
  transport,
}: {
  env?: Record<string, string | undefined>;
  transport?: MailTransport;
} = {}): Mail {
  const config = settings(env);
  if (!config) {
    const send: SendMail<Disabled> = async () => ({ status: "disabled" });
    return { enabled: false, send, sendBatch: batchSender(send) };
  }
  const { from, options } = config;
  const client = transport ?? smtp(options);
  const send: SendMail<Accepted> = async ({
    to,
    replyTo,
    subject,
    text,
    html,
    attachments,
  }) => {
    if (
      !mailbox(to) ||
      (replyTo !== undefined && !mailbox(replyTo)) ||
      !subject.trim() ||
      /[\r\n]/.test(subject) ||
      !text.trim()
    )
      throw new MailError("invalid_message");
    let info;
    try {
      info = await client.sendMail({
        from,
        to,
        subject,
        text,
        ...(replyTo && { replyTo }),
        ...(html && { html }),
        ...(attachments && { attachments }),
      });
    } catch (error) {
      throw failure(error);
    }
    if (info.rejected.length || !info.accepted.length)
      throw new MailError("recipient_rejected");
    return { status: "accepted", messageId: info.messageId };
  };
  return {
    enabled: true,
    send,
    async verify() {
      try {
        if (!(await client.verify())) throw new Error();
      } catch (error) {
        throw failure(error);
      }
    },
    sendBatch: batchSender(send),
  };
}

function smtp(
  options: NonNullable<ReturnType<typeof settings>>["options"],
): MailTransport {
  const client = nodemailer.createTransport(options);
  return {
    verify: () => client.verify(),
    sendMail: ({ attachments, ...message }) =>
      client.sendMail({
        ...message,
        attachments: attachments?.map(({ filename, contentType, content }) => ({
          filename,
          contentType,
          content: Buffer.from(content),
        })),
      }),
  };
}
