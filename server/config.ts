import { createHash } from "node:crypto";
import { z } from "zod";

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

const proxyUrl = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//.test(value), "must be an http:// or https:// URL");

const Env = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  /** 3010 rather than RaccoonVTT's 3000, so both run side by side in development. The image sets 3000. */
  PORT: z.coerce.number().int().min(1).max(65_535).default(3010),
  HOST: z.string().min(1).default("127.0.0.1"),
  DATABASE_URL: z.string().min(1),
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
});

export type Config = Omit<z.infer<typeof Env>, "SECRET_KEY"> & {
  production: boolean;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(withoutEmpty(env));
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  const c = parsed.data;
  const production = c.NODE_ENV === "production";
  if (production) {
    const missing = (["PUBLIC_ORIGIN", "EGRESS_STRICT_PROXY", "EGRESS_PUBLIC_PROXY", "SECRET_KEY"] as const).filter((k) => c[k] === undefined);
    if (missing.length > 0) {
      const hint = missing.includes("SECRET_KEY") ? ` SECRET_KEY is ${KEY_HINT}.` : "";
      throw new Error(`Refusing to start in production without ${missing.join(", ")}.${hint}`);
    }
  }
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
  const { SECRET_KEY: keyText, ...rest } = c;
  const secretKey = keyText === undefined ? DEVELOPMENT_SECRET_KEY : secretKeyOf(keyText);
  return { ...rest, production, publicOrigin, secretKey };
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
