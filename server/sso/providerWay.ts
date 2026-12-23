import { request, type Dispatcher } from "undici";
import { drop, untilAborted } from "../egress.ts";
import type { ProviderAnswer, ProviderWay } from "./oidc.ts";
import type { SsoSettings } from "./settings.ts";

/**
 * The server's way to the sign-in provider (docs/design/sso.md, section 6):
 * through the egress proxy's strict port, to the hosts the settings name
 * and no other. The provider's own discovery document names the endpoints,
 * so the check is made here, for every request, rather than left to the
 * proxy, whose list holds the other strict hosts too.
 */

/** The most of one answer read. */
export const ANSWER_MAX_BYTES = 1024 * 1024;
/** How long one request may take, its wait for a slot included. */
export const REQUEST_MS = 10_000;
/** Requests at once, so a provider that hangs leaves the strict port's other tunnels to Turnstile and the breached-password check. */
export const REQUESTS_AT_ONCE = 4;
/** The longest DNS name with a port, for a log line. */
const HOST_MAX = 260;

/** The way to the provider, whose hosts and port 443 are the only ones it asks. */
export function providerWay(sso: Pick<SsoSettings, "issuer" | "hosts">, strict: Dispatcher, timeoutMs: number = REQUEST_MS): ProviderWay {
  const slots = new Slots(REQUESTS_AT_ONCE);
  const issuer = new URL(sso.issuer);
  // Only outside production (server/sso/settings.ts), where the strict way refuses this machine's own addresses.
  const loopback = issuer.protocol === "http:";
  const refusedHost = (address: string): string | null => {
    const url = new URL(address);
    const allowed = loopback ? url.origin === issuer.origin : url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "" && sso.hosts.includes(url.hostname);
    return allowed ? null : url.host.slice(0, HOST_MAX);
  };
  return {
    refusedHost,
    fetch: async (address, { method, headers, body }) => {
      if (refusedHost(address) !== null) throw refusal("host_not_allowed", "the address is at a host the settings do not name");
      const signal = AbortSignal.timeout(timeoutMs);
      await slots.take();
      try {
        // undici sends it once, and never on to where a redirect points.
        const asked = request(address, { method, headers, signal, ...(body === undefined ? {} : { body }), ...(loopback ? {} : { dispatcher: strict }) });
        return await read(await untilAborted(asked, signal, drop));
      } catch (err) {
        throw tunnelRefusal(err) ?? err;
      } finally {
        slots.give();
      }
    },
  };
}

/**
 * An error of this way's own, with a code for the log, where a message
 * never goes, since one of undici's can repeat a header of the request.
 */
const refusal = (code: string, message: string, cause?: unknown): Error => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });

/**
 * undici gives a tunnel the egress proxy refused the code of any aborted
 * request, and the proxy's status in words alone. An owner whose
 * `OIDC_HOSTS` or `OIDC_ADDRESS` is wrong has only this to tell them.
 */
function tunnelRefusal(err: unknown): Error | null {
  const status = err instanceof Error ? /^Proxy response \((\d{3})\)/.exec(err.message)?.[1] : undefined;
  return status === undefined ? null : refusal(`proxy_refused_${status}`, `the proxy answered ${status} to the tunnel`, err);
}

async function read(res: Dispatcher.ResponseData): Promise<ProviderAnswer> {
  if (Number(res.headers["content-length"] ?? 0) > ANSWER_MAX_BYTES) {
    drop(res);
    throw refusal("answer_too_large", "the provider's answer is too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > ANSWER_MAX_BYTES) {
      drop(res);
      throw refusal("answer_too_large", "the provider's answer is too large");
    }
    chunks.push(chunk);
  }
  return { status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") };
}

/**
 * So many at once, and the others in turn. A request waits for its slot no
 * longer than its own limit, since those before it began earlier and each
 * ends by the same limit.
 */
class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(count: number) {
    this.#free = count;
  }

  async take(): Promise<void> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  /** Gives one slot back, to the first that waits when any does. */
  give(): void {
    const next = this.#waiting.shift();
    if (next === undefined) this.#free++;
    else next();
  }
}
