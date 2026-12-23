import { writeSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import type pg from "pg";
import { SIGNUP_MODES, normalizeEmail, type SignupMode } from "#shared/accounts.ts";
import { typedNameMatches, type OnlyDmCampaign } from "#shared/campaigns.ts";
import { deleteAccount } from "./accounts/deleteAccount.ts";
import { ADMIN_RESET_MINUTES, mintResetLink, resetLink } from "./accounts/emailLinks.ts";
import { INVITE_DAYS, INVITE_NOTE_MAX, INVITE_USES, inviteLink, liveInvites, mintInvite, revokeInvite } from "./accounts/invites.ts";
import { recoverAccount } from "./accounts/recover.ts";
import { effectiveSignupMode, setSignupMode, storedSignupMode } from "./accounts/signupMode.ts";
import { endSessions, type SessionLog } from "./auth/sessions.ts";
import { everyCampaign, readCampaign } from "./campaigns/campaigns.ts";
import { deleteNamedCampaign } from "./campaigns/deletion.ts";
import { afterKeepsADm, keepsADmViolation, lockForDeletion, MemberSetGrew, OnlyDm, onlyDmCampaigns, retryIfMemberSetGrew } from "./campaigns/membership.ts";
import { ReaderCleanups, type CleanupLog as ReaderCleanupLog } from "./campaigns/readerCleanups.ts";
import { lockCampaign } from "./campaigns/scope.ts";
import { HttpError } from "./auth/http.ts";
import { withTx, type Queryable } from "./auth/tx.ts";
import { hasEmail, loadConfig, type Config } from "./config.ts";
import { ImageCleanup, type CleanupLog } from "./images/cleanup.ts";
import { closePool, getOwnerPool, onConnectionLost, runSchemaOn, STARTUP_LOCK_HELD, tryServingLock } from "./db.ts";
import { scrubLine, scrubText, serializeError } from "./log.ts";
import { testEmail } from "./mail/texts.ts";
import { createMailTransport, describeSendFailure, responseCodeOf } from "./mail/transport.ts";
import { printable } from "./printable.ts";
import { ChoiceRefused, ChoicesNeeded, finishRestore, noteDeletedAccount, RESTORE_LOCK_LOST, RestoreRefused, type OrphanedCampaign, type RestoreChoice } from "./restore.ts";

/**
 * The admin command (docs/design/m1-accounts.md, section 4.7). It runs in
 * the app's container, since the image carries `server/` whole:
 *
 *   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts <command>
 *
 * It reads the server's own environment, so its links use PUBLIC_ORIGIN
 * and it knows what the server knows, such as whether the server has
 * email. In development it also reads .env.local.
 *
 * Its output is for the owner's terminal. Each action that changes
 * something also writes one scrubbed line to stderr, as the server's log
 * would hold it (D-261129-22), and that line never holds a token, an
 * address or a name. Text other people typed, such as display names, is
 * printed through printable(), so it cannot send escape sequences to the
 * terminal.
 *
 * The shape of raccoon-vtt's scripts/admin.ts at commit d2768be0258d: its
 * usage, its leading flags, its exit codes (2 for a mistake in the command,
 * 1 for anything else) and closing the pool on every path. The commands
 * are Hoard's.
 */
const USAGE = `Usage: node server/admin.ts [--no-schema] <command>

  --no-schema                                 leave the schema as it is, for a server already running it

  invite [--uses N] [--days N] [--note TEXT]  make a sign-up invite and print its link
  invites                                     list sign-up invites that still work
  revoke-invite <id>                          stop an invite at once
  signup-mode [open|invite|closed]            show or set who can sign up
  accounts                                    every account: id, email, name, made, confirmed, devices, last use, and
                                              whether it has a password and is linked to the sign-in provider
  reset-link <email>                          print a link that sets a new password
  sign-out <email>                            sign out every device of an account
  recover <email> [<new address>]             end every way into an account that somebody else gets into, and print a link
                                              that sets a new password. The new address is its person's own, for an account
                                              whose address somebody changed
  delete-account <email>                      delete an account, after typing its address again
  campaigns                                   every campaign: id, name, members, archived, made
  delete-campaign <id>                        delete a campaign, after typing its name again
  test-email <address>                        send a test email with the SMTP settings
  finish-restore [--delete <campaign>] [--hand <campaign>=<account>] [--images-missing]
                                              finish restoring a backup, so the server can start`;

class UsageError extends Error {}

/** A failure the command explains itself, in words that are safe to print, exit 1. */
class CommandFailed extends Error {}

/** One line for stderr, scrubbed as the server's log lines are, at info unless a warning. */
function record(msg: string, fields: Record<string, unknown>, level: 30 | 40 | 50 = 30): void {
  process.stderr.write(scrubLine(JSON.stringify({ level, time: Date.now(), msg, ...fields })));
}

/** The image cleanup's lines, on stderr as the server's log would hold them. */
const cleanupLog: CleanupLog = {
  info: ((fields: Record<string, unknown>, msg: string) => record(msg, fields)) as CleanupLog["info"],
  warn: ((fields: Record<string, unknown>, msg: string) => record(msg, fields, 40)) as CleanupLog["warn"],
};

/** The reader cleanups' lines, on stderr as the server's log would hold them. */
const readerLog: ReaderCleanupLog = {
  warn: (fields, msg) => record(msg, fields, 40),
  error: (fields, msg) => record(msg, fields, 50),
};

/** A warning from the schema run, such as the settings it removed from the app's role, in the line the server's boot writes. */
function schemaWarning(warning: string): void {
  process.stderr.write(scrubLine(JSON.stringify({ level: 40, time: Date.now(), msg: "schema warning", warning })));
}

const stderrLog: SessionLog = { info: (fields, msg) => record(msg, fields) };

/**
 * One answer from the terminal, as RaccoonVTT's prompts read them. A piped
 * stdin, as in a script or a test, is read line by line, and an address is
 * no secret, so the answer is echoed.
 */
async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  try {
    if (process.stdin.isTTY) return await rl.question(question);
    process.stdout.write(question);
    const next = await rl[Symbol.asyncIterator]().next();
    process.stdout.write("\n");
    return next.done ? "" : String(next.value);
  } finally {
    rl.close();
  }
}

