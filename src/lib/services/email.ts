import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import nodemailer, { type SendMailOptions } from "nodemailer";
import { Resend } from "resend";

import { getSettings } from "../settings.ts";
import { type EmailTemplateKind } from "../types/domain.ts";
import {
  getEnv,
  isLocalDeployment,
  readEnv,
  type EnvSource,
} from "../utils/env.ts";
import { buildEmailAddresses, type EmailAddresses } from "./email-addresses.ts";
import { CAPTURED_MESSAGE_ID_PREFIX } from "./captured-email.ts";
import {
  assertServiceConfig,
  ServiceConfigurationError,
} from "./service-config.ts";

// The addresses mail is sent from and replied to are not needed here: they
// come from RESEND_FROM_EMAIL and SUPPORT_EMAIL when those are set, and from
// the install's settings otherwise, and are looked up when a message is sent.
const EMAIL_ENV_KEYS = ["RESEND_API_KEY"] as const;

const DEFAULT_CAPTURE_DIR = ".data/outbox";
const DEFAULT_CAPTURE_SENDER_ADDRESS = "dev@signudoc.localhost";

export type EmailDriver = "capture" | "resend" | "smtp";

/**
 * What the SMTP driver needs. Every SMTP server is different, so nothing
 * here is checked against the server until a message is sent (or the
 * administrator opens Email setup, which logs in to check).
 */
export type SmtpConfig = {
  /** SMTP_FROM_EMAIL, which wins over the address saved in Settings. */
  fromAddress: string | null;
  host: string;
  password: string;
  port: number;
  /** True for implicit TLS (port 465); false starts plain and requires STARTTLS. */
  secure: boolean;
  user: string;
};

/** The variables an SMTP install must set. */
export const SMTP_ENV_KEYS = [
  "SMTP_HOST",
  "SMTP_USER",
  "SMTP_PASSWORD",
] as const;

const DEFAULT_SMTP_PORT = 465;

/**
 * The SMTP settings in the environment, or null when SMTP_HOST is not set.
 * Throws when a value is set but cannot be used, so a typo is reported
 * instead of mail quietly going nowhere.
 */
export function readSmtpConfig(
  env: EnvSource = process.env,
): SmtpConfig | null {
  const host = readEnv(env, "SMTP_HOST");

  if (!host) {
    return null;
  }

  assertServiceConfig("email", SMTP_ENV_KEYS, env);

  const portValue = readEnv(env, "SMTP_PORT");
  const port = portValue ? Number(portValue) : DEFAULT_SMTP_PORT;

  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`SMTP_PORT "${portValue}" is not a port number.`);
  }

  const secureValue = readEnv(env, "SMTP_SECURE")?.toLowerCase();
  let secure: boolean;

  if (secureValue === undefined) {
    secure = port === 465;
  } else if (["1", "true", "yes"].includes(secureValue)) {
    secure = true;
  } else if (["0", "false", "no"].includes(secureValue)) {
    secure = false;
  } else {
    throw new Error(
      `SMTP_SECURE "${secureValue}" should be true (TLS from the start, port 465) or false (STARTTLS, port 587).`,
    );
  }

  return {
    fromAddress: readEnv(env, "SMTP_FROM_EMAIL") ?? null,
    host,
    // Only the user name is ever logged or shown; never the password.
    password: env.SMTP_PASSWORD ?? "",
    port,
    secure,
    user: readEnv(env, "SMTP_USER")!,
  };
}

/** The settings the From address is worked out from, with SMTP's own say. */
export function applySmtpSender<T extends { senderAddress: string | null }>(
  settings: T,
  config: SmtpConfig,
): T {
  return {
    ...settings,
    senderAddress: config.fromAddress ?? settings.senderAddress,
  };
}

/** A nodemailer transport for this config. Replaced by a fake in tests. */
export type SmtpTransport = {
  sendMail(message: SendMailOptions): Promise<{
    accepted?: Array<string | { address: string }>;
    messageId?: string;
    rejected?: Array<string | { address: string }>;
  }>;
  verify(): Promise<unknown>;
};

const SMTP_TIMEOUT_MS = 20_000;

export function createSmtpTransport(config: SmtpConfig): SmtpTransport {
  return nodemailer.createTransport({
    auth: { pass: config.password, user: config.user },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    host: config.host,
    port: config.port,
    // Without implicit TLS, refuse to send unless the server upgrades the
    // connection: the password and the documents never go out in the clear.
    requireTLS: !config.secure,
    secure: config.secure,
    socketTimeout: SMTP_TIMEOUT_MS * 3,
  });
}

export type EmailAttachment = {
  content: Uint8Array;
  contentType: string;
  filename: string;
};

