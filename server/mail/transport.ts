import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import nodemailer, { type SendMailOptions, type SMTPTransportOptions } from "nodemailer";
import { normalizeEmail } from "#shared/accounts.ts";
import { DEVELOPMENT_MAIL_FROM, hasEmail, type Config } from "../config.ts";
import type { EmailText } from "./texts.ts";

/**
 * How an email leaves the server (docs/design/m1-accounts.md, section 5):
 * nodemailer's SMTP transport to SMTP_HOST, through squid's strict port,
 * or with DEV_MAIL_DIR a file per email instead.
 */

/** One email, to an address in normalizeEmail()'s form. */
export type OutgoingMail = { to: string; email: EmailText };

export interface MailTransport {
  /** Resolves once the relay took the email, or the file is written. A refusal rejects. */
  send(mail: OutgoingMail): Promise<void>;
  close(): void;
}

/** How long the TCP connect and the relay's greeting may take, the proxy's CONNECT included. */
export const CONNECT_MS = 10_000;
/** How long the connection may sit idle once open. */
export const SOCKET_MS = 30_000;
/**
 * How long one send may take in all. The socket's own limit counts only
 * silence, so a relay that sends a byte now and then could otherwise hold
 * the queue's one worker for as long as it liked.
 */
export const SEND_MS = 60_000;

/**
 * The SMTP transport's settings. Port 465 is TLS from the start and 587
 * must upgrade with STARTTLS, so no email or login ever crosses the network
 * in the clear, and the relay's certificate is always checked against
 * SMTP_HOST, which config.ts makes sure is a name. nodemailer's logger and
 * debug output stay off, since its debug output holds the SMTP login.
 *
 * The proxy is the strict egress port. nodemailer opens a `CONNECT` tunnel
 * to it naming SMTP_HOST, and squid allows that name on ports 465 and 587
 * only (docker/squid.conf). Development without squid connects directly.
 */
export function smtpOptions(config: Pick<Config, "SMTP_HOST" | "SMTP_PORT" | "SMTP_USER" | "SMTP_PASSWORD" | "EGRESS_STRICT_PROXY" | "publicOrigin">): SMTPTransportOptions {
  if (config.SMTP_HOST === undefined) throw new Error("smtpOptions needs SMTP_HOST");
  const secure = config.SMTP_PORT === 465;
  return {
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure,
    requireTLS: !secure,
    tls: { rejectUnauthorized: true, servername: config.SMTP_HOST },
    ...(config.SMTP_USER !== undefined && config.SMTP_PASSWORD !== undefined ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } } : {}),
    ...(config.EGRESS_STRICT_PROXY !== undefined ? { proxy: config.EGRESS_STRICT_PROXY } : {}),
    // The EHLO name. nodemailer's default is the machine's host name, which
    // in a container is its ID.
    name: new URL(config.publicOrigin).hostname,
    connectionTimeout: CONNECT_MS,
    greetingTimeout: CONNECT_MS,
    socketTimeout: SOCKET_MS,
    logger: false,
    debug: false,
    // Every email is plain text built here, so nothing should ever read a
    // file or fetch a URL for one.
    disableFileAccess: true,
    disableUrlAccess: true,
  };
}

/**
 * The message fields. `to` and `from` are address objects, never strings,
 * since nodemailer reads a string as a list of addresses. The address is
 * checked to be in normalizeEmail()'s form again here, so nothing but one
 * plain address ever reaches nodemailer, whatever a caller passes.
 */
export function messageOf(config: Pick<Config, "SMTP_FROM">, mail: OutgoingMail): SendMailOptions {
  if (normalizeEmail(mail.to) !== mail.to) throw new Error("an email goes to one address in normalizeEmail()'s form");
  return {
    from: { name: "Raccoon Hoard", address: config.SMTP_FROM ?? DEVELOPMENT_MAIL_FROM },
    to: { name: "", address: mail.to },
    subject: mail.email.subject,
    text: mail.email.text,
  };
}