/** The owner's reset link, with what whoever sends it on has to know. */
function printResetLink(config: Config, email: string, token: string): void {
  if (config.passwordLogin) console.log(`A link that sets a new password for ${email}, for 24 hours. Every device is signed out when it is used:`);
  else console.log(`A link that sets a new password for ${email}, for 24 hours. Whoever uses it is signed in to the account, and every other device is signed out:`);
  console.log(resetLink(config.publicOrigin, token));
  console.log("The link is shown only now. Send it to the person it is for, and only to their own address or in person.");
}

/** A time as the owner reads it: the date and the minute, in UTC. */
function when(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where each kind of ID comes from, for the refusal of an argument that is not one. */
const ID_SOURCES = { campaign: ["a campaign", "campaigns"], invite: ["an invite", "invites"] } as const;

/**
 * An ID argument, in lowercase. Its refusal never repeats what was typed,
 * since error messages go to stderr, and an argument that is no ID can be
 * a campaign's name, an address or a sign-up link with its token.
 */
function idArg(value: string | undefined, kind: keyof typeof ID_SOURCES): string {
  const [what, lister] = ID_SOURCES[kind];
  if (value === undefined) throw new UsageError(`That command needs ${what} ID. \`${lister}\` lists them.`);
  if (!UUID.test(value)) throw new UsageError(`That is not ${what} ID. \`${lister}\` lists them.`);
  return value.toLowerCase();
}

/** A refusal that, like every error message, names no address. */
const NO_ACCOUNT = "No account uses that address.";

/**
 * An address argument in `normalizeEmail()`'s form. Its refusals never
 * repeat what was typed, since error messages go to stderr, which the
 * owner may keep as a record that holds no address (docs/operations.md).
 */
function emailArg(value: string | undefined): string {
  if (value === undefined) throw new UsageError("That command needs an email address.");
  const email = normalizeEmail(value);
  if (email === null) throw new UsageError("That is not an email address.");
  return email;
}

function wholeNumber(flag: string, value: string | undefined, range: { min: number; max: number }): number {
  const n = value !== undefined && /^\d{1,3}$/.test(value) ? Number(value) : Number.NaN;
  if (!(n >= range.min && n <= range.max)) throw new UsageError(`${flag} takes a whole number from ${range.min} to ${range.max}.`);
  return n;
}

/** The invite's own label: 1 to 100 characters once trimmed, with no control or format characters, as a display name. */
function noteArg(value: string | undefined): string {
  const note = (value ?? "").normalize("NFC").trim();
  const length = [...note].length;
  if (length === 0 || length > INVITE_NOTE_MAX || /[\p{Cc}\p{Cf}]/u.test(note)) {
    throw new UsageError(`--note takes 1 to ${INVITE_NOTE_MAX} characters, with no control or format characters.`);
  }
  return note;
}

function inviteOptions(args: string[]): { uses: number; days: number; note: string | null } {
  let uses: number = INVITE_USES.default;
  let days: number = INVITE_DAYS.default;
  let note: string | null = null;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === "--uses") uses = wholeNumber(flag, value, INVITE_USES);
    else if (flag === "--days") days = wholeNumber(flag, value, INVITE_DAYS);
    else if (flag === "--note") note = noteArg(value);
    // Without what was typed, which can be a note, and a note can hold a name.
    else throw new UsageError("invite takes --uses, --days and --note.");
  }
  return { uses, days, note };
}

