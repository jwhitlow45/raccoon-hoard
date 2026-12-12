import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import ConnectionParameters from "pg/lib/connection-parameters.js";
import { z } from "zod";
import { normalizeEmail } from "#shared/accounts.ts";
import { APP_DIR, checkDatabaseDisk } from "./disk.ts";

/**
 * Every environment variable the server reads, validated once at boot.
 *
 * A misconfiguration fails here, before the server listens, rather than
 * halfway through a session. Production refuses to start without the values
 * its security depends on (docs/assurance-case.md): an exact https public
 * origin for the CSRF check, both egress proxies, so no outbound request can
 * ever go direct, and the key that encrypts the secrets the app must be able
 * to show again.
 *
 * Shaped after raccoon-vtt's server/config.ts at commit d2768be0.
 */

/** The longest DNS name, without the trailing dot. */
const HOST_MAX = 253;
const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^(?:${HOST_LABEL}\\.)+${HOST_LABEL}$`);

/**
 * Whether `value` can be SMTP_HOST: a lowercase DNS name by the host rule
 * of an address (shared/accounts.ts), two or more labels of 1 to 63
 * letters, digits and hyphens, no hyphen at either end of a label, a letter
 * in the last one, and 253 characters at most. So never an IP address,
 * which TLS could not check against a name and squid's name list could not
 * match, never a port or a scheme, and never a leading dot, which squid
 * reads as every subdomain. docker/egress-entrypoint.sh checks the same
 * rule before it writes the name into squid's list.
 */
export function isSmtpHost(value: string): boolean {
  return value.length <= HOST_MAX && HOST_NAME.test(value) && /[a-z]/.test(value.slice(value.lastIndexOf(".") + 1));
}

/** Digits only, so `1e3`, `0x10` and `5.0`, which a number coercion takes, stop the boot. */
function wholeNumber(min: number, max: number) {
  return z
    .string()
    .regex(/^\d{1,7}$/, `must be a whole number from ${min} to ${max}`)
    .transform(Number)
    .pipe(z.number().int().min(min, `must be a whole number from ${min} to ${max}`).max(max, `must be a whole number from ${min} to ${max}`));
}

/**
 * A count of bytes, digits only as `wholeNumber()` takes them, with room for
 * the 11 digits of 64 GiB. The message names the bounds in MiB and GiB,
 * since the settings are set in bytes but read in those.
 */
function byteCount(min: number, max: number, bounds: string) {
  return z
    .string()
    .regex(/^\d{1,12}$/, `must be a whole number of bytes from ${bounds}`)
    .transform(Number)
    .pipe(z.number().int().min(min, `must be a whole number of bytes from ${bounds}`).max(max, `must be a whole number of bytes from ${bounds}`));
}

const MIB = 1_048_576;
const GIB = 1_024 * MIB;

/** IMAGE_DIR in development: `data/images` under the app's folder, which .gitignore holds. */
export const DEVELOPMENT_IMAGE_DIR = join(APP_DIR, "data", "images");

const proxyUrl = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//.test(value), "must be an http:// or https:// URL");

/**
 * A Turnstile key as Cloudflare's dashboard shows it, such as
 * `0x4AAAAAAA...`: printable ASCII with no space, so a key pasted with a
 * line break or a quote stops the boot rather than failing every check.
 * The messages name no value, since one of the two keys is a secret.
 */
const turnstileKey = z
  .string()
  .max(256, "must be at most 256 characters")
  .regex(/^[\x21-\x7e]+$/, "must be the key as Cloudflare shows it, with no spaces or line breaks");

const Env = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  /** 3010 rather than RaccoonVTT's 3000, so both run side by side in development. The image sets 3000. */
  PORT: z.coerce.number().int().min(1).max(65_535).default(3010),
  HOST: z.string().min(1).default("127.0.0.1"),
  DATABASE_URL: z.string().min(1),
  /**
   * The database role the app's runtime pool logs in as, apart from the
   * owner in DATABASE_URL (docs/design/m2-campaigns.md, section 2). Unset,
   * `<database>_app` after DATABASE_URL's database.
   */
  DATABASE_APP_ROLE: z.string().optional(),
  PUBLIC_ORIGIN: z.string().url().optional(),
  EGRESS_STRICT_PROXY: proxyUrl.optional(),
  EGRESS_PUBLIC_PROXY: proxyUrl.optional(),
  SECRET_KEY: z.string().optional(),
  /**
   * `1` takes the client address from CF-Connecting-IP, for a front end that
   * overwrites that header with the real address, as Cloudflare does. Left
   * at `0`, the socket's address (server/auth/clientIp.ts).
   */
  TRUST_CF_CONNECTING_IP: z.enum(["0", "1"]).default("0"),
  /** Accounts open sign-up makes in a day from one client address (docs/design/m1-accounts.md, section 6). */
  SIGNUPS_PER_IP_PER_DAY: wholeNumber(1, 1_000).default(5),
  /** Accounts open sign-up makes in a day across the server. */
  SIGNUPS_PER_DAY: wholeNumber(1, 100_000).default(50),
  /**
   * The campaigns an account may already be a DM of when it creates one
   * (docs/design/m2-campaigns.md, section 3, D-261201-16), so handing one
   * on frees its place and a promotion is never refused for it.
   */
  CAMPAIGNS_PER_ACCOUNT: wholeNumber(1, 1_000).default(20),
  /** Campaigns one account creates in a day. */
  NEW_CAMPAIGNS_PER_DAY: wholeNumber(1, 1_000).default(5),
  /** The members one campaign may hold, RaccoonVTT's room cap by default, which a join past it meets as `409 campaign_full`. */
  MEMBERS_PER_CAMPAIGN: wholeNumber(2, 500).default(50),
  /**
   * The DM pages a campaign holds, the trash included (docs/design/m3-pages.md,
   * section 3, D-261202-15, D-261202-25), which a new one past it meets as
   * `409 page_limit`.
   */
  PAGES_PER_CAMPAIGN: wholeNumber(100, 100_000).default(5_000),
  /** The only-me pages each member holds in a campaign, the trash included (D-261202-25). */
  PAGES_PER_PLAYER: wholeNumber(1, 10_000).default(100),
  /** New pages one account makes in a day, counted apart for DM pages and for only-me pages, stubs included. */
  NEW_PAGES_PER_DAY: wholeNumber(1, 10_000).default(500),
  /**
   * The bytes a campaign's DM pages count, the trash included (section 7,
   * D-261202-29), which a write that grows them past it meets as
   * `409 page_space`. 256 MiB by default.
   */
  PAGE_BYTES_DMS: byteCount(MIB, 64 * GIB, "1 MiB (1048576) to 64 GiB (68719476736)").default(256 * MIB),
  /** The bytes each owner's only-me pages in a campaign count, the trash included. 2 MiB by default. */
  PAGE_BYTES_PER_PLAYER: byteCount(MIB, GIB, "1 MiB (1048576) to 1 GiB (1073741824)").default(2 * MIB),
  /**
   * A folder on the database's disk, whose free space every write that can
   * grow page text reads first (section 7, server/disk.ts). Unset, the
   * app's own folder, which is right while both share one disk. Checked
   * at boot.
   */
  DATABASE_DISK_DIR: z.string().min(1).max(4_096).optional(),
  /**
   * Where images live (docs/design/m4b-images.md, section 3): the server
   * makes `campaigns/`, `tmp/` and `trash/` there and refuses to start when
   * it cannot write it. `/data/images` in the image, and `data/images` under
   * the app's folder in development. A relative folder is read from where
   * the server starts.
   */
  IMAGE_DIR: z
    .string()
    .min(1)
    .max(4_096)
    .transform((dir) => resolve(dir))
    .default(DEVELOPMENT_IMAGE_DIR),
  /** The counted bytes a campaign's DM pages' images hold (section 7, D-261208-106). 336 MiB by default. */
  IMAGE_BYTES_DMS: byteCount(MIB, 64 * GIB, "1 MiB (1048576) to 64 GiB (68719476736)").default(336 * MIB),
  /** The counted bytes each member's own only-me pages' images hold in one campaign. 2 MiB by default (D-261208-132). */
  IMAGE_BYTES_PER_PLAYER: byteCount(MIB, GIB, "1 MiB (1048576) to 1 GiB (1073741824)").default(2 * MIB),
  /**
   * `0` turns adding an image from its address off (docs/design/m4b-images.md,
   * section 5.5, D-261208-142): the fetch route answers `403 fetch_off` and
   * `GET /api/config` says so. docker/egress-entrypoint.sh reads the same
   * value and closes squid's public port. On, `1`, by default.
   */
  IMAGE_FETCH: z.enum(["0", "1"]).default("1"),
  /** The SMTP relay. Set, the server has email (docs/design/m1-accounts.md, section 2). */
  SMTP_HOST: z.string().refine(isSmtpHost, "must be a lowercase DNS name such as smtp.example.com, with no IP address, port, scheme or leading dot").optional(),
  /** 465 for TLS from the start, 587 for STARTTLS, which the transport then requires. */
  SMTP_PORT: z
    .enum(["465", "587"])
    .transform((port) => (port === "465" ? 465 : 587))
    .default(587),
  SMTP_USER: z.string().max(1_000).optional(),
  SMTP_PASSWORD: z.string().max(1_000).optional(),
  /** The address every email comes from, in normalizeEmail()'s form. */
  SMTP_FROM: z
    .string()
    .refine((text) => normalizeEmail(text) !== null, "must be one email address, such as hoard@example.com")
    .transform((text) => normalizeEmail(text) ?? text)
    .optional(),
  /** Development and tests: each email becomes a file in this folder instead of being sent. */
  DEV_MAIL_DIR: z.string().max(4_096).optional(),
  /**
   * Cloudflare Turnstile's keys (docs/design/m1-accounts.md, section 6):
   * the site key goes to every page, and the secret only to Cloudflare.
   * Both or neither, checked below.
   */
  TURNSTILE_SITE_KEY: turnstileKey.optional(),
  TURNSTILE_SECRET: turnstileKey.optional(),
  /** `1` turns on the breached-password check through the Pwned Passwords range API (docs/design/m1-accounts.md, section 6). */
  PWNED_PASSWORDS: z.enum(["0", "1"]).default("0"),
});

export type Config = Omit<z.infer<typeof Env>, "SECRET_KEY" | "DATABASE_APP_ROLE"> & {
  production: boolean;
  /** The app's database role: DATABASE_APP_ROLE, or `<database>_app` without it. */
  appRole: string;
  /** The exact origin a browser sends in `Origin`: scheme, host and port, no trailing slash. */
  publicOrigin: string;
  /** 32 bytes for AES-256-GCM, decoded from SECRET_KEY. */
  secretKey: Buffer;
};

/**
 * The key development and tests run with when SECRET_KEY is unset. Anyone
 * can read it here, so it protects nothing, which is fine for a laptop's
 * own database. Production refuses to start without its own key.
 */
export const DEVELOPMENT_SECRET_KEY = createHash("sha256").update("raccoon-hoard development secret key").digest();

/** Where a browser opens the app in development: Vite, which proxies to this server (vite.config.ts). */
export const DEVELOPMENT_ORIGIN = "http://localhost:5180";

const KEY_HINT = "32 random bytes in base64, made with: openssl rand -base64 32";

/** Compose passes `NAME: ${NAME}` with NAME unset as an empty string, which means the same as leaving it out. */
function withoutEmpty(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && value !== "") out[key] = value;
  return out;
}

/** What emails come from with DEV_MAIL_DIR and no SMTP_FROM: a reserved domain, since the files go nowhere. */
export const DEVELOPMENT_MAIL_FROM = "hoard@example.com";

/** Whether this server sends email: through the SMTP relay, or into DEV_MAIL_DIR's files. */
export function hasEmail(config: Pick<Config, "SMTP_HOST" | "DEV_MAIL_DIR">): boolean {
  return config.SMTP_HOST !== undefined || config.DEV_MAIL_DIR !== undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(withoutEmpty(env));
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  const production = c.NODE_ENV === "production";
  checkMail(c, production);
  // The page needs the site key to show the check and the server the
  // secret to verify it, so either one alone would refuse every challenged
  // sign-in and every open sign-up.
  if ((c.TURNSTILE_SITE_KEY === undefined) !== (c.TURNSTILE_SECRET === undefined)) {
    throw new Error("TURNSTILE_SITE_KEY and TURNSTILE_SECRET go together: set both, or neither.");
  }
  if (production) {
    const missing = (["PUBLIC_ORIGIN", "EGRESS_STRICT_PROXY", "EGRESS_PUBLIC_PROXY", "SECRET_KEY"] as const).filter((k) => c[k] === undefined);
    if (missing.length > 0) {
      const hint = missing.includes("SECRET_KEY") ? ` SECRET_KEY is ${KEY_HINT}.` : "";
      throw new Error(`Refusing to start in production without ${missing.join(", ")}.${hint}`);
    }
  }
  checkDatabaseDisk(c);
  const publicOrigin = c.PUBLIC_ORIGIN === undefined ? DEVELOPMENT_ORIGIN : originOf(c.PUBLIC_ORIGIN);
  // HTTPS is the front end's job, but the session cookie will be a Secure
  // `__Host-` cookie and HSTS is sent, so a production origin over plain
  // HTTP would serve a site no browser can sign in to.
  if (production && !publicOrigin.startsWith("https://")) {
    throw new Error("Refusing to start in production with a PUBLIC_ORIGIN that is not https.");
  }
  // The key's text is dropped once decoded. The decoded key and the
  // database URL's password stay in the config, and only the logger hides
  // them (log.ts), so never print the config outside the logger.
  const { SECRET_KEY: keyText, DATABASE_APP_ROLE: roleSetting, ...rest } = c;
  const secretKey = keyText === undefined ? DEVELOPMENT_SECRET_KEY : secretKeyOf(keyText);
  const appRole = appRoleOf(c.DATABASE_URL, roleSetting);
  return { ...rest, production, publicOrigin, secretKey, appRole };
}

/**
 * DATABASE_URL as node-postgres resolves it for the owner's connection, in
 * every form it takes (D-261201-110), built the way the owner's own clients
 * build it, from `{ connectionString }`. A `user` in the query wins over the
 * URL's own, a URL with no database takes PGDATABASE or else the login's
 * name, and a URL with no host takes `?host=`, as pg does. A string pg
 * cannot read stops the boot, and the message leaves it out, since it
 * holds the owner's password.
 */
export function ownerConnection(databaseUrl: string): ConnectionParameters {
  try {
    return new ConnectionParameters({ connectionString: databaseUrl });
  } catch {
    throw new Error("DATABASE_URL must be a connection string node-postgres reads, such as postgres://hoard:password@postgres:5432/hoard.");
  }
}

/**
 * A role name the schema can make, which Postgres keeps for itself when it
 * starts with `pg_` or is `public` or `none`. `current_user`,
 * `current_role` and `session_user` are ordinary names once quoted, as
 * the schema's `format('%I')` quotes them.
 */
const ROLE_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const RESERVED_ROLES = ["public", "none"];

/**
 * The app's database role. Two servers on one cluster always use different
 * databases, so the default name keeps their roles, passwords and grants
 * apart (D-261201-102). The messages name the setting and never a value
 * from DATABASE_URL.
 */
function appRoleOf(databaseUrl: string, setting: string | undefined): string {
  const { user, database } = ownerConnection(databaseUrl);
  const name = setting ?? `${database ?? ""}_app`;
  if (ROLE_NAME.test(name) && !name.startsWith("pg_") && !RESERVED_ROLES.includes(name) && name !== user) return name;
  if (setting === undefined) {
    throw new Error("DATABASE_URL's database makes no name for the app's database role, so set DATABASE_APP_ROLE to 1 to 63 lowercase letters, digits and underscores, starting with a letter, such as hoard_app.");
  }
  if (name === user) throw new Error("DATABASE_APP_ROLE must differ from the login in DATABASE_URL, which owns the database.");
  if (RESERVED_ROLES.includes(name)) throw new Error("DATABASE_APP_ROLE cannot be public or none, which Postgres keeps for itself.");
  throw new Error("DATABASE_APP_ROLE must be 1 to 63 lowercase letters, digits and underscores, starting with a letter and not with pg_.");
}

/**
 * The email settings that only make sense together. Each message names
 * settings and never a value, since one of them is a password.
 */
function checkMail(c: z.infer<typeof Env>, production: boolean): void {
  if ((c.SMTP_USER === undefined) !== (c.SMTP_PASSWORD === undefined)) {
    throw new Error("SMTP_USER and SMTP_PASSWORD go together: set both, or neither for a relay that takes no login.");
  }
  if (c.SMTP_HOST !== undefined && c.SMTP_FROM === undefined) {
    throw new Error("SMTP_HOST needs SMTP_FROM, the address emails come from, such as hoard@example.com.");
  }
  if (c.DEV_MAIL_DIR !== undefined && production) {
    throw new Error("Refusing to start in production with DEV_MAIL_DIR, which is for development and tests. Set SMTP_HOST to send email.");
  }
  if (c.DEV_MAIL_DIR !== undefined && c.SMTP_HOST !== undefined) {
    throw new Error("Set SMTP_HOST or DEV_MAIL_DIR, not both: DEV_MAIL_DIR writes each email to a file instead of sending it.");
  }
}

/**
 * Node's base64 decoder skips characters it does not know, so a pasted key
 * with a stray character would quietly become a different, shorter key.
 * The text is checked first, and the decoded length after.
 */
function secretKeyOf(value: string): Buffer {
  const text = value.trim();
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(text) ? Buffer.from(text, "base64") : Buffer.alloc(0);
  if (key.length !== 32) throw new Error(`SECRET_KEY must be ${KEY_HINT}.`);
  return key;
}

/**
 * The CSRF check compares the browser's `Origin` header with this exactly,
 * and a browser sends a bare origin: scheme, host and port, no trailing
 * slash. So `https://hoard.example.com/` is normalized to that, while a
 * path, query or credentials mean the value is not an origin at all and
 * would refuse every request, so they stop the boot instead. The message
 * leaves the value out, since credentials in it would land in the log.
 */
function originOf(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`PUBLIC_ORIGIN must be http or https, not ${url.protocol}`);
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("PUBLIC_ORIGIN must be an origin like https://hoard.example.com, with no path, query or credentials.");
  }
  return url.origin;
}