/** The relay's three-digit answer to a refused send, the only part of its error a log line may hold. Its text can quote the address. */
export function responseCodeOf(err: unknown): number | undefined {
  const code = typeof err === "object" && err !== null ? (err as { responseCode?: unknown }).responseCode : undefined;
  return typeof code === "number" && Number.isInteger(code) && code >= 200 && code <= 599 ? code : undefined;
}

/** The transport this server's settings call for, or null on a server without email. */
export function createMailTransport(config: Config): MailTransport | null {
  if (!hasEmail(config)) return null;
  if (config.DEV_MAIL_DIR !== undefined) return devMailDir(config, config.DEV_MAIL_DIR);
  return smtpTransport(config, smtpOptions(config));
}

/** nodemailer's SMTP transport with these options, each send bounded by `sendMs`. Tests pass a stub relay's certificate and a shorter bound. */
export function smtpTransport(config: Pick<Config, "SMTP_FROM">, options: SMTPTransportOptions, sendMs: number = SEND_MS): MailTransport {
  const transport = nodemailer.createTransport(options);
  return {
    async send(mail) {
      await transport.sendMail({ ...messageOf(config, mail), signal: AbortSignal.timeout(sendMs) });
    },
    close: () => transport.close(),
  };
}

/**
 * Each email as a JSON file of nodemailer's message fields, named so the
 * files sort in the order they were written. Development and tests read
 * the links from them, which the quoted-printable encoding of a real
 * message would break across lines. The files hold live links, so the
 * folder it makes and every file are its user's alone, whatever the
 * umask, as a folder under a shared `/tmp` needs.
 *
 * Each file is written under a name that does not end in `.json` and then
 * renamed, which is atomic within a folder, so a reader that polls the
 * folder for `.json` files never meets one half written.
 */
function devMailDir(config: Config, dir: string): MailTransport {
  const transport = nodemailer.createTransport({ jsonTransport: true, disableFileAccess: true, disableUrlAccess: true });
  let written = 0;
  return {
    async send(mail) {
      const info = await transport.sendMail(messageOf(config, mail));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const name = `${Date.now()}-${String(++written).padStart(6, "0")}-${randomUUID()}.json`;
      const partial = path.join(dir, `${name}.part`);
      await writeFile(partial, `${info.message}\n`, { flag: "wx", mode: 0o600 });
      await rename(partial, path.join(dir, name));
    },
    close: () => transport.close(),
  };
}

/**
 * A failed send in words for the owner's terminal (the admin command's
 * `test-email`), from nodemailer's error code and the relay's response
 * code. Never the error's own text, which quotes what the relay said: an
 * address, and from some relays the login.
 */
export function describeSendFailure(err: unknown, config: Pick<Config, "SMTP_HOST" | "SMTP_PORT">): string {
  const responseCode = responseCodeOf(err);
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  const answer = responseCode === undefined ? "" : ` (${responseCode})`;
  const relay = `${config.SMTP_HOST ?? "the relay"} on port ${config.SMTP_PORT}`;
  switch (code) {
    case "EAUTH":
    case "ENOAUTH":
      return `The relay refused the login${answer}. Check SMTP_USER and SMTP_PASSWORD.`;
    case "EENVELOPE":
      return `The relay refused the sender or the recipient${answer}. Check SMTP_FROM, and that the relay sends mail from that address.`;
    case "EMESSAGE":
      return `The relay refused the email${answer}.`;
    case "EPROXY":
      return `The egress proxy refused the connection to ${relay}. It allows SMTP_HOST on ports 465 and 587 only, and never a private address, so a relay on your network or on this host is refused.`;
    case "ETLS":
    case "EREQUIRETLS":
      return `TLS with ${relay} failed${answer}. Its certificate must be valid for SMTP_HOST, and on port 587 the relay must offer STARTTLS.`;
    case "ECONNECTION":
    case "ETIMEDOUT":
    case "ESOCKET":
    case "EDNS":
    case "EABORT":
    case "AbortError":
      return `Couldn't reach ${relay}, or it stopped answering. Check SMTP_HOST and SMTP_PORT, and that the egress proxy is running.`;
    default:
      return `The send failed${answer}.`;
  }
}