/** What each mode means, in the words the command prints. */
function modeSentence(mode: SignupMode): string {
  switch (mode) {
    case "open":
      return "Sign-up is open: anyone who reaches the site can make an account, within the open sign-up limits.";
    case "invite":
      return "Sign-up is invite only: only someone with an invite can make an account.";
    case "closed":
      return "Sign-up is closed: only a sign-up invite from this command makes an account, and a campaign invite takes existing accounts only.";
  }
}

/**
 * Leading flags. `--no-schema` skips the schema run, as RaccoonVTT's does:
 * the running server has applied it already.
 */
function splitFlags(args: string[]): { noSchema: boolean; rest: string[] } {
  let i = 0;
  let noSchema = false;
  for (; i < args.length; i++) {
    if (args[i] === "--no-schema") noSchema = true;
    else break;
  }
  return { noSchema, rest: args.slice(i) };
}

async function main(argv: string[]): Promise<void> {
  const { noSchema, rest: args } = splitFlags(argv);
  const [command, ...rest] = args;
  if (!command || command === "help" || command === "--help") {
    console.log(USAGE);
    return;
  }
  const known = ["invite", "invites", "revoke-invite", "signup-mode", "accounts", "reset-link", "sign-out", "recover", "delete-account", "campaigns", "delete-campaign", "test-email", "finish-restore"];
  // Without what was typed, which can be an address or a name given before its command.
  if (!known.includes(command)) throw new UsageError(`That is not a command.\n\n${USAGE}`);
  // Read before anything else, so a mistake in them reaches no database.
  const finishing = command === "finish-restore" ? finishArgs(rest) : null;
  if (finishing !== null && noSchema) throw new UsageError("finish-restore applies the schema itself, as a start does, so it takes no --no-schema.");

  try {
    process.loadEnvFile(".env.local");
  } catch {
    // Production passes the environment directly.
  }
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    // The checks' own messages, which name settings and never their values.
    throw new UsageError(scrubText(err instanceof Error ? err.message : String(err)));
  }
  // The only command that needs no database.
  if (command === "test-email") return sendTestEmail(config, rest);
  // The owner's login, which row-level security does not bind, since the
  // command acts for the server's owner across every campaign.
  const pool = getOwnerPool(config.DATABASE_URL);
  try {
    if (finishing !== null) return await runFinishRestore(pool, config, finishing);
    if (!noSchema) await runSchemaOn(pool, config.appRole, schemaWarning);
    switch (command) {
      case "invite": {
        const opts = inviteOptions(rest);
        const { invite, token } = await mintInvite(pool, opts);
        console.log(`Sign-up invite ${invite.id}: ${plural(invite.maxUses, "use", "uses")}, until ${when(invite.expiresAt)}.`);
        console.log(inviteLink(config.publicOrigin, token));
        console.log("The link is shown only now. Send it to the person it is for.");
        record("invite made", { inviteId: invite.id, uses: invite.maxUses, days: opts.days });
        break;
      }
      case "invites": {
        const invites = await liveInvites(pool);
        if (invites.length === 0) console.log("No sign-up invites work now.");
        for (const invite of invites) {
          const note = invite.note === null ? "" : `  ${printable(invite.note)}`;
          console.log(`${invite.id}  ${invite.uses} of ${plural(invite.maxUses, "use", "uses")} taken  until ${when(invite.expiresAt)}${note}`);
        }
        break;
      }
      case "revoke-invite": {
        const id = idArg(rest[0], "invite");
        if (!(await revokeInvite(pool, id))) throw new UsageError(`No sign-up invite has the ID ${id}.`);
        console.log(`Invite ${id} is revoked. Its link no longer works.`);
        record("invite revoked", { inviteId: id });
        break;
      }
      case "signup-mode": {
        const [wanted] = rest;
        const email = hasEmail(config);
        if (wanted === undefined) {
          const stored = await storedSignupMode(pool);
          const mode = effectiveSignupMode(stored, email);
          console.log(modeSentence(mode));
          if (mode !== stored) console.log(`The stored mode is ${stored}, which needs email, and this server has none.`);
          break;
        }
        const mode = SIGNUP_MODES.find((m) => m === wanted);
        if (mode === undefined) throw new UsageError("signup-mode takes open, invite or closed.");
        if (mode === "open" && !email) {
          throw new UsageError("Open sign-up needs email, and this server has no SMTP settings, so the mode is unchanged.");
        }
        await setSignupMode(pool, mode);
        console.log(modeSentence(mode));
        record("sign-up mode set", { mode });
        break;
      }
      case "accounts": {
        const { rows } = await pool.query<{ id: string; email: string; display_name: string; created_at: Date; email_confirmed_at: Date | null; devices: number; last_use: Date | null; has_password: boolean; linked: boolean }>(
          `select u.id, u.email, u.display_name, u.created_at, u.email_confirmed_at,
             count(s.id)::int as devices, max(s.last_seen_at) as last_use, u.password_hash is not null as has_password,
             exists (select 1 from sso_identities i where i.user_id = u.id and i.issuer = $1) as linked
           from users u left join auth_sessions s on s.user_id = u.id and s.expires_at > now()
           group by u.id order by u.created_at, u.id`,
          [config.sso?.issuer ?? ""],
        );
        if (rows.length === 0) {
          console.log("No accounts.");
          break;
        }
        console.log(["id", "email", "name", "made", "confirmed", "devices", "last use", "password", "linked"].join("\t"));
        for (const r of rows) {
          const confirmed = r.email_confirmed_at === null ? "no" : when(r.email_confirmed_at);
          const lastUse = r.last_use === null ? "never" : when(r.last_use);
          // Names come from anyone who signs up, so they are printed escaped, and so are addresses, for the same terminal.
          console.log([r.id, printable(r.email), printable(r.display_name), when(r.created_at), confirmed, String(r.devices), lastUse, r.has_password ? "yes" : "no", r.linked ? "yes" : "no"].join("\t"));
        }
        break;
      }
      case "reset-link": {
        // Through mintResetLink(), as Forgot password is, so it takes the
        // account's row lock and voids the account's older reset links. It
        // is printed rather than mailed, so it spends no mail budget, and it
        // works for 24 hours (D-261129-15).
        const email = emailArg(rest[0]);
        const { rows } = await pool.query<{ id: string }>("select id from users where email = $1", [email]);
        const accountId = rows[0]?.id;
        if (accountId === undefined) throw new UsageError(NO_ACCOUNT);
        const minted = await withTx(pool, async (tx) => {
          const made = await mintResetLink(tx, accountId, ADMIN_RESET_MINUTES, { byOwner: true });
          // An account that moved since the lookup would get a link the
          // words below send to its old address, so the link and the
          // replacement of its older ones roll back.
          if (!made || made.account.email !== email) throw new UsageError(NO_ACCOUNT);
          return made;
        });
        printResetLink(config, email, minted.token);
        if (config.sso !== null) console.log(`It also unlinks ${config.sso.name}, if the account is linked there.`);
        console.log("If somebody else gets into the account, they can end this link before it is used. Run `recover` for the account instead.");
        record("reset link made", { accountId });
        break;
      }
      case "sign-out": {
        const email = emailArg(rest[0]);
        const { rows } = await pool.query<{ id: string }>("select id from users where email = $1", [email]);
        const accountId = rows[0]?.id;
        if (accountId === undefined) throw new UsageError(NO_ACCOUNT);
        // endSessions() writes the stderr line once this commits.
        const ended = await withTx(pool, async (tx) => {
          await lockAtAddress(tx, accountId, email);
          return endSessions(tx, accountId, { all: true }, "admin", stderrLog);
        });
        console.log(ended.length === 0 ? `${email} has no signed-in devices.` : `Signed out ${plural(ended.length, "device", "devices")} of ${email}.`);
        break;
      }
      case "recover": {
        const email = emailArg(rest[0]);
        const own = rest[1] === undefined ? undefined : emailArg(rest[1]);
        if (own === email) throw new UsageError("Both addresses are the same. To keep the address the account has, give it once.");
        const { rows } = await pool.query<{ id: string }>("select id from users where email = $1", [email]);
        const accountId = rows[0]?.id;
        if (accountId === undefined) throw new UsageError(NO_ACCOUNT);
        // recoverAccount() writes the stderr lines once this commits.
        const done = await withTx(pool, async (tx) => {
          await lockAtAddress(tx, accountId, email);
          return recoverAccount(tx, accountId, ADMIN_RESET_MINUTES, stderrLog, { email: own });
        }).catch((err: unknown) => {
          if (err instanceof HttpError && err.code === "email_taken") throw new UsageError("Another account uses the new address, so nothing was changed. If its person doesn't need that account, delete it first with `delete-account`. Otherwise use another address of theirs.");
          throw err;
        });
        console.log(`Ended every way into the account of ${email}: its password, its link to a sign-in provider, every link sent for it, and ${plural(done.devices, "signed-in device", "signed-in devices")}. Its pages and campaigns are as they were.`);
        if (own !== undefined) console.log(`Its address is ${own} now.`);
        printResetLink(config, own ?? email, done.token);
        // A reset by mail is a way in too, which nothing here can end while the address stays.
        if (own === undefined && config.passwordLogin && hasEmail(config)) {
          console.log("Whoever reads the mail at that address can still get in with Forgot password, and gets a mail when the link is used. If somebody changed the address, run `recover` again with the person's own address after it.");
        }
        break;
      }
      case "delete-account": {
        // The owner's exception to the current password (D-261129-25), so
        // typing the address a second time stands in for it, against a slip
        // of the hand rather than an attacker, who would already have the
        // server's shell.
        const email = emailArg(rest[0]);
        const { rows } = await pool.query<{ id: string; display_name: string }>("select id, display_name from users where email = $1", [email]);
        const found = rows[0];
        if (found === undefined) throw new UsageError(NO_ACCOUNT);
        // The only DM of a campaign hands it on or deletes it first, as Delete
        // account asks (docs/design/m2-campaigns.md, section 5.6), before the
        // prompt and again under the deletion's locks.
        const sole = await onlyDmCampaigns(pool, found.id);
        if (sole.length > 0) throw onlyDmRefusal(sole);
        console.log(`This deletes the account of ${printable(found.display_name)}, ${email}, and signs out every device. This can't be undone.`);
        const again = normalizeEmail(await ask("Type the address again to delete it: "));
        if (again !== email) throw new UsageError("The addresses differ, so nothing was deleted.");
        // deleteAccount() writes the stderr lines once this commits.
        let deleted: { done: boolean; campaigns: string[] };
        try {
          deleted = await retryIfMemberSetGrew(() =>
            withTx(pool, async (tx) => {
              const campaigns = await lockForDeletion(tx, found.id, () => lockAtAddress(tx, found.id, email));
              return { done: await deleteAccount(tx, found.id, { by: "owner", log: stderrLog }), campaigns };
            }),
          );
        } catch (err) {
          if (err instanceof OnlyDm) throw onlyDmRefusal(err.campaigns);
          if (keepsADmViolation(err)) {
            const after = afterKeepsADm(await onlyDmCampaigns(pool, found.id));
            if ("onlyDm" in after) throw onlyDmRefusal(after.onlyDm);
            throw new CommandFailed("A campaign of the account changed while it was being deleted, so nothing was deleted. Run the command again.");
          }
          if (err instanceof MemberSetGrew) throw new CommandFailed("The account joined a campaign while it was being deleted, so nothing was deleted. Run the command again.");
          throw err;
        }
        if (!deleted.done) throw new UsageError(NO_ACCOUNT);
        // Beside the record its trigger wrote, so a restore deletes it again even when the database was lost (docs/design/m4b-images.md, section 5.10).
        await noteDeletedAccount(config.IMAGE_DIR, found.id, cleanupLog);
        // The files the deletion queued go to the image trash, as after Delete account (docs/design/m4b-images.md, section 5.10).
        await new ImageCleanup({ pool, dir: config.IMAGE_DIR, log: cleanupLog }).afterDeletion(deleted.campaigns);
        // The account's names left in reader lists, which the deletion only marked for the cleanup (D-261223-44). A
        // server's sweep would take them within the hour, so the command takes them now.
        const readers = new ReaderCleanups({ pool, log: readerLog });
        for (const campaignId of deleted.campaigns) readers.after(campaignId, [found.id]);
        await readers.drained();
        console.log(`Deleted the account that used ${email}.`);
        break;
      }
      case "campaigns": {
        const campaigns = await everyCampaign(pool);
        if (campaigns.length === 0) {
          console.log("No campaigns.");
          break;
        }
        console.log(["id", "name", "members", "archived", "made"].join("\t"));
        for (const c of campaigns) {
          // A campaign's name is whatever its DM typed, so it prints escaped.
          console.log([c.id, printable(c.name), String(c.memberCount), c.archivedAt === null ? "no" : when(c.archivedAt), when(c.createdAt)].join("\t"));
        }
        break;
      }
      case "delete-campaign": {
        // Typing the name again is the owner's guard against a slip, as a
        // DM's Delete campaign asks for it (docs/design/m2-campaigns.md,
        // section 5.6, D-261201-18). The name prints to stdout only, and
        // the refusals name no campaign.
        const id = idArg(rest[0], "campaign");
        const found = await readCampaign(pool, id);
        if (found === null) throw new UsageError(noCampaign(id));
        console.log(`This deletes the campaign ${printable(found.name)}, with its ${plural(found.memberCount, "member", "members")} and everything in it. This can't be undone.`);
        const typed = await ask("Type the campaign's name to delete it: ");
        // Under the campaign's lock, as a DM's deletion runs, so the name is
        // compared with the one the last change committed, and the stderr
        // line is written once the deletion commits.
        const outcome = await withTx(pool, async (tx) => {
          await lockCampaign(tx, id);
          return deleteNamedCampaign(tx, id, (stored) => typedAsPrinted(typed, stored), (campaignId) => record("campaign deleted", { campaignId, by: "owner" }));
        });
        if (outcome === "gone") throw new UsageError(noCampaign(id));
        if (outcome === "name_mismatch") throw new UsageError("That isn't the campaign's name, so nothing was deleted.");
        // Its image folder goes to the image trash, as after a DM's Delete campaign.
        await new ImageCleanup({ pool, dir: config.IMAGE_DIR, log: cleanupLog }).afterDeletion([id]);
        console.log(`Deleted the campaign ${id}, with everything in it.`);
        break;
      }
    }
  } finally {
    await closePool();
  }
}

