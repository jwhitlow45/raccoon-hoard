# Milestone 2: campaigns

Status: reviewed (5 rounds, consensus at `2c161398`) and being built, with commits 1 to 4 built. It builds on milestone 1 (`main` at `4225d2ae3839`) and raccoon-core v0.2.1. The owner decisions it relies on, D-261201-1 to 25, from rounds 1 to 3 of its review, D-261201-94 to 106, and from the build's review, D-261201-107 to 112, are in section 15, where D-261201-100 amends D-261201-94, D-261201-108 extends D-261201-106, D-261201-111 amends D-261201-109 and D-261201-112 amends D-261201-108.

[build-plan.md](build-plan.md) gives the milestone as "Campaigns, invites with a role, joining, roles, leaving and removal, handing a campaign to another DM, row-level security". The features come from [mvp.md section 1](mvp.md#1-accounts-campaigns-and-security) (Roles, Invites, leaving and removal, Delete account's campaign rule, a new campaign, archive and delete) and [section 2](mvp.md#2-getting-started-and-the-demo-campaign) (Day one). The rules that bind them are the [assurance case](../assurance-case.md)'s What you can expect items 2 and 3, its sections Invites, Authorization on every row, Rate limits, The owner's access, Personal data and Logs, and its Security decision 6. [m1-accounts.md](m1-accounts.md) left the hooks this note fills in its Appendix G, and its sign-up, mail queue and lock rules carry over unchanged unless this note says otherwise. RaccoonVTT's room, grant and member code at `d2768be0258d` is the model, and [Appendix D](#appendix-d-departures-from-raccoonvtt) lists every place this design departs from it.

## Scope

- **In:** campaigns (create with a name, **Your campaigns**, open, switch, rename, archive and reopen, delete after typing the name), members with the roles DM, Player and Viewer, campaign invites (a link and a 10-character code, with **Copy**, **Share** and a QR code, a role, a number of people and a lifetime, **Revoke** and **New code**), invites by email with SMTP, the preview of the campaign and the sender, joining signed in or from sign-in or sign-up, role changes, removal, leaving, handing a campaign to another DM and the last-DM rule, Delete account's campaign rule, the confirmation gate, row-level security under the app's own database login, Day one on a real campaign, the visible-character rule for names (D-261201-23), and the admin command's `campaigns` and `delete-campaign`.
- **Out**, each with the hook it needs in [Appendix G](#appendix-g-hooks-for-later-milestones): pages and the trash (milestone 3), audiences, secrets and **Preview as** (milestone 4), sockets closing on a removal and the 60-second recheck (milestone 5), player notes, the Journal and the homes (milestone 6), share links and API tokens, **Download my data**, import and copying the demo (milestone 10), the admin page and suspension (later), and demo mode (v1).
- **Fixed by J** (mvp.md section 1 and the assurance case): an invite carries its role, DM, Player or Viewer, and is a link or a 10-character code to type, with **Copy**, **Share** and a QR code. It lasts 7 days by default and 30 at most, a code 24 hours at most, works for 1 to 50 people (one for a DM invite, D-261201-8), and any DM revokes it at once. With SMTP a DM can send one to an address. Opening one shows the campaign's name and who sent it before you join. A DM changes a member's role or removes them, any member can leave, and the last DM makes another member a DM first. A removed or narrowed member loses access at once. A new campaign asks only for a name, and its DMs rename it, archive it (read only until a DM reopens it) or delete it after typing its name. The only DM of a campaign hands it on or deletes it before **Delete account**. With SMTP, an account confirms its address before it creates a campaign, makes an invite or redeems one. Closed sign-up lets campaign invites take existing accounts only (D-261129-13). Postgres row-level security backs the actor on every campaign table (Security decision 6).

## 1. Data model

These go into `db/schema.sql` after milestone 1's tables. Every table is new and `email_tokens` gains one nullable column, and no release has shipped, so the database format stays 1.

```sql
create table if not exists campaigns (
  id uuid primary key,
  name text not null,                     -- campaignName()'s form: 1 to 80 code points with a visible character
  created_by uuid references users on delete set null,
  created_at timestamptz not null default now(),
  archived_at timestamptz                 -- set while the campaign is read only for everyone
);

create table if not exists campaign_members (
  campaign_id uuid not null references campaigns on delete cascade,
  account_id uuid not null references users on delete cascade,
  role text not null check (role in ('dm', 'player', 'viewer')),
  joined_at timestamptz not null default now(),
  primary key (campaign_id, account_id)
);
create index if not exists campaign_members_account on campaign_members (account_id);

create table if not exists campaign_invites (
  id uuid primary key,
  campaign_id uuid not null references campaigns on delete cascade,
  created_by uuid not null references users on delete cascade,
  role text not null check (role in ('dm', 'player', 'viewer')),  -- the only role a redemption can grant
  token_hash bytea not null unique,       -- sha256 of the link's 32 random bytes
  code_hash bytea unique,                 -- sha256 of the 10-character code, until New code replaces it
  code_expires_at timestamptz,
  by_email boolean not null default false,
  max_uses int not null check (max_uses between 1 and 50),
  uses int not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (uses between 0 and max_uses),
  check ((code_hash is null) = (code_expires_at is null)),
  check (role <> 'dm' or (max_uses = 1 and code_hash is null)),     -- D-261201-8
  check (not by_email or (max_uses = 1 and code_hash is null))       -- an email invite is a link for one person
);
create index if not exists campaign_invites_campaign on campaign_invites (campaign_id);

-- A sign-up link can carry a campaign invite instead of a sign-up invite (m1-accounts.md, Appendix G).
alter table email_tokens add column if not exists campaign_invite_id uuid references campaign_invites on delete cascade;
```

A `do` block adds the check that `campaign_invite_id` is set only on a `signup` row without a `signup_invite_id`, after looking it up in `pg_constraint`, since `add constraint` has no `if not exists`. The roles, functions, policies, grants and the trigger of section 2 follow in the same file ([Appendix C](#appendix-c-the-schemas-security-sql)).

**Names.** `campaignName()` in `shared/campaigns.ts` trims and normalizes to NFC, then takes 1 to 80 code points with no control or format characters and at least one visible character, and refuses a string that is not well formed (`!s.isWellFormed()`), since node-postgres stores a lone surrogate in `text` as U+FFFD without a word (D-261201-99). U+0000 already fails `\p{Cc}`. `hasVisibleCharacter()` in `shared/accounts.ts` is true when some code point is a letter, number, punctuation or symbol (`\p{L}`, `\p{N}`, `\p{P}`, `\p{S}`) and neither `\p{Default_Ignorable_Code_Point}` nor U+2800 BRAILLE PATTERN BLANK. That refuses U+3164 HANGUL FILLER, U+115F, U+FFA0, U+2800, zero-width runs and lone combining marks, which a letter test alone passes (D-261129-36, recorded in m1-accounts.md, Appendix G). Display names take the same rule, the well-formed check included, from this milestone (D-261201-23).

**Invite secrets.** A link token is core's `randomToken()`, 43 base64url characters. A code is 10 Crockford base32 characters from 7 random bytes, 50 bits, by RaccoonVTT's `newDisplayCode()`. `parseInviteCode()` in `shared/inviteCode.ts` takes at most 40 characters, drops spaces and hyphens, upper-cases, reads I and L as 1 and O as 0, and returns the canonical code or null. `formatInviteCode()` shows it in groups of four, "K7QH 2MXA 4F". Only the SHA-256 of either is stored, of the canonical code for a code. Never stored: a token or code in plain form, the address an email invite went to, and who opened an invite.

## 2. Row-level security

**Two database roles (D-261201-94, which replaces D-261201-1).** The login role in `DATABASE_URL` (`hoard`, a superuser in the compose files) owns every table and function, and only the schema run and the admin command use it. The app's runtime pool logs in as a second role, named `<database>_app` after `DATABASE_URL`'s database, so `hoard_app` in the compose files, unless `DATABASE_APP_ROLE` names another (D-261201-102). It is `login noinherit` with no other attribute, owns nothing and is a member of no role. Its password is 32 bytes from HKDF-SHA-256 of `SECRET_KEY` with the label `raccoon-hoard database app role <name>`, in base64url, so an operator keeps no new secret, the compose files do not change and a rename derives a new password. The official image's `pg_hba.conf` takes that login from the Docker network by SCRAM (Appendix A). The runtime pool never holds the owner's password, so no statement it runs, an injected one included, can become the owner, change the schema, turn a policy off, run a program or reach another database's grants: `SET ROLE`, `SET SESSION AUTHORIZATION` and `set_config('role', ...)` all refuse (Appendix A). Injected SQL can still name any account as the actor with `set_config()`, as any statement can (D-261201-3), and read the account tables, which carry no policies. So the policies bound a check that the app's own code misses while it sets the actor correctly, and parameterized SQL stays the defense against injection (Appendix A). The role can also change its own password, which locks new connections out until the server restarts and its boot sets it again. It can store settings for itself, such as `default_transaction_read_only`, but those never reach the app's connections, which pin every such setting at connection start, and the next schema run removes them (D-261201-106). The owner's credential stays in the process's environment for the boot, so code running inside the app is still trusted.

**Provisioning.** Before the runtime pool opens, `prepareDatabase()` in `server/db.ts` opens one connection as the owner, sets `hoard.app_role` for that session and runs `db/schema.sql`. The file creates the role when it is missing, in a block that ignores `duplicate_object` and `unique_violation`, naming no `[no]superuser` or `[no]bypassrls`, which a non-superuser may not name, and with `createrole_self_grant` cleared, so a CREATEROLE creator gets ADMIN on the role and nothing more. It then reads `pg_roles` and `pg_auth_members` and stops the boot when the role has any other attribute, is a member of a role, or has a member with SET or INHERIT, with a message that names what it found, the command that fixes it and `DATABASE_APP_ROLE` (Appendix C). The ADMIN-only membership Postgres records for a CREATEROLE creator passes. It removes any settings stored for the role, which a normal boot finds none of, and `prepareDatabase()` logs a warn line when it does. The file grants the role its privileges by name ([Appendix C](#appendix-c-the-schemas-security-sql)). Then the app logs in as the role. Only when that login fails with `28P01`, the wrong password, does the owner's connection set the role's password, as a SCRAM-SHA-256 verifier the app computes so the password never reaches the server's statement log, and the app logs in again, so a `SECRET_KEY` rotation takes effect at the next boot (D-261201-100). Any other failure stops the boot with its own message (Appendix C). A boot whose login works writes no catalog row, since two databases setting one role's password at once fail with `tuple concurrently updated`, and a boot that meets that error tries the login once more, since the other boot set the same password (Appendix A). The owner's connection then closes.

**Who may provision.** The login in `DATABASE_URL` must be a superuser, as compose's is, or hold CREATEROLE and ADMIN on the role, which Postgres gives a CREATEROLE login only on a role it created, so a role another login made stops the boot with the grant that fixes it (Appendix C). Two servers on one cluster use different databases, so their default names differ. Two servers given one explicit name share the role: each resets its password from its own key, and its grants reach both databases, so whichever key set it last logs in to both. docs/operations.md says so, and says to drop the old role after a rename, since it keeps its grants. The tests set one explicit name, `hoard_test_app`, with the development key, so every test database on a cluster agrees on its password, and both harnesses that spawn a server, `server/main.itest.ts` and `e2e/harness.ts`, pass it as `DATABASE_APP_ROLE`, so no run leaves a role behind for each scratch database. A test that changes a role's password, attributes, memberships or settings makes a throwaway role of its own and drops it in `finally`, after `drop owned by` in its database, so a test run beside it never meets a changed shared role.

**Pools and the boot check.** One helper in `server/db.ts`, `appPoolConfig(config)`, builds every runtime pool's settings from `DATABASE_URL`, with the app role's name and password in place of the owner's. Its startup `options` pin each setting that a value stored on the role could use to break or weaken the app's connections: `default_transaction_read_only=off`, `search_path=public,pg_temp`, so a temporary table never shadows one of the app's, `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, `transaction_timeout` and `idle_session_timeout` at 0, `default_transaction_isolation` at read committed, `row_security=on`, `synchronous_commit=on`, `client_encoding=UTF8`, since node-postgres decodes every value as UTF-8, `extra_float_digits=1`, since the limiter compares float seconds, and `DateStyle` and `IntervalStyle` at the ISO and `postgres` forms node-postgres parses. Settings sent at connection start outrank settings stored on a role (Appendix A, D-261201-106). Both `getPool()` and `testPool()` use it, so integration tests run as the app's role by default. Tests take an explicit owner pool, `ownerPool()` in `server/itesting.ts`, for the schema and for seeding. `buildApp()` checks on its pool that `current_user` is the app's role, with no superuser, no `bypassrls` and no `create` on `public`, and refuses to build otherwise, so a test that hands it an owner pool fails.

**The actor's settings (D-261201-2).** `withScope(pool, scope, fn)` in `server/campaigns/scope.ts` runs `fn` in a `withTx()` transaction whose first statement sets `hoard.account_id` and `hoard.campaign_id` with `set_config(name, value, true)`. The settings end with the transaction, so a pooled connection never hands them to its next borrower. `setScope(tx, scope)` sets them inside a transaction already open, for the mail worker and the sign-up finish. A scope is `{account}` (account scope) or `{account, campaign}` (campaign scope). SQL reads them through `hoard_account_id()` and `hoard_campaign_id()`, which return `nullif(current_setting(name, true), '')::uuid`, since a setting that a transaction set reads as an empty string, not null, once that transaction ends (Appendix A).

**Policies (D-261201-4).** Each campaign table has row-level security on and policies for every role, which bind only the app's role, since the owner passes them and no other role holds a grant. They are built on `hoard_role(campaign)`, a `security definer` function that reads the actor's role in a campaign from `campaign_members` past its own policies.

| Table | Read | Insert | Update | Delete |
| --- | --- | --- | --- | --- |
| `campaigns` | campaigns the actor is a member of, and in campaign scope only the scope's | the scope's campaign, with `created_by` the actor | a DM of the scope's campaign: `name` and `archived_at` | a DM of the scope's campaign |
| `campaign_members` | members of the actor's campaigns, and in campaign scope only the scope's | the actor, as DM, into a campaign it created that has no members yet | a DM: `role` | a DM, or the actor's own row |
| `campaign_invites` | a DM of the scope's campaign | a DM, with `created_by` the actor | a DM: `code_hash`, `code_expires_at`, `revoked_at` | a DM |

Column privileges make the listed columns the only ones the app can change, so no query of the app's can alter an invite's role, campaign or uses, or move a member to another campaign. The trigger `campaign_keeps_a_dm` (D-261201-5) runs after a delete from `campaign_members` or an update of `role`, takes the campaign's lock (section 5.8) and only then reads, in a statement of its own function, which is volatile and so reads a fresh snapshot, so it sees what every earlier holder of the lock committed (D-261201-97). It raises `check_violation` with that constraint name when the campaign still exists and has no DM left. Deleting a campaign passes it, since its row is gone when the cascade reaches the members. It is not deferrable, since a failed `COMMIT` reads as `CommitOutcomeUnknown` in `withTx()`.

**Non-members (D-261201-3).** Joining moves an account from outside a campaign to inside it, so no policy on the campaign's rows can allow it. These `security definer` functions do it instead. Each sets `search_path = pg_catalog, public, pg_temp`, names its tables with their schema, has `execute` revoked from PUBLIC and granted to the app's role, and acts for `hoard_account_id()`, never for an account it is passed. Each takes the secret that proves the right, except `hoard_invite_live()`, which answers one bit about an invite ID only the server holds, and `hoard_prune_campaign_invites()`, which takes nothing:

- `hoard_invite_preview(hash, by_code)`: for a live invite whose link, or unexpired code, has this hash, in a campaign that is not archived, the invite's ID, campaign ID and name, role, its maker's display name, expiry and use limit, and the actor's own role in that campaign if any. No row otherwise.
- `hoard_redeem_invite(hash, by_code, campaign, cap)`: takes the campaign's lock (section 5.8), finds the invite as the preview does and for that campaign, keeps an existing member's role and spends nothing, refuses past `cap` members, spends a use and adds the actor with the invite's role.
- `hoard_redeem_signup_invite(link_hash, cap)`: the same for the campaign invite an unused, unexpired sign-up link carries.
- `hoard_invite_live(invite)`: whether an invite still works, for the sign-up job's check before it sends.
- `hoard_prune_campaign_invites()`: the hourly cleanup's delete of invites that ended over 7 days ago.

`hoard_role()`, `hoard_campaign_unclaimed()` (the first-DM insert's check) and the trigger's function are `security definer` too, with the same settings, and [Appendix C](#appendix-c-the-schemas-security-sql) has every one.

**What runs without a scope.** The account tables (`server_facts`, `server_settings`, `users`, `auth_sessions`, `signup_invites`, `email_tokens`, `rate_events`) have no row-level security and keep milestone 1's queries, with grants to the app's role. A query on a campaign table outside `withScope()` reads no row and changes none. The schema run and the admin command act as the owner, which row-level security does not bind, and so do the functions above by design. Foreign key cascades bypass it, as Postgres's referential actions do, so deleting an account or a campaign removes its rows wherever they are. The app's login cannot reach the owner, and a source test still fails on `set role`, `reset role`, `role none`, `session authorization` or `set_config('role'` anywhere in `server/`, as a guard against accidents.

**Requests.** Every campaign route runs its work in one `withScope()` transaction in campaign scope. Its first step is `requireMember(tx, actor, roles)`, which reads the actor's row: a path ID that is not a UUID, a campaign that does not exist and one the account is not a member of all answer `404 not_found` with one body, and a member without the role answers `403 dm_only` (D-261201-24). So the route reads the membership once and every statement's policies read it again, and nothing caches it.

**The tests that prove it.** Seeded as the owner with two campaigns, their members and invites, a connection as the app's role with no settings, and one whose earlier transaction set them, reads 0 rows of every campaign table, and its updates and deletes touch none. A catalog test reads `pg_class`, `pg_policy`, `pg_proc` and the grants: every table in `public` is on the account list or carries a `campaign_id` (or is `campaigns`) with row-level security on. The app's role owns nothing, is no superuser, is a member of no role and cannot create in `public`. `public` holds no view without `security_invoker` and no materialized view, since the owner's view reads past every policy. Every `security definer` function sets `search_path` with `pg_temp` last, is not executable by PUBLIC and runs no dynamic `execute`. A new table that is on neither list fails it.

**Later tables.** Milestone 3 on, every campaign table carries `campaign_id uuid not null references campaigns on delete cascade`, and a row that names another row of its campaign does so by a composite foreign key on `(campaign_id, id)`, so no row can point into another campaign. Foreign key checks bypass row-level security, so a write that names a row the caller cannot read would succeed where one naming a missing row fails: a route checks that the row it names is readable before such a write, as the assurance case's Authorization on every row asks. Each such table's policies read `campaign_id = (select hoard_campaign_id()) and (select hoard_role(hoard_campaign_id())) is not null`, and writes add `hoard_can_write()`: a DM or Player, in a campaign that is not archived. The `(select ...)` form runs each function once a statement, not once a row (Appendix A).

## 3. Settings

`server/config.ts` gains these, checked at boot, the numbers as digits only, as milestone 1's limits are. The commit that adds each also adds it to `.env.example` and to the `hoard` service's `environment` in `docker-compose.server.yml`.

| Variable | Default | Check |
| --- | --- | --- |
| `CAMPAIGNS_PER_ACCOUNT` | `20` | 1 to 1,000. The campaigns an account may already be a DM of when it creates one (D-261201-16) |
| `NEW_CAMPAIGNS_PER_DAY` | `5` | 1 to 1,000, per account |
| `MEMBERS_PER_CAMPAIGN` | `50` | 2 to 500, RaccoonVTT's room cap by default |
| `DATABASE_APP_ROLE` | `<database>_app` | 1 to 63 lowercase letters, digits and underscores, starting with a letter, never `pg_` first and never the user in `DATABASE_URL` (section 2). Unset, a database name that makes no such name stops the boot, naming the setting (D-261201-102) |

## 4. Routes

Every route is under `/api/`, answers `Cache-Control: no-store`, passes the CSRF check and the everyday limiter, and takes only `application/json`, as in milestone 1. Bodies are zod schemas from `shared/campaigns.ts`. A body that names an invite carries exactly one of `invite` (a link token) or `code`, and `/api/campaign-invites/join` also the `campaignId` its preview showed. "Confirmed" means a server with email needs `email_confirmed_at`, else `403 email_unconfirmed`. The email invite route is registered only on a server with email.

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `GET /api/campaigns` | session | `{campaigns: [{id, name, role, archived}]}`, by name, archived last | |
| `POST /api/campaigns` | session, confirmed | `{name}`, then `201 {campaign}` | `campaigns:new` |
| `GET /api/campaigns/:id` | member | `{campaign: {id, name, createdAt, archived, memberCount}, role}` | |
| `POST /api/campaigns/:id/name` | DM | `{name}`, then `200 {campaign}` | |
| `POST /api/campaigns/:id/archive`, `.../reopen` | DM | `200 {campaign}` | |
| `DELETE /api/campaigns/:id` | DM | `{name}`, then `204`, or `400 name_mismatch` | |
| `GET /api/campaigns/:id/members` | member | `{members: [{accountId, displayName, role, you}]}`, DMs first, then by name | |
| `POST /api/campaigns/:id/members/:accountId/role` | DM | `{role}`, then `200 {member}` | |
| `DELETE /api/campaigns/:id/members/:accountId` | DM | `{endSharedInvites}`, then `204`, or `400 cannot_remove_self` | |
| `POST /api/campaigns/:id/leave` | member | `{handTo?}`, then `204`, or `400 invalid_hand_to` for a `handTo` that is no other member or comes from anyone but the last DM | |
| `GET /api/campaigns/:id/invites` | DM | `{invites: [{id, role, uses, maxUses, expiresAt, codeExpiresAt, byEmail, madeBy}]}`, live ones only | |
| `POST /api/campaigns/:id/invites` | DM, confirmed | `{role, uses, days}`, then `201 {invite, link, code}`, `code` null for a DM invite | `invites:new` |
| `POST /api/campaigns/:id/invites/:inviteId/code` | DM, confirmed | `200 {invite, code}`, `400 no_code` for a DM or email invite, `410 invite_gone` for one that ended | `invites:new` |
| `DELETE /api/campaigns/:id/invites/:inviteId` | DM | `204` | |
| `POST /api/campaigns/:id/invites/email` | DM, confirmed, email | `{email, role}`, then `202 {}` | `mail:inviter`, `mail:invitee`, `mail:campaign-invites` |
| `POST /api/campaign-invites/check` | anyone | `{invite}` or `{code}`, `turnstileToken?`, then `200 {campaign: {id, name}, role, invitedBy, expiresAt, member}` or `410 invite_gone` | `invite:ip`, and `invite:site` for a code |
| `POST /api/campaign-invites/join` | session, confirmed | `{invite}` or `{code}`, `campaignId`, `turnstileToken?`, then `200 {campaignId, role}` | `invite:ip`, `invite:site`, `join:ip`, `join:campaign` |
| `POST /api/sign-up`, `/api/sign-up/finish`, `/api/sign-up/invite` | as milestone 1 | gain `campaignInvite` or `campaignCode`, and the finish answers `campaignId` too (section 5.3) | milestone 1's, and as the check and join |
| `DELETE /api/account` | session | as milestone 1, or `409 only_dm {campaigns: [{id, name}]}` | as milestone 1 |

`member` in the check's answer is the signed-in account's role in that campaign, or null. `shared/apiErrors.ts` gains 12 codes, in [Appendix H](#appendix-h-error-codes).

## 5. Flows

### 5.1 Campaigns

**Create** takes a name by `campaignName()`. The route checks the confirmation gate, then runs one transaction in account scope: it reserves `campaigns:new:<account>`, whose lock also serializes this account's creations, and counts the campaigns the account is a DM of against `CAMPAIGNS_PER_ACCOUNT` (`409 campaign_limit`), which campaign scope would hide (Appendix A). Then `setScope(tx, {account, campaign: id})` with a new UUID, the insert of the campaign with `created_by` the actor and the insert of the actor as its DM, both without `RETURNING`, since a returned row must pass the read policy, which sees nothing until the member row exists. The route reads the campaign back for its answer, and the page opens it at `/c/<id>`, on Day one.

**Your campaigns** lists the account's campaigns in account scope. `/` opens the campaign this device opened last while the account is still a member of it, and **Your campaigns** otherwise (D-261201-22). The device keeps that ID in `localStorage`, which Sign out's `Clear-Site-Data` clears. Campaign paths are `/c/<id>` for Home (D-261201-21), `/c/<id>/<section>` for each page type, `/c/<id>/members` and `/c/<id>/settings`.

**Rename** takes the same rule, and a DM can rename only while the campaign is open (`409 campaign_archived`). **Archive** sets `archived_at` and **Reopen** clears it (D-261201-17). While it is set, the name and every page are read only for everyone, no invite can be made and a live one answers as gone, and members can still leave and DMs can still change roles, remove members, revoke invites and delete the campaign. **Delete** takes the name as typed, compared after trimming and NFC with the stored one, exactly (`400 name_mismatch`), then deletes the row, and the cascade takes everything in it (D-261201-18). Each takes the campaign's lock first.

### 5.2 Invites

**Making one:** a DM of an open campaign, confirmed, picks the role, the number of people (1 to 50, and 1 for a DM invite) and the days (1 to 30). The page starts at Player, 6 people and 7 days (D-261201-9). One transaction in campaign scope reserves `invites:new:<account>`, takes the campaign's lock, refuses a 51st live invite (`409 too_many_invites`), and inserts the invite with a new token and, for a Player or Viewer invite, a code that works for 24 hours or until the invite ends, whichever is first (D-261201-7). A unique violation on either hash makes both again, once. The answer carries the link, `PUBLIC_ORIGIN/join#invite=<token>`, and the code.

**Shown once (D-261201-10):** the link and code are in that answer only. The page keeps them in the tab's memory, keyed by campaign, so they stay while the DM moves around the app, and a reload drops them. The invite list shows each live invite's role, uses, expiry, whether its code still works, whether it went by email and who made it, never a secret. **New code** gives a live Player or Viewer invite a fresh code and voids the old one at once. A DM invite and an email invite never have a code (`400 no_code`), and an ended invite gets none (`410 invite_gone`). **Revoke** sets `revoked_at` (a second revoke keeps the first time), and any DM can revoke any invite of the campaign. An invite ends when it is revoked, expires or is used up, and the hourly cleanup deletes it 7 days after it was revoked or expired.

### 5.3 The preview and joining

**The Join page.** A link opens `/join#invite=<token>`. The page reads the token, removes it with `history.replaceState` before it renders and keeps it in memory, with milestone 1's opening count (`client/lib/linkFragment.ts`), whose `parseLinkFragment()` records the kind `campaign_invite` for an invite captured on `/join`, and Sign up keeps that kind through navigation, so a campaign invite never meets the sign-up invite check. `/join` without a fragment asks for the code. Either way the page calls the check route. For a code it first reads `invite:site`'s count with no lock, and past the limit verifies the request's Turnstile token before any transaction opens, or answers `429` on a server without Turnstile (section 7, D-261201-103). Then one transaction reads `invite:ip` through `lockedDelay()` (`429`) and calls `hoard_invite_preview()`, in account scope when the device is signed in. No row, or a code that does not parse, records one `invite:ip` failure (and one `invite:site` for a code) in the same transaction, logs `campaign invite refused` and answers `410 invite_gone`. So parallel guesses from one address meet the free 20 and each delay exactly, as milestone 1's `email_taken` count does, while the server-wide count can pass its limit by the requests in flight. Otherwise the page shows the campaign's name, who invited you and as what, and until when. Past `invite:site` each request with a code needs a solved check of its own, so the page draws the widget again after the check's answer, since a token works once.

**Signed in**, **Join campaign** calls the join route. It checks the confirmation gate and, for a code, the check route's site count and Turnstile token, then runs one transaction in account scope: the check route's locked `invite:ip` read and lookup, so an invite for another campaign than the body's `campaignId` answers `410` before any join budget is read, then a savepoint, the reservations of `join:ip` and of `join:campaign` for the invite's own campaign, and `hoard_redeem_invite()` with `MEMBERS_PER_CAMPAIGN`. Only the stored role counts, so a role in the body is never read. No row rolls back to the savepoint, records the failure row under the lock it still holds and answers `410 invite_gone`. A full campaign answers `409 campaign_full`. An existing member's join rolls back to the savepoint, so it takes no join slot, and answers `200` with the role it had. The page then opens the campaign.

**Signed out**, the preview offers **Sign up to join** and **Sign in to join**, or only **Sign in to join** when sign-up is closed. Sign in goes to `/signin?next=/join`, the invite stays in the tab's memory, and the page shows the preview again with the account it is signed in as and **Join campaign**, so a person who signed in as someone else sees it before joining. Sign up takes the invite into the sign-up flows of m1-accounts.md section 4.2, and the account joins in the transaction that makes it (D-261201-12):

| Mode | An existing account | A new account |
| --- | --- | --- |
| `invite` (the default) | Joins | Makes the account and joins |
| `open` | Joins | Makes the account and joins |
| `closed` | Joins | `403 signup_closed`, before the invite or the address is read (D-261129-13) |

With email, `POST /api/sign-up` checks the campaign invite as the check route does, reads its mail budgets, `mail:invite:<invite>` (3 × its uses a day, D-261129-39) and `mail:invited-by:<the invite's maker>`, either of which, when spent, answers `429` with `limit: "mail:invite"`, so the page shows milestone 1's words for an invite's own mail. A spent `mail:invited-by` tells the holder that the DM's invites have caused 50 sign-up emails today, which section 5.7 accepts (D-261201-104). The route stores the invite's ID on the sign-up link, so the link finishes on any device while the invite works, even after a code it was redeemed with is replaced. Its sends charge `mail:campaign-invited`, never the owner's `mail:invited`, so no DM can spend the allowance of the owner's own invites (D-261201-98). The sign-up job sends nothing for an invite that ended, and the link check route says `410 invite_gone` for one, both by `hoard_invite_live()`. The finish reads the link and the invite without spending them, then reads `redeem:ip`, `join:ip` and `join:campaign`, hashes the password, and in one transaction reserves them, checks that sign-up is not closed, takes the sign-up address lock, inserts the account as confirmed, sets account scope to it, calls `hoard_redeem_signup_invite()`, deletes the link and calls `startSession()`. An invite that ended rolls it all back with `410 invite_gone`, a full campaign with `409 campaign_full`, which makes no account either, and the answer's `campaignId` sends the page to the campaign. Without email, `POST /api/sign-up/invite` takes the campaign invite with the `campaignId` of its preview and does the same in milestone 1's order, the mode check included, with `hoard_redeem_invite()`.

### 5.4 Invites by email

A DM of an open campaign, confirmed, on a server with email, types an address and keeps the role the invite form shows. The route reads `mail:inviter:<account>`, `mail:invitee:<hmac>` and `mail:campaign-invites` and names the one that is spent in its `429`, then answers `202 {}` through `answerThenQueue()`, the same for every address. The job, kind `campaign_invite`, charges the three budgets in the worker's transaction, sets campaign scope to its DM, takes the campaign's lock and reads its DM's role with `hoard_role()`, the campaign's state and its live invites. When the DM is one no longer, the campaign is archived or it holds 50 live invites, the job returns null before any insert, which drops it as `nothing_to_send`, where a refused insert would throw and log `email failed`. Otherwise it inserts a one-use invite of that role for 7 days, with no code and `by_email` set (D-261201-13). It sends the same email whether or not the address has an account (section 6). The page says "Invite sent to dana@example.com.", and the list shows "Sent by email" with no address, since the server keeps none.

### 5.5 Roles, removal, leaving and handing on

Each runs in one campaign-scope transaction that takes the campaign's lock, then reads the actor's role again, since a change it waited for may have narrowed it.

- **Role change** (a DM): a target that is no member answers `404 not_found`, and the same role is a no-op. A DM who becomes a Player or Viewer, themselves included while another DM remains (D-261201-96), loses the campaign's invites they made, as the assurance case asks, in the same transaction and before the role changes, since the invites' delete policy needs the actor still to be a DM (Appendix A). The last DM cannot become anything else (`409 last_dm`). Any DM can change any member's role, another DM's included, since DMs are equals.
- **Remove** (a DM): any other member, whose invites in the campaign go with them. With `endSharedInvites`, which the confirm step's box sets and starts ticked, the same transaction also ends every live invite of the campaign for more than one person, as **Revoke** does, so a group link in a chat the removed person can still read lets neither them nor a new account of theirs back (D-261201-101). Invites for one person, DM invites and email invites among them, stay. The confirm step counts the shared invites from the invite list, and unticked it says the removed person can come back through one that still works. While the campaign has a live invite for one person, it also says that such an invite, an unused email invite for one, still lets the removed person in if they hold it. A DM removes themselves only by leaving (`400 cannot_remove_self`, as RaccoonVTT's members route answers).
- **Leave** (any member): a DM's invites go first. The last DM leaves only with `handTo`, another member, who becomes a DM in the same transaction before the leaver's row goes (D-261201-19). Without it, and for the only member, the answer is `409 last_dm`.
- **After commit**, each logs its line and calls `membershipChanged(campaignId, accountIds)` in `server/campaigns/membership.ts`, which does nothing in this milestone and is where milestone 5 closes the sockets.

**At once (D-261201-20).** Every request reads the membership in its transaction and every statement's policies read it again, so the first request a removed or narrowed member makes after the commit is refused or narrowed. Milestone 2 pushes nothing: an open page learns at its next request. The campaign shell asks for `GET /api/campaigns/:id` on each move within the campaign and when the tab becomes visible again, so a removed member's page drops the campaign at their next tap, and a role change redraws it with the new role's controls.

### 5.6 Delete account

`DELETE /api/account` first reads, in account scope, the campaigns where the account is the only DM, and answers `409 only_dm` with their IDs and names, before the current password, so a refusal costs no password check (D-261201-18). A campaign the account alone belongs to counts, since a campaign keeps a DM. After the check, both deletion routes, this one and the admin command's `delete-account`, call `lockMemberCampaigns(tx, account)` in `server/campaigns/membership.ts` before `lockForChange()` or `lockAtAddress()` takes the account's row. It reads every campaign the account is a member of, in any role, and locks each in ascending ID order (D-261201-97). Then come the account's row lock, milestone 1's rechecks of the epoch, the session or the typed address, and a second read of the member set. When the set grew between the two reads, the transaction rolls back and the route tries once more, then answers `429 busy`. Under those locks the route reads the rule again (`409 only_dm`), and `deleteAccount()` deletes as milestone 1 does. The set cannot change under the deletion: a join that starts after the row lock waits on its foreign key's `FOR KEY SHARE` and fails once the account is gone, and a promotion in a locked campaign waits for the lock. The cascade takes the memberships and the invites the account made, and `campaign_keeps_a_dm`, which takes each campaign's lock itself, answers `409 only_dm` here for any race the route missed. The admin command's `delete-account` refuses the same way and prints the campaigns, and its new `campaigns` lists every campaign and `delete-campaign <id>` deletes one after its name is typed again, so the owner can remove a spam account's campaigns first.

### 5.7 Same answers

| Flow | What is the same | How |
| --- | --- | --- |
| Invite check and join | `410 invite_gone`, one body and headers, for an unknown, malformed, expired, used-up or revoked invite, an expired or replaced code, an archived campaign and a `campaignId` that is not the invite's, whose own campaign's budget is never read | One function call and one failure row whatever the reason |
| A code that cannot be one | The same `410` and row, never `400` | `parseInviteCode()` failing reads as no row |
| Invite by email | `202 {}` and the same email for an address with and without an account | Nothing in the route or the job reads the address beyond its budget |
| Sign-up with a campaign invite | Milestone 1's answers for the address, after the invite's own `410` | The invite is read before anything about the address |

`campaign_full` reaches only someone holding a live invite. Two channels are accepted. A `429` from `mail:invitee` tells a DM that the address has had 3 invites from this server today, from any campaign, as D-261129-43 accepts for the email change. A `429` from `mail:invited-by` tells someone a DM invited that the DM's invites have caused 50 sign-up emails today, which says nothing about any account (D-261201-104).

### 5.8 Locks and races

1. Every write to a campaign's membership, invites or state takes `lockCampaign(tx, id)` first: `pg_advisory_xact_lock(hoard_campaign_lock(id))`, whose key is 64 bits of the SHA-256 of `raccoon-hoard campaign <id>`, computed in SQL so the definer functions take the same lock (D-261201-6). A row lock would not do: `select ... for update` must pass the update policy, which hides the campaign's row from a Player who is leaving.
2. Once the lock is held, the flow reads what it decides on again (the actor's role, the DMs left, the live invites, the member count), since under read committed a statement after the lock sees what the last holder committed.
3. Locks are taken in one order: budget locks, a specific key before a server-wide one, then the sign-up address lock, campaign locks in ascending ID order, and account rows in ascending ID order. The table below gives it for each flow that takes more than one lock. `invite:site` takes no lock, and no flow of this milestone holds a lock or a transaction across a Turnstile check (D-261201-103). A path outside the order that still meets a deadlock (`40P01`) answers `429 busy` through `BusyError`, never a `500`.
4. An invite's use is spent by `uses = uses + 1` under the campaign's lock with `uses < max_uses` in the same read, so two joins at its last use make one member and one `410`.
5. `campaign_keeps_a_dm` takes the campaign's lock before it reads, so it is the backstop for every race the locks miss, such as Appendix A's schedule, in which a DM promotes a Player whose account deletion has already begun, then steps down. Without the trigger's lock both commit and the campaign has no DM. Its `check_violation` maps to `409 last_dm`, or `409 only_dm` in `deleteAccount()`, and `campaign_full` from the redeem function to `409 campaign_full`, never a `500`.

| Flow | Its locks, in order |
| --- | --- |
| Join | `invite:ip`, `join:ip`, `join:campaign:<id>`, the campaign, then the member insert's `FOR KEY SHARE` on the account's row |
| Sign-up finish, with email | `redeem:ip`, `join:ip`, `join:campaign:<id>`, the sign-up address, the campaign, then the new account's row in `startSession()` |
| Sign-up without email | `invite:ip`, then `signin:ip`, each in a transaction of its own, then `redeem:ip`, `join:ip`, `join:campaign:<id>`, the campaign and the new account's row |
| Make an invite, **New code** | `invites:new:<account>`, then the campaign |
| Create a campaign | `campaigns:new:<account>`, then the inserts' `FOR KEY SHARE` on the account's row |
| The email-invite job | `mail:inviter:<account>`, `mail:invitee:<hmac>`, `mail:campaign-invites`, the campaign, then its insert's `FOR KEY SHARE` on its DM's row |
| A campaign sign-up job | `mail:to:<hmac>`, `mail:invite:<invite>`, `mail:invited-by:<account>`, `mail:campaign-invited`, then for an address with no account the sign-up address lock and the new link's `FOR KEY SHARE` on its campaign invite, or for one with an account that account's row in `mintResetLink()` |
| Roles, removal, leaving, rename, archive, reopen, campaign deletion | The campaign, then the rows they change, the trigger taking the same lock again |
| Both deletion routes | Every member campaign in ascending ID order through `lockMemberCampaigns()`, then the account's row through `lockForChange()` or `lockAtAddress()` |

## 6. Email

The campaign invite email is plain text, built from `PUBLIC_ORIGIN`, to an address object, with a subject of no typed text ([Appendix B](#appendix-b-email-text)). It names the inviter and the campaign, as the assurance case asks, only when `mailSafeName()` passes them: letters, marks, digits, spaces and `' ’ - & , ! ? ( )`, nothing else, and fewer than 5 digits in all, wherever they sit, so `(555) 555-0100` fails. Otherwise it says "Someone" or "a campaign", since a plain-text mail client turns anything shaped like a URL into a link, and some, such as iOS's and Gmail's, a phone number into one to call (D-261201-14). All mail an invite causes waits in the protected lane and shares milestone 1's `INVITED_PLACES`, 50 of its 100 places: sign-up mail from the owner's sign-up invites, campaign invite emails and sign-up mail from a campaign invite. Mail a campaign causes holds at most 25 of those 50 (`CAMPAIGN_INVITE_PLACES`), so the owner's own invites keep 25, members' own links keep the 25 that no invite may take, and the notices keep their 25 (D-261201-98). Milestone 1's rule that notices and a member's own links keep the other half (D-261129-39) holds unchanged. The invite email's job rechecks `exists` for its DM's account, beside its role check under the campaign's lock (section 5.4). The sign-up email for a campaign invite is milestone 1's "Finish signing up" text, unchanged.

## 7. Rate limits

Counted through `limitIp()` and `SlowLimits` as in milestone 1, each window a day or less, and pruned with the rest.

| Key | Counts | Limit | When reached |
| --- | --- | --- | --- |
| `invite:ip:<ip>` | Refused invites and codes at the check, the join and both sign-up paths, read through `lockedDelay()` and recorded in the same transaction | 20 in 10 minutes free, then the growing delay of `signin:ip` | `429 rate_limited` before the lookup |
| `invite:site` | Refused codes, server-wide, read with no lock before any transaction, so the requests in flight can pass the limit (D-261201-103) | 1,000 an hour | Each code then needs a solved Turnstile check, one per request, verified before any transaction opens, where configured, else `429 rate_limited` with `limit: "invite:site"`. Links are unaffected (D-261201-11) |
| `join:ip:<ip>` | Joins and sign-ups that join | 30 an hour | `429 rate_limited` |
| `join:campaign:<id>` | Joins to one campaign | 60 an hour | `429 rate_limited` |
| `campaigns:new:<account>` | Campaigns created | `NEW_CAMPAIGNS_PER_DAY` a day | `429 rate_limited` |
| `invites:new:<account>` | Invites and new codes made | 100 a day | `429 rate_limited` |
| `mail:inviter:<account>` | Invite emails a DM sends | 20 a day | `429` before the answer, skipped at the send |
| `mail:invitee:<hmac>` | Invite emails to one address, from every campaign | 3 a day | The same |
| `mail:campaign-invites` | Invite emails, server-wide | 100 an hour | The same |
| `mail:invited-by:<account>` | Sign-up mail for the campaign invites one DM made, beside each invite's `mail:invite:<invite>` | 50 a day | `429` before the answer, skipped at the send |
| `mail:campaign-invited` | Sign-up mail for every campaign invite, server-wide, apart from the owner's `mail:invited` | 100 an hour | Skipped at the send, the answer unchanged |

The everyday limiter and the hashing queue cover the rest. The caps are `CAMPAIGNS_PER_ACCOUNT`, `MEMBERS_PER_CAMPAIGN` and 50 live invites per campaign (D-261201-16). Each `429` that a page words differently names its budget in `limit`, as `enforceNamed()` does, and each is the client address's, the account's own, the campaign's or the server's count, so none says anything about another account, except `mail:invitee`'s, the recipient's, and `mail:invited-by`'s, the inviting DM's, both of which section 5.7 accepts.

## 8. Screens

They follow ux-pass.md section 2 and m1-accounts.md section 7: one crest-yellow action per area, phones first, 44 px targets and 16 px fields, labels that never wrap, errors under their field and in a status line, focus on the outcome. Campaign names in lists, the index and the breadcrumb end in an ellipsis, and a page heading keeps the name whole with `text-wrap: balance`. Display names break anywhere. [Appendix F](#appendix-f-screen-states-and-words) gives each screen's states and words.

- **Your campaigns** (`/campaigns`): one row per campaign with its crest, name and the account's role, archived ones under "Archived", **New campaign** and **Enter invite code**. **New campaign** (`/campaigns/new`) asks for the name only.
- **The campaign shell**: the index's first row shows the campaign and its member count ("Just you so far", "4 members") and opens **Your campaigns**. Below the page types it gains **Members** and **Settings**. The account menu gains **Your campaigns**. An archived campaign shows a banner on every page, with **Reopen** for a DM.
- **Day one** (a DM's Home): the campaign's name and when it was created, and step 1 wired: **Make invite link** makes a Player invite for 6 people and 7 days, then shows the link with **Copy link**, **Share** (only where the browser offers it) and **Show QR code**, the code, and "More invite choices" to Members. The step counts as done once the campaign has another member. Steps 2 and 3 stay as they are until milestones 3 and 7. A Player's or Viewer's Home says what their role reads until milestone 6 builds the homes.
- **Members** (`/c/<id>/members`): every member sees the list, DMs first. A DM also sees the invite panel (role, people, days, **Make invite**, the made invite, **Send by email** with email), the invites that still work with **New code** and **Revoke**, and on each other member a role picker and **Remove**, each change with a confirm step that says what it does.
- **Settings** (`/c/<id>/settings`): the name, **Archive campaign** or **Reopen campaign**, **Leave campaign** (with the successor picker for the last DM) and **Delete campaign**, a danger button whose step asks for the name typed.
- **Join** (`/join`): the code field, then the preview with **Join campaign**, or **Sign up to join** and **Sign in to join**, the Turnstile widget when `invite:site` asks for it, and Sign up and Finish signing up naming the campaign.
- **The QR sheet**: the link as a QR code, 240 px, dark on a white quiet zone, with the code under it in groups of four and **Done**. **Account**'s Delete account shows the `only_dm` words with a link to each campaign's Settings.

The browser tests take every screen and state at 320, 360, 390 and 768 px with an 80-character campaign name and a 40-character display name, and fail on sideways overflow.

## 9. Logs

Every event is one info line with IDs only, written after its transaction commits ([Appendix I](#appendix-i-log-lines)): campaigns created, renamed, archived, reopened and deleted, invites made, new codes, revocations and refused invites, joins, role changes, removals and leaves. No line holds a campaign name, a display name, an invite token or code, an address or its HMAC, or the role a refused request asked for. The log canaries add campaign names and codes to milestone 1's.

## 10. Where the code comes from

**From RaccoonVTT at `d2768be0258d`**, each file's header naming that commit and its source path ([Appendix E](#appendix-e-files-copied-from-raccoonvtt)): `newDisplayCode()`, `parseDisplayCode()` and `formatDisplayCode()` from `server/auth/displaySessions.ts` as the invite code's, `client/components/QrCode.tsx` with `uqr` 0.1.3 (MIT), RaccoonVTT's version, and the shapes of `requireGrant()` and of `revokeGrants()`'s rule that a DM's invites go with the DM's power.

**New:** the app's login role, its provisioning and the boot check, the scopes, the policies, the definer functions and the trigger, campaigns, members and invites, the Join page, the invite email, the visible-character rule, the admin command's `campaigns` and `delete-campaign`, and the client's campaign routes and screens. The one new dependency is `uqr`.

**Candidates for raccoon-core later**, not edited here: the invite code helpers, `QrCode.tsx` and `mailSafeName()`.

## 11. Hooks for later milestones

[Appendix G](#appendix-g-hooks-for-later-milestones) says where pages, audiences and secrets, sockets, player notes and the Journal, search, share links, API tokens, exports, backups, the admin page and demo mode hook into this milestone.

## 12. Tests

Unit tests are `*.test.ts`, integration tests `*.itest.ts`, property tests `*.prop.test.ts` or `*.prop.itest.ts`, and browser tests `e2e/*.e2e.ts`, as in milestone 1.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 1's, the format stays 1, and the checks refuse a DM invite for 2, a code on a DM invite or an email invite, an email invite for 2 and uses past the limit | integration |
| The app's login | `getPool()` and `testPool()` log in as the app's role with the derived password, and no route test runs as the owner. `buildApp()` refuses an owner pool and a role with `bypassrls` or `create` on `public`. The schema refuses a role with another attribute, a membership, or a member with SET or INHERIT, and takes a CREATEROLE creator's ADMIN-only grant, run by a superuser and by a CREATEROLE login with `createrole_self_grant` set, and each refusal's message names what it found and its fix. The default name follows the database, and a database name that makes none needs the setting. A changed `SECRET_KEY` or role name sets a new password at the next boot, a login refused with anything but `28P01` stops the boot without setting it, a CREATEROLE login without ADMIN on a role another login made stops with the grant to run, two databases booting at once both start, the role cannot become the owner by any of the source test's statements, the role naming another account as the actor with `set_config()` reads that account's campaign, which is the boundary the assurance case states, a password the role sets for itself locks new logins out until the next boot, settings it stores for itself are gone after the next schema run, a throwaway role with `default_transaction_read_only = on`, `client_encoding = 'LATIN1'`, `transaction_timeout` and `idle_session_timeout` at 1 ms, and the rest of the pinned settings stored on it, with no schema run after, still writes and reads back a name outside Latin-1 through a fresh pool from `appPoolConfig()`, in a transaction and after an idle wait longer than the stored timeouts, with every pinned setting's source `client`, a membership in a role named `Mixed Role` appears in its fix quoted once, and every test that changes a role does it to a throwaway role it drops in `finally`. No file in `server/` changes the role | integration, unit |
| No scope reads nothing | Section 2's seeded test, with and without a transaction that set the settings first, for every campaign table | integration |
| Scopes | Random campaigns, members, invites and scopes against a model: campaign scope reads only its campaign and only for a member, account scope reads the actor's campaigns and members and no invite, a Player or Viewer changes no row but deletes their own membership, and the column privileges refuse a change to an invite's role or uses or a member's campaign | property, integration |
| Catalog | Section 2's catalog test, failing for a new table on neither list, a definer function without its `search_path` or with a dynamic `execute`, a view without `security_invoker`, a materialized view, and a member of the app's role | integration |
| Every route, every role | Each campaign route as DM, Player, Viewer, a member of another campaign, signed out and with a made-up ID: `404 not_found` with one body for non-members and missing campaigns, `403 dm_only` for members without the role | integration |
| Other campaigns' IDs | A DM of two campaigns naming, in a route of one, an invite (`:inviteId`), a member (`:accountId`) or a `handTo` of the other gets `404 not_found` or `400 invalid_hand_to` and changes nothing | integration |
| Personal data | No campaign route's answer, to any role, holds an email address, with a canary address on every account | integration |
| Names | `hasVisibleCharacter()` over U+3164, U+115F, U+FFA0, U+2800, zero-width runs, lone marks and real names, a lone surrogate refused, and display names and campaign names refused or taken by both rules | unit, property |
| Campaigns | Create with the gate, both limits and the cap, the cap set to 1 refusing a second creation under the app's role, list, open, rename, archive (the name, invites and joins refused, and leaving, role changes, removal, revoking and deletion still working), reopen, delete with a wrong name and with the right one, whose cascade leaves no row | integration |
| Invite codes | 50 random bits each, parse accepts groups, hyphens, any case and I, L and O, any string parses to null or a canonical code, and format round-trips | unit, property |
| Invites | Make each role within the bounds, a DM invite of 1 with no code, stored rows holding only hashes, the list without secrets, revoke at once, a new code voiding the old, **New code** on a DM or email invite (`400 no_code`) and on an ended one (`410`), `handTo` that is no member, yourself or from a DM who is not the last (`400 invalid_hand_to`), the 51st live invite, `invites:new` | integration |
| Same answer | Check and join for every reason of section 5.7: the same status, body and headers (less `Date`), one failure row each, and a code shape that is not one | property, integration |
| Code guessing | `invite:ip`'s free 20 and growing delays, `invite:site` at 1,000 with and without Turnstile, a fresh token needed at the check and again at the join, links working while it is spent, parallel refused codes at 19 over two app instances letting exactly one more through, at the check, the join and both sign-up paths, parallel refused codes at 999 letting through no more than the requests in flight, and a stalled Turnstile verifier holding no lock and no pooled connection while other code checks and link joins go on | integration |
| Join | The role from the invite whatever the body says, an existing member keeping their role and spending nothing, two joins at the last use, the member cap, both join limits, a spent `join:campaign` of the body's campaign still answering `410` for another campaign's invite, the gate. A removed Player's old group link answers `410` after a ticked Remove, for that account and for a new one, and works after an unticked one | integration |
| Sign-up from an invite | The mode table with and without email, the finish making and joining in one transaction, an invite that ended and a full campaign each making nothing, a campaign invite carried from Join to Sign up keeping its kind, a replaced code still finishing, the invite's mail budget, the job sending nothing for an ended invite | integration |
| Email invites | The same answer and email for an address with and without an account, the budgets read before and charged at the send, mixed saturation with the transport stalled (the owner's sign-up invites, campaign invite emails and campaign sign-ups together holding at most 50 places, campaign mail at most 25, and a member's confirmation link and a notice still enqueuing), campaign sign-up mail charging `mail:campaign-invited` and `mail:invited-by`, never `mail:invited`, names left out by `mailSafeName()`, `(555) 555-0100` among them, while "Campaign 2026", with 4 digits, passes, a job whose DM was removed returning null before its insert and logging `email dropped` | integration, unit |
| Membership | Role changes, removal, leaving and hand-over, Remove ending every live invite for more than one person and no invite for one person, DM and email invites included, or none at all when unticked, a ticked Remove leaving an unused email invite that then lets the removed person back, as the confirm step says, a DM's invites gone when the role goes, a DM stepping down while another DM remains with invites outstanding, which go first, the last-DM refusals, and the first request after a removal or narrowing refused or narrowed | integration |
| Membership model | Random joins, role changes, removals, leaves, hand-overs, account and campaign deletions over two app instances keep the invariants: every campaign has a DM, roles match the model, a non-member reads nothing, and no invite of a former DM works | property, integration |
| Races | Appendix A's deletion schedule on two connections, with and without the route's locks, refused by the trigger either way. Two DMs making each other Players at once leave one DM, a leave racing the other DM's account deletion, a deletion racing an email-invite job held before its account recheck, joins at the last use, the trigger's error mapped to `409` and a deadlock to `429 busy` | integration |
| Delete account | `only_dm` before the password and again under the locks, from commit 3 on, a member set that grows between the two reads retrying once and then answering `429 busy`, a solo campaign, the admin command's refusal, `campaigns` printing names safely and `delete-campaign` refusing a mistyped name | integration |
| Logs | Canary campaign names, display names, tokens, codes and addresses through every flow, none in the captured log | integration |
| CSRF | Every new route that changes anything refuses a cross-site request and `text/plain` | integration |
| Flows end to end | A DM creates a campaign and invites from Day one, one player signs up from the link through `DEV_MAIL_DIR` and lands in the campaign, another signs in from the code, a role change, a removal seen on the removed device at its next tap, a leave with hand-over, archive and reopen, and delete. Each fragment is gone before the first render | browser |
| Narrow screens | Every screen and state of Appendix F at the four widths with long names, the code, the QR sheet and the member rows | browser |

## 13. Build plan

One commit per creation point. Each carries its tests and updates FEATURES.md, docs/operations.md, `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` (commits 1, 3 and 5 add variables) and the assurance case's claims it makes true, from "must" to "does", with links.

1. `feat(db): campaign tables under row-level security, with the app logging in as its own database role`, with the role and its provisioning, `DATABASE_APP_ROLE`, `appPoolConfig()` for `getPool()` and `testPool()`, the owner pools of the schema run, the admin command and the tests, the boot check in `buildApp()`, the functions, policies and trigger, the scopes, the catalog and no-scope tests, and docs/operations.md's database roles: CREATEROLE with ADMIN, one name per server, dropping the old role after a rename, and settings on the app's role removed at boot, with `server/main.itest.ts` and `e2e/harness.ts` passing `DATABASE_APP_ROLE=hoard_test_app` to every server they spawn
2. `fix(account): display names need a character other members can see`, with the well-formed check (D-261201-23 and 99)
3. `feat(campaigns): create campaigns and open them from your campaigns, starting on day one`, with the router, the shell, the confirmation gate and `email_unconfirmed`, the first two settings, and, since this commit makes the first only DM, Delete account's refusal for one: `lockMemberCampaigns()` in both deletion routes, `409 only_dm` and the admin command's refusal
4. `feat(campaigns): rename, archive, reopen and delete a campaign`, with the Settings page
5. `feat(invites): invite people with a role, by link, code or qr code, and join`, with `uqr`, the Members page with its list and invite panel, Day one's step 1, the Join page for a signed-in or signing-in device, the invite limits, `MEMBERS_PER_CAMPAIGN` and the hourly cleanup of ended invites
6. `feat(invites): sign up from a campaign invite`, with the sign-up flows and the mode table of section 5.3, the campaign sign-up budgets and places of D-261201-98, and docs/operations.md's `signup-mode closed` row, which until then says `closed` works as `invite` does
7. `feat(invites): send a campaign invite by email`, with `CAMPAIGN_INVITE_PLACES` inside `INVITED_PLACES` and the mail tidy the SEC-17 review left for the next change in `server/mail/`: one constant list of the notice kinds and `sameNotice()`'s parameters
8. `feat(members): change roles, remove members, leave and hand a campaign to another DM`, with the role picker and **Remove** on Members, **Leave campaign** on Settings, and `membershipChanged()`
9. `feat(account): delete account names each campaign to hand on or delete first`, with the Account page's words and links and the admin command's `campaigns` and `delete-campaign`

## 14. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: every member, Viewers included, sees the member list (8), the list orders DMs first and campaigns by name (4), the shell asks for the campaign again on each move and when the tab returns (5.5), a signed-in device sees the preview again before joining (5.3), **Share** shows only where the browser offers it (8), a new code needs the confirmed address as a new invite does (4), an existing member's join answers its role and takes no slot (5.3), and the `mail:invitee` refusal is an accepted channel (5.7). It also adds these to mvp.md's list: **New code**, the successor picker in **Leave campaign**, the admin command's `campaigns` and `delete-campaign`, and the visible-character rule.

## 15. Decisions

Decided as the owner would, from the sources and earlier decisions, on 2026-12-01. D-261201-94 to 106 are the owner's own, from rounds 1 to 3 of this note's review, and D-261201-100 amends D-261201-94. D-261201-107 to 110 are the owner's own too, from the first review of the build, and D-261201-108 extends D-261201-106. D-261201-111 and 112 are the owner's own, from the build's second review, and amend D-261201-109 and D-261201-108. Each names what it rejected and why.

- **D-261201-1, replaced by D-261201-94.** The app's connections take the role `hoard_app` at startup (`-c role=hoard_app`), and only the schema run and the admin command act as the owner (section 2). Rejected: `set local role` inside each campaign transaction, since a route that forgot it would read everything as the owner, a second login role, which adds a password to keep secret and a compose change on every server, and `force row level security` on the owner, which would bind the definer functions and the admin command too.
- **D-261201-2.** The actor travels in two transaction-local settings, the account and the campaign, set by `withScope()` (section 2). Rejected: session-level settings, which would follow a pooled connection to its next borrower, and one setting holding both, which an account-scope read could not use.
- **D-261201-3.** Non-members reach a campaign only through definer functions that take the invite's secret (section 2). Rejected: an invite-hash setting that policies read, since any code can set a setting while a function must be given the secret, and the sign-up finish holds no invite token at all.
- **D-261201-4.** Policies enforce membership, the scope's campaign and DM-only writes, column privileges fix which columns change, and the route's own check stays first (section 2). Rejected: membership alone, which leaves a Player able to rename a campaign through a missed check, and every rule in policies, which would make joins and the last-DM rule unreadable.
- **D-261201-5.** A trigger keeps a DM in every campaign, beside the flows' checks, and from D-261201-97 takes the campaign's lock before it reads (sections 2 and 5.8). Rejected: the checks alone, since a DM leaving while the only other DM deletes their account passes both.
- **D-261201-6.** Membership changes serialize on an advisory lock per campaign (section 5.8). Rejected: locking the campaign's row, which a Player cannot select for update under its policy.
- **D-261201-7.** A Player or Viewer invite gets its code when it is made, for 24 hours or until the invite ends, and **New code** replaces it (section 5.2). Rejected: a code only on request, which is one more step at the table, and a code as long as the invite, which the assurance case caps at 24 hours.
- **D-261201-8.** A DM invite works for one person, as a link only (section 1). Rejected: up to 50 people and a code, since a forwarded or guessed DM invite reads every secret in the campaign.
- **D-261201-9.** A new invite starts at Player, 6 people and 7 days (section 5.2). Rejected: 1 person, which makes a DM inviting a table build one link for each player, and 50.
- **D-261201-10.** An invite's link and code are shown once, kept in the tab's memory, and the server keeps their hashes only (section 5.2). Rejected: an AES-GCM copy to show again, as share links will have, since the assurance case keeps hashes only and a new invite takes one tap.
- **D-261201-11.** Wrong codes count per address and server-wide, 1,000 an hour, past which a code needs Turnstile where configured and is refused otherwise, while links keep working (section 7). Rejected: per address alone, since a /48 holds 65,536 /64s and would have about an 18 percent chance a year against 5,000 live codes (Appendix A).
- **D-261201-12.** Sign-up from a campaign invite makes the account and joins it in one transaction (section 5.3). Rejected: joining as a second step after sign-up, since the invite is lost when the email link opens on another device.
- **D-261201-13.** An email invite is a one-use invite of the role the DM picks, not bound to the address, and the server keeps no address (section 5.4). Rejected: binding it to the address, which needs the address stored and fails a person who signs up with another one.
- **D-261201-14.** The invite email names the inviter and the campaign only when `mailSafeName()` passes them (section 6). Rejected: the names always, since a campaign name could carry a link to 20 addresses a day, and never, since the assurance case asks for them and a bare invitation reads as spam.
- **D-261201-15.** Invite emails: 20 a day per DM, 3 a day per address, 100 an hour server-wide and at most 25 places in the protected lane, which D-261201-98 moves inside the invited 50 (sections 6 and 7). Rejected: the assurance case's two numbers alone, since many DMs together could then fill the relay and the lane.
- **D-261201-16.** The quotas: 20 campaigns an account is a DM of, checked when it creates one, 5 new a day, 50 members and 50 live invites a campaign, and 100 invites a day per account (sections 3 and 7). Rejected: counting the campaigns an account created, which handing one on would not free, and checking at a promotion, which is another DM's choice.
- **D-261201-17.** Archived means the name and pages are read only and nobody joins, while leaving, roles, removal, revoking and deletion still work (section 5.1). Rejected: freezing the members too, which would stop a DM handing an archived campaign on before deleting their account.
- **D-261201-18.** Deleting a campaign needs its name typed exactly, with no password and no trash, and Delete account refuses while the account is the only DM of any campaign, a solo one included (sections 5.1 and 5.6). Rejected: a trash for campaigns, since ux-pass.md's trash is for pages and personal data goes at once, and deleting solo campaigns with the account, which would delete what the person may want to keep without asking.
- **D-261201-19.** Handing a campaign on is **Make DM**, and the last DM's **Leave** picks who runs it next and does both at once (section 5.5). Rejected: a transfer the new DM must accept, a flow mvp.md does not ask for.
- **D-261201-20.** In milestone 2 a removed or narrowed member loses access at their next request, and milestone 5 closes sockets through `membershipChanged()` (section 5.5). Rejected: polling from every open page, which costs requests for a case the next tap already covers.
- **D-261201-21.** Invite links are `/join#invite=<token>`, as the assurance case gives, and campaign paths `/c/<id>/...`, so a URL carries an ID and never a title (sections 4 and 5.1). Rejected: names in paths, which exploration.md section 4 rules out.
- **D-261201-22.** `/` opens the campaign this device opened last, else **Your campaigns** (section 5.1). Rejected: a last-opened column on the server, a write on every visit that records activity.
- **D-261201-23.** Display names and campaign names need a visible character, so no name of fillers, braille blanks or lone marks reads as blank to other members, from sign-up, a name change, a new campaign and a rename on (section 1). Rejected: a fallback name for stored names, since no release has shipped one.
- **D-261201-24.** A non-member and a missing campaign get one `404 not_found`, and a member without the role `403 dm_only` (section 2). Rejected: `403` for non-members, which would tell anyone which campaign IDs exist.
- **D-261201-25.** The typed form is an "invite code", narrowing milestone 1's glossary row that says "Invite, not code", since mvp.md names the 10-character code (Appendix F). Rejected: "invite" alone for both, which cannot tell a person what to type.
- **D-261201-94.** The app's runtime pool logs in as its own role, `hoard_app` (`DATABASE_APP_ROLE`), with a password derived from `SECRET_KEY` by HKDF, and the schema run creates the role and sets that password (section 2). This replaces D-261201-1. D-261201-100 amends when the password is set, and D-261201-102 the role's default name. Rejected: the startup option `-c role=hoard_app` under the owner's login, since one `SET ROLE NONE` reaches the superuser, and the assurance-case qualification alone, which all three reviewers accepted. Why: J asked for security best practices, an app that connects as a superuser turns injected SQL into full control of the database, and the derived password adds no secret and no compose change.
- **D-261201-95, replaced by D-261201-101.** Removal blocks the invites made before it: a `campaign_removals` row makes every redeem refuse, as `410 invite_gone`, an invite older than the removal, and a later invite works (sections 1 and 5.5). Rejected: changing Remove's words to say the old group link still lets them back. Why: the DM's intent is clear, and the group link usually sits in a chat the removed person can still read.
- **D-261201-96.** A DM may step down while another DM remains, and their invites are deleted before the role changes (section 5.5). Rejected: refusing a role change of yourself, Opus's suggestion. Why: DMs are equals, and astra and sol showed the order alone fixes it.
- **D-261201-97.** Deleting an account locks every campaign it belongs to, in any role, before its own row, through one helper both deletion routes call, reads the member set again after the row lock and tries once more when it grew, and `campaign_keeps_a_dm` takes the campaign's lock before it reads (sections 5.6 and 5.8). Rejected: locking only the DM campaigns, which a promotion can slip past. Why: the promotion race leaves a campaign with no DM, and the old order could deadlock with the email-invite job.
- **D-261201-98.** All mail an invite causes shares the 50 invited places, campaign mail at most 25 of them, and sign-ups from a campaign invite get their own server-wide budget, `mail:campaign-invited`, and one per inviting DM, `mail:invited-by` (sections 6 and 7). Rejected: 25 more places beside the invited 50, which left members' own links none. Why: members' links must keep their places, and one DM must not spend the owner's invites' budget.
- **D-261201-99.** Display names and campaign names refuse strings that are not well formed, and user text bound for `jsonb` is checked before the write, with data errors never retried (section 1, Appendix G). Why: the RaccoonVTT coordinator's note. node-postgres stores a lone surrogate in `text` as U+FFFD silently, and `jsonb` refuses it.
- **D-261201-100.** Amends D-261201-94: the schema run sets the app role's password only when the app's login with it fails with `28P01`, as a SCRAM verifier the app computes, and a boot that meets `tuple concurrently updated` tries the login once more (section 2). Sign-ups from a campaign invite charge `mail:invited-by:<account>` at 50 a day, D-261201-98's per-DM budget (section 7). Rejected: setting the password on every run, which Appendix A shows fails when two databases boot at once. Why: the probe, and a key rotation still takes effect at the next boot.
- **D-261201-101.** Remove ends, by default in the same transaction, every live invite of the campaign for more than one person, with a box the DM can untick, whose words then say the removed person can come back through a shared invite that still works (section 5.5). Invites for one person stay, and the removed member's own invites go as before. This replaces D-261201-95's removal cutoff. Rejected: the cutoff with a campaign sequence, which needs ordering, a preview check and rules for rejoining, and still lets a new account in through the group link, and changing only the words, since the DM's intent is to keep them out. Why: ending the shared invites stops the old account and a new one, and a new invite takes one tap.
- **D-261201-102.** `DATABASE_APP_ROLE` defaults to `<database>_app`, a database name that makes no valid role name needs the setting, and the password's HKDF label includes the role's name, so a rename derives a new password (sections 2 and 3). Rejected: one default, `hoard_app`, for every server, which lets two servers on one cluster reset each other's password and share grants. Why: two servers always use different databases.
- **D-261201-103.** `invite:site` is counted without its lock, and a Turnstile token it asks for is verified before any transaction opens, while `invite:ip` stays under `lockedDelay()` with its failure recorded in the same transaction (sections 5.3, 5.8 and 7). Rejected: two transactions with the site lock in the first, more moving parts for a cap whose overshoot does not matter, and holding the server-wide lock across the join or a Turnstile call, which one slow campaign or a stalled verifier would turn into a server-wide stall. Why: overshooting a 1,000-an-hour cap by the requests in flight is harmless.
- **D-261201-104.** A `429` from `mail:invited-by` is an accepted channel, like `mail:invitee`'s: it tells a holder of that DM's invite that the DM's invites have caused 50 sign-up emails today (sections 5.3 and 5.7). Rejected: skipping the send silently in the worker. Why: the holder was invited by that DM and learns only that the DM's invites are busy today, while a silent skip leaves a real invitee waiting with no word why.
- **D-261201-105.** The schema's role block clears settings stored on the app's role, and `createrole_self_grant`, writing only when one is stored (section 2, Appendix C). The test role is `hoard_test_app`. Remove's field is `endSharedInvites`, logged as `sharedInvitesEnded`. Rejected: leaving role settings alone, which lets injected SQL store `default_transaction_read_only` or `statement_timeout` on the role and break every later connection, reboots included. Why: the design lane found it in round 2. The cost, that an operator cannot keep deliberate settings on the app's role, is small.
- **D-261201-106.** The app's pool pins, in each connection's startup options, every setting a value stored on its role could use to break or weaken it (`default_transaction_read_only`, `search_path`, the five timeouts, `default_transaction_isolation`, `row_security`, `synchronous_commit`, `client_encoding`, `extra_float_digits`, `DateStyle` and `IntervalStyle`, listed in section 2, and from D-261201-108 and D-261201-112 also `TimeZone`, `local_preload_libraries`, `exit_on_error`, `tcp_user_timeout`, `array_nulls`, `standard_conforming_strings`, `backslash_quote`, `transform_null_equals`, `gin_fuzzy_search_limit`, `bytea_output`, `restrict_nonsystem_relation_kind`, `quote_all_identifiers`, the three `debug_print_` settings, `log_parameter_max_length_on_error`, `debug_parallel_query`, and plpgsql's `extra_errors`, `extra_warnings` and `print_strict_params`, listed in `PINNED_SETTINGS` in `server/db.ts`), and the boot's clearing stays (section 2). Rejected: a health check that fails while a setting is stored, which still stops the server, and only rewording the claim. Why: a stored `default_transaction_read_only` leaves the health check passing while every write fails, and startup options outrank role settings (Appendix A).
- **D-261201-107.** Postgres 17 is the floor. The boot reads `server_version_num` before the schema run and stops with a message that names the version it found and the one it needs. docs/operations.md says so. Rejected: supporting Postgres 16 by pinning `transaction_timeout` only where it exists. Why: both compose files run 17, the pins and the role checks are tested only there, and a pin that comes and goes by version is a quiet gap.
- **D-261201-108.** The pins are checked against Postgres's own list of settings any role can store (`pg_settings` with context `user`). Each is pinned, or named in a list of harmless settings with one line on why. A test fails on a name in neither. This extends D-261201-106 to `local_preload_libraries` (empty), `exit_on_error`, `tcp_user_timeout`, and every other setting whose stored value could stop a connection, change what a query reads or writes, or write the app's data into the server's log. Settings that only slow queries until the next boot are accepted. Rejected: adding the three names the reviewers found. Why: a hand-made list missed three, and a Postgres upgrade can add more.
- **D-261201-109.** The app's role must own nothing. The schema's role block and `buildApp()`'s boot check refuse a role that owns any object (`pg_shdepend` owner rows, which also cover functions, schemas and the database), and the message names `reassign owned by`. Rejected: `force row level security` on every table, which still lets an owner turn the policies off or drop them. Why: a table's owner passes its policies, and section 2 already says the role owns nothing.
- **D-261201-110.** DATABASE_URL is read with node-postgres's own parser everywhere, so every form it accepts keeps working: no database in the path, no host with `?host=`, and its dummy-host form. The app's pool config is an object with the owner's effective database, the app role's name and its password set explicitly. Rejected: refusing the hostless forms, which milestone 1 accepted. Why: rewriting the URL changed the database when the path was empty, and a hostless URL silently kept the owner's login.
- **D-261201-111. Amends D-261201-109: the ownership check refuses objects in this database and shared objects, except large objects, default privileges and objects in temporary schemas.** Its message says `reassign owned by` and then `drop owned by`, in each database, since the next start grants the role's privileges again. Rejected: clearing the role's large objects and default privileges at boot, which could delete data the operator wants, and refusing every owner row. Why: any role can make those three kinds with no privilege, none of them passes a policy, and refusing them would let one injected statement stop every later boot, the failure the design avoids for stored settings and the password.
- **D-261201-112. Amends D-261201-108: `TimeZone` is pinned to UTC, and the three `tcp_keepalives_*` settings are named harmless and left to the server's configuration.** `tcp_user_timeout` stays pinned. plpgsql's own settings join the checked list. Rejected: keepalives pinned at 0, which overrides an operator's `postgresql.conf` with the system's two hour default. Why: day intervals in the rate limiter and the session expiries follow the session's zone across a daylight saving change, while a tiny stored keepalive only sends probes the client's kernel answers.

## As built

Where the build departs from this note, commit by commit, and why.

### Commit 1: campaign tables under row-level security, with the app's own login

- **Every function of section 2 lands here**, the joining ones included, since Appendix C's grants name them and the schema lands once. `hoard_invite_preview()` returns the invite's `id`, `campaign_id`, `campaign_name`, `role`, `invited_by`, `expires_at`, `max_uses` and `member_role`. Both redeem functions return `invite_id`, `member_role` and `joined`, the invite's ID being the one the `member joined` line names (Appendix I). The steps they share are `hoard_join_campaign(invite, campaign, cap)`, which the app's role cannot call. `hoard_prune_campaign_invites()` returns how many it deleted. A later commit that changes one of their return types drops the function first, since `create or replace` cannot.
- **`requireMember()` waits for commit 3**, whose routes are its first callers. Section 13 gives this commit the scopes and not the route's check.
- **A campaign that is not a UUID** makes `withScope()` and `setScope()` answer `404 not_found` before any statement, so a path's ID meets section 2's single `404` even before `requireMember()` reads it, and the policies never meet a cast that fails. An account that is not a UUID is a bug and throws.
- **`DATABASE_URL` is read with node-postgres's own parser** (D-261201-110): `pg`'s `ConnectionParameters`, built from `{ connectionString }` as the owner's own clients build it, for the login, database and server it resolves, `PGUSER`, `PGDATABASE` and its defaults included. `server/pgConnectionParameters.d.ts` declares it, since `@types/pg` leaves it out. Built from the bare string, it would read a `connectionString` key in the URL's query as a second URL, which the owner's clients never do. Every form pg reads works, as in milestone 1: no database in the path, a `user` in the query, no host with `?host=`, and pg's dummy host. The role's default name follows the database pg resolves, and the check that it is not the owner compares it with the login pg resolves.
- **`appPoolConfig()` returns a config object of named fields**, not a rewritten URL: the owner's resolved `host`, `port`, `ssl`, `sslnegotiation`, `application_name` and `fallback_application_name`, then the app role's name, its password, the owner's effective database and the pinned options. Nothing else from the URL is copied, since a field such as `options` or a timeout reaches the startup packet and outranks a pin, and a `connectionString` makes pg read a second URL over the explicit fields. Unit tests read the startup packet node-postgres would send, with every such key and a nested `connectionString` in the query, and find nothing from the query there but `application_name`. Another compares the app's TLS, negotiation, host, port and name with the owner's for each form, PG variables included.
- **`buildApp()` runs a query as it builds**: the check of its pool, where milestone 1's commit 9 notes say it runs none. The unit tests' dead pool answers that check as the app's role would (`server/testing.ts`), and every other query it gets still fails.
- **The schema runs once per boot** in `prepareDatabase()`, on the owner's own connection, so `applySchema()`, which ran it once per pool, is gone. `getPool(config)` takes the config, and the admin command uses `getOwnerPool()` and `runSchemaOn()`.
- **Log lines.** Each warning the schema run raises (SQLSTATE class 01) is one `schema warning` line at warn with Postgres's own text in `warning`, such as "Removed the settings stored for the database role hoard_app.", written by the boot to stdout and by the admin command to stderr. Appendix I lists neither. A login refused at boot stops it with "The app could not log in to the database as the role hoard_app:" and the error's own message and code.
- **The source test leaves out the tests**, which run those statements on purpose to show the role refuses them, and its own list of them.
- **Test helpers.** `testPool()` keeps its call shape, takes the owner's URL of the test database and logs in as `hoard_test_app` through `appPoolConfig()`. `ownerPool()`, `prepareTestDatabase()`, `asOwner()` and `Throwaways`, which drops a test's roles after `drop owned by` in each database it made, are in `server/itesting.ts`. `TEST_APP_ROLE` is in `server/testing.ts`, so `e2e/harness.ts` reads it without the integration helpers. The existing integration tests run the schema through `prepareTestDatabase()` and pass `DATABASE_APP_ROLE: TEST_APP_ROLE` to `loadConfig()`. `server/auth/tx.itest.ts` has the owner make its probe table, and `server/admin.itest.ts` reads lock waits through an owner pool, since `pg_stat_activity` shows the app's role the waits of its own sessions only, and the command runs as the owner.
- **Two boots' password changes meeting** are tested by holding one change open and calling `provisionLogin()`, which `server/db.ts` exports for it, so the `tuple concurrently updated` path runs every time rather than when the timing allows. `server/appRole.prop.itest.ts` adds random boots of one role on up to three databases at once, from a missing role, one with no password, one with another key's and one with the right one.
- **A login that still fails once the password is set**, as an expired password does, stops the boot with the login's own error, which section 2 leaves unsaid.
- **The role named `Mixed Role`** in the tests is `Mixed Role` with a random suffix, so runs on one cluster never meet. Its quoting is the same.
- **Every setting a role can store is pinned or named harmless** (D-261201-108, D-261201-112). Postgres 17 has 145 settings of context `user`, and 149 once a session loads plpgsql, as any session that runs one of the schema's functions does. 34 are pinned, the 14 of section 2 and 20 more, which D-261201-106's entry in section 15 now lists. The other 115 are in `HARMLESS_SETTINGS`, each with a reason that names what it changes: the planner, cost, parallel, JIT and memory settings, which only change how fast a query runs until the next boot, and settings for SQL the app never runs, such as `to_char()`, text search, XML, VACUUM and replication. A grep of every runtime file for that SQL backs each reason. The planner's settings can also change the order of rows a query without ORDER BY returns, so every read of one row is by a unique key, a random token's hash or an aggregate, and the one `offset` orders by a unique key. `transaction_read_only` stored on a role is ignored, and a role cannot store `transaction_isolation` or `transaction_deferrable` at all.
- **`TimeZone` is pinned to UTC** (D-261201-112), since a day added to or taken from a `timestamptz` follows the session's zone across a daylight saving change, as the limiter's prune and the sessions' expiries do. The hostile-settings test stores `America/New_York` and finds a day before noon UTC on 8 March 2026 is 24 hours.
- **plpgsql's settings are pinned where they can change a function's work or log**: `plpgsql.extra_errors` and `plpgsql.extra_warnings` to `none`, and `plpgsql.print_strict_params` to `off`. plpgsql defines them only when a session loads it, and a startup pin set before then still holds, so the hostile test stores `all` and runs a two-row select into. `plpgsql.check_asserts` is harmless, since no function has an ASSERT. The list test loads plpgsql before it reads `pg_settings`.
- **The `tcp_keepalives_` settings are harmless** (D-261201-112) and left to the server's configuration. `tcp_user_timeout` stays pinned at 0.
- **The app's role must own nothing** (D-261201-109, D-261201-111): the role block reads `pg_shdepend`'s owner rows in this database and the shared ones, such as a database it owns, without large objects, default privileges and objects in a `pg_temp_` or `pg_toast_temp_` schema, which `pg_identify_object()` names. The message names `reassign owned by`, then `drop owned by`, and says the next start grants the role its privileges again. `buildApp()`'s check counts the same rows. A table the role owns in another database stops that database's start, not this one's. Tests: a table here and a database refuse both, and a large object, default privileges, a temporary table and function of an open session, and a table in another database stop neither. `Throwaways` now runs `reassign owned by` before `drop owned by`, so a table a test gave a role goes with its database.
- **Postgres 17 is the floor** (D-261201-107): `runSchema()` reads `server_version_num` first, so both the boot and the admin command stop before the schema on an older server.
- **`DATABASE_APP_ROLE` refuses `public` and `none`**, which Postgres keeps for itself. `current_user`, `current_role` and `session_user` are ordinary names once `format('%I')` quotes them, so they pass.
- **FEATURES.md is unchanged.** Nothing a DM, a player or the app's pages show changes in this commit. docs/operations.md has the database's logins.
- **Section 12 rows.** This commit covers the Schema row, The app's login, No scope reads nothing, Scopes and Catalog, and the clauses of Settings (`DATABASE_APP_ROLE`) and Logs (`schema warning`, and no password in a boot failure) that it adds. The Scopes property test also runs a DM's writes: an invite of its own passes, one made for another account or in another campaign is refused, and invite and member changes reach the scope's campaign alone. `server/main.itest.ts` and `server/admin.itest.ts` each read the `schema warning` line the real process writes. The joining functions have tests of their own here, and the Join, Invites, Same answer, Sign-up from an invite and Races rows test them through the routes of commits 5, 6 and 8.

### Commit 2: display names need a character other members can see

- `hasVisibleCharacter()` is exported from `shared/accounts.ts` for commit 3's `campaignName()` to reuse. `DisplayName` runs it after the trim and NFC, with `isWellFormed()`, and keeps the older control and format rule. A zero-width format character therefore fails the older rule first, and the visible-character rule decides names built from fillers, braille blanks and lone marks.
- Every name refusal still answers `400 invalid_body` with `field: "displayName"`. The client does not check names before it sends, so its words change only for the answer: "Use 1 to 40 characters, at least one of them visible." (a guess, since Appendix F gives no words for it).
- Departures from the note: None.

### Commit 3: create campaigns and open them from your campaigns, starting on day one

- **`requireMember()` is in `server/campaigns/membership.ts`**, beside `lockMemberCampaigns()`, since it reads the membership and `scope.ts` only sets the scope. No route of this commit needs a role, so `dm_only` is tested through the function, and `shared/apiErrors.ts` gains `email_unconfirmed`, `dm_only`, `campaign_limit` and `only_dm`, the codes this commit's code can answer.
- **The limits' answers carry the server's number.** `409 campaign_limit` and the `429` that names `campaigns:new` carry `max`, the setting, so New campaign says the server's own number where Appendix F's words have 20 and 5. `enforceNamed()` in `server/auth/http.ts` takes the campaign budget's name and an `extra` for it. The budget's key, `campaigns:new:<account>`, is in `server/campaigns/campaigns.ts`, since no other route counts it.
- **A creation whose account was deleted** since its session was read fails an insert's foreign key, which answers `401 no_session`, as a session that ended does, rather than a `500`.
- **The name's words.** New campaign checks the name before it sends, with `campaignNameProblem()` from `shared/campaigns.ts`, so each refusal has Appendix F's own words. A name of zero-width characters alone is blank. A name with a control or format character beside visible ones, which Appendix F leaves out, says "Use letters, numbers, spaces, punctuation and symbols only." (a guess), as does the server's `400 invalid_body`, which reaches the page only when the two rules disagree.
- **`mailSafeName()` lands here**, in `shared/campaigns.ts` with its tests, though its first caller is commit 7's invite email. Its digits are any script's decimal digits (`\p{Nd}`), all counted toward the 4, and its spaces are U+0020 alone.
- **The shell outside a campaign.** Your campaigns, New campaign and Account have no index and no **Menu**, and their breadcrumb is the page's own: "Your campaigns", "Your campaigns / New campaign" or "Account". In a campaign the breadcrumb's campaign name gives up its room first, so the section's name stays whole while it fits, and it keeps 3ch, about one character and its ellipsis, so it never disappears. Each crumb's "/" sits after it, so no "/" is left without a crumb before it. A crumb of 3 characters or fewer keeps its width. On a crowded phone the account's button gives up its room before the page's own crumb does: the breadcrumb asks for the page crumb's measured width beside the others' least, up to 45% of the header. The browser tests fail on a crumb under its least, a "/" with no crumb before it, and the page's crumb cut while another still has room to give. A campaign's crest takes the first letter or digit of any script.
- **`/` asks the server before it opens the kept campaign.** A `404` forgets it and opens Your campaigns, and any other failure opens Your campaigns and keeps it. Any path the router does not know goes to `/`, and a campaign path whose section this build does not have, such as `/c/<id>/settings`, which **Delete account**'s links name until commit 4 builds Settings, shows the campaign's Home.
- **The shell's answers in any order** (section 5.5). `client/lib/campaignLoad.ts` numbers each request: an answer older than the one shown changes nothing, a move to another campaign takes no answer to a request made before it, a failure keeps a campaign already shown, and a `404` drops it at once. `client/lib/campaignLoad.prop.test.ts` runs random asks and answers against those invariants. Once the page has left a campaign, `useCampaign()` takes no answer for it at all, so a slow one never becomes the campaign `/` opens.
- **`GET /api/campaigns/:id` reads the role and the campaign in one statement** (`readMembership()` in `server/campaigns/campaigns.ts`), where section 2 has the route read the membership with `requireMember()` first. Two reads under read committed let a deletion that commits between them leave a member with no campaign, which answered `500`. One statement reads both from one snapshot, and no row answers `404 not_found`, as for a non-member. `server/http/campaigns.itest.ts` deletes the campaign through a pool seam right after the route's first read of `campaign_members`. The other routes of this commit read one statement each, or their own new campaign.
- **New campaign leaves the confirmation to the server**, since this tab's copy of the account can be older than a confirmation made in another tab. Its `403 email_unconfirmed` shows Appendix F's words and asks for the account again, so the confirm banner catches up. A creation that answers after the page moved on makes the campaign and leaves the page where it went.
- **Your campaigns has no Enter invite code yet**, since the Join page it opens is commit 5's, which adds it. The empty words are Appendix F's.
- **Day one's step 1 is as milestone 1 left it**, with its count at "0 of 3 done", since Appendix F gives no words for it before invites exist. Commit 5 wires the step and its count.
- **Words Appendix F does not give**, each a guess. Day one says "created today", or "created Nov 30", with the year when it is another, after "D&D 2024 rules ·", in the browser's language. The pages say "Loading your campaigns…" and "Loading the campaign…" while they wait, and a list or campaign that could not load shows the shared words with **Try again**. The `only_dm` words for one campaign end "Make another member a DM of it, or delete it, before you delete your account." The index's first row is read as "Lanterns of Vel, Just you so far. Your campaigns".
- **The links in `only_dm`'s words** flow with the sentence, and their padding makes each a 44 px target without making its line taller. A name narrower than 44 px, such as one of two letters, is a narrower target.
- **The trigger's refusal during a deletion** answers `409 only_dm` in the route and in the admin command, which read the campaigns again after the rollback, since the error names none. When that read finds none, the race has ended, so the route answers `429 busy` with `Retry-After: 2` and the admin command exits 1 with "A campaign of the account changed while it was being deleted, so nothing was deleted. Run the command again." (`afterKeepsADm()` in `server/campaigns/membership.ts`, with a unit test). Account reads an `only_dm` refusal that names no campaign as any other refusal, with the shared words. Section 5.8 places that mapping in `deleteAccount()`, whose transaction the error has aborted by then. While the locks work no schedule reaches it, so no test drives that branch through the route: `server/http/onlyDm.itest.ts` shows the trigger refusing on Appendix A's schedule with and without the route's locks, and `keepsADmViolation()` recognizing its error.
- **`429 busy` after a second growth** is an `HttpError` with `Retry-After: 2`, the same answer as core's `BusyError` gives. The deadlock mapping of section 5.8, rule 3, waits for commit 8's Races row, since no flow of this commit takes locks outside the order.
- **The admin command's refusal** comes before its prompt and again under the locks. It prints each campaign's ID and its name, escaped, to stdout, and to stderr "The account is the only DM of the 2 campaigns above, so nothing was deleted. Another member must become a DM of each, or it must be deleted, first.", and exits 2, so stderr holds no name. A member set that grows on both tries exits 1 with "The account joined a campaign while it was being deleted, so nothing was deleted. Run the command again."
- **The list's order** is the database collation's order of names, then IDs.
- **Files outside this commit's own:** `server/auth/http.ts` (the campaign budget's name and `extra` in `enforceNamed()`), `server/config.test.ts` (the two settings), `server/http/csrf.itest.ts` (the new route, its counts read as the owner, which reads campaigns), `server/admin.itest.ts` (the refusal and the deletion's locks), and the browser tests `e2e/shell.e2e.ts`, `e2e/accounts.e2e.ts`, `e2e/account.e2e.ts`, `e2e/email.e2e.ts` and `e2e/turnstile.e2e.ts`, which now land on Your campaigns where milestone 1 showed a stand-in campaign, open a real one, take the account menu's new first item, visit another page through that menu where they used the index, and expect Sign in to keep the way back to Your campaigns. `e2e/campaigns.ts` is a new helper beside them.
- **Section 12 rows.** This commit covers Campaigns as far as create, list and open, Every route every role and Personal data for its three routes, Names for campaign names and `mailSafeName()`, Delete account but for the admin command's `campaigns` and `delete-campaign`, Races for the deletion's locks and the trigger on Appendix A's schedule, CSRF and Logs for `POST /api/campaigns`, and Flows end to end and Narrow screens for its screens. Other campaigns' IDs is covered only as a DM of two campaigns opening each, since no route here names a second ID. What waits: rename, archive, reopen and delete (commit 4), the rest of Other campaigns' IDs (commits 5 and 8), the deadlock mapping and the rest of Races (commit 8), and `campaigns` and `delete-campaign` (commit 9).

### Commit 4: rename, archive, reopen and delete a campaign

- **The membership is read before the lock as well as after it.** `lockAsMember()` in `server/campaigns/membership.ts` runs `requireMember()`, takes `lockCampaign()`, then runs `requireMember()` again, where section 5.1 has each route take the lock first. The first read keeps an account that is no member from ever waiting on a campaign's lock, and the second is section 5.5's read under the lock, so a DM made a Player or removed while the request waited answers `403 dm_only` or `404 not_found`. Commit 8's flows can start the same way.
- **Archive and reopen change only what needs changing.** Archiving an archived campaign keeps the time it was first archived, reopening an open one changes nothing, and each answers `200` with the campaign as it is and logs nothing, since nothing happened. Their routes read no body, and the page sends `{}`, since every route takes JSON.
- **The name typed for a deletion** is any text up to 1,024 characters, checked by no name rule, and `typedNameMatches()` in `shared/campaigns.ts` compares it, trimmed and composed, with the stored name, so the page and the route agree. A campaign deleted while another request waited on its lock answers that request `404 not_found`.
- **`shared/apiErrors.ts` gains `campaign_archived` and `name_mismatch`**, the codes these routes answer.
- **A deletion does not call `membershipChanged()`**, which commit 8 brings. Every member of a deleted campaign loses it, so the call belongs in the deletion too, with the member IDs read under the lock, once it exists.
- **Settings is a section of the campaign** (`SETTINGS` in `client/lib/sections.ts`), at `/c/<id>/settings`, which Delete account's `only_dm` links now open. The index shows it below the page types, after a rule, with no count. Members joins it in commit 5. `/c/<id>/members` still shows Home.
- **A change goes through the shell.** `useCampaign()` gains `change`, which numbers the change as one more request when it is sent, so its answer, the campaign with the role `dm`, shows at once in the header, the index and the banner unless the answer to a later request already has, by the rules of `client/lib/campaignLoad.ts`. That later request can carry the campaign from before the change, when it read the row while the change waited on the lock, so a change that went through asks again, and the newest answer wins. Numbering the change's answer when it arrives instead was rejected: a late one could then hide a newer `404`. A refusal is never applied: `not_found` drops the campaign, and `dm_only` or `campaign_archived` asks again, so the page redraws for the role or the archive it finds. Once the page has left the campaign, a change that answers late asks for nothing. `client/lib/campaignLoad.prop.test.ts` adds changes, sent from a campaign on screen, whose refusals never answer, and a model of changes against the server's row, run at random moments, in which the page always ends on the row as the last change left it.
- **After a delete** the page forgets the last-opened ID, then goes to Your campaigns only while the tab still shows that campaign, so an answer that lands after the tab moved on leaves it where it went. Your campaigns says "Lanterns of Vel is deleted." once, from the tab's memory (`client/lib/campaignNotice.ts`), and a sign-in or sign-out since drops it.
- **The banner is on Settings too**, as on every campaign page, so an archived campaign's Settings shows a DM **Reopen** in the banner and **Reopen campaign** in its card, as section 8 and Appendix F give both. After the banner's own **Reopen** it says "Campaign reopened." in its place, with focus on the words, until the page moves. The cards follow the campaign as the page finds it: the Archive card's words show only while the campaign is still archived or open as they say, so the banner's **Reopen** takes "Campaign archived." away, "Name saved." shows only while the campaign still has that name, and the name field takes a rename from elsewhere unless the DM has edited it.
- **Day one in an archived campaign** shows Appendix F's "Reopen the campaign to invite people." in place of step 1's link and buttons. Steps 2 and 3 stay the placeholders they are until milestones 3 and 7 build them, read only in an archived campaign: their fields are `readOnly` and their select and buttons `disabled`.
- **Each card's primary action** is crest yellow, **Save**, and **Archive campaign** or **Reopen campaign**, as Appendix F's primary action column has them, and **Delete campaign** is the danger button, as Account's **Delete account** is. Archive has no confirm step, since **Reopen** undoes it.
- **Focus.** A refusal moves focus to the field it belongs to, as on Account. **Archive campaign** and **Reopen campaign** give way to each other, so focus waits on the card's words. A rename refused because another DM archived the campaign meanwhile moves focus to the banner's words as the name becomes text. A deletion's words on Your campaigns take focus.
- **Words Appendix F does not give**, each a guess: the cards "Name", "Archive" and "Delete campaign", "Campaign archived.", "Reopen the campaign to rename it." under an archived campaign's name, "Only a DM can rename, archive or delete this campaign." for a Player or Viewer, who see the name and nothing to change, and the delete step's **Delete for everyone** and **Cancel**. A name refused at rename has New campaign's words.
- **Tests.** `server/http/campaignSettings.itest.ts` holds the routes' rows. Its races hold the campaign's lock as the owner while a request waits, then archive, rename, delete or demote under it, and `server/http/campaignSettings.prop.itest.ts` sends random renames, archives, reopens and deletions by two DMs through two app instances at once and checks that one order of them explains every answer. The browser tests' server takes `NEW_CAMPAIGNS_PER_DAY=50`, since one DM makes a campaign to delete at each width.
- **Files outside this commit's own:** `server/http/csrf.itest.ts` (the four routes, and whether a campaign is archived among the counts), `client/pages/Campaigns.tsx` (the deletion's words), `client/components/DayOne.tsx` (the archived steps), `client/lib/sections.ts`, `client/lib/router.test.ts`, `client/lib/useCampaign.ts` and `client/lib/campaignLoad.prop.test.ts` (Settings and changes in the shell).
- **Section 12 rows.** This commit covers Campaigns for rename, archive, reopen and delete with a wrong name and the right one, whose cascade leaves no campaign, member, invite or sign-up link that carries one, and the archived rules this commit's routes reach: the name refused, and archive, reopen and deletion still working. It covers Every route every role, Other campaigns' IDs (a DM of two campaigns), Names (rename), Personal data, Logs and CSRF for its four routes, Races for these routes against each other under the lock, and Flows end to end and Narrow screens for Settings, the banner, Day one archived and Your campaigns after a delete. What waits: invites and joins refused while archived, and leaving, role changes, removal and revoking still working (commits 5 to 8), and `membershipChanged()` on a deletion (commit 8).

## Appendix A. Measured numbers

Measured on 2026-12-01 against Postgres 17.11 in throwaway `postgres:17-alpine` containers, whose login role was a superuser as compose's is, in round 0 under the startup role of D-261201-1 and in rounds 1 to 3 under the login of D-261201-94. The policies behave the same for both, since neither role is the owner.

- **The app's login** (round 1). The official image's `pg_hba.conf` ends with `host all all all scram-sha-256`, and `password_encryption` is `scram-sha-256`. A role made `login noinherit`, whose password was set as a SCRAM verifier computed outside the server from an HKDF-derived password, logged in from the host through the published port, which the server saw as the Docker gateway (172.17.0.1). A wrong password failed. As that role, `SET ROLE hoard`, `SET SESSION AUTHORIZATION hoard` and `set_config('role', 'hoard', false)` each failed with "permission denied".
- **Provisioning by a CREATEROLE login** (round 1). A login with CREATEROLE and no superuser, owning two databases, ran Appendix C's role block: it made the role, Postgres recorded the creator's membership with admin true, inherit false and set false, granted by the bootstrap superuser, the checks passed, the login set the password, and a run in the other database was clean. The old every-run `alter role ... nosuperuser` and `... nobypassrls` each failed with "permission denied to alter role".
- **Two databases at once** (rounds 0 and 1). A `create role` that loses the race fails with `unique_violation` on `pg_authid_rolname_index`, not `duplicate_object`, so the block catches both, and two CREATEROLE runs in two databases both finished. Two databases setting the same role's password at once: the second failed with "tuple concurrently updated", which is why a boot sets it only after its login fails (section 2).
- **Settings after their transaction.** After a transaction that set `hoard.account_id` with `set_config(..., true)` commits, `current_setting('hoard.account_id', true)` is `''`, not null, so `''::uuid` would throw. `nullif(..., '')` makes it null, and the campaign tables then read 0 rows.
- **No scope reads nothing.** With two campaigns, three memberships and 10,000 rows of a stand-in `pages` table shaped as section 2's later tables, seeded by the owner, `hoard_app` without settings read 0 of each. Account A in campaign One read 1 campaign, 1 member and 5,000 pages, A in account scope read 2 campaigns and 3 members, and an account that is not a member of One, naming One as its campaign, read 0. A Viewer's insert, and an insert into another campaign than the scope's, were refused by the policy.
- **The policy's cost.** With `(select ...)` around the functions, Postgres runs each once as an initplan and uses the `campaign_id` index: a count of 5,000 rows took 0.37 ms. The per-row form on `campaigns` calls `hoard_role()` once a row, which suits a table of one row per campaign.
- **The trigger and the grants.** As `hoard_app`, the last DM making themselves a Player and deleting the only DM's account both stopped at `campaign_keeps_a_dm`, deleting the campaign passed it, and an update of `campaign_id` was refused for want of the column privilege.
- **The trigger's lock** (round 1). On two connections as the owner, so that only the trigger guarded the campaign: an account deletion read the account A as a Player of campaign C and stayed open, the DM B promoted A and committed, the deletion deleted A, whose cascade removed A's DM row while B was still a DM, and held its transaction 3 seconds, and B stepped down to Player. With a trigger that takes no lock, both committed and C had no DM. With the trigger of Appendix C, B's step-down waited for the deletion's commit, then read and was refused, and C kept B as its DM.
- **Stepping down** (round 1). As the app's role, a DM of a campaign with another DM deleted their 2 invites and then became a Player: both passed, the update's `with check` included, since `hoard_role()` reads its statement's starting snapshot. In the other order the role change passed and the delete removed 0 invites, which stayed live.
- **The create path** (round 1). As the app's role in a new campaign's scope, `insert into campaigns ... returning id` failed with "new row violates row-level security policy", and so did the first-DM insert with `returning`. Without `returning` both passed, the campaign read 0 rows between them, and after the member row it read back with its name.
- **The DM count** (round 1). An account that is a DM of 2 campaigns counted 2 in account scope and 0 in the scope of a new campaign's ID, which is why the create path counts first.
- **Provisioning's messages** (round 2). Run on a role with superuser and createdb, Appendix C's block stopped with "The database role bad_app has superuser, createdb, inherit. Run "alter role bad_app nosuperuser nocreatedb noinherit" as a superuser, or set DATABASE_APP_ROLE to another name." On a member of `pg_read_all_data` it named that role and gave `revoke pg_read_all_data from member_app`. With `createrole_self_grant = 'set, inherit'`, a CREATEROLE login's new role gave its creator SET and INHERIT, which the third check refused, and with the block clearing the setting first the creator held ADMIN only and the block passed.
- **A role another login made** (round 2). A CREATEROLE login ran the block on a role a superuser had made, and the checks passed, but its `alter role ... password` failed with "permission denied to alter role" and "the current user must have the CREATEROLE attribute and the ADMIN option on the role". After a superuser's `grant ... with admin true, inherit false, set false`, the block passed and the password was set.
- **Login errors and throwaway roles** (round 2). A wrong password and a role that does not exist both failed with `28P01`. `drop role` on a role holding a grant failed with "cannot be dropped because some objects depend on it", and `drop owned by` first let it go.
- **The actor boundary** (round 2). As the app's role with no settings, `campaigns` read 0 rows. In a transaction that named another account, B, with `set_config('hoard.account_id', ...)`, it read B's campaign and B's member row, and it read every row of the stand-in `users` table, which has no row-level security. So the policies bound the app's own checks, not injected SQL.
- **The role changing itself** (round 2). As the app's role, `alter role ... password` on itself passed. The derived password then failed to log in with `28P01`, connections already open kept working, and the owner setting it again let the login back in. `alter role ... set statement_timeout = '1ms'` and `... in database hoard set default_transaction_read_only = on` on itself both passed, and the second made a new connection's insert fail with "cannot execute INSERT in a read-only transaction". `set hoard.account_id` was refused with "permission denied to set parameter", and `valid until`, `createdb` and `connection limit` with "permission denied to alter role". Appendix C's block removed the settings, run by a superuser after the role stored them itself, and by the CREATEROLE login that made the role.
- **Startup settings over stored ones** (round 3). With `default_transaction_read_only = on`, `statement_timeout`, `lock_timeout` and `idle_in_transaction_session_timeout` at 1 ms, `default_transaction_isolation = serializable`, `search_path = pg_catalog`, `row_security = off`, `DateStyle = 'SQL, DMY'` and `IntervalStyle = 'sql_standard'` stored on a login role, a plain node-postgres connection ran under every one of them (`pg_settings` source `user`), and its insert failed. A connection whose `options` pinned section 2's values ran under those instead (source `client`), and its insert passed.
- **Quoting a role's name** (round 3). For a membership in a role named `Mixed Role`, `regrole::text` gave `"Mixed Role"`, and `quote_ident()` around it gave `"""Mixed Role"""`, so Appendix C aggregates `regrole::text` alone.
- **Ending shared invites** (round 2). As the app's role, a DM in campaign scope under the campaign's lock removed a Player and ended the live invites for more than one person in one transaction: the 2 shared invites were revoked, and a DM invite, an email invite and an expired shared invite stayed as they were.
- **Guessing codes.** A code is 50 bits, 2^50 ≈ 1.13 × 10^15. One /64 gets about 80 guesses an hour under the growing delay (m1-accounts.md, Appendix A). A /48 holds 65,536 /64s, about 1.3 × 10^8 guesses a day, so against 5,000 live codes (100 campaigns at the cap) it would hit one with a chance of about 5.6 × 10^-4 a day, about 18 percent a year. Under `invite:site`'s 1,000 an hour, 24,000 a day, the chance is about 1.1 × 10^-7 a day, about 4 × 10^-5 a year, and past it each guess needs a solved check or is refused.

## Appendix B. Email text

The campaign invite, with the names `mailSafeName()` passes, the role in lowercase ("a player", "a viewer", "a DM") and the server's host, ending like every email with "Raccoon Hoard at hoard.example.com":

- **You're invited to a campaign on Raccoon Hoard:** "Bree invited you to join Lanterns of Vel as a player on Raccoon Hoard at hoard.example.com. Open this link within 7 days to see the campaign and join it: https://hoard.example.com/join#invite=... If you weren't expecting this, ignore this email."
- With a name it cannot use: "Someone invited you to join a campaign as a player on Raccoon Hoard at hoard.example.com." and the rest as above.

## Appendix C. The schema's security SQL

After the tables of section 1, in the same run, which `prepareDatabase()` starts with `hoard.app_role` set for its session, so a run without it stops at the first `current_setting()`. `create policy` has no `if not exists`, so each is dropped and made again, which the run's single transaction keeps atomic. The column grants follow a `revoke all`, so a later run never keeps a wider grant. Policies name no role: they bind every role but the owner, and only the app's role holds a grant.

```sql
-- The app's login (section 2). Roles belong to the cluster, so two databases running this at once race to make it.
do $$
declare
  app text := current_setting('hoard.app_role');
  found text;
  fix text;
  db text;
begin
  perform set_config('createrole_self_grant', '', true);  -- a CREATEROLE creator keeps ADMIN only
  begin
    execute format('create role %I login noinherit', app);
  exception when duplicate_object or unique_violation then null;
  end;
  select string_agg(v.name, ', '), string_agg(v.cure, ' ') into found, fix
    from pg_roles r, lateral (values (r.rolsuper, 'superuser', 'nosuperuser'), (r.rolbypassrls, 'bypassrls', 'nobypassrls'),
           (r.rolcreaterole, 'createrole', 'nocreaterole'), (r.rolcreatedb, 'createdb', 'nocreatedb'),
           (r.rolreplication, 'replication', 'noreplication'), (r.rolinherit, 'inherit', 'noinherit'),
           (not r.rolcanlogin, 'nologin', 'login')) as v(bad, name, cure)
   where r.rolname = app and v.bad;
  if found is not null then
    raise exception '%', format('The database role %s has %s. Run "alter role %I %s" as a superuser, '
                                'or set DATABASE_APP_ROLE to another name.', app, found, app, fix);
  end if;
  select string_agg(roleid::regrole::text, ', ') into found from pg_auth_members where member = app::regrole;  -- regrole quotes a name once
  if found is not null then
    raise exception '%', format('The database role %s is a member of %s. Run "revoke %s from %I" as a superuser, '
                                'or set DATABASE_APP_ROLE to another name.', app, found, found, app);
  end if;
  select string_agg(member::regrole::text, ', ') into found from pg_auth_members
   where roleid = app::regrole and (set_option or inherit_option);
  if found is not null then
    raise exception '%', format('The roles %s can act as the database role %s. Run "revoke set option for %I from %s" and '
                                '"revoke inherit option for %I from %s" as a superuser, or set DATABASE_APP_ROLE to another name.',
                                found, app, app, found, app, found);
  end if;
  -- The role can store settings for itself, such as statement_timeout, which would bind every later connection.
  for db in select d.datname from pg_db_role_setting s left join pg_database d on d.oid = s.setdatabase
             where s.setrole = app::regrole loop
    if db is null then
      execute format('alter role %I reset all', app);
    else
      execute format('alter role %I in database %I reset all', app, db);
    end if;
    raise warning 'Removed the settings stored for the database role %.', app;
  end loop;
end $$;
revoke create on schema public from public;  -- a database upgraded from Postgres 14 still grants it

create or replace function hoard_account_id() returns uuid language sql stable
  as $$ select nullif(current_setting('hoard.account_id', true), '')::uuid $$;
create or replace function hoard_campaign_id() returns uuid language sql stable
  as $$ select nullif(current_setting('hoard.campaign_id', true), '')::uuid $$;
create or replace function hoard_campaign_lock(c uuid) returns bigint language sql immutable
  as $$ select ('x' || encode(substr(sha256(convert_to('raccoon-hoard campaign ' || c::text, 'UTF8')), 1, 8), 'hex'))::bit(64)::bigint $$;

create or replace function hoard_role(c uuid) returns text language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select role from public.campaign_members where campaign_id = c and account_id = public.hoard_account_id() $$;
create or replace function hoard_campaign_unclaimed(c uuid) returns boolean language sql stable security definer
  set search_path = pg_catalog, public, pg_temp
  as $$ select exists (select 1 from public.campaigns where id = c and created_by = public.hoard_account_id())
           and not exists (select 1 from public.campaign_members where campaign_id = c) $$;

-- Volatile, so the read after the lock takes a fresh snapshot (section 5.8, rule 5).
create or replace function hoard_keep_a_dm() returns trigger language plpgsql security definer
  set search_path = pg_catalog, public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(public.hoard_campaign_lock(old.campaign_id));
  if exists (select 1 from public.campaigns where id = old.campaign_id)
     and not exists (select 1 from public.campaign_members where campaign_id = old.campaign_id and role = 'dm') then
    raise exception 'a campaign keeps at least one DM' using errcode = 'check_violation', constraint = 'campaign_keeps_a_dm';
  end if;
  return null;
end $$;
drop trigger if exists campaign_keeps_a_dm on campaign_members;
create trigger campaign_keeps_a_dm after delete or update of role on campaign_members
  for each row execute function hoard_keep_a_dm();

alter table campaigns enable row level security;
drop policy if exists campaigns_read on campaigns;
create policy campaigns_read on campaigns for select
  using (hoard_role(id) is not null and (hoard_campaign_id() is null or id = hoard_campaign_id()));
drop policy if exists campaigns_create on campaigns;
create policy campaigns_create on campaigns for insert
  with check (id = hoard_campaign_id() and created_by = hoard_account_id());
drop policy if exists campaigns_change on campaigns;
create policy campaigns_change on campaigns for update
  using (id = hoard_campaign_id() and hoard_role(id) = 'dm') with check (id = hoard_campaign_id() and hoard_role(id) = 'dm');
drop policy if exists campaigns_delete on campaigns;
create policy campaigns_delete on campaigns for delete
  using (id = hoard_campaign_id() and hoard_role(id) = 'dm');

alter table campaign_members enable row level security;
drop policy if exists members_read on campaign_members;
create policy members_read on campaign_members for select
  using (hoard_role(campaign_id) is not null and (hoard_campaign_id() is null or campaign_id = hoard_campaign_id()));
drop policy if exists members_first_dm on campaign_members;
create policy members_first_dm on campaign_members for insert
  with check (campaign_id = hoard_campaign_id() and account_id = hoard_account_id() and role = 'dm' and hoard_campaign_unclaimed(campaign_id));
drop policy if exists members_role on campaign_members;
create policy members_role on campaign_members for update
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm')
  with check (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists members_remove on campaign_members;
create policy members_remove on campaign_members for delete
  using (campaign_id = hoard_campaign_id() and (hoard_role(campaign_id) = 'dm' or account_id = hoard_account_id()));

alter table campaign_invites enable row level security;
drop policy if exists invites_read on campaign_invites;
create policy invites_read on campaign_invites for select
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists invites_make on campaign_invites;
create policy invites_make on campaign_invites for insert
  with check (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm' and created_by = hoard_account_id());
drop policy if exists invites_change on campaign_invites;
create policy invites_change on campaign_invites for update
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm')
  with check (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');
drop policy if exists invites_delete on campaign_invites;
create policy invites_delete on campaign_invites for delete
  using (campaign_id = hoard_campaign_id() and hoard_role(campaign_id) = 'dm');

-- The app's grants, by the role's name. The definer functions are granted the same way.
do $$
declare
  app text := current_setting('hoard.app_role');
  f text;
begin
  execute format('grant usage on schema public to %I', app);
  execute format('grant select on server_facts to %I', app);
  execute format('grant select, insert, update, delete on server_settings, users, auth_sessions, signup_invites, email_tokens, rate_events to %I', app);
  execute format('revoke all on campaigns, campaign_members, campaign_invites from %I', app);
  execute format('grant select, delete on campaigns, campaign_members, campaign_invites to %I', app);
  execute format('grant insert (id, name, created_by), update (name, archived_at) on campaigns to %I', app);
  execute format('grant insert (campaign_id, account_id, role), update (role) on campaign_members to %I', app);
  execute format('grant insert (id, campaign_id, created_by, role, token_hash, code_hash, code_expires_at, by_email, max_uses, expires_at), '
                 'update (code_hash, code_expires_at, revoked_at) on campaign_invites to %I', app);
  foreach f in array array['hoard_account_id()', 'hoard_campaign_id()', 'hoard_campaign_lock(uuid)', 'hoard_role(uuid)',
                           'hoard_campaign_unclaimed(uuid)', 'hoard_keep_a_dm()', 'hoard_invite_preview(bytea, boolean)', 'hoard_redeem_invite(bytea, boolean, uuid, int)',
                           'hoard_redeem_signup_invite(bytea, int)', 'hoard_invite_live(uuid)', 'hoard_prune_campaign_invites()'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to %I', f, app);
  end loop;
end $$;
```

`prepareDatabase()` logs each `warning` the run raises as a warn line. After the run the app logs in as the role, and only `28P01` sets the password. Any other failure, such as `28000` from `pg_hba.conf`, `53300` for too many connections or `57P03` while the server starts, stops the boot with that error's own message and names the role. When the owner's `alter role ... password` fails with `42501`, the login in `DATABASE_URL` has CREATEROLE but not ADMIN on a role another login made, and the boot stops with a message such as, for compose's names, "The database login hoard cannot set the password of the database role hoard_app, which another login made. Run "grant hoard_app to hoard with admin true, inherit false, set false" as a superuser, or set DATABASE_APP_ROLE to another name."

`hoard_redeem_invite()` is plpgsql: it returns nothing without an actor, takes `pg_advisory_xact_lock(hoard_campaign_lock(c))`, reads the invite for campaign `c` that is unrevoked, unexpired, not used up, in a campaign that is not archived, and whose `token_hash`, or unexpired `code_hash` when `by_code`, is the hash, returns nothing when there is none, returns the actor's existing role with `joined = false` when it has one, raises `check_violation` with `constraint = 'campaign_full'` at `cap` members, then spends the use and inserts the member. `hoard_redeem_signup_invite()` finds the invite through the unused, unexpired `signup` row of `email_tokens` and runs the same steps through an internal function that the app's role cannot call, whose `execute` is revoked from PUBLIC and granted to nobody. Every other function is granted to the app's role in the last block, which the policies need for the plain ones too.

## Appendix D. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Membership | A grant per session and room, valid at the room's epoch | A row per account and campaign, read on every request | Hoard has accounts, and a role belongs to the person, not the device |
| Authorization in the database | None: the room's state is one jsonb snapshot | Row-level security under the app's own database login, with definer functions at the edge | Hoard reads rows per viewer, and Security decision 6 asks for a backstop |
| Ways in | A player password, a DM link and single-use device invites | Invites with a role, 1 to 50 uses, a link and a code | mvp.md's invites, and accounts make passwords per room unnecessary |
| Codes | Display codes for 10 minutes, 20 tries per address | Invite codes for 24 hours, per address and 1,000 an hour server-wide | A code must outlast a game night, so a /48 needs bounding too |
| Removal | A kick keeps the roster entry, removal deletes it | Removal deletes the membership and, unless the DM unticks it, ends the campaign's shared invites, so only an invite for one person that still works lets the removed person back | No roster without accounts to keep, and a group link outlives the removal in the group's chat |
| A DM's invites | Deleted with the device's DM grant | Deleted with the member's DM role, in the same transaction | The same rule, keyed by person |
| Asking to join | Join requests a DM approves | None, the invite is the approval | mvp.md gives invites only |

## Appendix E. Files copied from RaccoonVTT

| Hoard file | From | What changes |
| --- | --- | --- |
| `shared/inviteCode.ts` | `server/auth/displaySessions.ts` | The code functions only, renamed, with the generator in `server/campaigns/invites.ts`, since the client parses and formats too |
| `client/components/QrCode.tsx` | the same path | Hoard's theme tokens |

## Appendix F. Screen states and words

Every screen can also meet milestone 1's busy, lost connection and shared words. A campaign page whose campaign answers `404` says "This campaign isn't available to you. A DM may have removed you, or deleted it." with **Your campaigns**.

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| Your campaigns | **New campaign** | Empty: "You're not in a campaign yet. Start one, or open the invite link your DM sent you." with **Enter invite code**. A row: the name, then "DM", "Player" or "Viewer". The archived group: "Archived" |
| New campaign | **Create campaign** | Field "Name", hint "You can change it later." Empty: "Give your campaign a name." Long: "Use at most 80 characters." Blank: "Use at least one letter, number or symbol." Unconfirmed: "Confirm your email address before you start a campaign." Cap: "You're a DM of 20 campaigns, the most this server allows. Delete one you no longer need first." Daily: "You've started 5 campaigns today, the most this server allows. Try again tomorrow." |
| Archived banner | **Reopen** (a DM) | "This campaign is archived, so it's read only for everyone." Others: "A DM can reopen it." |
| Day one | **Make invite link**, then **Copy link** | "Invite link, good for 7 days", then "Or type this code at hoard.example.com/join within 24 hours: K7QH 2MXA 4F". Copied: "Copied." Unconfirmed: "Confirm your email address before you invite anyone." Archived: "Reopen the campaign to invite people." The count: "1 of 3 done" |
| Home, not a DM | None | "You're a Player. What your DM shares with the party shows here." or "You're a Viewer, so you read what the party reads." then "Nothing is shared yet." |
| Members | One per area: **Make invite**, a confirm step's action | Make DM: "Make Corin a DM? A DM reads and changes everything in this campaign, your secrets included, and can remove anyone." with **Make DM**. From DM: "Corin stops being a DM at once, and the invites Corin made stop working." with **Change role**. Remove: "Remove Corin? Corin loses access to this campaign at once." With shared invites, a box, ticked: "Also end the 2 shared invites, so the group link stops working. People who haven't joined yet will need a new one." Unticked: "Corin can come back through a shared invite that still works." With a live invite for one person: "If Corin holds an invite for one person that still works, such as an unused email invite, it still lets Corin in." With **Remove**, a danger button. Done: "Corin is now a Player." and "Corin is removed." Last DM: "A campaign needs a DM. Make someone else a DM first." |
| Invite panel | **Make invite** | "Join as" **Player**, **Viewer** or **DM**, "How many people", "Works for". Player hint: "Players read what you share with the party and write their own notes." Viewer: "Viewers read what the party reads and write nothing." DM: "A DM reads and changes everything, your secrets included. A DM invite works for one person, as a link only." Made: "Anyone with this link can join as a Player until Dec 8, up to 6 people, and with the code for the next 24 hours. Copy them now: this is the only time they show." Too many: "This campaign has 50 invites that still work. Revoke some first." Daily: "You've made a lot of invites today. Try again tomorrow." |
| Send by email | **Send invite** | "Sends an invite for one person, as a Player, good for 7 days." Sent: "Invite sent to dana@example.com." The DM's limit: "You've sent 20 invites by email today, the most this server allows. Try again tomorrow." The address's: "That address has had 3 invites from this server today. Try again tomorrow." The server's: "This server has sent all the invite emails it can for now. Try again in 40 minutes." |
| Invites that still work | None | A row: "Player · 2 of 6 joined", "Until Dec 8 · made by Bree", "Code works until 10:30 pm" or "No code", or "Sent by email". **New code** and **Revoke**. Revoked: "Invite revoked." Empty: "No invites are waiting." |
| Join, code | **Continue** | Field "Invite code", hint "The 10-character code your DM shows you." Checking: "Checking your invite…" Gone: "That code doesn't work. Check it, or ask your DM for a new one." Slowed: "Too many tries from your network. Try again in 4 minutes." The server's: "This server has had too many wrong codes. Try again in 40 minutes, or ask your DM for the link." With Turnstile: "Confirm you're a person to use a code." |
| Join, preview | **Join campaign**, or **Sign up to join** | "Bree invited you to join as a Player." "This invite works until Dec 8." Signed in: "You're signed in as Bree (bree@example.com)." Closed: "This server isn't taking new accounts, so sign in with the account you have." Member: "You're already in Lanterns of Vel as a Player." with **Open campaign**. Gone, from a link: "This invite no longer works. Ask your DM for a new one." Full: "Lanterns of Vel has 50 members, the most this server allows." Joins, the network's: "Too many joins from your network. Try again in an hour." The campaign's: "A lot of people joined this campaign in the last hour. Try again later." Unconfirmed: "Confirm your email address before you join." Lost after a reload: "Open the invite link again, or enter the code." |
| Sign up, Finish signing up | as milestone 1 | Above the form: "Sign up to join Lanterns of Vel." Invite gone: "This invite no longer works. Ask your DM for a new one." Full, at the finish: "Lanterns of Vel has 50 members, the most this server allows, so no account was made. Ask your DM." |
| Settings | One per area: **Save**, **Archive campaign** or **Reopen campaign**, **Leave**, **Delete campaign** | Saved: "Name saved." Archive: "Everyone can still read it, and nobody can change it until a DM reopens it." Reopened: "Campaign reopened." Leave: "You lose access at once. To come back you need an invite that still works." The last DM: "You're the only DM. Pick who runs it next." with **Make DM and leave**. The only member: "You're the only member, so there's no one to hand it to. Delete the campaign instead." Delete: "This deletes Lanterns of Vel for everyone, with everything in it. It can't be undone." then "Type the campaign's name to confirm". Wrong name: "That isn't the campaign's name." Done, on Your campaigns: "Lanterns of Vel is deleted." |
| QR sheet | **Done** | "Scan to join Lanterns of Vel", the image labeled "QR code of the invite link", and the code |
| Account, Delete account | as milestone 1 | `only_dm`: "You're the only DM of Lanterns of Vel and The Long Road. Make another member a DM of each, or delete it, before you delete your account." with each name linking to its Settings |

The campaign words, beside ux-pass.md's glossary and milestone 1's account words:

| Say | Not |
| --- | --- |
| Invite link, invite code | Token, join code, invitation |
| Make DM | Promote, transfer ownership |
| Remove | Kick, ban |
| Leave campaign | Quit |
| Archive, Reopen | Close, freeze, unarchive |
| Your campaigns | Dashboard, my campaigns |

## Appendix G. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Pages, fields, links and the trash (milestone 3) | Each table follows section 2's template for later tables, joins the catalog test's list, and names its author with `on delete set null`, so content a deleted account wrote stays for the DMs. A route checks that a page, secret or member it names is readable before a write that names it, since foreign keys bypass the policies |
| User text in `jsonb`, such as stat blocks (milestone 9) | Text that is not well formed or holds U+0000 is refused before the write, since `jsonb` refuses both, and a data error (SQLSTATE class 22) is never retried (D-261201-99) |
| Audiences, secrets and Preview as (milestone 4) | The read policies of tables with an audience add a definer predicate on the actor's audiences, so a Player's transaction cannot read a DM-only row even if the projection forgets. **Preview as** keeps the DM as the actor, and whether it adds a viewer setting for the policies is that milestone's choice |
| Sockets (milestone 5) | `membershipChanged()` closes the sockets of removed and narrowed members after commit, and the 60-second recheck reads `hoard_role()` |
| Player notes and the Journal (milestone 6) | Their policies read "only me" rows for the author alone, DMs included, and `deleteAccount()` deletes them |
| Search (milestone 8) | Every search runs in campaign scope, so the policies bound it |
| Share links and API tokens | A holder has no account, so each reads through definer functions that take its secret, as invites do |
| Download my data, import and backups (milestone 10) | The export reads each campaign in its scope, an import's members arrive as placeholders, never memberships, and `pg_dump` runs as the owner, which row-level security does not bind |
| The admin page and suspension (later) | It acts as the owner for what it lists, records each private campaign it opens, and a suspension ends sessions as milestone 1 says |
| Demo mode (v1) | Its visitors are members of the demo campaign with a role, so the same policies apply |

## Appendix H. Error codes

| Code | Status | When |
| --- | --- | --- |
| `email_unconfirmed` | 403 | A server with email, and the account's address is not confirmed, for creating a campaign, making an invite or joining |
| `dm_only` | 403 | A member without the DM role at a DM's route |
| `campaign_archived` | 409 | A rename or an invite in an archived campaign |
| `campaign_limit` | 409 | A new campaign past `CAMPAIGNS_PER_ACCOUNT` |
| `campaign_full` | 409 | A join past `MEMBERS_PER_CAMPAIGN` |
| `too_many_invites` | 409 | A 51st live invite |
| `last_dm` | 409 | A change or a leave that would leave no DM |
| `only_dm` | 409 | **Delete account** while the account is the only DM of a campaign, with `campaigns` |
| `name_mismatch` | 400 | Delete campaign with a name that is not the campaign's |
| `cannot_remove_self` | 400 | A DM removing themselves, who leaves instead |
| `invalid_hand_to` | 400 | A leave whose `handTo` is no other member of the campaign, or comes from anyone but the last DM |
| `no_code` | 400 | **New code** for a DM invite or an email invite, which never have one |

`not_found` answers a campaign, member or invite the caller cannot see, and `invite_gone` every refused campaign invite, as for sign-up invites.

## Appendix I. Log lines

| Message | Fields |
| --- | --- |
| `campaign created`, `campaign renamed`, `campaign archived`, `campaign reopened` | `campaignId`, `accountId` |
| `campaign deleted` | `campaignId`, `accountId`, or `by: "owner"` from the admin command |
| `campaign invite made` | `campaignId`, `inviteId`, `accountId`, `role`, `uses`, `days`, `byEmail` |
| `campaign invite code made`, `campaign invite revoked` | `campaignId`, `inviteId`, `accountId` |
| `campaign invite refused` | `kind` (`link` or `code`), never the value |
| `member joined` | `campaignId`, `accountId`, `role`, `inviteId` |
| `member role changed` | `campaignId`, `accountId`, `role`, `from`, `by` |
| `member removed` | `campaignId`, `accountId`, `by`, `sharedInvitesEnded` |
| `member left` | `campaignId`, `accountId`, and `handedTo` for a hand-over |
| `account created` | milestone 1's fields, and `campaignInviteId` for a sign-up from a campaign invite |
| `rate limited` | milestone 1's line, with the families `invite:ip`, `invite:site`, `join:ip`, `join:campaign`, `campaigns:new`, `invites:new`, `mail:inviter`, `mail:invitee` and `mail:campaign-invites` |
| `email queued` and the rest | milestone 1's lines, with `kind: "campaign_invite"` |
