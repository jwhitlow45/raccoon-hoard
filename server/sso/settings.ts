import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { z } from "zod";
import { hasVisibleCharacter } from "#shared/accounts.ts";
import { isHostName } from "../hostName.ts";

/**
 * Single sign-on's settings (docs/design/sso.md, section 1), under Zuke's
 * names and defaults. A setting that cannot work stops the boot, and each
 * message names the setting and never its value, since one is a secret and
 * another can hold one pasted by mistake.
 */

/** The provider the server signs people in with. */
export type SsoSettings = {
  /** OIDC_ISSUER exactly as written, which the provider's discovery and tokens must match and `sso_identities` keeps. */
  issuer: string;
  clientId: string;
  /** Null for a public client. */
  clientSecret: string | null;
  /** What the buttons call the provider. */
  name: string;
  /** Whether a person with no invite may make an account with the provider, while sign-up isn't closed. */
  autoCreate: boolean;
  /** The hosts the server's own requests to the provider may go to: the issuer's, then those of OIDC_HOSTS. */
  hosts: readonly string[];
  redirectUri: string;
};

/** Where the provider sends the browser back to, as it is registered there. */
export const CALLBACK_PATH = "/api/sso/callback";

const ISSUER_MAX = 512;
/** The path characters an issuer has in practice. A query, a fragment, credentials, a backslash and every space are outside them. */
const ISSUER_TEXT = /^https?:\/\/[A-Za-z0-9.:-]+(?:\/[A-Za-z0-9._~%:+-]+)*\/?$/;
const NAME_MAX = 40;
const HOSTS_MAX = 8;
/** Every character RFC 6749 allows in a client's ID or secret, with the bound of each. */
const CLIENT_ID = /^[\x20-\x7e]{1,255}$/;
const CLIENT_SECRET = /^[\x20-\x7e]{1,1024}$/;

/** The settings as the environment gives them, for the server's one schema (server/config.ts). Every rule is `ssoSettings()`'s, since none counts without an issuer. */
export const OidcEnv = {
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_CLIENT_SECRET_FILE: z.string().optional(),
  OIDC_PROVIDER_NAME: z.string().optional(),
  OIDC_AUTO_CREATE: z.string().optional(),
  OIDC_PASSWORD_LOGIN: z.string().optional(),
  OIDC_HOSTS: z.string().optional(),
  OIDC_ADDRESS: z.string().optional(),
};

type Oidc = z.infer<z.ZodObject<typeof OidcEnv>>;

/**
 * The provider, or null without OIDC_ISSUER, when the other settings wait
 * unread, so an owner can turn single sign-on off by its one line. The one
 * exception is OIDC_PASSWORD_LOGIN=false, which would then leave nobody a
 * way in.
 */
export function ssoSettings(env: Oidc, server: { production: boolean; publicOrigin: string }): { sso: SsoSettings | null; passwordLogin: boolean } {
  if (env.OIDC_ISSUER === undefined) {
    if (env.OIDC_PASSWORD_LOGIN === "false") throw new Error("OIDC_PASSWORD_LOGIN=false needs OIDC_ISSUER as well: without either, nobody could sign in.");
    return { sso: null, passwordLogin: true };
  }
  const { issuer, host } = issuerOf(env.OIDC_ISSUER, server.production);
  const clientId = env.OIDC_CLIENT_ID?.trim();
  if (clientId === undefined || clientId === "") throw new Error("OIDC_ISSUER needs OIDC_CLIENT_ID, the client's ID at the provider.");
  if (!CLIENT_ID.test(clientId)) throw new Error("OIDC_CLIENT_ID must be the client's ID as the provider shows it, at most 255 characters.");
  checkAddress(env.OIDC_ADDRESS);
  const sso: SsoSettings = {
    issuer,
    clientId,
    clientSecret: secretOf(env),
    name: nameOf(env.OIDC_PROVIDER_NAME) ?? host,
    autoCreate: flagOf("OIDC_AUTO_CREATE", env.OIDC_AUTO_CREATE, false),
    hosts: [host, ...hostsOf(env.OIDC_HOSTS)],
    redirectUri: `${server.publicOrigin}${CALLBACK_PATH}`,
  };
  return { sso, passwordLogin: flagOf("OIDC_PASSWORD_LOGIN", env.OIDC_PASSWORD_LOGIN, true) };
}

