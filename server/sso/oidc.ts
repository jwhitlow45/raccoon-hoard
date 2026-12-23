import { constants, createHash, createPublicKey, timingSafeEqual, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * OpenID Connect's authorization code flow for one provider
 * (docs/design/sso.md, section 5): discovery, the address the browser goes
 * to, the exchange of the code and every check of the ID token. It imports
 * nothing of the app's and is given its fetch and its clock, so
 * raccoon-core can take it as it is, and it knows nothing of cookies,
 * sessions or accounts.
 *
 * Written on node:crypto rather than a library, as Zuke's is, so every
 * request to the provider goes through the fetch it is given, which
 * decides what the server may reach.
 */

export type OidcSettings = {
  /** Exactly as the provider writes it, a slash at its end included: two spellings are two issuers. */
  issuer: string;
  clientId: string;
  /** Null for a public client, which PKCE alone proves. */
  clientSecret: string | null;
  redirectUri: string;
};

export type ProviderRequest = { method: "GET" | "POST"; headers: Record<string, string>; body?: string };
export type ProviderAnswer = { status: number; text: string };

/** One request to the provider. It follows no redirect, bounds the time and the size itself, and throws when no whole answer came. */
export type ProviderFetch = (url: string, request: ProviderRequest) => Promise<ProviderAnswer>;

/**
 * The server's way to the provider. `refusedHost` names the host of an
 * address `fetch` would refuse to ask, and is null for one it would ask, so
 * every host the settings lack is known at once, before any is asked.
 */
export type ProviderWay = { fetch: ProviderFetch; refusedHost(url: string): string | null };

/** What ties one trip to the browser that began it: 43 or more characters each, of the base64url alphabet, never used twice. */
export type TripSecrets = { state: string; nonce: string; verifier: string };

/** A trip that wants a sign-in at most a minute old, whatever session the provider holds: `asked` as a request alone, `proven` with the time of it as well, which `finish()` then checks. */
export type Fresh = "asked" | "proven";

/** What the provider sent back through the browser. */
export type ProviderReturn = { code?: string | undefined; iss?: string | undefined; error?: string | undefined };

/** What the provider says of a person. Only names for people to read, and an address that `emailVerified` says is theirs. */
export type Profile = { name: string | null; preferredUsername: string | null; email: string | null; emailVerified: boolean };

/** Who signed in: the issuer and the `sub` name them together, and nothing else does. */
export type SignedIn = { issuer: string; subject: string; profile: () => Promise<Profile> };

/** Why a trip failed. Each is safe for a log line: none carries a text the provider sent. */
export const OIDC_REASONS = [
  "cancelled",
  "provider_error",
  "unreachable",
  "bad_discovery",
  "wrong_discovery_issuer",
  "endpoint_refused",
  "no_pkce",
  "no_client_auth",
  "wrong_return_issuer",
  "no_code",
  "code_refused",
  "no_id_token",
  "bad_id_token",
  "bad_algorithm",
  "bad_keys",
  "no_key",
  "bad_signature",
  "wrong_issuer",
  "wrong_audience",
  "token_expired",
  "token_in_future",
  "wrong_nonce",
  "bad_subject",
  "no_auth_time",
  "stale_auth_time",
  "future_auth_time",
  "wrong_userinfo",
] as const;
export type OidcReason = (typeof OIDC_REASONS)[number];

/** A trip that ended without a person. `cause` holds what the fetch threw, when it did. */
export class OidcRefused extends Error {
  readonly reason: OidcReason;
  /**
   * With `wrong_discovery_issuer`, the issuer as the provider spells it,
   * when it is an address at all. The settings' spelling most often differs
   * by a slash at the end, which only this shows the person who set it.
   */
  readonly providerIssuer: string | null;
  /** With `endpoint_refused`, each host the way to the provider would not ask. */
  readonly hosts: readonly string[];
  constructor(reason: OidcReason, opts: { cause?: unknown; providerIssuer?: string | null; hosts?: readonly string[] } = {}) {
    super(`single sign-on refused: ${reason}`, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "OidcRefused";
    this.reason = reason;
    this.providerIssuer = opts.providerIssuer ?? null;
    this.hosts = opts.hosts ?? [];
  }
}

/** `profile` and `email` give a new account its name and its address. The sign-in itself needs only `openid`. */
const SCOPE = "openid profile email";
/** Asks for the time of the sign-in, which some providers, Google among them, send only to a client that names it. */
const AUTH_TIME_CLAIM = JSON.stringify({ id_token: { auth_time: { essential: true } } });
/**
 * How old a sign-in may be, in seconds before the trip, for one that wants a
 * new one. Never 0: Authelia answers that with a new sign-in each time, even
 * right after one, and older versions of authentik take it for not sent.
 */
const FRESH_SECONDS = 60;
/** How far the provider's clock may be from this one. */
const SKEW_SECONDS = 60;
/** How long discovery and the keys are kept. */
const CACHE_MS = 3_600_000;
/** How soon the keys may be fetched again after the last time, whether that worked or not, so neither made-up key IDs nor a provider whose keys fail turns sign-ins into a stream of requests. */
const KEYS_AGAIN_MS = 30_000;
/** The longest `sub` OpenID Connect allows. */
const SUBJECT_MAX = 255;
/** The smallest RSA key an ID token's signature counts with, as RFC 7518 requires. */
const RSA_BITS = 2_048;

type Provider = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  clientAuth: "client_secret_basic" | "client_secret_post" | "none";
  sendsIss: boolean;
};

type Json = Record<string, unknown>;
type Jwk = JsonWebKey & { kid?: unknown; use?: unknown; alg?: unknown; key_ops?: unknown };

type Algorithm = { hash: string | null; kty: "RSA" | "EC" | "OKP"; crv?: readonly string[]; pss?: true };

/** Asymmetric signatures only. `none` and the HMAC ones are not here, so a token signed with the client's secret, or not at all, never passes. */
const ALGORITHMS: ReadonlyMap<string, Algorithm> = new Map<string, Algorithm>([
  ["RS256", { hash: "sha256", kty: "RSA" }],
  ["RS384", { hash: "sha384", kty: "RSA" }],
  ["RS512", { hash: "sha512", kty: "RSA" }],
  ["PS256", { hash: "sha256", kty: "RSA", pss: true }],
  ["PS384", { hash: "sha384", kty: "RSA", pss: true }],
  ["PS512", { hash: "sha512", kty: "RSA", pss: true }],
  ["ES256", { hash: "sha256", kty: "EC", crv: ["P-256"] }],
  ["ES384", { hash: "sha384", kty: "EC", crv: ["P-384"] }],
  ["ES512", { hash: "sha512", kty: "EC", crv: ["P-521"] }],
  // The curve says which signature it is, so a key for key agreement (X25519) never fits.
  ["EdDSA", { hash: null, kty: "OKP", crv: ["Ed25519", "Ed448"] }],
]);

export class OidcClient {
  readonly #settings: OidcSettings;
  readonly #way: ProviderWay;
  readonly #now: () => number;
  readonly #provider: Kept<Provider>;
  readonly #keys: Kept<Jwk[]>;

  constructor(settings: OidcSettings, way: ProviderWay, now: () => number = Date.now) {
    this.#settings = settings;
    this.#way = way;
    this.#now = now;
    this.#provider = new Kept(now, () => this.#discover());
    this.#keys = new Kept(now, async () => this.#fetchKeys(await this.#provider.get(CACHE_MS)));
  }

  /** The address the browser goes to. With `choose`, it asks the provider to let the person pick an account there, which some of them ignore. */
  async authorizationUrl(secrets: TripSecrets, opts: { fresh?: Fresh; choose?: boolean } = {}): Promise<string> {
    const provider = await this.#provider.get(CACHE_MS);
    const url = new URL(provider.authorizationEndpoint);
    const query: Record<string, string> = {
      response_type: "code",
      client_id: this.#settings.clientId,
      redirect_uri: this.#settings.redirectUri,
      scope: SCOPE,
      state: secrets.state,
      nonce: secrets.nonce,
      code_challenge: createHash("sha256").update(secrets.verifier).digest("base64url"),
      code_challenge_method: "S256",
      ...(opts.choose === true ? { prompt: "select_account" } : {}),
      ...(opts.fresh === undefined ? {} : { max_age: String(FRESH_SECONDS) }),
      ...(opts.fresh === "proven" ? { claims: AUTH_TIME_CLAIM } : {}),
    };
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url.href;
  }

  /**
   * Exchanges the code and says who signed in. The caller has already
   * matched `state` to the browser, before it reads anything else of the
   * return, and uses the secrets once. With `freshSince`, the trip's start
   * in milliseconds, the token must say that the person signed in at the
   * provider at most a minute before it.
   */
  async finish(answer: ProviderReturn, secrets: TripSecrets, opts: { freshSince?: number } = {}): Promise<SignedIn> {
    const provider = await this.#provider.get(CACHE_MS);
    const { issuer } = this.#settings;
    if (answer.iss !== undefined && answer.iss !== issuer) throw new OidcRefused("wrong_return_issuer");
    if (answer.error !== undefined) throw new OidcRefused(answer.error === "access_denied" ? "cancelled" : "provider_error");
    // RFC 9207: a provider that says it names itself in the return always does, so a missing name is not its answer.
    if (answer.iss === undefined && provider.sendsIss) throw new OidcRefused("wrong_return_issuer");
    if (!answer.code) throw new OidcRefused("no_code");

    const tokens = await this.#redeem(provider, answer.code, secrets.verifier);
    const claims = await this.#checkIdToken(tokens.idToken, secrets.nonce, opts.freshSince);
    return { issuer, subject: claims.sub, profile: () => this.#profile(provider, claims, tokens.accessToken) };
  }

  async #discover(): Promise<Provider> {
    const { issuer, clientSecret } = this.#settings;
    // Discovery's own rule for its address: a slash at the issuer's end goes before the path is added, and nowhere else.
    const found = await this.#getJson(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, "bad_discovery");
    // A document that names another issuer would let that issuer's tokens through.
    if (found.issuer !== issuer) throw new OidcRefused("wrong_discovery_issuer", { providerIssuer: addressOf(found.issuer) });
    const pkce = found.code_challenge_methods_supported;
    if (pkce !== undefined && !(Array.isArray(pkce) && pkce.includes("S256"))) throw new OidcRefused("no_pkce");
    const endpoint = (name: string): string => {
      const value = found[name];
      if (!this.#isEndpoint(value)) throw new OidcRefused("bad_discovery");
      return value;
    };
    const asked = ["token_endpoint", "jwks_uri", ...(found.userinfo_endpoint === undefined ? [] : ["userinfo_endpoint"])].map(endpoint);
    const refused = new Set(asked.map((url) => this.#way.refusedHost(url)).filter((host) => host !== null));
    if (refused.size > 0) throw new OidcRefused("endpoint_refused", { hosts: [...refused] });
    return {
      authorizationEndpoint: endpoint("authorization_endpoint"),
      tokenEndpoint: endpoint("token_endpoint"),
      jwksUri: endpoint("jwks_uri"),
      userinfoEndpoint: found.userinfo_endpoint === undefined ? null : endpoint("userinfo_endpoint"),
      clientAuth: clientAuth(clientSecret, found.token_endpoint_auth_methods_supported),
      sendsIss: found.authorization_response_iss_parameter_supported === true,
    };
  }

  /** An `https:` address with no credentials, or one of the issuer's own scheme, which is `http:` only for a provider in a test or in development. */
  #isEndpoint(value: unknown): value is string {
    if (typeof value !== "string" || !URL.canParse(value)) return false;
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === new URL(this.#settings.issuer).protocol) && url.username === "" && url.password === "" && url.hash === "";
  }

  async #fetchKeys(provider: Provider): Promise<Jwk[]> {
    const { keys } = await this.#getJson(provider.jwksUri, "bad_keys");
    if (!Array.isArray(keys)) throw new OidcRefused("bad_keys");
    return keys.filter((key): key is Jwk => isJson(key));
  }

  async #redeem(provider: Provider, code: string, verifier: string): Promise<{ idToken: string; accessToken: string | null }> {
    const { clientId, clientSecret, redirectUri } = this.#settings;
    const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    if (provider.clientAuth === "client_secret_basic") {
      headers.authorization = `Basic ${Buffer.from(`${formEncoded(clientId)}:${formEncoded(clientSecret ?? "")}`).toString("base64")}`;
    } else {
      form.set("client_id", clientId);
      if (provider.clientAuth === "client_secret_post") form.set("client_secret", clientSecret ?? "");
    }
    const answer = await this.#ask(provider.tokenEndpoint, { method: "POST", headers, body: form.toString() });
    const tokens = answer.status === 200 ? readJson(answer.text) : null;
    if (tokens === null) throw new OidcRefused("code_refused");
    if (typeof tokens.id_token !== "string") throw new OidcRefused("no_id_token");
    return { idToken: tokens.id_token, accessToken: typeof tokens.access_token === "string" ? tokens.access_token : null };
  }

  /** The signature by the provider's published keys, then who issued the token, for whom, until when, for which trip, and for a trip that wants a new sign-in, when that was. */
  async #checkIdToken(token: string, nonce: string, freshSince: number | undefined): Promise<Json & { sub: string }> {
    const pieces = token.split(".");
    if (pieces.length !== 3 || !pieces.every((piece) => /^[A-Za-z0-9_-]+$/.test(piece))) throw new OidcRefused("bad_id_token");
    const [head = "", body = "", signature = ""] = pieces;
    const header = readPart(head);
    const alg = typeof header.alg === "string" ? header.alg : "";
    const kind = ALGORITHMS.get(alg);
    // A `crit` header names rules this code does not know, which RFC 7515 says to refuse.
    if (kind === undefined || header.crit !== undefined) throw new OidcRefused("bad_algorithm");
    const key = await this.#signingKey(alg, kind, header.kid);
    if (!signedBy(key, kind, `${head}.${body}`, Buffer.from(signature, "base64url"))) throw new OidcRefused("bad_signature");

    const claims = readPart(body);
    const now = this.#now() / 1_000;
    if (claims.iss !== this.#settings.issuer) throw new OidcRefused("wrong_issuer");
    const audience: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const shared = audience.length > 1 || claims.azp !== undefined;
    // A token several clients may hold must also say that this one asked for it.
    if (!audience.includes(this.#settings.clientId) || (shared && claims.azp !== this.#settings.clientId)) throw new OidcRefused("wrong_audience");
    if (!isTime(claims.exp) || !isTime(claims.iat) || (claims.nbf !== undefined && !isTime(claims.nbf))) throw new OidcRefused("bad_id_token");
    if (claims.exp + SKEW_SECONDS <= now) throw new OidcRefused("token_expired");
    if (claims.iat - SKEW_SECONDS > now || (isTime(claims.nbf) && claims.nbf - SKEW_SECONDS > now)) throw new OidcRefused("token_in_future");
    if (typeof claims.nonce !== "string" || !sameText(claims.nonce, nonce)) throw new OidcRefused("wrong_nonce");
    const { sub } = claims;
    if (typeof sub !== "string" || sub.length < 1 || sub.length > SUBJECT_MAX || !sub.isWellFormed() || /\p{Cc}/u.test(sub)) throw new OidcRefused("bad_subject");
    if (freshSince !== undefined) {
      if (!isTime(claims.auth_time)) throw new OidcRefused("no_auth_time");
      if (claims.auth_time - SKEW_SECONDS > now) throw new OidcRefused("future_auth_time");
      if (claims.auth_time + FRESH_SECONDS < Math.floor(freshSince / 1_000)) throw new OidcRefused("stale_auth_time");
    }
    return { ...claims, sub };
  }

  /** The published key a token names, or without a name the only one that fits. Fetched again for a name not seen yet, which is how providers change keys. */
  async #signingKey(alg: string, kind: Algorithm, kid: unknown): Promise<KeyObject> {
    const pick = (keys: Jwk[]): Jwk | undefined => {
      const fit = keys.filter(
        (key) =>
          key.kty === kind.kty &&
          (kind.crv === undefined || kind.crv.includes(String(key.crv))) &&
          (key.use === undefined || key.use === "sig") &&
          (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify"))) &&
          (key.alg === undefined || key.alg === alg) &&
          (kid === undefined || key.kid === kid),
      );
      return fit.length === 1 || kid !== undefined ? fit[0] : undefined;
    };
    const found = pick(await this.#keys.get(CACHE_MS, KEYS_AGAIN_MS)) ?? pick(await this.#keys.again(KEYS_AGAIN_MS));
    if (found === undefined) throw new OidcRefused("no_key");
    let key: KeyObject;
    try {
      key = createPublicKey({ key: found, format: "jwk" });
    } catch {
      throw new OidcRefused("bad_keys");
    }
    if (kind.kty === "RSA" && (key.asymmetricKeyDetails?.modulusLength ?? 0) < RSA_BITS) throw new OidcRefused("bad_keys");
    return key;
  }

  /**
   * The names and the address, from the ID token, and from userinfo when
   * the token lacks a name or a verified address, as Authelia's does. The
   * address and its `email_verified` come from the same one of the two, so
   * one's word never vouches for the other's address.
   */
  async #profile(provider: Provider, claims: Json & { sub: string }, accessToken: string | null): Promise<Profile> {
    const sources: Json[] = [claims];
    const enough = isVerified(claims) && (textOf(claims.name) ?? textOf(claims.preferred_username)) !== null;
    if (!enough && accessToken !== null && provider.userinfoEndpoint !== null) {
      const answer = await this.#ask(provider.userinfoEndpoint, { method: "GET", headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
      // An endpoint that refuses, or that answers a signed JWT, says nothing more of the person.
      const info = answer.status === 200 ? readJson(answer.text) : null;
      if (info !== null) {
        if (info.sub !== claims.sub) throw new OidcRefused("wrong_userinfo");
        sources.push(info);
      }
    }
    const addressed = sources.find(isVerified) ?? sources.find((source) => textOf(source.email) !== null);
    const first = (name: string): string | null => sources.map((source) => textOf(source[name])).find((text) => text !== null) ?? null;
    return {
      name: first("name"),
      preferredUsername: first("preferred_username"),
      email: addressed === undefined ? null : textOf(addressed.email),
      emailVerified: addressed !== undefined && isVerified(addressed),
    };
  }

  async #getJson(url: string, reason: OidcReason): Promise<Json> {
    const answer = await this.#ask(url, { method: "GET", headers: { accept: "application/json" } });
    const json = answer.status === 200 ? readJson(answer.text) : null;
    if (json === null) throw new OidcRefused(reason);
    return json;
  }

  async #ask(url: string, request: ProviderRequest): Promise<ProviderAnswer> {
    try {
      return await this.#way.fetch(url, request);
    } catch (err) {
      throw new OidcRefused("unreachable", { cause: err });
    }
  }
}

type LastFetch = { at: number; refused: { by: unknown } | null };

/** A value fetched when asked for and kept, with one fetch under way at a time however many ask. */
class Kept<T> {
  readonly #now: () => number;
  readonly #fetch: () => Promise<T>;
  #held: { at: number; value: T } | null = null;
  /** The last fetch: when it began, whether it worked or not, and what it was refused with. */
  #last: LastFetch = { at: -Infinity, refused: null };
  #underway: Promise<T> | null = null;

  constructor(now: () => number, fetch: () => Promise<T>) {
    this.#now = now;
    this.#fetch = fetch;
  }

  /**
   * The value, fetched again when the one held is `maxAgeMs` old or older.
   * With `gapMs`, a fetch that failed less than that ago stands for this one
   * too, and its refusal is the answer.
   */
  get(maxAgeMs: number, gapMs = 0): Promise<T> {
    const now = this.#now();
    if (this.#held !== null && now - this.#held.at < maxAgeMs) return Promise.resolve(this.#held.value);
    if (this.#last.refused !== null && now - this.#last.at < gapMs) return Promise.reject(this.#last.refused.by);
    return this.#again();
  }

  /** For whoever misses something in the value held: that one still, when the last fetch began less than `gapMs` ago, else a new one. */
  again(gapMs: number): Promise<T> {
    if (this.#held !== null && this.#underway === null && this.#now() - this.#last.at < gapMs) return Promise.resolve(this.#held.value);
    return this.#again();
  }

  #again(): Promise<T> {
    if (this.#underway !== null) return this.#underway;
    const last: LastFetch = { at: this.#now(), refused: null };
    this.#last = last;
    this.#underway = this.#fetch()
      .then(
        (value) => {
          this.#held = { at: this.#now(), value };
          return value;
        },
        (err: unknown) => {
          last.refused = { by: err };
          throw err;
        },
      )
      .finally(() => {
        this.#underway = null;
      });
    return this.#underway;
  }
}

/** An issuer a document names, when it is an address short enough and plain enough for a log line, else null. */
function addressOf(issuer: unknown): string | null {
  return typeof issuer === "string" && issuer.length <= 512 && /^https?:\/\/[A-Za-z0-9._~%:/+-]+$/.test(issuer) ? issuer : null;
}

/** Whether two texts are equal, in a time that does not say where they differ. */
export function sameText(a: string, b: string): boolean {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

/** How the client proves itself. `client_secret_basic` is what a document that does not say means. */
function clientAuth(clientSecret: string | null, offered: unknown): Provider["clientAuth"] {
  if (clientSecret === null) return "none";
  if (offered === undefined) return "client_secret_basic";
  const methods: unknown[] = Array.isArray(offered) ? offered : [];
  if (methods.includes("client_secret_basic")) return "client_secret_basic";
  if (methods.includes("client_secret_post")) return "client_secret_post";
  throw new OidcRefused("no_client_auth");
}

/** RFC 6749 form-encodes the ID and the secret before joining them, which matters for one with a colon in it. */
function formEncoded(text: string): string {
  return new URLSearchParams({ v: text }).toString().slice(2);
}

function signedBy(key: KeyObject, kind: Algorithm, data: string, signature: Buffer): boolean {
  const pss = kind.pss ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {};
  const ec = kind.kty === "EC" ? { dsaEncoding: "ieee-p1363" as const } : {};
  try {
    return verify(kind.hash, Buffer.from(data), { key, ...pss, ...ec }, signature);
  } catch {
    return false;
  }
}

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return isJson(value) ? value : null;
  } catch {
    return null;
  }
}

function readPart(part: string): Json {
  const value = readJson(Buffer.from(part, "base64url").toString("utf8"));
  if (value === null) throw new OidcRefused("bad_id_token");
  return value;
}

/** A time in seconds, as a token writes one. */
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Whether a source vouches for the address it gives. Some providers write the flag as a text, and only `true` counts. */
function isVerified(source: Json): boolean {
  return textOf(source.email) !== null && (source.email_verified === true || source.email_verified === "true");
}