/**
 * The refusal to delete the only DM of a campaign (docs/design/m2-campaigns.md,
 * section 5.6). Each campaign prints to stdout by its ID and its name,
 * which whoever made it typed, so the name prints escaped, and the
 * refusal itself, for stderr, names no campaign, as error messages hold
 * no name or address.
 */
function onlyDmRefusal(campaigns: OnlyDmCampaign[]): UsageError {
  for (const c of campaigns) console.log(`${c.id}  ${printable(c.name)}`);
  return new UsageError(`The account is the only DM of ${campaigns.length === 1 ? "the campaign above" : `the ${campaigns.length} campaigns above`}, so nothing was deleted. Another member must become a DM of each, or it must be deleted, first.`);
}

/**
 * Whether the owner typed the campaign's name: as a DM's **Delete
 * campaign** takes it, or as the prompt printed it, escapes and all. A
 * name with a private-use or unassigned character, which the app takes,
 * prints that character as an escape such as `\u{e000}` that nobody can
 * type back. The check guards against a slip, so a match in either form
 * does.
 */
function typedAsPrinted(typed: string, stored: string): boolean {
  return typedNameMatches(typed, stored) || printable(typed.trim().normalize("NFC")) === printable(stored);
}

/** The refusal for an ID that names no campaign, which also answers one deleted while the command waited. */
function noCampaign(id: string): string {
  return `No campaign has the ID ${id}.`;
}

