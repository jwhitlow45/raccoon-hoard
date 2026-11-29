import dns from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import ipaddr from "ipaddr.js";
import { Agent, Pool, ProxyAgent, type Dispatcher } from "undici";
import type { Config } from "./config.ts";

/**
 * The strict way out (docs/assurance-case.md, "Outbound requests"): an
 * explicit undici dispatcher through squid's strict port (3128), so the way
 * a call goes out is visible at its call site and nothing goes out through
 * environment proxy variables by accident. The port reaches only the hosts
 * docker/squid.conf allows there.
 *
 * Email does not use this dispatcher: nodemailer opens its own CONNECT
 * tunnel to the same port (server/mail/transport.ts). Turnstile
 * (server/auth/turnstile.ts) calls out through the one `buildApp()` makes,
 * and the breached-password check, which arrives later in milestone 1,
 * will too.
 *
 * A production server always goes through squid, and config.ts refuses to
 * boot without the proxy's address. In development without squid, the
 * dispatcher connects directly through a DNS lookup that refuses every
 * address that is not public unicast, so a development machine cannot be
 * steered at its router or a local service either. TLS verification stays
 * on in every case.
 *
 * Copied from raccoon-vtt's server/assets/egress.ts at commit d2768be0258d,
 * with only proxyAgent() and the strict dispatcher, until images by URL
 * need the public one (docs/design/m1-accounts.md, Appendix E).
 */
export type StrictEgress = { strict: Dispatcher; close(): Promise<void> };

/** How long a proxy may take to answer a CONNECT. */
const CONNECT_ANSWER_MS = 10_000;

/**
 * A ProxyAgent whose own Pool, which carries only the CONNECTs to the proxy
 * and never a tunnel's traffic, waits at most `connectAnswerMs` for the
 * proxy's answer. Squid's limits (docker/squid.conf) bound a connect it
 * tries and its search for a path, but not a CONNECT it takes and never
 * answers, or a DNS lookup that stalls. undici's own default there is five
 * minutes, and every request to that host queues behind it.
 */
export function proxyAgent(uri: string, connectAnswerMs: number = CONNECT_ANSWER_MS): ProxyAgent {
  return new ProxyAgent({ uri, clientFactory: (origin, options) => new Pool(origin, { ...options, headersTimeout: connectAnswerMs }) });
}

export function createStrictEgress(config: Pick<Config, "production" | "EGRESS_STRICT_PROXY">, opts: { connectAnswerMs?: number } = {}): StrictEgress {
  if (config.production && !config.EGRESS_STRICT_PROXY) throw new Error("Production needs EGRESS_STRICT_PROXY.");
  const strict = config.EGRESS_STRICT_PROXY ? proxyAgent(config.EGRESS_STRICT_PROXY, opts.connectAnswerMs ?? CONNECT_ANSWER_MS) : guardedAgent();
  return { strict, close: () => strict.close() };
}

/** True only for globally routable unicast addresses. IPv4-mapped IPv6 is judged as the IPv4 it carries. */
export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  return ipaddr.process(address).range() === "unicast";
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
type Resolver = (hostname: string, options: LookupOptions & { all: true }, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * A `net.connect` lookup that resolves every address of the host and refuses
 * the connection if any of them is not public unicast. Checking all of them,
 * not just the first, matters because Node may try each in turn (happy
 * eyeballs). Node skips the lookup for IP-literal hosts, so a caller that
 * takes a host from outside refuses those before connecting.
 */
export function guardedLookup(resolve: Resolver = dns.lookup as unknown as Resolver) {
  return (hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);
      if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) {
        const blocked: NodeJS.ErrnoException = new Error(`refusing to connect to a non-public address for ${hostname}`);
        blocked.code = "EBLOCKED";
        return callback(blocked, []);
      }
      if (options.all) return callback(null, addresses);
      const [first] = addresses;
      if (!first) return callback(new Error(`no address for ${hostname}`), []);
      callback(null, first.address, first.family);
    });
  };
}

export function guardedAgent(resolve?: Resolver): Agent {
  return new Agent({ connect: { lookup: guardedLookup(resolve) } });
}