/**
 * Resend accepts up to 40 MB per message once attachments are base64
 * encoded, which makes them a third larger. Above this the message goes out
 * with links only.
 */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export function fitsAsAttachments(
  attachments: readonly EmailAttachment[],
): boolean {
  return (
    attachments.reduce((total, item) => total + item.content.byteLength, 0) <=
    MAX_ATTACHMENT_BYTES
  );
}

export type TransactionalEmailMessage = {
  /** Not allowed in sendBatch: Resend's batch endpoint takes none. */
  attachments?: EmailAttachment[];
  htmlBody?: string;
  replyTo?: string;
  subject: string;
  template: EmailTemplateKind;
  textBody: string;
  to: string;
};

export type EmailDeliveryResult = {
  accepted: string[];
  messageId?: string;
  rejected: string[];
};

export type EmailSendOptions = {
  idempotencyKey?: string;
};

type CreateEmailServiceOptions = {
  env?: EnvSource;
  /** Replaced in tests, where there is no database to read settings from. */
  resolveAddresses?: () => Promise<EmailAddresses>;
  resendClient?: Resend;
  /** Replaced in tests, where there is no mail server. */
  smtpTransport?: SmtpTransport;
  /** Replaced in tests, so that they do not really wait. */
  wait?: (milliseconds: number) => Promise<void>;
};

/** How often a message Resend turned away for rate is tried again. */
const RATE_LIMIT_RETRIES = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000;
const MAX_RATE_LIMIT_WAIT_MS = 5_000;

type ResendResult = {
  error: { name: string } | null;
  headers: Record<string, string> | null;
};

function rateLimitWaitMs(headers: Record<string, string> | null): number {
  const seconds = Number(headers?.["retry-after"]);

  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RATE_LIMIT_WAIT_MS)
    : DEFAULT_RATE_LIMIT_WAIT_MS;
}

/**
 * Resend allows a team so many requests a second, across everything that
 * uses its key. A request over that is refused, not queued, so the message
 * would be lost: a signer would never get their copy. It is tried again
 * after the wait Resend names. A used-up daily or monthly quota is also a
 * 429, and is not retried: a second's wait does not bring it back.
 */
async function sendWithinRateLimit<T extends ResendResult>(
  request: () => Promise<T>,
  wait: (milliseconds: number) => Promise<void>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await request();

    if (
      result.error?.name !== "rate_limit_exceeded" ||
      attempt >= RATE_LIMIT_RETRIES
    ) {
      return result;
    }

    await wait(rateLimitWaitMs(result.headers));
  }
}

function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function getResendErrorMessage(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }

  return "Email delivery failed.";
}

function buildResendOptions(options?: EmailSendOptions) {
  return options?.idempotencyKey
    ? {
        idempotencyKey: options.idempotencyKey,
      }
    : undefined;
}

function buildResendPayload(
  message: TransactionalEmailMessage,
  config: EmailAddresses,
) {
  return {
    ...(message.attachments?.length
      ? {
          attachments: message.attachments.map((attachment) => ({
            content: Buffer.from(attachment.content),
            contentType: attachment.contentType,
            filename: attachment.filename,
          })),
        }
      : {}),
    from: config.senderAddress,
    html: message.htmlBody,
    replyTo: message.replyTo ?? config.supportAddress ?? undefined,
    subject: message.subject,
    tags: [
      {
        name: "category",
        value: message.template,
      },
    ],
    text: message.textBody,
    to: [message.to],
  };
}