/**
 * Takes the account's row lock, as the server's own flows do, and checks
 * that it still uses the address the owner typed. The command found it by
 * that address outside the transaction, and an email change may have
 * moved it since, so a command that goes on by ID would act on an account
 * the owner never named. Throws, which rolls the transaction back, when
 * it no longer does.
 */
async function lockAtAddress(tx: Queryable, accountId: string, email: string): Promise<void> {
  const { rows } = await tx.query<{ email: string }>("select email from users where id = $1 for update", [accountId]);
  if (rows[0]?.email !== email) throw new UsageError(NO_ACCOUNT);
}

type FinishArgs = { choices: Map<string, RestoreChoice>; imagesMissing: boolean };

/**
 * finish-restore's choices, `--delete <campaign>` and `--hand
 * <campaign>=<account>`, one for each campaign at most, and
 * `--images-missing` (D-261212-17). Its refusals never repeat what was
 * typed, which could be a name.
 */
function finishArgs(args: string[]): FinishArgs {
  const choices = new Map<string, RestoreChoice>();
  let imagesMissing = false;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (flag === "--images-missing") {
      imagesMissing = true;
      i -= 1;
      continue;
    }
    const value = args[i + 1] ?? "";
    let campaign: string;
    let choice: RestoreChoice;
    if (flag === "--delete") {
      if (!UUID.test(value)) throw new UsageError("--delete takes a campaign's ID.");
      campaign = value.toLowerCase();
      choice = { kind: "delete" };
    } else if (flag === "--hand") {
      const [id = "", to = "", ...extra] = value.split("=");
      if (extra.length > 0 || !UUID.test(id) || !UUID.test(to)) throw new UsageError("--hand takes a campaign's ID and a member's account ID, as <campaign>=<account>.");
      campaign = id.toLowerCase();
      choice = { kind: "hand", to: to.toLowerCase() };
    } else {
      throw new UsageError("finish-restore takes --delete, --hand and --images-missing.");
    }
    if (choices.has(campaign)) throw new UsageError(`The campaign ${campaign} is given more than one choice.`);
    choices.set(campaign, choice);
  }
  return { choices, imagesMissing };
}

