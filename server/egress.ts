import dns from "node:dns";
import type { LookupAddress, LookupOptions } from "node:dns";
import type { Socket } from "node:net";
import type { ConnectionOptions } from "node:tls";
import ipaddr from "ipaddr.js";
import { Agent, buildConnector, Client, Pool, ProxyAgent, request, type Dispatcher } from "undici";
import type { Config } from "./config.ts";
import type { SsoSettings } from "./sso/settings.ts";

/**
 * The two ways out (docs/assurance-case.md, "Outbound requests"), each an
 * explicit undici dispatcher, so the way a call goes out is visible at its
 * call site and nothing goes out through environment proxy variables by
 * accident.
 *
 * - `strict` (squid's port 3128) reaches the short list of names
 *   docker/squid.conf allows there: the SMTP relay, Turnstile's check, the
 *   breached-password check, and the lookups below. Email does not use
 *   this dispatcher: nodemailer opens its own CONNECT tunnel to the same
 *   port (server/mail/transport.ts).
 * - `public` (squid's port 3129) reaches any public address on 443, for an
 *   image fetched from an address a member pasted
 *   (docs/design/m4b-images.md, section 5.5). For each hop the app looks
 *   the name's `A` records up itself, by DNS over HTTPS through the strict
 *   port, refuses the name when any answer is reserved or none comes, and
 *   asks squid's public port for a tunnel to one of the addresses it
 *   checked, with the name as the TLS server name, so the certificate is
 *   checked for the name. Squid never resolves on that port, so no answer
 *   can change between the check and the connect (D-261208-118).
 *
 * A production server always goes through squid, and config.ts refuses to
 * start without both proxies' addresses. In development without squid,
 * both ways connect directly through a DNS lookup that refuses every
 * address that is not public, so a development machine cannot be steered
 * at its router or a local service either. TLS verification stays on in
 * every case.
 *
 * Copied from raccoon-vtt's server/assets/egress.ts at commit
 * 282963d130ec: `proxyAgent()`, `createEgress()` with both dispatchers,
 * `isPublicAddress()`, the guarded lookup and agent, and `untilAborted()`,
 * without the desktop app's case (docs/design/m4b-images.md, Appendix G).
 * `isPublicAddress()` reads the IANA lists of Appendix B, as squid does,
 * and the public way's lookup and checked tunnel are Hoard's.
 */
export type Egress = { public: PublicWay; strict: Dispatcher; close(): Promise<void>; counts: { strict: TunnelCount; hops: TunnelCount } };

/** One hop of a fetch: a dispatcher whose connection goes to the address the way checked for the hop's name, closed after the hop. */
export type Hop = { dispatcher: Dispatcher; close(): Promise<void> };

/** The public way out, asked for each hop of a fetch by its name. */
export type PublicWay = { hop(host: string, signal: AbortSignal): Promise<Hop> };

/** How long a proxy may take to answer a CONNECT. */
const CONNECT_ANSWER_MS = 10_000;

/**
 * The strict proxy's tunnels across the server, and how many of them the
 * image fetches' lookups and the sign-in provider's requests may hold
 * between them (docs/design/m5-coediting.md, section 7, Connections,
 * D-261222-185, D-261222-45, M5D-OPUS-68, D-261223-133): the sign-in
 * checks, Turnstile's and the breached-password check's, keep 4 slots that
 * neither an image fetch nor a provider that hangs can take.
 */
export const STRICT_TUNNELS = 8;
export const LOOKUP_TUNNELS = 4;

/** The public way's tunnels, one for each of the 4 fetch slots (server/images/slots.ts). */
export const PUBLIC_HOPS = 4;

/**
 * The longest a connection through the strict port waits for a tunnel:
 * the breached-password check's own 5 seconds, the shortest deadline of
 * any request that goes that way, so a wait never outlives its request.
 */
export const STRICT_TUNNEL_WAIT_MS = 5_000;

