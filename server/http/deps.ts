import type pg from "pg";
import type { Dispatcher } from "undici";
import type { PasswordHasher } from "#core/server/passwords.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import type { SessionStore } from "../auth/sessions.ts";
import type { ReaderCleanups } from "../campaigns/readerCleanups.ts";
import type { Config } from "../config.ts";
import type { ImageCleanup } from "../images/cleanup.ts";
import type { Holds } from "../live/holds.ts";
import type { MailQueue } from "../mail/queue.ts";
import type { OidcClient } from "../sso/oidc.ts";

/** What the account and sign-in routes share, made once by `buildApp()` (server/app.ts). */
export type AuthDeps = {
  pool: pg.Pool;
  config: Config;
  sessions: SessionStore;
  /** The bounded argon2id queue every password check and hash waits in (section 6). */
  hasher: PasswordHasher;
  limits: SlowLimits;
  /** The key a typed address is counted under (server/auth/addressKey.ts). */
  addressKey: Buffer;
  /** Whether the server sends email (section 2). The routes that need it are registered only when it does. */
  email: boolean;
  /** The mail queue, on a server with email, else null. */
  mail: MailQueue | null;
  /** The strict egress port's dispatcher (server/egress.ts), for Turnstile and the breached-password check. */
  strict: Dispatcher;
  /** The sign-in provider's client, or null on a server without single sign-on (docs/design/sso.md). */
  sso: OidcClient | null;
  /** The image cleanup, whose mover a deletion of an account or a campaign starts once it commits (docs/design/m4b-images.md, section 5.10). */
  imageCleanup: Pick<ImageCleanup, "moveAfter">;
  /** The queue of reader cleanups, which a leave, a removal, a role change or a deletion feeds once it commits (D-261223-44). */
  readerCleanups: Pick<ReaderCleanups, "after" | "hurry">;
  /** The live socket's holds, which every route that changes who reads what takes around its write (docs/design/m5-coediting.md, section 5.9). */
  holds: Holds;
};