/**
 * A campaign whose only DMs were deleted since the backup, by its ID and
 * name, and each member by account ID, role and display name, the names
 * escaped, as every name this command prints.
 */
function printOrphaned(c: OrphanedCampaign): void {
  console.log(`${c.id}  ${printable(c.name)}`);
  for (const m of c.members) console.log(`  ${m.accountId}  ${m.role}  ${printable(m.displayName)}${m.deleted ? "  (deleted since the backup)" : ""}`);
}

/** The operator's choice for one such campaign, at a terminal. Any other answer refuses the run. */
async function askRestoreChoice(c: OrphanedCampaign): Promise<RestoreChoice> {
  console.log("\nThis campaign's only DMs were deleted after the backup was made:");
  printOrphaned(c);
  const answer = (await ask("Type delete to delete it, or the account ID of the member to make its DM: ")).trim();
  if (answer.toLowerCase() === "delete") return { kind: "delete" };
  if (UUID.test(answer)) return { kind: "hand", to: answer.toLowerCase() };
  throw new ChoiceRefused("That is neither delete nor an account ID, so nothing changed.");
}

/**
 * finish-restore (docs/design/m4b-images.md, Appendix J): it runs once the
 * restore service has put a backup back, while the server is stopped,
 * since the server refuses to start until it is done. While a server
 * serves it refuses at once, in the words of a second start's refusal. It asks about each
 * campaign whose only DMs were deleted since the backup and which has other
 * members, at a terminal. With no terminal it prints them and changes
 * nothing, and the owner runs it again with a choice for each.
 *
 * The steps run on the pool's other connections, so a lost lock would let
 * a server start under them. The run then ends the process at once, which
 * rolls back its open transaction, and the restore's marks keep every
 * server from starting until a run gets to its end. Once both marks are
 * gone a server may start, so the watch ends there, before the image files
 * move (M5A1-ASTRA-17, H-M5A1-09).
 */
