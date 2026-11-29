import type { FastifyReply, FastifyRequest, FastifyServerOptions } from "fastify";
import { clientIp } from "./auth/clientIp.ts";

/**
 * The server's logger: Fastify's pino with what a log line may carry cut
 * down to what docs/assurance-case.md ("Logs") allows. A request line holds
 * the method, the route's pattern, the client address, and when it ends the
 * status and the time taken. It never holds headers, cookies, bodies or the
 * query string. The client address is the one the rate limits count
 * (server/auth/clientIp.ts), not Fastify's `req.ip`, which behind the front
 * end is always the front end's own.
 *
 * Beyond that, three layers scrub what code logs by mistake, as a backstop
 * and never the main defense: a field whose name says it holds a secret
 * (a password, token, cookie, authorization header, key or email address)
 * is replaced at any depth, an error keeps only its type, message, code and
 * stack (never a Postgres error's `detail`, which can quote a row), and
 * every finished line is scrubbed again by field name and for email
 * addresses, URL passwords and bearer credentials before it is written.
 * The finished line is the only place a child logger's bindings can be
 * caught: pino resets the bindings formatter on every `child()`.
 *
 * Every pattern runs in time linear in its text, since that text can come
 * from anyone who sends a request: each either starts at a fixed literal
 * or caps the length of each part.
 */

export const REDACTED = "[redacted]";

/**
 * Anything shaped like an email address. The top-level domain must be
 * letters, so a package path in a stack trace (`pg-pool@3.11.0_pg@8.23.1`)
 * reads whole. The local part and each label have a length cap, so a long
 * run with no `@` costs a bounded scan from each start instead of a
 * backtrack to its end. The labels need no count cap: a dot ends each one,
 * so they cannot trade characters while backtracking.
 */
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,63}/g;

/**
 * The user and password in a URL such as `postgres://hoard:pw@postgres:5432/hoard`,
 * whose host need not look like an email's. The match runs to the last `@`
 * before the path, since pg takes a raw `@` inside the password.
 */
