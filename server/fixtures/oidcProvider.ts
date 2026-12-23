import { constants, createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProviderAnswer, ProviderRequest } from "../sso/oidc.ts";

/**
 * A sign-in provider for the tests of single sign-on (docs/design/sso.md,
 * section 10). It does what a real one does with the server's requests and
 * the browser's: discovery, the authorization page, the token endpoint with
 * the client's proof and PKCE, codes that work once, its keys and userinfo,
 * with real signatures. `lies` makes it sign or say one thing wrong.
 *
 * A unit test calls `fetch()` and `authorize()` directly, with its own
 * clock. The integration and browser tests reach the same over HTTP
 * (`startOidcProvider()`).
 */

type Pair = { privateKey: KeyObject; publicKey: KeyObject };
const rsa = (bits: number): Pair => generateKeyPairSync("rsa", { modulusLength: bits });
const ec = (namedCurve: string): Pair => generateKeyPairSync("ec", { namedCurve });

/** The keys, made once a process, since RSA ones take a while. `stranger` is a key the provider never published, and `weak` one too short to trust. */
export const KEYS = {
  rsa: rsa(2_048),
  stranger: rsa(2_048),
  weak: rsa(1_024),
  p256: ec("P-256"),
  p384: ec("P-384"),
  p521: ec("P-521"),
  ed25519: generateKeyPairSync("ed25519") as Pair,
} as const;
export type KeyName = keyof typeof KEYS;

export type SigningAlg = "RS256" | "RS384" | "RS512" | "PS256" | "PS384" | "PS512" | "ES256" | "ES384" | "ES512" | "EdDSA";

/** The key each algorithm signs with. */
export const KEY_OF: Record<SigningAlg, KeyName> = {
  RS256: "rsa", RS384: "rsa", RS512: "rsa", PS256: "rsa", PS384: "rsa", PS512: "rsa",
  ES256: "p256", ES384: "p384", ES512: "p521", EdDSA: "ed25519",
};

export type Person = { sub: string; name?: string; preferred_username?: string; email?: string; email_verified?: unknown };

export type Lies = {
  /** Over the ID token's claims. An undefined value takes a claim out. */
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  /** Signs with this key, whatever the header says. */
  key?: KeyName;
  /** Changes the finished token. */
  token?: (jwt: string) => string;
  /** Over the discovery document. */
  discovery?: Record<string, unknown>;
  /** In place of the published keys. */
  jwks?: unknown;
  /** Over userinfo's claims. */
  userinfo?: Record<string, unknown>;
  /** In place of what the token endpoint answers. */
  tokenAnswer?: ProviderAnswer;
  /** Over what goes back through the browser. An undefined value takes one out. */
  returned?: Record<string, string | undefined>;
  /** Keeps the session it has when asked for a fresh sign-in. */
  staleSession?: boolean;
};

const json = (status: number, value: unknown): ProviderAnswer => ({ status, text: JSON.stringify(value) });
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

function over(base: Record<string, unknown>, changes: Record<string, unknown> = {}): Record<string, unknown> {
  const out = { ...base, ...changes };
  for (const [key, value] of Object.entries(out)) if (value === undefined) delete out[key];
  return out;
}

export class OidcProvider {
  /** Where it answers, which is also its issuer unless `slash` ends that in one, as authentik's does. */
  readonly at: string;
  slash: "" | "/" = "";
  clientId = "hoard";
  /** With the characters a careless encoding of the client's proof gets wrong. */
  clientSecret: string | null = "top:secret +value%20";
  clientAuth: "client_secret_basic" | "client_secret_post" | "none" = "client_secret_basic";
  alg: SigningAlg = "RS256";
  /** Gives names and the address from userinfo alone, as Authelia does. */
  namesFromUserinfo = false;
  person: Person = { sub: "person-1", name: "Bree Tealeaf", preferred_username: "bree", email: "bree@example.com", email_verified: true };
  lies: Lies = {};
  /** When the person last signed in at the provider, in seconds. */
  signedInAt: number;
  /** Each request the server made, by path. */
  readonly requests: string[] = [];
  readonly #now: () => number;
  readonly #grants = new Map<string, { challenge: string; nonce: string; redirect: string; person: Person; authTime: number; fresh: boolean }>();
  readonly #access = new Map<string, Person>();

  constructor(at: string, now: () => number = Date.now) {
    this.at = at;
    this.#now = now;
    this.signedInAt = this.#seconds() - 3_600;
  }

  get issuer(): string {
    return this.at + this.slash;
  }

  #seconds(): number {
    return Math.floor(this.#now() / 1_000);
  }

  discovery(): Record<string, unknown> {
    const { at } = this;
    return over(
      {
        issuer: this.issuer,
        authorization_endpoint: `${at}/authorize`,
        token_endpoint: `${at}/token`,
        jwks_uri: `${at}/jwks`,
        userinfo_endpoint: `${at}/userinfo`,
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: [this.clientAuth],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      },
      this.lies.discovery,
    );
  }

  /** What the authorization page does once the person agrees: the address the browser goes back to. */
  authorize(address: string, opts: { cancel?: boolean } = {}): string {
    const asked = new URL(address).searchParams;
    const need = (name: string): string => {
      const value = asked.get(name);
      if (value === null) throw new Error(`the authorization request has no ${name}`);
      return value;
    };
    if (need("response_type") !== "code" || need("client_id") !== this.clientId || need("code_challenge_method") !== "S256") throw new Error("a wrong authorization request");
    const back = new URL(need("redirect_uri"));
    const fresh = asked.get("max_age") === "0";
    if (fresh && !this.lies.staleSession) this.signedInAt = this.#seconds();
    const code = randomUUID();
    this.#grants.set(code, { challenge: need("code_challenge"), nonce: need("nonce"), redirect: back.href, person: this.person, authTime: this.signedInAt, fresh });
    const answer = opts.cancel ? { error: "access_denied", error_description: "The person said no." } : { code };
    const returned = over({ ...answer, state: need("state"), iss: this.issuer }, this.lies.returned);
    for (const [name, value] of Object.entries(returned)) back.searchParams.set(name, String(value));
    return back.href;
  }