/** A wait for a tunnel that ended before one was free: its request answers as its own timeout does. */
export class TunnelWaitEnded extends Error {
  constructor() {
    super("no tunnel was free before the request's deadline");
    this.name = "TunnelWaitEnded";
  }
}

type Waiter = { share: string | null; alive: () => boolean; grant: (release: () => void) => void; fail: (err: Error) => void };

/**
 * A server-wide count of one class of outbound sockets (D-261222-45): a
 * slot is taken before the CONNECT and held through establishment, an
 * active tunnel and an idle one, whatever the destination, and goes back
 * when the socket closes, or when the CONNECT fails, aborts or times out
 * before a socket exists. A request past the count waits in arrival
 * order within its deadline, a share's waiter passing over none but its
 * own share's, and a waiter whose deadline passed, or whose request left,
 * leaves the queue and never opens a socket.
 */
export class TunnelCount {
  readonly limit: number;
  readonly shares: Readonly<Record<string, number>>;
  #held = 0;
  readonly #byShare = new Map<string, number>();
  readonly #waiting: Waiter[] = [];

  constructor(limit: number, shares: Record<string, number> = {}) {
    this.limit = limit;
    this.shares = shares;
  }

  get held(): number {
    return this.#held;
  }

  heldBy(share: string): number {
    return this.#byShare.get(share) ?? 0;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * A slot, as the function that gives it back, safe to call twice. Ends
   * with `TunnelWaitEnded` once `waitMs` passes or `signal` aborts first,
   * and with it too when `alive` says no request waits any more when a slot
   * comes free.
   */
  acquire(opts: { share?: string; waitMs?: number; signal?: AbortSignal; alive?: () => boolean } = {}): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new TunnelWaitEnded());
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const settle = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", leave);
      };
      const waiter: Waiter = {
        share: opts.share ?? null,
        alive: () => !opts.signal?.aborted && (opts.alive?.() ?? true),
        grant: (release) => {
          settle();
          resolve(release);
        },
        fail: (err) => {
          settle();
          reject(err);
        },
      };
      const leave = () => {
        const at = this.#waiting.indexOf(waiter);
        if (at < 0) return;
        this.#waiting.splice(at, 1);
        waiter.fail(new TunnelWaitEnded());
      };
      if (opts.waitMs !== undefined) timer = setTimeout(leave, opts.waitMs);
      opts.signal?.addEventListener("abort", leave, { once: true });
      this.#waiting.push(waiter);
      this.#serve();
    });
  }

  #fits(share: string | null): boolean {
    if (this.#held >= this.limit) return false;
    const cap = share === null ? undefined : this.shares[share];
    return cap === undefined || this.heldBy(share!) < cap;
  }

  /** Grants free slots in arrival order, passing over a waiter whose share is full and dropping one whose request left. */
  #serve(): void {
    for (let i = 0; i < this.#waiting.length && this.#held < this.limit; ) {
      const waiter = this.#waiting[i]!;
      if (!waiter.alive()) {
        this.#waiting.splice(i, 1);
        waiter.fail(new TunnelWaitEnded());
        continue;
      }
      if (!this.#fits(waiter.share)) {
        i++;
        continue;
      }
      this.#waiting.splice(i, 1);
      this.#held++;
      if (waiter.share !== null) this.#byShare.set(waiter.share, this.heldBy(waiter.share) + 1);
      let released = false;
      waiter.grant(() => {
        if (released) return;
        released = true;
        this.#held--;
        if (waiter.share !== null) this.#byShare.set(waiter.share, this.heldBy(waiter.share) - 1);
        this.#serve();
      });
    }
  }
}

/** undici's connector: `(options, callback)`, the callback given the socket or the error. */
type Connector = (options: object, callback: (err: Error | null, socket: Socket | null) => void) => unknown;