async function runFinishRestore(pool: pg.Pool, config: Config, args: FinishArgs): Promise<void> {
  // A server that serves holds the serving lock. Held here to the end, so none starts meanwhile, and let go with the connection's session.
  const lock = await pool.connect();
  const unwatch = onConnectionLost(lock, () => {
    // Written synchronously, since the process ends in the same tick.
    writeSync(2, `${RESTORE_LOCK_LOST}\n`);
    process.exit(1);
  });
  try {
    if (!(await tryServingLock(lock))) throw new CommandFailed(STARTUP_LOCK_HELD);
    await finishRestoreHeld(pool, config, args, unwatch);
  } finally {
    unwatch();
    lock.release(true);
  }
}

async function finishRestoreHeld(pool: pg.Pool, config: Config, { choices, imagesMissing }: FinishArgs, marksGone: () => void): Promise<void> {
  let done;
  try {
    done = await finishRestore({
      pool,
      dir: config.IMAGE_DIR,
      schema: () => runSchemaOn(pool, config.appRole, schemaWarning),
      choices,
      ask: process.stdin.isTTY ? askRestoreChoice : null,
      cleanup: new ImageCleanup({ pool, dir: config.IMAGE_DIR, log: cleanupLog }),
      imagesMissing,
      marksGone,
    });
  } catch (err) {
    if (err instanceof ChoicesNeeded) {
      console.log("Each campaign below lost every DM it had at the backup to an account deleted since, and has other members. Choose for each: delete it, or make one of its members its DM.\n");
      for (const c of err.campaigns) printOrphaned(c);
      throw new UsageError(
        `${err.campaigns.length === 1 ? "The campaign above needs" : `The ${err.campaigns.length} campaigns above need`} a choice, so nothing changed. ` +
          "Run finish-restore again with --delete <campaign> or --hand <campaign>=<account> for each.",
      );
    }
    if (err instanceof ChoiceRefused) throw new UsageError(err.message);
    if (err instanceof RestoreRefused) throw new CommandFailed(err.message);
    throw err;
  }
  if (done === null) throw new UsageError("No restore is waiting to be finished, so nothing changed.");
  for (const c of done.deleted) {
    console.log(`Deleted the campaign ${c.id}, ${printable(c.name)}, ${c.chosen ? "as you chose" : "since every member it had was deleted after the backup"}.`);
  }
  for (const c of done.handed) console.log(`Made ${c.to} a DM of the campaign ${c.id}, ${printable(c.name)}.`);
  console.log(
    `Signed out ${plural(done.sessions, "device", "devices")}, deleted ${plural(done.links, "unused email link", "unused email links")}, ` +
      `revoked ${plural(done.campaignInvites, "campaign invite", "campaign invites")} and ${plural(done.signupInvites, "sign-up invite", "sign-up invites")}, ` +
      `and deleted ${plural(done.accounts.length, "account", "accounts")} deleted after the backup.`,
  );
  // The dump's mode came back with it, which may reopen sign-up closed since (D-261212-16).
  const mode = effectiveSignupMode(done.signupMode, hasEmail(config));
  console.log(`${modeSentence(mode)} That is the backup's mode. Change it with signup-mode if it should not be.`);
  if (config.sso !== null) console.log(`The accounts linked to ${config.sso.name} are the backup's too, so one unlinked since is linked again. The accounts command lists them.`);
  if (done.torn > 0) record("deleted accounts file torn", { file: "deleted-accounts", lines: done.torn }, 40);
  if (done.missingImages !== null) {
    console.log(`${plural(done.missingImages, "image file is", "image files are")} missing, as --images-missing allows.`);
  }
  console.log("The restore is finished. Start the server: docker compose -f docker-compose.server.yml up -d");
  record("restore finished", {
    accounts: done.accounts.length,
    campaignsDeleted: done.deleted.map((c) => c.id),
    campaignsHanded: done.handed.map((c) => c.id),
    sessions: done.sessions,
    links: done.links,
    invites: done.campaignInvites + done.signupInvites,
  });
}

