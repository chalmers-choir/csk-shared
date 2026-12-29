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

export type SendMail = (message: Message) => Promise<{ messageId: string }>;

export type Mail =
  | { enabled: false }
  | {
      enabled: true;
      verify(): Promise<void>;
      send: SendMail;
      sendBatch(
        messages: readonly Message[],
        concurrency?: number,
      ): Promise<PromiseSettledResult<{ messageId: string }>[]>;
    };

export function createMail({
  env = process.env,
  transport,
}: {
  env?: Record<string, string | undefined>;
  transport?: MailTransport;
} = {}): Mail {
  const config = settings(env);
  if (!config) return { enabled: false };
  const { from, options } = config;
  const client = transport ?? smtp(options);
  const send: SendMail = async ({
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
    return { messageId: info.messageId };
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
    async sendBatch(messages, concurrency = 5) {
      if (!Number.isSafeInteger(concurrency) || concurrency < 1)
        throw new RangeError("Expected positive integer concurrency");
      const results: PromiseSettledResult<{ messageId: string }>[] = [];
      for (let i = 0; i < messages.length; i += concurrency) {
        results.push(
          ...(await Promise.allSettled(
            messages.slice(i, i + concurrency).map(send),
          )),
        );
      }
      return results;
    },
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