/**
 * `connect` behind a slot of `count`: the slot is taken before the
 * CONNECT and given back when the socket it opened closes, or at once when
 * none opened. Exported for the tests of the count alone.
 */
export function countedConnect(connect: Connector, count: TunnelCount, opts: { share?: string; waitMs?: number; signal?: AbortSignal; alive?: () => boolean }): Connector {
  return (options, callback) => {
    count.acquire(opts).then(
      (release) => {
        try {
          connect(options, (err, socket) => {
            if (err || !socket) {
              release();
              callback(err ?? new Error("no tunnel"), null);
              return;
            }
            if (socket.destroyed) release();
            else socket.once("close", release);
            callback(null, socket);
          });
        } catch (err) {
          release();
          callback(err instanceof Error ? err : new Error(String(err)), null);
        }
      },
      (err: Error) => callback(err, null),
    );
  };
}

/**
 * A ProxyAgent whose own Pool, which carries only the CONNECTs to the proxy
 * and never a tunnel's traffic, waits at most `connectAnswerMs` for the
 * proxy's answer. Squid's limits (docker/squid.conf) bound a connect it
 * tries and its search for a path, but not a CONNECT it takes and never
 * answers, or a DNS lookup that stalls. undici's own default there is five
 * minutes, and every request to that host queues behind it. `tls` adds to
 * the TLS of the requests through the tunnel, as the tests' own
 * certificate authority.
 */
export function proxyAgent(
  uri: string,
  connectAnswerMs: number = CONNECT_ANSWER_MS,
  tls?: ConnectionOptions,
  count: TunnelCount = new TunnelCount(STRICT_TUNNELS, { lookup: LOOKUP_TUNNELS }),
  providerHosts: readonly string[] = [],
): ProxyAgent {
  // The provider's requests share the lookups' 4, though the provider runs 4 at once of its own: with a share of
  // their own, a provider that hangs and a page of pictures by address would hold all 8 and leave the breached-password
  // check to fail open at its deadline (D-261223-133).
  const shared = new Set([new URL(DNS_QUERY).origin, ...providerHosts.map((host) => new URL(`https://${host}`).origin)]);
  return new ProxyAgent({
    uri,
    clientFactory: (origin, options) => new Pool(origin, { ...options, headersTimeout: connectAnswerMs }),
    // HTTP/1.1 only. `pipelining: 0` below ends an HTTP/1.1 connection
    // after its one request, but an HTTP/2 session ignores it, carrying
    // every request to its origin over one tunnel and holding that tunnel's
    // slot while idle. Set on the agent, the option reaches each pool and
    // each Client the factory builds, and the Client hands it to the
    // agent's connect, which then offers the origin only `http/1.1`
    // (M5A1-OPUS-13).
    allowH2: false,
    // Each origin's pool wraps the agent's own connect, the CONNECT and the
    // TLS inside it, in a slot of the count (D-261222-45), since undici
    // detaches a tunnel's socket from the client that made it. A tunnel
    // carries one request and closes, so no idle tunnel keeps a slot.
    factory: (origin, options) => {
      const share = shared.has(new URL(String(origin)).origin) ? "lookup" : undefined;
      return new Pool(origin, {
        ...options,
        pipelining: 0,
        factory: (at, clientOptions) => {
          const inner = (clientOptions as Client.Options).connect as Connector;
          const client: Client = new Client(at, {
            ...clientOptions,
            // The wait ends when no request waits on this client any more, as one ended by its own signal.
            connect: countedConnect(inner, count, { ...(share ? { share } : {}), waitMs: STRICT_TUNNEL_WAIT_MS, alive: () => client.stats.pending > 0 }) as Client.Options["connect"],
          });
          return client;
        },
      });
    },
    ...(tls ? { requestTls: tls } : {}),
  });
}

export type EgressOptions = {
  connectAnswerMs?: number;
  /** TLS options for every request out, as the tests' own certificate authority. A server sets none. */
  tls?: ConnectionOptions;
};