/**
 * `test-email`: one email to the address given, through the same transport
 * the server uses (server/mail/transport.ts), so through the egress proxy,
 * and charged to no budget. Run it before the first sign-up on a server
 * with SMTP, since sign-up then needs an email to arrive.
 */
async function sendTestEmail(config: Config, args: string[]): Promise<void> {
  const to = emailArg(args[0]);
  const transport = createMailTransport(config);
  if (transport === null) {
    throw new UsageError("This server has no SMTP settings, so it sends no email. Set SMTP_HOST and SMTP_FROM, as docs/operations.md says.");
  }
  try {
    await transport.send({ to, email: testEmail(config.publicOrigin) });
  } catch (err) {
    // The relay's code alone in the line, and words of the command's own on the terminal, since the relay's text can quote the login.
    const responseCode = responseCodeOf(err);
    record("email failed", { kind: "test", ...(responseCode !== undefined ? { responseCode } : {}) });
    throw new CommandFailed(`No test email went out. ${describeSendFailure(err, config)}`);
  } finally {
    transport.close();
  }
  if (config.DEV_MAIL_DIR !== undefined) console.log(`Wrote a test email for ${to} to ${printable(config.DEV_MAIL_DIR)}, since DEV_MAIL_DIR is set.`);
  else console.log(`Sent a test email to ${to} through ${config.SMTP_HOST} on port ${config.SMTP_PORT}. If it doesn't arrive, look in its spam folder and the relay's own log.`);
  record("email sent", { kind: "test" });
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  if (err instanceof UsageError) {
    console.error(err.message);
    process.exitCode = 2;
  } else if (err instanceof CommandFailed) {
    console.error(err.message);
    process.exitCode = 1;
  } else {
    // Scrubbed, since a Postgres error's detail can quote a row.
    process.stderr.write(scrubLine(JSON.stringify({ level: 50, time: Date.now(), msg: "admin command failed", err: serializeError(err) })));
    process.exitCode = 1;
  }
}