function flagOf(setting: string, text: string | undefined, unset: boolean): boolean {
  if (text === undefined) return unset;
  if (text !== "true" && text !== "false") throw new Error(`${setting} must be true or false.`);
  return text === "true";
}

/**
 * The issuer and its host. The text must already be in the form a URL
 * parser gives it, since tokens and `sso_identities` hold it as a text, so
 * a host in capitals, a `:443` or a `..` stops the boot rather than making
 * a second name for one provider. Outside production a provider on this
 * machine's loopback passes too, for tests and development.
 */
function issuerOf(issuer: string, production: boolean): { issuer: string; host: string } {
  const url = issuer.length <= ISSUER_MAX && ISSUER_TEXT.test(issuer) && URL.canParse(issuer) ? new URL(issuer) : null;
  // A bare host is the one text a parser changes on its own, by adding the slash the provider may not write.
  if (url === null || (url.href !== issuer && url.href !== `${issuer}/`)) throw new Error(ISSUER_RULE);
  if (!production && url.protocol === "http:" && url.hostname === "127.0.0.1") return { issuer, host: url.hostname };
  if (url.protocol !== "https:" || url.port !== "" || !isHostName(url.hostname)) throw new Error(ISSUER_RULE);
  return { issuer, host: url.hostname };
}

const ISSUER_RULE = "OIDC_ISSUER must be the provider's issuer, an https:// address on port 443 such as https://auth.example.com, with a lowercase DNS name and no query or credentials.";

function hostsOf(text: string | undefined): string[] {
  const hosts = (text ?? "").split(/[ \t\n,]+/).filter((host) => host !== "");
  if (hosts.length > HOSTS_MAX || !hosts.every(isHostName)) {
    throw new Error("OIDC_HOSTS must be at most 8 lowercase DNS names with commas between them, such as oauth2.googleapis.com,www.googleapis.com, with no IP address, port or scheme.");
  }
  return [...new Set(hosts)];
}

/**
 * A private address alone: 10/8, 172.16/12, 192.168/16, or 100.64/10,
 * which a tailnet uses. The setting takes the issuer's host past the
 * proxy's refusal of private addresses and has the owner open their
 * firewall for it, and a public address there would open this host's own
 * to image fetches as well. Only the egress proxy uses the address. It is
 * checked here too, so a typing error stops both rather than the proxy alone.
 */
function checkAddress(text: string | undefined): void {
  if (text === undefined) return;
  const [a = 0, b = 0] = text.split(".").map(Number);
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  if (!isIPv4(text) || !isPrivate) {
    throw new Error("OIDC_ADDRESS must be the issuer host's private IPv4 address, such as 192.168.1.20. For a provider at a public address, leave it unset.");
  }
}

function nameOf(text: string | undefined): string | null {
  if (text === undefined) return null;
  const name = text.normalize("NFC").trim();
  if ([...name].length > NAME_MAX || !name.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(name) || !hasVisibleCharacter(name)) {
    throw new Error("OIDC_PROVIDER_NAME must be 1 to 40 characters, such as Authelia.");
  }
  return name;
}

function secretOf(env: Oidc): string | null {
  if (env.OIDC_CLIENT_SECRET !== undefined && env.OIDC_CLIENT_SECRET_FILE !== undefined) throw new Error("Set OIDC_CLIENT_SECRET or OIDC_CLIENT_SECRET_FILE, not both.");
  const setting = env.OIDC_CLIENT_SECRET_FILE === undefined ? "OIDC_CLIENT_SECRET" : "OIDC_CLIENT_SECRET_FILE";
  const text = env.OIDC_CLIENT_SECRET_FILE === undefined ? env.OIDC_CLIENT_SECRET : readSecret(env.OIDC_CLIENT_SECRET_FILE);
  if (text === undefined) return null;
  const secret = text.trim();
  if (!CLIENT_SECRET.test(secret)) throw new Error(`${setting} must hold the client's secret as the provider shows it, on one line.`);
  return secret;
}

function readSecret(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    // The error's own message repeats the path, which can be a secret pasted into the wrong setting.
    throw new Error(`OIDC_CLIENT_SECRET_FILE could not be read (${(err as NodeJS.ErrnoException).code ?? "error"}).`);
  }
}
