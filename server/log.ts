import type { FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";

/**
 * The server's logger: Fastify's pino with what a log line may carry cut
 * down to what docs/assurance-case.md ("Logs") allows. A request line holds
 * the method, the route's pattern, the client address, and when it ends the
 * status and the time taken. It never holds headers, cookies, bodies or the
 * query string.
 *
 * Beyond that, three layers scrub what code logs by mistake, as a backstop
 * and never the main defense: a field whose name says it holds a secret
 * (a password, token, cookie, authorization header, key or email address)
 * is replaced at any depth, an error keeps only its type, message, code and
 * stack (never a Postgres error's `detail`, which can quote a row), and
 * every finished line has any email address or bearer credential replaced
 * before it is written.
 */

export const REDACTED = "[redacted]";

/**
 * Anything shaped like an email address. The top-level domain must be
 * letters, so a package path in a stack trace (`pg-pool@3.11.0_pg@8.23.1`)
 * reads whole.
 */
const EMAIL = /[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g;

/** The credential after a scheme such as `Bearer` or `Basic`. */
const CREDENTIAL = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;

/**
 * Field names whose values never reach a line, matched on the name with
 * `-` and `_` dropped. Each matches at the end of the name, so `sessionToken`
 * and `userEmail` are scrubbed while `tokenId` and `secretId`, which name a
 * row, stay readable: logs name tokens and secrets by their IDs.
 */
const SECRET_NAME = /(password|passwd|passphrase|secret|secretkey|token|cookie|cookies|setcookie|authorization|apikey|email|emails|emailaddress|credential|credentials)$/i;

const MAX_DEPTH = 8;

export function scrubText(text: string): string {
  return text.replace(EMAIL, REDACTED).replace(CREDENTIAL, (_match, scheme: string) => `${scheme} ${REDACTED}`);
}

export function secretName(name: string): boolean {
  return SECRET_NAME.test(name.replace(/[-_]/g, ""));
}

/** A copy of `value` with every secret field, email address and credential replaced. */
export function scrubValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return scrubText(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) return serializeError(value);
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (seen.has(value) || depth >= MAX_DEPTH) return "[omitted]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) out[key] = secretName(key) ? REDACTED : scrubValue(item, depth + 1, seen);
  return out;
}

/** An error's type, message, code, status and stack, scrubbed. A Postgres error's `detail`, `where` and the rest stay out. */
export function serializeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) return { type: typeof err, message: scrubText(String(err)) };
  const { code, statusCode } = err as Error & { code?: unknown; statusCode?: unknown };
  return {
    type: err.name,
    message: scrubText(err.message),
    ...(typeof code === "string" ? { code } : {}),
    ...(typeof statusCode === "number" ? { statusCode } : {}),
    ...(err.stack ? { stack: scrubText(err.stack) } : {}),
  };
}

/** The request as a line may show it: the route's pattern, or the path without its query when no route matched. */
export function serializeRequest(req: FastifyRequest): Record<string, unknown> {
  const route = req.routeOptions?.url;
  return { method: req.method, url: scrubText(route ?? req.url.split("?")[0] ?? ""), remoteAddress: req.ip };
}

export function serializeResponse(reply: Pick<FastifyReply, "statusCode">): Record<string, unknown> {
  return { statusCode: reply.statusCode };
}

/** Fields pino hands to a serializer of its own, which this file sets. */
const SERIALIZED = new Set(["req", "res", "err"]);

/** Somewhere a line can go: stdout, or a test's capture. */
export type LogDestination = { write(line: string): unknown };

type LoggerOptions = Exclude<NonNullable<FastifyServerOptions["logger"]>, boolean>;

export function loggerOptions(opts: { level: string; destination?: LogDestination }): LoggerOptions {
  const destination = opts.destination ?? process.stdout;
  return {
    level: opts.level,
    // The last layer: whatever reached the line, including a child logger's bindings.
    stream: { write: (line: string) => void destination.write(scrubText(line)) },
    serializers: {
      req: serializeRequest as never,
      res: serializeResponse as never,
      err: serializeError as never,
    },
    formatters: {
      // Runs before the serializers, so the fields they own are left to them.
      log: (object: Record<string, unknown>) => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(object)) out[key] = SERIALIZED.has(key) ? value : secretName(key) ? REDACTED : scrubValue(value);
        return out;
      },
    },
    hooks: {
      // The message and the values a `%s` or `%j` puts in it. A leading
      // object is the line's fields, which the formatter above scrubs.
      logMethod(args, method) {
        const scrubbed = args.map((arg, i) => (typeof arg === "string" ? scrubText(arg) : i === 0 ? arg : scrubValue(arg)));
        method.apply(this, scrubbed as Parameters<typeof method>);
      },
    },
  };
}
