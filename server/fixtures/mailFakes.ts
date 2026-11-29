import type { MailLog } from "../mail/queue.ts";
import type { MailTransport, OutgoingMail } from "../mail/transport.ts";

/**
 * Stand-ins for the mail tests (server/mail/*.itest.ts): a log that keeps
 * each line as the queue handed it over, before any scrubbing, so a test
 * sees what the queue itself wrote, and a transport the test drives.
 */

/** Every line, as the queue handed it to the logger, before any scrubbing. */
export class RecordingLog implements MailLog {
  readonly lines: Array<{ level: "info" | "warn" | "error"; msg: string; fields: Record<string, unknown> }> = [];
  info(fields: Record<string, unknown>, msg: string) {
    this.lines.push({ level: "info", msg, fields });
  }
  warn(fields: Record<string, unknown>, msg: string) {
    this.lines.push({ level: "warn", msg, fields });
  }
  error(fields: Record<string, unknown>, msg: string) {
    this.lines.push({ level: "error", msg, fields });
  }
  of(msg: string) {
    return this.lines.filter((l) => l.msg === msg).map((l) => l.fields);
  }
  get text(): string {
    return JSON.stringify(this.lines, (_k, v: unknown) => (v instanceof Error ? { message: v.message, stack: v.stack } : v));
  }
}

/** A transport that holds each send until the test lets it go, or sends at once when `auto` is set. */
export class FakeTransport implements MailTransport {
  readonly sent: OutgoingMail[] = [];
  readonly pending: Array<{ mail: OutgoingMail; resolve: () => void; reject: (err: unknown) => void }> = [];
  inFlight = 0;
  maxInFlight = 0;
  /** Sends at once when set, instead of waiting for release(). */
  auto = false;
  #started: Array<() => void> = [];
  send(mail: OutgoingMail): Promise<void> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    const done = new Promise<void>((resolve, reject) => {
      this.pending.push({ mail, resolve, reject });
    }).finally(() => {
      this.inFlight--;
    });
    for (const wake of this.#started.splice(0)) wake();
    if (this.auto) this.release();
    return done;
  }
  /** Resolves once a send is waiting. */
  async started(): Promise<void> {
    if (this.pending.length > 0) return;
    await new Promise<void>((resolve) => this.#started.push(resolve));
  }
  /** Lets the oldest waiting send finish, or fail with `err`. */
  release(err?: unknown): OutgoingMail | undefined {
    const next = this.pending.shift();
    if (!next) return undefined;
    if (err === undefined) {
      this.sent.push(next.mail);
      next.resolve();
    } else next.reject(err);
    return next.mail;
  }
  close() {}
}