const URL_USERINFO = /:\/\/[^\s/?#]+@/g;

/**
 * The credential after a scheme such as `Bearer` or `Basic`. A word after
 * "token" or "basic" in a sentence is replaced too: `Basic ajoo` is a real
 * credential, so no rule can tell the two apart, and a log message can be
 * worded around it.
 */
const CREDENTIAL = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;

/** What an unmatched request logs in place of its path, which can hold anything, a token in a link included. */
export const NO_ROUTE = "(no route)";

/**
 * Field names whose values never reach a line, matched on the name with
 * `-` and `_` dropped. Each matches at the end of the name, so `sessionToken`
 * and `userEmail` are scrubbed while `tokenId` and `secretId`, which name a
 * row, stay readable: logs name tokens and secrets by their IDs.
 */
const SECRET_NAME = /(password|passwd|passphrase|secret|secretkey|token|cookie|cookies|setcookie|authorization|apikey|email|emails|emailaddress|credential|credentials)$/i;

const MAX_DEPTH = 8;

export function scrubText(text: string): string {
  return text
    .replace(URL_USERINFO, `://${REDACTED}@`)
    .replace(EMAIL, REDACTED)
    .replace(CREDENTIAL, (_match, scheme: string) => `${scheme} ${REDACTED}`);
}

/** A Buffer as JSON writes it, which is how one in a child logger's bindings reaches the finished line. */
function serializedBuffer(value: object): number | null {
  const { type, data } = value as { type?: unknown; data?: unknown };
  return type === "Buffer" && Array.isArray(data) && Object.keys(value).length === 2 ? data.length : null;
}

export function secretName(name: string): boolean {
  return SECRET_NAME.test(name.replace(/[-_]/g, ""));
}

/**
 * A copy of `value` with every secret field, email address and credential
 * replaced. `ancestors` holds the objects above this one, so a cycle ends
 * while an object that two fields share is shown in both.
 */
export function scrubValue(value: unknown, depth = 0, ancestors = new WeakSet<object>()): unknown {
  if (typeof value === "string") return scrubText(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) return serializeError(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[${value.byteLength} bytes]`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (value instanceof URL) return scrubText(value.href);
  const bufferBytes = serializedBuffer(value);
  if (bufferBytes !== null) return `[${bufferBytes} bytes]`;
  if (ancestors.has(value) || depth >= MAX_DEPTH) return "[omitted]";
  ancestors.add(value);
  try {
    if (Array.isArray(value) || value instanceof Set) return [...value].map((item: unknown) => scrubValue(item, depth + 1, ancestors));
    const entries = value instanceof Map ? [...value].map(([key, item]: [unknown, unknown]) => [String(key), item] as const) : Object.entries(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of entries) out[key] = secretName(key) ? REDACTED : scrubValue(item, depth + 1, ancestors);
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * An integer too big for a double, kept as the digits pino wrote. A BigInt
 * reaches the line as bare digits (a child logger's bindings included), and
 * JSON.parse would round it.
 */
function bigIntegerAsText(_key: string, value: unknown, context?: { source?: string }): unknown {
  return typeof value === "number" && !Number.isSafeInteger(value) && context?.source !== undefined && /^-?\d+$/.test(context.source) ? context.source : value;
}

/** What is written in place of a line that cannot be scrubbed by field name. */
export const DROPPED_LINE_MSG = "a log line could not be scrubbed, so it was dropped";

/**
 * A finished line, scrubbed again as a whole. It fails closed: a line that
 * cannot be read as a JSON object is never written as it came.
 */
export function scrubLine(line: string): string {
  const parsed = parseLine(line);
  if (parsed === null) return `${JSON.stringify({ level: 40, time: Date.now(), msg: DROPPED_LINE_MSG })}\n`;
  return `${JSON.stringify(scrubValue(parsed))}\n`;
}

/**
 * The line as an object, with big integers kept whole when possible. The
 * reviver recurses, so very deep nesting throws in it, and the line is read
 * again without it: rounded digits are better than unscrubbed fields.
 */
function parseLine(line: string): object | null {
  for (const reviver of [bigIntegerAsText as (key: string, value: unknown) => unknown, undefined]) {
    try {
      const parsed: unknown = JSON.parse(line, reviver);
      return parsed !== null && typeof parsed === "object" ? parsed : null;
    } catch {
      // Try the next way of reading it, then drop it.
    }
  }
  return null;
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

/** The request as a line may show it: the route's pattern, or a fixed marker when no route matched. */
export function serializeRequest(req: FastifyRequest, trustCfConnectingIp: boolean): Record<string, unknown> {
  return { method: req.method, url: req.routeOptions?.url ?? NO_ROUTE, remoteAddress: clientIp(req, trustCfConnectingIp) };
}

export function serializeResponse(reply: Pick<FastifyReply, "statusCode">): Record<string, unknown> {
  return { statusCode: reply.statusCode };
}

/** Fields pino hands to a serializer of its own, which this file sets. */
const SERIALIZED = new Set(["req", "res", "err"]);

/** Somewhere a line can go: stdout, or a test's capture. */
export type LogDestination = { write(line: string): unknown };

type LoggerOptions = Exclude<NonNullable<FastifyServerOptions["logger"]>, boolean>;

export function loggerOptions(opts: { level: string; destination?: LogDestination; trustCfConnectingIp: boolean }): LoggerOptions {
  const destination = opts.destination ?? process.stdout;
  return {
    level: opts.level,
    // The last layer: whatever reached the line, including a child logger's bindings.
    stream: { write: (line: string) => void destination.write(scrubLine(line)) },
    serializers: {
      req: ((req: FastifyRequest) => serializeRequest(req, opts.trustCfConnectingIp)) as never,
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