export function createEgress(config: Pick<Config, "production" | "EGRESS_STRICT_PROXY" | "EGRESS_PUBLIC_PROXY"> & { sso?: Pick<SsoSettings, "hosts"> | null }, opts: EgressOptions = {}): Egress {
  if (config.production && (!config.EGRESS_STRICT_PROXY || !config.EGRESS_PUBLIC_PROXY)) throw new Error("Production needs EGRESS_STRICT_PROXY and EGRESS_PUBLIC_PROXY.");
  const connectAnswerMs = opts.connectAnswerMs ?? CONNECT_ANSWER_MS;
  // One count of each class for the server, whatever the destination.
  const counts = { strict: new TunnelCount(STRICT_TUNNELS, { lookup: LOOKUP_TUNNELS }), hops: new TunnelCount(PUBLIC_HOPS) };
  const strict = config.EGRESS_STRICT_PROXY ? proxyAgent(config.EGRESS_STRICT_PROXY, connectAnswerMs, opts.tls, counts.strict, config.sso?.hosts ?? []) : guardedAgent(opts.tls);
  const pub = config.EGRESS_PUBLIC_PROXY ? checkedWay({ strict, proxy: config.EGRESS_PUBLIC_PROXY, connectAnswerMs, count: counts.hops, ...(opts.tls ? { tls: opts.tls } : {}) }) : guardedWay(opts.tls);
  return { public: pub, strict, close: () => strict.close(), counts };
}

/**
 * The reserved addresses (docs/design/m4b-images.md, Appendix B): every
 * entry of the IANA IPv4 and IPv6 special-purpose address registries that
 * is not globally reachable, with multicast, the deprecated site-local
 * `fec0::/10`, 6to4's `2002::/16` and NAT64's `64:ff9b::/96`, which can
 * carry a private IPv4 address, and `192.0.0.0/24` and `2001::/23` whole,
 * which overblocks a few anycast and AMT addresses no image host uses.
 * docker/squid.conf's `to_private` and `to_private6` hold the same lists,
 * which a test compares.
 */
export const RESERVED_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;

export const RESERVED_IPV6 = [
  "::1/128",
  "::/128",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "100:0:0:1::/64",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
  "5f00::/16",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
] as const;

const V4 = RESERVED_IPV4.map((cidr) => ipaddr.IPv4.parseCIDR(cidr));
const V6 = RESERVED_IPV6.map((cidr) => ipaddr.IPv6.parseCIDR(cidr));

/**
 * Whether an address falls in a reserved range above. An IPv4-mapped IPv6
 * address is judged as the IPv4 it carries, through `ipaddr.process()`.
 * Anything that is no address is reserved.
 */
export function inReservedRange(address: string): boolean {
  if (!ipaddr.isValid(address)) return true;
  const parsed = ipaddr.process(address);
  if (parsed.kind() === "ipv4") return V4.some(([net, bits]) => (parsed as ipaddr.IPv4).match(net, bits));
  return V6.some(([net, bits]) => (parsed as ipaddr.IPv6).match(net, bits));
}

/**
 * True only for an address outside every reserved range above, which
 * ipaddr.js also calls unicast: milestone 1's rule stays beside the lists,
 * so an address either names as special is refused.
 */