  /** One of the server's own requests. */
  async fetch(url: string, request: ProviderRequest): Promise<ProviderAnswer> {
    const path = url.startsWith(`${this.at}/`) ? url.slice(this.at.length) : url;
    this.requests.push(path);
    switch (`${request.method} ${path}`) {
      case "GET /.well-known/openid-configuration":
        return json(200, this.discovery());
      case "GET /jwks":
        return json(200, this.lies.jwks ?? this.jwks());
      case "POST /token":
        return this.lies.tokenAnswer ?? this.#token(request);
      case "GET /userinfo":
        return this.#userinfo(request);
      default:
        return json(404, { error: "not_found" });
    }
  }

  jwks(): { keys: Record<string, unknown>[] } {
    const published = (name: KeyName): Record<string, unknown> => ({ ...KEYS[name].publicKey.export({ format: "jwk" }), kid: name, use: "sig" });
    return { keys: [published("rsa"), published("p256"), published("p384"), published("p521"), published("ed25519")] };
  }

  #token(request: ProviderRequest): ProviderAnswer {
    const form = new URLSearchParams(request.body ?? "");
    if (!this.#proved(request, form)) return json(401, { error: "invalid_client" });
    const code = form.get("code") ?? "";
    const grant = this.#grants.get(code);
    // A code works once.
    this.#grants.delete(code);
    const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    if (form.get("grant_type") !== "authorization_code" || !grant || grant.challenge !== challenge || grant.redirect !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
    const now = this.#seconds();
    const access = randomUUID();
    this.#access.set(access, grant.person);
    const { sub, ...names } = grant.person;
    const claims = over(
      { iss: this.issuer, sub, aud: this.clientId, exp: now + 300, iat: now, nonce: grant.nonce, ...(grant.fresh ? { auth_time: grant.authTime } : {}), ...(this.namesFromUserinfo ? {} : names) },
      this.lies.claims,
    );
    return json(200, { access_token: access, token_type: "Bearer", id_token: this.signed(claims) });
  }

  #proved(request: ProviderRequest, form: URLSearchParams): boolean {
    const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (this.clientAuth === "client_secret_basic") {
      const decode = (text: string) => decodeURIComponent(text.replace(/\+/g, " "));
      const [id = "", secret = "", ...rest] = Buffer.from(basic ?? "", "base64").toString().split(":");
      return rest.length === 0 && decode(id) === this.clientId && decode(secret) === this.clientSecret && !form.has("client_secret");
    }
    const secret = this.clientAuth === "client_secret_post" ? this.clientSecret : null;
    return basic === undefined && form.get("client_id") === this.clientId && form.get("client_secret") === secret;
  }

  #userinfo(request: ProviderRequest): ProviderAnswer {
    const person = this.#access.get(/^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1] ?? "");
    return person ? json(200, over({ ...person }, this.lies.userinfo)) : json(401, { error: "invalid_token" });
  }

  /** A signed ID token with these claims. */
  signed(claims: Record<string, unknown>): string {
    const { alg } = this;
    const name = this.lies.key ?? KEY_OF[alg];
    const data = `${b64(over({ alg, typ: "JWT", kid: KEY_OF[alg] }, this.lies.header))}.${b64(claims)}`;
    const hash = alg === "EdDSA" ? null : `sha${alg.slice(2)}`;
    const how = alg.startsWith("PS") ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : alg.startsWith("ES") ? { dsaEncoding: "ieee-p1363" as const } : {};
    const jwt = `${data}.${sign(hash, Buffer.from(data), { key: KEYS[name].privateKey, ...how }).toString("base64url")}`;
    return this.lies.token?.(jwt) ?? jwt;
  }
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Test provider</title>
<h1>Test provider</h1><p><a id="agree" href="AGREE">Sign in as PERSON</a></p><p><a id="cancel" href="CANCEL">Cancel</a></p></html>`;

const escaped = (text: string): string => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** The provider over HTTP on this machine's loopback, with an authorization page a browser test clicks through. */
export async function startOidcProvider(): Promise<{ provider: OidcProvider; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const url = `${provider.at}${req.url ?? "/"}`;
      if (req.method === "GET" && new URL(url).pathname === "/authorize") {
        const choice = new URL(url).searchParams.get("choice");
        const asked = new URL(url);
        asked.searchParams.delete("choice");
        if (choice !== null) {
          res.writeHead(302, { location: provider.authorize(asked.href, { cancel: choice === "cancel" }) }).end();
          return;
        }
        const link = (value: string) => escaped(`${asked.pathname}${asked.search}&choice=${value}`);
        res.writeHead(200, { "content-type": "text/html" }).end(PAGE.replace("AGREE", link("agree")).replace("CANCEL", link("cancel")).replace("PERSON", escaped(provider.person.name ?? provider.person.sub)));
        return;
      }
      const headers = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, String(value)]));
      const answer = await provider.fetch(url, { method: req.method === "POST" ? "POST" : "GET", headers, body: Buffer.concat(chunks).toString() });
      res.writeHead(answer.status, { "content-type": "application/json" }).end(answer.text);
    })().catch((err: unknown) => res.writeHead(500).end(String(err)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const provider = new OidcProvider(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return {
    provider,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