export interface EmailService {
  send(
    message: TransactionalEmailMessage,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult>;
  sendBatch(
    messages: readonly TransactionalEmailMessage[],
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult[]>;
}

export function resolveEmailDriver(env: EnvSource = process.env): EmailDriver {
  const configuredDriver = env.EMAIL_DRIVER?.trim().toLowerCase();

  if (!configuredDriver) {
    // An install that sets up an SMTP server means to send with it.
    return readEnv(env, "SMTP_HOST") ? "smtp" : "resend";
  }

  if (
    configuredDriver === "capture" ||
    configuredDriver === "resend" ||
    configuredDriver === "smtp"
  ) {
    return configuredDriver;
  }

  throw new Error(
    `Unknown EMAIL_DRIVER "${configuredDriver}". Use "resend", "smtp" or "capture".`,
  );
}

export const CAPTURE_IN_PRODUCTION_ERROR_MESSAGE =
  "EMAIL_DRIVER=capture drops every email and cannot be used in production.";

/**
 * Whether EMAIL_DRIVER=capture may be used in this deployment.
 * Allowed in development, and for a production build that is being run on
 * localhost (which is what the end-to-end test does). Never on Vercel or on
 * a deployed production site, because it drops every email.
 */
export function isCaptureEmailDriverAllowed(
  env: EnvSource = process.env,
): boolean {
  if (readEnv(env, "VERCEL") === "1") {
    return false;
  }

  if (env.NODE_ENV !== "production") {
    return true;
  }

  try {
    return isLocalDeployment(env);
  } catch {
    return false;
  }
}

/**
 * Development and test driver: nothing is sent. Each message is written as a
 * JSON file so a person (or the end-to-end test) can read the links in it.
 */
function createCaptureEmailService(
  env: EnvSource,
  resolveAddresses: () => Promise<EmailAddresses>,
): EmailService {
  if (!isCaptureEmailDriverAllowed(env)) {
    throw new Error(CAPTURE_IN_PRODUCTION_ERROR_MESSAGE);
  }

  // The comment stops Turbopack from tracing the whole project into the
  // server bundle because of a path it cannot analyse.
  const captureDir = path.resolve(
    /*turbopackIgnore: true*/ env.EMAIL_CAPTURE_DIR?.trim() ||
      DEFAULT_CAPTURE_DIR,
  );

  async function capture(
    message: TransactionalEmailMessage,
  ): Promise<EmailDeliveryResult> {
    const config = await resolveAddresses();
    const messageId = `${CAPTURED_MESSAGE_ID_PREFIX}${randomUUID()}`;
    const filePath = path.join(
      /*turbopackIgnore: true*/ captureDir,
      `${String(Date.now())}-${messageId}.json`,
    );

    const temporaryPath = `${filePath}.tmp`;

    // Written under a temporary name and renamed, so anything watching the
    // outbox never reads a half-written file.
    await mkdir(captureDir, { recursive: true });
    await writeFile(
      temporaryPath,
      JSON.stringify(
        {
          ...buildResendPayload({ ...message, attachments: undefined }, config),
          // The files themselves are not written out; their names, sizes
          // and fingerprints are enough to check what would have been sent.
          attachments: message.attachments?.map((attachment) => ({
            bytes: attachment.content.byteLength,
            contentType: attachment.contentType,
            filename: attachment.filename,
            sha256: createHash("sha256")
              .update(attachment.content)
              .digest("hex"),
          })),
          capturedAt: new Date().toISOString(),
          messageId,
          template: message.template,
        },
        null,
        2,
      ),
    );
    await rename(temporaryPath, filePath);
    console.info(
      `[email:capture] ${message.template} to ${message.to} -> ${filePath}`,
    );

    return {
      accepted: [message.to],
      messageId,
      rejected: [],
    };
  }

  return {
    send: (message) => capture(message),
    async sendBatch(messages) {
      const results: EmailDeliveryResult[] = [];

      for (const message of messages) {
        results.push(await capture(message));
      }

      return results;
    },
  };
}

/** The addresses this install sends from, as configured right now. */
export async function resolveEmailAddresses(
  env: EnvSource = process.env,
): Promise<EmailAddresses> {
  const settings = await getSettings(env);
  const driver = resolveEmailDriver(env);

  if (driver === "smtp") {
    const smtp = readSmtpConfig(env);

    if (smtp) {
      // Most SMTP servers only let an account send as itself, so its own
      // address is the fallback rather than Resend's test sender.
      return buildEmailAddresses(applySmtpSender(settings, smtp), smtp.user);
    }
  }

  return driver === "capture" && isCaptureEmailDriverAllowed(env)
    ? buildEmailAddresses(settings, DEFAULT_CAPTURE_SENDER_ADDRESS)
    : buildEmailAddresses(settings);
}

/** What a sender is told when an action needs email and none is connected. */
export const EMAIL_NOT_CONNECTED_MESSAGE =
  "Email is not set up yet, so signers can't be emailed. An administrator can finish email setup in Settings, Organization.";

/**
 * Whether an error is createEmailService's refusal for a missing provider
 * key: a known setup state, not a server failure (issue #53).
 */
export function isEmailNotConnectedError(error: unknown): boolean {
  return (
    error instanceof ServiceConfigurationError &&
    error.message.startsWith("email service ")
  );
}

/**
 * Whether this install has an email provider to send with. Without one,
 * a flow that would tell someone to check their inbox says that email is
 * not set up instead (issue #95).
 */
export function canSendEmail(env: EnvSource = process.env): boolean {
  try {
    createEmailService({ env });
    return true;
  } catch {
    // No provider key, or a driver this deployment cannot use: either way
    // nothing would be sent.
    return false;
  }
}

/**
 * An email service that is only built when a message is first sent. A flow
 * that sends email as a side effect after saving its own work (a signer
 * finishing or declining) uses it, so a missing provider key fails the
 * send, which that flow already logs and survives, instead of the whole
 * request (issue #96).
 */
export function createLazyEmailService(
  create: () => EmailService = () => createEmailService(),
): EmailService {
  let service: EmailService | undefined;
  const resolve = () => (service ??= create());

  return {
    send: async (message, options) => resolve().send(message, options),
    sendBatch: async (messages, options) =>
      resolve().sendBatch(messages, options),
  };
}

function toAddressList(
  values: Array<string | { address: string }> | undefined,
): string[] {
  return (values ?? []).map((value) =>
    typeof value === "string" ? value : value.address,
  );
}

/**
 * Sends through the install's own SMTP server. There is no batch call in
 * SMTP, so a batch goes out one message at a time over the same settings.
 */
function createSmtpEmailService(
  config: SmtpConfig,
  resolveAddresses: () => Promise<EmailAddresses>,
  transport: SmtpTransport,
): EmailService {
  async function deliver(
    message: TransactionalEmailMessage,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult> {
    const addresses = await resolveAddresses();
    const payload = buildResendPayload(message, addresses);
    const info = await transport.sendMail({
      attachments: message.attachments?.map((attachment) => ({
        content: Buffer.from(attachment.content),
        contentType: attachment.contentType,
        filename: attachment.filename,
      })),
      // Many SMTP servers refuse mail whose envelope sender is not the
      // account that logged in, whatever the From header says.
      envelope: { from: config.user, to: [message.to] },
      from: payload.from,
      headers: {
        "X-SignuDoc-Category": message.template,
        ...(options?.idempotencyKey
          ? { "X-SignuDoc-Idempotency-Key": options.idempotencyKey }
          : {}),
      },
      html: payload.html,
      replyTo: payload.replyTo,
      subject: payload.subject,
      text: payload.text,
      to: message.to,
    });
    const rejected = toAddressList(info.rejected);

    if (rejected.length > 0) {
      throw new Error(`The mail server refused ${rejected.join(", ")}.`);
    }

    return {
      accepted: toAddressList(info.accepted),
      messageId: info.messageId,
      rejected,
    };
  }

  return {
    send: (message, options) => deliver(message, options),
    async sendBatch(messages, options) {
      if (messages.some((message) => message.attachments?.length)) {
        throw new Error("Messages with attachments must be sent one by one.");
      }

      const results: EmailDeliveryResult[] = [];

      for (const [index, message] of messages.entries()) {
        results.push(
          await deliver(
            message,
            options?.idempotencyKey
              ? { idempotencyKey: `${options.idempotencyKey}:${index}` }
              : undefined,
          ),
        );
      }

      return results;
    },
  };
}

export function createEmailService({
  env = process.env,
  resolveAddresses = () => resolveEmailAddresses(env),
  resendClient,
  smtpTransport,
  wait = waitFor,
}: CreateEmailServiceOptions = {}): EmailService {
  if (!resendClient && resolveEmailDriver(env) === "capture") {
    return createCaptureEmailService(env, resolveAddresses);
  }

  if (!resendClient && resolveEmailDriver(env) === "smtp") {
    const config = readSmtpConfig(env);

    if (!config) {
      throw new ServiceConfigurationError("email", SMTP_ENV_KEYS);
    }

    return createSmtpEmailService(
      config,
      resolveAddresses,
      smtpTransport ?? createSmtpTransport(config),
    );
  }

  if (!resendClient) {
    assertServiceConfig("email", EMAIL_ENV_KEYS, env);
  }

  const client = resendClient ?? new Resend(getEnv(env).email.apiKey!);

  return {
    async send(message, options) {
      const config = await resolveAddresses();
      const { data, error } = await sendWithinRateLimit(
        () =>
          client.emails.send(
            buildResendPayload(message, config),
            buildResendOptions(options),
          ),
        wait,
      );

      if (error) {
        throw new Error(getResendErrorMessage(error));
      }

      return {
        accepted: [message.to],
        messageId: data?.id,
        rejected: [],
      };
    },

    async sendBatch(messages, options) {
      if (messages.length === 0) {
        return [];
      }

      if (messages.some((message) => message.attachments?.length)) {
        throw new Error("Messages with attachments must be sent one by one.");
      }

      const config = await resolveAddresses();
      const { data, error } = await sendWithinRateLimit(
        () =>
          client.batch.send(
            messages.map((message) => buildResendPayload(message, config)),
            buildResendOptions(options),
          ),
        wait,
      );

      if (error) {
        throw new Error(getResendErrorMessage(error));
      }

      return messages.map((message, index) => ({
        accepted: [message.to],
        messageId: data?.data[index]?.id,
        rejected: [],
      }));
    },
  };
}