export function isPublicAddress(address: string): boolean {
  if (!ipaddr.isValid(address) || inReservedRange(address)) return false;
  return ipaddr.process(address).range() === "unicast";
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
type Resolver = (hostname: string, options: LookupOptions & { all: true }, cb: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * A `net.connect` lookup that resolves every address of the host and refuses
 * the connection if any of them is not public. Checking all of them, not
 * just the first, matters because Node may try each in turn (happy
 * eyeballs). Node skips the lookup for IP-literal hosts, so a caller that
 * takes a host from outside refuses those before connecting, as
 * `validateImageUrl()` does (server/images/fetch.ts).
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

export function guardedAgent(tls?: ConnectionOptions): Agent {
  return new Agent({ connect: { ...tls, lookup: guardedLookup() } });
}

/**
 * Development's public way, with no squid: each hop a fresh guarded agent,
 * which connects to the address its lookup checked and is destroyed after
 * the hop, so no connection serves two names.
 */
export function guardedWay(tls?: ConnectionOptions): PublicWay {
  return {
    async hop() {
      const agent = guardedAgent(tls);
      return { dispatcher: agent, close: () => agent.destroy() };
    },
  };
}

/**
 * Where the app looks names up, the resolver squid already uses, through
 * the strict port (D-261208-118). Nothing overrides it: the tests reach
 * their stand-in by this same name, through the strict port they set.
 */
export const DNS_QUERY = "https://cloudflare-dns.com/dns-query";
/** The most of a lookup's answer read, and the most `A` records it may hold. */
export const DNS_ANSWER_MAX_BYTES = 64 * 1024;
export const DNS_MAX_RECORDS = 32;

/** A lookup that answered nothing the app may connect to. Its message names nothing of the name or its addresses. */
export class LookupRefused extends Error {
  constructor() {
    super("the lookup answered no public address");
    this.name = "LookupRefused";
  }
}

/**
 * The addresses a DNS JSON answer gives for a name's `A` records, or a
 * refusal: the answer must say `Status` 0 and not truncated, its
 * `Answer`, when it has one, must be a list of records, and its `A`
 * records, at most 32, must each hold a dotted IPv4 address of four
 * decimal parts. An answer without `Answer` is an empty list. Every other
 * record is passed over, as a `CNAME` on the way.
 */
export function answeredAddresses(answer: unknown): string[] {
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw new LookupRefused();
  const { Status, TC, Answer } = answer as Record<string, unknown>;
  if (Status !== 0 || (TC !== undefined && TC !== false)) throw new LookupRefused();
  if (Answer === undefined) return [];
  if (!Array.isArray(Answer)) throw new LookupRefused();
  const addresses: string[] = [];
  for (const record of Answer as unknown[]) {
    if (typeof record !== "object" || record === null || typeof (record as { type?: unknown }).type !== "number") throw new LookupRefused();
    const { type, data } = record as { type: number; data?: unknown };
    if (type !== 1) continue;
    if (typeof data !== "string" || !ipaddr.IPv4.isValidFourPartDecimal(data)) throw new LookupRefused();
    addresses.push(data);
    if (addresses.length > DNS_MAX_RECORDS) throw new LookupRefused();
  }
  return addresses;
}

/**
 * Looks a name's `A` records up by DNS over HTTPS through `dispatcher`, the
 * strict port, and answers them once every one is public, or refuses the
 * name: when an address is reserved or none comes, and for any status but
 * 200, an answer past 64 KiB or that is no JSON, a timeout or an error. It
 * asks for `A` records alone, since squid's public port connects only to a
 * checked IPv4 literal and an IPv6 answer would guard nothing.
 */
export async function lookupPublic(host: string, dispatcher: Dispatcher, signal: AbortSignal): Promise<string[]> {
  const url = new URL(DNS_QUERY);
  url.searchParams.set("name", host);
  url.searchParams.set("type", "A");
  let res: Dispatcher.ResponseData;
  try {
    res = await untilAborted(request(url, { dispatcher, method: "GET", headers: { accept: "application/dns-json" }, signal }), signal, drop);
  } catch {
    throw new LookupRefused();
  }
  if (res.statusCode !== 200 || Number(res.headers["content-length"] ?? 0) > DNS_ANSWER_MAX_BYTES) {
    drop(res);
    throw new LookupRefused();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of res.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > DNS_ANSWER_MAX_BYTES) {
        drop(res);
        throw new LookupRefused();
      }
      chunks.push(chunk);
    }
  } catch {
    drop(res);
    throw new LookupRefused();
  }
  let answer: unknown;
  try {
    answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new LookupRefused();
  }
  const addresses = answeredAddresses(answer);
  if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a))) throw new LookupRefused();
  return addresses;
}

/**
 * Production's public way: each hop's name looked up through the strict
 * port, then a fresh tunnel through squid's public port to the first
 * address checked (`tunnelHop()`).
 */
export function checkedWay(opts: { strict: Dispatcher; proxy: string; connectAnswerMs?: number; tls?: ConnectionOptions; count?: TunnelCount }): PublicWay {
  const count = opts.count ?? new TunnelCount(PUBLIC_HOPS);
  return {
    async hop(host, signal) {
      const [address] = await lookupPublic(host, opts.strict, signal);
      if (address === undefined) throw new LookupRefused();
      return tunnelHop({ proxy: opts.proxy, address, host, signal, count, connectAnswerMs: opts.connectAnswerMs ?? CONNECT_ANSWER_MS, ...(opts.tls ? { tls: opts.tls } : {}) });
    },
  };
}

/**
 * A dispatcher for one origin, `https://host`, whose one connection is a
 * tunnel through the proxy to `address` on 443, the address the app
 * checked, with `host` as the TLS server name, so the certificate is
 * checked for the name and the request's `Host` names it. The CONNECT
 * names the address alone, so the proxy resolves nothing. Both the tunnel
 * and the proxy's own client are new for the hop and destroyed after it,
 * so no connection ever carries a second name.
 */
export function tunnelHop(opts: { proxy: string; address: string; host: string; signal: AbortSignal; connectAnswerMs: number; tls?: ConnectionOptions; count?: TunnelCount }): Hop {
  const proxy = new Client(new URL(opts.proxy).origin, { headersTimeout: opts.connectAnswerMs });
  const tls = buildConnector({ ...opts.tls, allowH2: false, timeout: opts.connectAnswerMs });
  const target = `${opts.address}:443`;
  const count = opts.count ?? new TunnelCount(PUBLIC_HOPS);
  const tunnel: Connector = (connectOpts, callback) => {
    proxy.connect({ path: target, headers: { host: target }, signal: opts.signal }).then(
      ({ statusCode, socket }) => {
        if (statusCode !== 200) {
          socket.on("error", () => undefined).destroy();
          callback(new Error(`the proxy answered ${statusCode} to the tunnel`), null);
          return;
        }
        // undici types the tunnel's socket as a Duplex, and it is the proxy connection's own Socket.
        tls({ ...(connectOpts as buildConnector.Options), hostname: opts.host, host: opts.host, port: "443", protocol: "https:", servername: opts.host, httpSocket: socket as Socket }, callback);
      },
      (err: Error) => callback(err, null),
    );
  };
  const dispatcher = new Client(`https://${opts.host}`, {
    // The hop's slot is held from before its CONNECT until its socket closes, and its wait ends with the fetch's own deadline.
    connect: countedConnect(tunnel, count, { signal: opts.signal }) as Client.Options["connect"],
  });
  return {
    dispatcher,
    async close() {
      await Promise.allSettled([dispatcher.destroy(), proxy.destroy()]);
    },
  };
}

/**
 * A pending request, ended by its signal however far it got. undici aborts
 * a request only once it holds a connection, and a proxy that keeps its
 * CONNECT open never gives it one, so a caller would wait for as long as the
 * proxy takes to give up, holding whatever slot it took for the fetch. A
 * request that answers after the signal is thrown away. Every `request()`
 * through either port goes through this.
 */
export function untilAborted<T>(pending: Promise<T>, signal: AbortSignal, discard: (late: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      pending.then(discard, () => undefined);
      reject(signal.reason);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/** Lets go of an answer whose body is not wanted, dropping the abort error a destroyed undici body emits. */
export function drop(res: Dispatcher.ResponseData): void {
  res.body.on("error", () => undefined);
  res.body.destroy();
}
