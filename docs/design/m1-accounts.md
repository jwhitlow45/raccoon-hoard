# Milestone 1: accounts

Status: reviewed, 2026-11-29, and built. Commits 1 to 12 of section 12 are built, with the fixes of the build's review rounds 1 to 4. [As built](#as-built) records where the build departs from this note. The owner decisions it relies on, D-261129-12 to 27 and 39 to 44, are in section 14. It builds on milestone 0 (`main` at `21d05ca43d38`) and raccoon-core v0.2.0.

[build-plan.md](build-plan.md) gives the milestone as "Sign-up (invite only by default, open or closed by setting), sign-in, sessions, the password rules, email when SMTP is set, confirmation and resets, the admin command, rate limits and optional Turnstile, account deletion". The features come from [mvp.md section 1](mvp.md#1-accounts-campaigns-and-security). The rules that bind them are the [assurance case](../assurance-case.md#requirements-for-hoards-own-features)'s sections Accounts and sign-in, Sessions, Rate limits, Email confirmation and reset tokens, the sign-up parts of Invites, The owner's access, Personal data and Logs. RaccoonVTT's access code at `d2768be0258d` is the model, and [Appendix D](#appendix-d-departures-from-raccoonvtt) lists every place this design departs from it. Section 14 lists the decisions this note relies on, and the body cites each by its ID.

## Scope

- **In:** accounts (an email address, a display name and a password), sign-up from a sign-up invite or by open sign-up, sign-in, sign-out, **Signed-in devices**, **Sign out all other devices**, password change, email change (D-261129-14), display name change, **Delete account**, email confirmation, **Forgot password** and reset, SMTP through the egress proxy, the admin command, the request and slow limits, Turnstile and the optional breached-password check.
- **Out**, each with the hook it needs in [Appendix G](#appendix-g-hooks-for-later-milestones): campaign invites, roles and row-level security (milestone 2), WebSockets closing when a session ends (milestone 5), **Download my data** (milestone 10), Sign in with Discord, passkeys and demo mode (v1), and the admin page with suspension (later).
- **Fixed by J:** sign-up is invite only by default, and the owner can make it open, which needs SMTP, or closed. Passwords of 15 to 128 characters checked against the common-password list, with the breached-password check off by default. Hashed session tokens in `__Host-` cookies, and argon2id behind a bounded queue. Slow limits kept in Postgres, and Turnstile optional and failing closed. The same answer whether or not an address has an account, and a challenge, never a lockout, for an account under attack. The owner's first account from a sign-up invite made with the admin command. With SMTP, a confirmed address before the gated actions, and a reset link that works for 30 minutes. A list of signed-in devices that signs any of them out. **Sign out everywhere** (now **Sign out all other devices**, D-261129-17) and a password change sign out every other device. **Delete account** needs the current password.

## 1. Data model

These go into `db/schema.sql` after the format check, following the rules at the top of that file. Every table is new, so an older build ignores them and the database format stays 1.

```sql
create table if not exists server_settings (
  one boolean primary key default true check (one),  -- a single row
  signup_mode text not null default 'invite' check (signup_mode in ('open', 'invite', 'closed')),
  updated_at timestamptz not null default now()
);
insert into server_settings (one) values (true) on conflict (one) do nothing;

create table if not exists users (
  id uuid primary key,
  email text not null unique check (email = lower(btrim(email))),  -- normalizeEmail()'s form
  email_confirmed_at timestamptz,         -- set only by a link, so always null on a server without SMTP
  display_name text not null,
  password_hash text not null,            -- argon2id PHC string of the password's NFC form
  auth_epoch int not null default 1,      -- raised by every password change, reset and email change, which voids every
                                          -- reset and email change link and every sign-in or change checked before it
  created_at timestamptz not null default now()
);

create table if not exists auth_sessions (
  id uuid primary key,
  user_id uuid not null references users on delete cascade,
  token_hash bytea not null unique,       -- sha256 of the cookie's 32 random bytes
  device_label text not null,             -- "Safari on iPhone", never the user agent itself
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null         -- 180 days after last use
);
create index if not exists auth_sessions_user on auth_sessions (user_id, last_seen_at);

create table if not exists signup_invites (
  id uuid primary key,
  token_hash bytea not null unique,
  note text,                              -- the owner's own label, shown only by the admin command
  max_uses int not null check (max_uses between 1 and 50),
  uses int not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (uses between 0 and max_uses)
);

create table if not exists email_tokens (
  token_hash bytea primary key,
  purpose text not null check (purpose in ('signup', 'confirm', 'reset', 'email_change')),
  email text not null,                    -- where the link went, and the only address it can prove
  user_id uuid references users on delete cascade,
  auth_epoch int,
  signup_invite_id uuid references signup_invites on delete cascade,
  session_id uuid references auth_sessions on delete set null,  -- 'email_change' only: the session that asked
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  check ((purpose = 'signup') = (user_id is null)),
  check ((purpose in ('reset', 'email_change')) = (auth_epoch is not null))
);
create index if not exists email_tokens_user on email_tokens (user_id, purpose);
create index if not exists email_tokens_email on email_tokens (email, purpose);

create table if not exists rate_events (key text not null, at timestamptz not null);
create index if not exists rate_events_key_at on rate_events (key, at);
```

**Addresses.** `normalizeEmail()` in `shared/accounts.ts` trims and lowercases an address, then checks its shape: one `@`, a local part of at most 64 characters of letters, digits and ``!#$%&'*+/=?^_`{|}~-`` with single dots between them and none at either end, and a host of two or more labels of 1 to 63 letters, digits and hyphens, with no hyphen at either end of a label and a letter in the last one. The whole is at most 254 characters, so quotes, comments, spaces, commas, angle brackets and control characters never pass. Every body schema, the account lookup, both HMAC keys, every token row and the admin command's arguments use it, so case and space variants are one address everywhere.

**Passwords.** A password field is capped at 4,096 bytes of UTF-8 as sent, then normalized to NFC, then counted in code points: 1 to 128 for sign-in and a current password, 15 to 128 for a new one. So a password that sign-up takes, sign-in always takes. IDs are UUID version 4 from `randomUUID()` (development.md, Random IDs).

Never stored: a session token, email link token or invite token in plain form, a password in any form but its argon2id hash, the user agent (the Personal data section lists a session as a device label and its last use), an email body or link, a Turnstile token, an email address inside `rate_events` (an HMAC stands in, section 6), and the SMTP password (environment only). A spent sign-up link is deleted, not marked used, since its row holds an address no account owns. Client addresses appear only in `rate_events` keys, which are deleted after a day, and in request logs.

## 2. Settings

`server/config.ts` gains these, checked at boot like the rest. A server has email when `SMTP_HOST` or `DEV_MAIL_DIR` is set. Each commit that adds one also adds it to the `hoard` service's `environment` in `docker-compose.server.yml`, which passes variables one by one, and to `.env.example`.

| Variable | Default | Check |
| --- | --- | --- |
| `TRUST_CF_CONNECTING_IP` | `0` | `0` or `1`, as in RaccoonVTT |
| `SIGNUPS_PER_IP_PER_DAY` | `5` | 1 to 1,000 |
| `SIGNUPS_PER_DAY` | `50` | 1 to 100,000 |
| `SMTP_HOST` | unset | A DNS name of the host rule in section 1, lowercase, at most 253 characters. So never an IP literal, which TLS could not check and the proxy could not name, and never a leading dot, which squid reads as every subdomain |
| `SMTP_PORT` | `587` | `465` (TLS from the start) or `587` (STARTTLS, required) |
| `SMTP_USER`, `SMTP_PASSWORD` | unset | Both or neither |
| `SMTP_FROM` | unset | An address that passes `normalizeEmail()`, required with `SMTP_HOST` |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | unset | Both or neither |
| `PWNED_PASSWORDS` | `0` | `0` or `1`. `1` turns on the breached-password check |
| `DEV_MAIL_DIR` | unset | Development and tests only, refused in production and beside `SMTP_HOST`. Each email becomes a file there instead of being sent |

The sign-up mode is not a setting. It lives in `server_settings`, set by the admin command, and the server reads it on each sign-up request. A server without email treats a stored `open` as `invite` and logs that at boot. docs/operations.md says that a relay on the LAN or on the host itself is refused, since squid denies private addresses before it allows the relay.

## 3. Routes

Every route is under `/api/` and answers `Cache-Control: no-store`. Every route that changes anything passes the scaffold's CSRF check (`Sec-Fetch-Site: same-origin`, or an exact `Origin`) and takes only `application/json`, sign-in and sign-up included, so another site cannot sign a visitor in. Every request also passes the everyday limiter of section 6, which sends no `x-ratelimit-*` headers (`addHeaders` and `addHeadersOnExceeding` off), only `Retry-After` on a `429`, so headers cannot tell two answers apart. Bodies are zod schemas from `shared/accounts.ts`, which the client uses too. Routes marked "email" are registered only on a server with email, and `/api/sign-up/invite` only on one without, so a route that does not apply answers `404 not_found` and no code path on a server without email can try to send one.

A **bound** request also names, in `x-hoard-session`, the session its page was opened under, and answers `409 session_changed` once another sign-in took the browser over, so a tab left open never acts for the account signed in since (D-261223-615 of [m6-players.md](m6-players.md#15-decisions)).

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `GET /api/config` | anyone | `{signup: "open" \| "invite" \| "closed", email, turnstileSiteKey}` | |
| `GET /api/account` | session | `{account}`: `{id, email, displayName, emailConfirmed, look}`, with `emailConfirmed` null without email, and `look` the interface size and font of [m6-players.md](m6-players.md#512-interface-size-and-the-easy-read-font-6b) | |
| `POST /api/sign-in` | anyone | `{email, password, turnstileToken?}`, then `200 {account}` and the cookie | `signin:try`, `signin:ok`, `signin:ip`, `signin:addr` |
| `DELETE /api/session` | session | `204`, or `200 {linked: true}` for an account linked at the sign-in provider ([sso.md](sso.md#4-routes)), the cookie cleared, `Clear-Site-Data: "cache", "storage"` | |
| `POST /api/sign-up-invites/check` | anyone | `{invite}`, then `204` or `410 invite_gone` | |
| `POST /api/email-links/check` | link holder | `{token, purpose}`, then `200 {email, invite}` or `410 link_gone` or `410 invite_gone` | |
| `POST /api/sign-up` | anyone, email | `{email, invite?, turnstileToken?}`, then `202 {}` | `mail:ip`, `mail:invite` with an invite, `signup:*` without one |
| `POST /api/sign-up/finish` | link holder, email | `{token, displayName, password}`, then `201 {account}` and the cookie | `signup:*` or `redeem:ip` |
| `POST /api/sign-up/invite` | invite holder, no email | `{invite, email, displayName, password}`, then `201 {account}` and the cookie | `redeem:ip`, `signin:ip` |
| `POST /api/password/forgot` | anyone, email | `{email}`, then `202 {}` | `mail:ip` |
| `POST /api/password/reset` | link holder | `{token, password}`, then `204` | |
| `POST /api/email/confirm` | link holder | `{token}`, then `200 {email}`, or `409 email_taken` for a move | |
| `POST /api/email/confirm/send` | session, bound, email | `202 {}` | `mail:account` |
| `POST /api/account/name` | session, bound | `{displayName}`, then `200 {account}` | |
| `POST /api/account/look` | session, bound | `{scale, easyFont}`, then `200 {look}` ([m6-players.md](m6-players.md#512-interface-size-and-the-easy-read-font-6b)) | |
| `POST /api/account/password` | session, bound | `{password, newPassword}`, then `200 {account}` and a new cookie | `reauth:try`, `reauth`, `signin:ip` |
| `POST /api/account/email` | session, bound | `{password, email}`, then `202 {}` with email or `200 {account}` without. The current address answers `400 invalid_body` | `mail:account`, `mail:dest`, `mail:changes`, `reauth:try`, `reauth`, `signin:ip` |
| `DELETE /api/account` | session, bound | `{password}`, then `204`, the cookie cleared, `Clear-Site-Data` | `reauth:try`, `reauth`, `signin:ip` |
| `GET /api/sessions` | session, bound | `{sessions: [{id, device, createdAt, lastUsedAt, current}]}` | |
| `DELETE /api/sessions/:id` | session, bound | `204`, or `404 not_found` for an ID that is not a UUID or not one of the caller's other sessions | |
| `POST /api/sessions/sign-out-others` | session, bound | `204` | |

`shared/apiErrors.ts` gains 14 codes, listed with their statuses in [Appendix H](#appendix-h-error-codes). A `429` carries `Retry-After`. A refusal of a link or an invite has one code for every reason, so the answer never says which.

## 4. Flows

### 4.1 Tokens and links

Every token (session, email link, sign-up invite) is core's `randomToken()`: 32 random bytes as 43 base64url characters. Only `sha256` is stored. A link carries its token in the fragment (`/welcome#token=`, `/reset#token=`, `/confirm#token=`, `/signup#invite=`). The page reads it, removes it with `history.replaceState` before it renders, and calls the check route, which shows the link's address or says it no longer works. A link's page acts only on a tap, so a mail scanner that opens it changes nothing. Links are built from `PUBLIC_ORIGIN`, never the `Host` header. A token that fails the shape check answers as an unknown one does.

| Purpose | Lifetime | Bound to | Voided by |
| --- | --- | --- | --- |
| `signup` | 24 hours | The address, and the invite when there is one | Use (the row is deleted), a newer sign-up link to the same address, the invite ending |
| `confirm` | 24 hours | The account and the address | Use, any change of address |
| `reset` | 30 minutes, or 24 hours from the admin command (D-261129-15) | The account, its auth epoch and its address | Use, any password or address change, a newer reset link |
| `email_change` | 24 hours | The account, the auth epoch the check read, the session that asked, and the new address as its destination | Use, a newer change request, any password or address change, the asking session ending |

A token is spent by one statement, run after the account's row lock (section 4.9). It marks the row used, or for `signup` deletes it, only while the purpose is one the route accepts (`purpose = any($2)`) and the row is unused and unexpired. For `confirm` and `reset` the stored address must equal the account's. An `email_change` row's address is its destination, so instead its asking session must still be one of the account's. For `reset` and `email_change` the stored epoch must equal the account's `auth_epoch`, so any password or address change voids them. Otherwise it returns nothing and the route answers `410 link_gone`. The check route reads by the same rules. The finish route accepts `signup`, the reset route `reset`, and the confirm route `confirm` and `email_change`.

### 4.2 Sign-up

| Mode | Sign-up invite | Campaign invite (milestone 2) | No invite |
| --- | --- | --- | --- |
| `invite` (the default) | Makes an account | Makes an account | `403 signup_closed` |
| `open` (needs email) | Makes an account | Makes an account | Makes an account, with the open sign-up limits and Turnstile when configured |
| `closed` | Makes an account (D-261129-13) | Takes existing accounts only | `403 signup_closed` |

**With email**, sign-up starts from the address alone, and the account is made only from the emailed link (D-261129-12). `POST /api/sign-up`:

| Case | Answer | Then, from the mail queue |
| --- | --- | --- |
| The invite is gone | `410 invite_gone` | Nothing |
| No invite, and the mode is not open | `403 signup_closed` | Nothing |
| No invite, open, over `SIGNUPS_PER_IP_PER_DAY` or `SIGNUPS_PER_DAY` | `429 rate_limited` | Nothing |
| No invite, open, Turnstile configured, and the check missing, refused or unreachable | `403 turnstile_required`, `403 turnstile_failed` or `503 turnstile_unavailable` | Nothing |
| Over `mail:ip` for the client address | `429 rate_limited` | Nothing |
| A new address | `202 {}` | A sign-up link |
| An address with an account | `202 {}`, the same bytes | An email saying so, with a sign-in link and a reset link from `mintResetLink()` |
| The address's or the server's mail budget is spent | `202 {}`, the same bytes | Nothing, and an `email skipped` line |

The invite is checked here but never spent, and its ID rides on the sign-up link. `POST /api/sign-up/finish` first reads the link and its invite without spending them and answers `410 link_gone` or `410 invite_gone` from that read, so a made-up token never reaches the hasher. Then it checks the password rules and hashes. One transaction reserves `redeem:ip` for an invite, or with no invite checks that the mode is still open and reserves `signup:ip` and `signup:site`. It then takes the sign-up lock on the address (section 4.9), deletes the link's row and spends one use of any invite (`uses < max_uses`, not revoked, not expired). It inserts the account with `email_confirmed_at = now()`, deletes every other sign-up link to the address and calls `startSession()`. A gone invite rolls it all back with `410 invite_gone`, and an address that gained an account since the link went out with `409 email_taken`, which only that mailbox's owner can see.

**Without email**, `POST /api/sign-up/invite` takes the invite, address, display name and password in one form and signs the person in at once. The address is never confirmed. In order: the invite (`410`), the `redeem:ip` and `signin:ip` verdicts, the password rules, the address (`409 email_taken`, which adds a `signin:ip` row), then the hash and one transaction that reserves `redeem:ip`, spends a use, inserts the account and calls `startSession()`. Two tabs racing to one address meet the unique key, and the second gets the same `409` and row.

A signed-in device that opens a sign-up page is told who it is signed in as, and to sign out to make another account.

### 4.3 Sign-in, sign-out and Sign out all other devices

`POST /api/sign-in` runs these steps in order:

1. The body: the address through `normalizeEmail()`, the password by section 1's rule (1 to 128 code points after NFC), and a Turnstile token of at most 2,048 characters.
2. The client address's budgets: `signin:try` reserves one attempt, then the `signin:ip` and `signin:ok` verdicts are read (`429 rate_limited`).
3. When Turnstile is configured and the typed address has 10 or more failures in the last hour, a solved check (`403` or `503`). This comes before the hash, so a challenged guess never takes a place in the queue.
4. The account by address: its ID, hash and `auth_epoch`.
5. One verify of the NFC password in the hashing queue (`429 busy`): against the account's hash, or against a fixed hash made at boot when there is no account.
6. On failure: one `signin:ip` and one `signin:addr` row, a log line, and `401 wrong_sign_in`.
7. On success: one transaction reserves `signin:ok` (`429 rate_limited` if it is spent) and calls `startSession()` with the epoch read in step 4. If the epoch moved, a password change, reset or email change committed during the verify, and the answer is `401 wrong_sign_in`. The answer sets the cookie after commit.

`startSession(tx, req, accountId, epoch)` makes every new session: sign-in and both sign-ups. It finds the account that owns the session the request's cookie names, locks that account's row and `accountId`'s in ascending ID order, and checks `accountId`'s `auth_epoch` against the caller's when the caller passes one. Then it deletes the cookie's session (reason `replaced`), inserts the new one, and deletes the account's least recently used sessions beyond 50 (reason `over_cap`). So a session planted before sign-in is useless and a device holds one. Two sign-ins sent at once from one device can each leave a session, which the cap bounds.

The cookie is `__Host-hoard=<token>; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=15552000`, and `hoard` without `Secure` over plain `http://localhost`. A production server refuses to start with the development cookie. A session lasts 180 days after its last use: the row's expiry and the cookie's `Max-Age` slide at most once a day, and `last_seen_at` moves at most every 10 minutes, as in RaccoonVTT. A cookie that names no live session counts as none, and its miss is remembered for a minute, as RaccoonVTT does. That is safe here because a token becomes valid only when it is minted.

**Sign out** ends this session, clears the cookie and sends `Clear-Site-Data: "cache", "storage"`. **Sign out all other devices** ends every other session of the account and keeps this one (D-261129-17).

### 4.4 Signed-in devices

`GET /api/sessions` lists the account's live sessions, most recent use first: the label stored at sign-in (RaccoonVTT's `deviceLabel()`), when it began, its last use and whether it is this device. `DELETE /api/sessions/:id` ends one of the caller's other sessions. An ID that is not a UUID, or any other session, another account's included, answers `404 not_found`, as a missing one does.

`endSessions(tx, accountId, target, reason)` is the only way a session ends. Its target is `{one: sessionId}`, `{all: true}` or `{allBut: sessionId}`. It returns the IDs it deleted, and the route logs `sessions ended` with the count and the reason after commit. The reasons are `sign_out`, `revoked`, `sign_out_others`, `password_change`, `reset`, `email_change`, `deleted`, `admin`, `replaced`, `over_cap`, `unlinked` ([sso.md](sso.md#32-linking-and-unlinking)) and `recovered` ([sso.md](sso.md#34-with-passwords-off)).

### 4.5 Forgot password, reset and confirmation

**Forgot password** (email only) answers `202 {}` once the body and `mail:ip` pass. The queue then looks up the address. For an account it calls `mintResetLink()`, and for an unknown address it sends nothing, so the app never mails an address no account uses. `mintResetLink()` runs one transaction that reserves the address's and the server's mail budgets first, and on a skip writes nothing, so a skipped request never voids the last good link. Otherwise it locks the account's row, deletes its unused reset links, but never one that the owner printed (D-261223-517 in [sso.md](sso.md#12-decisions)), inserts the new one, commits and hands the email to the transport. The "you already have an account" email uses it too, and so do the admin command's `reset-link` and `recover`, which print the link instead of mailing it, spend no mail budget and end every older one.

**Reset** first reads the link without spending it, as the check route does, then checks the new password's rules with that account's address and name, and hashes it. One transaction locks the account's row, spends the link at the current epoch and address, writes the hash, raises `auth_epoch`, deletes the account's unused reset and email change links and ends every session (`{all: true}`). The answer is `204`, the page sends the person to **Sign in** with the address filled in (D-261129-24), and the queue sends a notice.

**Confirmation:** an account whose address is unconfirmed on a server with email gets a banner with **Send link** (`POST /api/email/confirm/send`), on the account's own mail allowance (D-261129-27). With address-first sign-up, the only such accounts are those made before the server had SMTP, and they are kept, never deleted for being unconfirmed (D-261129-21). A `confirm` link's page shows **Confirm**, and the tap spends it under the account's lock and sets `email_confirmed_at`. Neither a `confirm` nor an `email_change` link signs anyone in.

The gated actions (creating a campaign, making or redeeming a campaign invite, making a share link) arrive in later milestones, each with the same check: a server with email needs `email_confirmed_at`. A sign-up invite is redeemed only at sign-up, where the link has already proved the address.

### 4.6 Password, email and name changes, and Delete account

Every sensitive change checks its route's own budgets first (`mail:account`, `mail:dest` and `mail:changes` for an email change), then runs `checkCurrentPassword()`. That reserves one `reauth:try` attempt for the account whatever the result, reads the account's `reauth` and the client address's `signin:ip` verdicts, then reads the hash and `auth_epoch` and verifies in the hashing queue. A wrong password adds a row to both and answers `403 wrong_password`. The account's own limit is there so a stolen session cookie cannot try passwords without end from many addresses. The change itself runs in one transaction that locks the account's row and checks that the epoch is still the one read and that this session still exists, else `403 wrong_password` or `401 no_session` (section 4.9).

- **Password change:** the check, the new password's rules and its hash, then the transaction writes the hash, raises `auth_epoch`, deletes the account's unused reset and email change links, ends every other session (`{allBut: this}`) and puts a new token in this session's row, as RaccoonVTT's `rotate()` does and as ASVS asks after re-authentication. The answer sets the new cookie, and the queue sends a notice.
- **Email change (D-261129-14)**, with email: a read of the account's mail allowance (D-261129-27), of the new address's and of the server's (D-261129-43), the new address (the current one answers `400 invalid_body`), the check, then `202 {}`. The job keeps the epoch the check read. It reserves `mail:account`, `mail:dest` and `mail:changes` first, for either email, and on a skip writes nothing, as `mintResetLink()` does. Then it locks the account's row, drops itself if the epoch moved or the asking session ended, whether or not the new address has an account, deletes older unused email change links and stores a new one with that epoch and this session's ID. It mails the link to the new address, or, when that address has an account, an email saying it cannot be used. The account keeps its address until the link's **Confirm** is tapped. That tap's transaction locks the row, spends the link, writes the new address as confirmed, raises `auth_epoch`, deletes the account's unused reset, confirm and email change links and ends every session but the one that asked (`{allBut}`). A taken address answers `409 email_taken` and rolls back. The queue sends a notice to the old address.
- **Email change without email:** the check, then the transaction writes the new address unconfirmed, raises `auth_epoch`, deletes the account's unused links and ends every other session. An address in use answers `409 email_taken` and adds a `signin:ip` row.
- **Display name:** 1 to 40 code points after trimming and NFC, with no control or format characters. No session ends.
- **Delete account:** the check, then the transaction runs `deleteAccount(tx, accountId)`. It deletes every `email_tokens` row sent to the account's address, sign-up links included, then the `users` row, so the sessions and the other links go with it. After commit this process's mail queue drops the account's waiting jobs, and the answer clears the cookie and sends `Clear-Site-Data`. It cannot be undone, because the assurance case asks that personal data go at once, so the screen says so instead of offering undo.

### 4.7 The admin command

`server/admin.ts` runs in the app's container, since the image carries `server/` whole and leaves `scripts/` out:

```
docker compose -f docker-compose.server.yml exec hoard node server/admin.ts <command>

  invite [--uses N] [--days N] [--note TEXT]  make a sign-up invite and print its link
  invites                                     list sign-up invites that still work
  revoke-invite <id>                          stop an invite at once
  signup-mode [open|invite|closed]            show or set who can sign up
  accounts                                    every account: id, email, name, made, confirmed, devices, last use
  reset-link <email>                          print a link that sets a new password
  sign-out <email>                            sign out every device of an account
  delete-account <email>                      delete an account, after typing its address again
  test-email <address>                        send a test email with the SMTP settings
```

An invite is 1 use for 7 days by default, with 1 to 50 uses and 1 to 30 days allowed. The link is `PUBLIC_ORIGIN/signup#invite=<token>`, shown once and never stored. `signup-mode open` refuses without email in the command's own environment, which is the server's, and `signup-mode closed` says that in this milestone it differs from `invite` only once campaign invites exist. `reset-link` lasts 24 hours (D-261129-15) and goes through `mintResetLink()`. `delete-account` runs `deleteAccount()` without the account's password, the owner's exception in the assurance case (D-261129-25). Every account command takes the account's row lock, as the server does. Names and notes print through RaccoonVTT's `printable()`, so a display name cannot send escape sequences to the owner's terminal. Each action writes one scrubbed line to stderr (D-261129-22). `--no-schema` skips the schema run, as in RaccoonVTT. The owner's first account: run `invite`, open the link, sign up. With SMTP set, sign-up needs the email to arrive, so docs/operations.md says to run `test-email` first.

### 4.8 Same answers, same time

| Flow | What is the same for an address with and without an account | How the time stays the same |
| --- | --- | --- |
| Sign-in | `401 wrong_sign_in`, the same body and headers | One argon2id verify each, the fixed hash for an unknown address, and the same two failure rows |
| Sign-up with email | `202 {}` | Everything that depends on the address runs in the mail queue after the answer |
| Forgot password | `202 {}` | The same |
| Email change with email | `202 {}` | The same |
| Turnstile challenge | Counted per typed address, so an unknown address is challenged as a known one is (D-261129-20) | Before any lookup |
| Mail to one address | Over its budget, the answer is unchanged and nothing is sent | In the queue |
| Sign-up from an invite and email change, without email | Not hidden: `409 email_taken`, as the assurance case's Security decisions, item 3, accepts | Reaching it takes an invite or a session, and each answer counts in `signin:ip`, so probing slows after 20 |

Two channels are accepted. The queue sends one email at a time, so someone who asks for a reset for a target and then a sign-up link to their own mailbox sees their own email arrive one send later when the target has an account. Mail delivery varies by far more than one send, and `mail:to` limits how often it can be tried.

The second is the split between the server-wide mail buckets (D-261129-42). With open sign-up, a sign-up to an address with an account charges `mail:members`, and one without charges `mail:open`, and Forgot password charges `mail:members` only for an address with an account. So someone who fills `mail:open` to one short of its limit with their own mailboxes, asks for the target, then asks for one more of their own sees that last email arrive only when the target charged `mail:members`. It costs about 67 of their own mailboxes or accounts, at least 10 client addresses for `mail:ip`, and an hour-long outage of that bucket for everyone, which the owner notices. One bucket for both outcomes would close it, and would let open sign-up starve members' resets again, which round 2 of this note's review refused.

### 4.9 Locks and races

PostgreSQL's default isolation lets two transactions read one row and both act on it, and two app instances, or the admin command beside the server, can run at once. So every flow follows five rules:

1. A password verify runs outside any transaction, and the `auth_epoch` read with the hash goes with it. Every write the verify authorizes (a session, a password, an address, a deletion) runs in a transaction that first locks the account's row (`select ... from users where id = $1 for update`), checks that the epoch has not moved and, for a session's own change, that the session still exists.
2. Every transaction that spends, replaces or deletes an account's links, or ends its sessions, takes the same lock first. Sign-up links, which have no account, take `pg_advisory_xact_lock` on `signup:` and the normalized address.
3. Every budget that counts attempts, sends or successes (`signin:try`, `signin:ok`, `reauth:try`, `signup:*`, `redeem:ip`, `mail:*`, `notice`) is reserved by `SlowLimits.reserve(tx, key, window, limit)`, which takes `pg_advisory_xact_lock` on the key, then counts and records in the same transaction. `signin:ok` is also read before the hash, to skip a hash it would refuse, and reserved in the success transaction, so it never overshoots. Failure counts only record, and may overshoot by the requests in flight, as RaccoonVTT accepts.
4. Every write to `users.email` maps the unique violation on its key to `409 email_taken` and rolls back, never a `500`.
5. Locks are taken in one order: budget advisory locks first, a specific key before a site-wide one (`signup:ip` before `signup:site`), then the sign-up address lock, then account rows in ascending account ID. `startSession()` is the only flow that locks two accounts. So no two transactions wait on each other in a cycle, which PostgreSQL would end by aborting one.

## 5. Email

What is sent ([Appendix B](#appendix-b-email-texts) has the texts): the sign-up link, "you already have an account" with sign-in and reset links, the reset link, the confirmation link, the email change link or "this address is taken" to the new address, notices of a password change, a reset, an email change (to the old address) and a link to the sign-in provider made or ended ([sso.md](sso.md#32-linking-and-unlinking)), and the admin command's test email.

- **Transport:** nodemailer (MIT-0) SMTP with `proxy: EGRESS_STRICT_PROXY`, which tunnels through squid with `CONNECT`. `to` and `from` are address objects (`{name, address}`), never strings, since nodemailer reads a string as a list. Port 465 uses `secure: true`, and 587 uses `requireTLS: true`. Certificates are always checked. Its `logger` and `debug` are off, since its debug output holds the SMTP login. Connection and greeting time out after 10 seconds and the socket after 30. Development without squid connects directly, as RaccoonVTT's egress does. Commit 8 sends one email through the pinned squid image to a stub SMTP server on an allowed name, which shows that nodemailer's `CONNECT` names the host.
- **Queue:** in memory, one worker per process, one email at a time. Anonymous jobs (sign-ups without an invite, and Forgot password) wait in a lane of at most 100. Protected mail (security notices, a member's own links and invited sign-up mail) waits in a lane of 100 that anonymous jobs cannot take, and goes first. Invited sign-up mail holds at most 50 of those places, so notices and a member's own links always keep the other half (D-261129-39). The last 25 places are for security notices alone, so a few members queueing their own links and email changes while the relay stalls cannot crowd one out (D-261129-44). One account's notices hold at most one of the lane's places for each kind, so 3 in all, and a member changing their password again and again can neither fill the notices' places nor crowd out a notice of another kind, such as an email change's to the old address (SEC-17). A full lane, or an account with a notice of the same kind waiting, drops the email and logs it. Each email is charged to its budget when it is sent, never when it is asked for (section 6). Each account-bound job records its account's ID and the account's address when it is queued, apart from its recipient. Right before a send, the worker checks with one indexed read that the account still exists, then applies the purpose's own rule. Reset and confirm mail, and the "you already have an account" email, go only while the account's address still equals the recorded one. An email change link goes only while its token is still live, which covers the epoch, a newer request and the asking session. A change notice to the old address, any other notice and the "address already taken" email go while the account exists, since their recipients are fixed. Otherwise the worker drops the job, so a deletion or address change through any app instance or the admin command stops mail still waiting. A send already handed to the transport finishes, since SMTP cannot take it back, and it holds only a link or a notice. The queue stays simple at a cost: a restart drops what waits, security notices included.
- **Content:** plain text only, links from `PUBLIC_ORIGIN`, the server's host named in each email, and no text a person typed: no display name, no note. Plain-text mail clients turn anything shaped like a URL into a link, so a display name could otherwise become one. From is `Raccoon Hoard <SMTP_FROM>`.
- **Egress:** squid's strict port allows `CONNECT` to `SMTP_HOST` on ports 465 and 587 only. The same `.env` value reaches squid through a small entrypoint that checks the name and writes the proxy's host lists before squid starts, so the host is set in one place ([Appendix C](#appendix-c-egress-proxy-lines)).
- **Without email:** the email routes answer `404`, the **Forgot password** page says to ask the person who runs the server, the owner prints a link with `reset-link`, no address is ever confirmed but one the sign-in provider calls verified ([sso.md](sso.md#31-signing-in-and-making-an-account)) and nothing is gated on it, and sign-up is never open. If SMTP is added later, accounts whose address is still unconfirmed see the banner (section 4.5).
- **Errors** are logged by kind, account ID and SMTP response code only. A relay's message can quote the address, as in `550 <bree@example.com>: rejected`.

## 6. Rate limits and Turnstile

One function, RaccoonVTT's `clientIp()`, gives the client address, and limits count it through `ipKey()`, which counts an IPv6 /64 as one. A typed address is normalized, then counted as an HMAC-SHA256 under a key derived from `SECRET_KEY` with HKDF (`raccoon-hoard address key`), so `rate_events` never holds an address and a dictionary of addresses cannot be matched against it.

| Key | Counts | Limit | When reached |
| --- | --- | --- | --- |
| `s:<session>` (memory) | Requests with a live session, static files exempt | 600 a minute | `429` |
| `ip:<ip>` (memory) | Requests without one | 120 a minute | `429` |
| `signin:try:ip:<ip>` | Every sign-in attempt, whatever its cookie or result | 100 an hour | `429 rate_limited` |
| `signin:ok:ip:<ip>` | Successful sign-ins | 30 an hour, as RaccoonVTT's successful joins | `429 rate_limited`, before the hash or in the success transaction |
| `signin:ip:<ip>` | Failed sign-ins, wrong current passwords, `email_taken` answers | 20 in 10 minutes free, then each retry waits 2^(n - 20) seconds after the latest, n counted over 15 minutes, up to 15 minutes | `429 rate_limited` |
| `signin:addr:<hmac>` | Failed sign-ins to the typed address, from all client addresses (D-261129-20) | 10 in a sliding hour | A solved check for each sign-in to it, when Turnstile is configured. Never a refusal |
| `reauth:try:<account>` | Every current-password check, whatever its result | 30 an hour | `429 rate_limited`, before the verify |
| `reauth:<account>` | Wrong current passwords | As `signin:ip` | `429 rate_limited` |
| `signup:ip:<ip>`, `signup:site` | Accounts made by open sign-up | `SIGNUPS_PER_IP_PER_DAY` (5) and `SIGNUPS_PER_DAY` (50) a day | `429 rate_limited` |
| `redeem:ip:<ip>` | Accounts made from sign-up invites | 30 an hour | `429 rate_limited` |
| `mail:ip:<ip>` | Anonymous requests that may queue an email: sign-up and Forgot password | 20 an hour | `429 rate_limited` |
| `mail:to:<hmac>` | Emails sent to one address that a request without a session can cause | 3 an hour | The email is skipped, the answer unchanged |
| `mail:open` | Sign-up links sent by open sign-up | 200 an hour | Skipped, the answer unchanged |
| `mail:members` | Emails sent to an address with an account: reset links and "you already have an account", except for a sign-up that carries an invite | 200 an hour | Skipped, the answer unchanged |
| `mail:invited` | Emails sent for a sign-up that carries an invite | 100 an hour | Skipped, the answer unchanged |
| `mail:invite:<invite>` | Emails sent for a sign-up that carries this invite (D-261129-39) | 3 × the invite's uses a day | `429 rate_limited`, before the answer, and skipped at the send |
| `mail:account:<account>` | A member's own **Send link** and email change mail (D-261129-27) | 5 an hour | `429 rate_limited`, before the answer |
| `mail:dest:<hmac>` | Email change links and "address taken" emails sent to one address, from every account (D-261129-43) | 3 an hour | `429 rate_limited`, before the answer, and skipped at the send |
| `mail:changes` | Email change links and "address taken" emails, server-wide (D-261129-43) | 100 an hour | `429 rate_limited`, before the answer, and skipped at the send |
| `notice:<kind>:<account>` | Security notices of one kind, `password_changed`, `password_reset`, `email_changed`, `sso_linked` or `sso_unlinked`, each apart so no number of one kind can spend another's (SEC-17), never counted in `mail:to` or the server-wide buckets | 10 an hour for each kind | Skipped and logged |

An account keeps at most 50 sessions (section 4.3). Sign-ups from invites never count against `signup:site`, `mail:open` or `mail:members`, so strangers filling them cannot keep the owner's invitees out. Mail to members has its own bucket apart from open sign-up links, so open sign-up links cannot use up the allowance for resets, though both still wait in the anonymous lane, and a member's own links and every security notice have budgets no stranger can reach. Every window is at most a day, and rows older than a day are deleted hourly, with expired sessions, spent or expired email links, and invites that ended over 7 days ago. The slow limits live in Postgres, so a restart resets nothing.

**Turnstile** is RaccoonVTT's `verifyTurnstile()`: the token, and with `TRUST_CF_CONNECTING_IP=1` the visitor's own `clientIp()`, go to Cloudflare's siteverify through the strict egress port with an explicit dispatcher, for 10 seconds. A production server counts a token only when Cloudflare reports it solved on `PUBLIC_ORIGIN`'s host. No answer means `503 turnstile_unavailable`. It is asked for on open sign-up with no invite, and on each sign-in to a typed address over its 10 failures. Devices already signed in never see it. **Forgot password** does not ask, since the mail budgets bound it and the assurance case asks for the check only in those two places. When it is configured, the CSP adds `https://challenges.cloudflare.com` to `script-src` and `frame-src`. The widget renders `compact` (150 by 140 px) when its container is under 300 px wide, as it is on a 320 px screen with 16 px gutters, and `flexible` otherwise, and draws itself again when its container's width crosses that line. Cloudflare's script has 10 seconds to load and the widget page 10 seconds to draw the widget, and a check that misses either, or fails, shows the unavailable words with **Try again** in its place, which draws a fresh widget. The person's own time on the challenge has no limit. Hoard's CSP has `require-trusted-types-for 'script'`, which RaccoonVTT's lacks, so the loader sets the script's URL through a Trusted Types policy, `hoard-turnstile`, that allows that one URL, and the CSP names it in `trusted-types`. Without Turnstile the CSP sends `trusted-types 'none'`, since the app then makes no policy. Commit 11 first tries Cloudflare's script that way with its test keys. If it fails, the widget moves to a same-origin page in an iframe (D-261129-26). The app's pages then add `frame-src 'self'` and keep `frame-ancestors 'none'` and Trusted Types. The widget page alone has its own CSP, with Cloudflare's script and frame and `frame-ancestors 'self'`. It posts the token to `PUBLIC_ORIGIN` only, and the parent takes a message only when its origin is `PUBLIC_ORIGIN` and its source is that iframe's window. Without Turnstile, the per-address limits and the hashing queue are the only bound on guessing one account's password, and docs/operations.md says so ([Appendix A](#appendix-a-measured-numbers) has the numbers).

The hashing queue is core's `PasswordHasher` at `DEFAULT_HASHING_QUEUE`: 2 hashes at once and 8 waiting, then `429 busy`. No transaction is held open across a hash.

**Breached-password check** (`PWNED_PASSWORDS=1`): a new password's SHA-1 prefix, 5 hex characters, goes to `https://api.pwnedpasswords.com/range/<prefix>` with `Add-Padding: true` through the strict port, for 5 seconds. A match refuses it as `breached`. SHA-1 is used only as this API's lookup key, never for storage or integrity (D-261129-19). If the API does not answer, or its answer is not well-formed range rows, the password is taken and the failure logged, since the check is an extra on top of the length and list rules, and failing closed would stop every sign-up and reset while the API is down.

## 7. Screens

They follow ux-pass.md section 2: one crest-yellow action per area, plain words, a single column on phones that stays at most 400 px wide on wider screens, 44 px targets and 16 px fields, and labels that never wrap. Each field has its `autocomplete`: `email`, `current-password`, `new-password`, `nickname` for the display name, and on Finish signing up and Reset password a read-only `username` field holding the link's address, so a password manager saves the pair. Email fields add `inputmode="email"` with no autocapitalize, and pasting and password managers work. An error shows under its field and in a status line that screen readers announce, and focus moves to the first error. Signed out, every app path shows **Sign in**, and after it the app returns to the path it came from only when that is a same-origin path (`shared/safeNext.ts`, which refuses `//`, `/\` and anything with a scheme).

On narrow screens, shown addresses, display names and device labels take `overflow-wrap: anywhere`. A device row puts its label first, wrapping as it must, with **Sign out** to its right and the last use on a muted line below. **Use a suggested password** fills the field with five words from RaccoonVTT's list without its SRD names (D-261129-18) and also shows them as wrapping text under it, so the whole suggestion can be read and saved. **Delete account** is a `danger` button kind, with a red token checked to 4.5:1, and its confirm step holds the area's primary action.

The screens are Sign in (`/signin`), Sign up (`/signup`), Finish signing up (`/welcome`), Forgot password (`/forgot`), Reset password (`/reset`), Confirm email (`/confirm`), Account (`/account`, from the header's menu beside **Sign out**) and the confirm banner. [Appendix F](#appendix-f-screen-states-and-words) gives each one's primary action, every state its routes can answer and the words for each. The browser tests take each screen and state at 320, 360, 390 and 768 px and fail on any sideways overflow. The labels follow ux-pass.md's glossary, which now has **Signed-in devices** and **Sign out all other devices** (D-261129-17), and Appendix F adds the account words.

## 8. Logs

Request lines stay as log.ts writes them, with the method, route pattern, status, time and client address, and never a body, header, cookie or query. Fragments never reach the server. The client address comes from the same resolver the limits use (`clientIp()` with `TRUST_CF_CONNECTING_IP`), not Fastify's `req.ip`, which behind the front end is the proxy's. Commit 2 changes log.ts to do so. Every security event is one info line with IDs only, written after its transaction commits. [Appendix I](#appendix-i-log-lines) lists them. No line holds a password, token, invite link, address, address HMAC, display name, SMTP setting or Turnstile token. log.ts's scrubbing of secret field names and of anything shaped like an address stays the backstop, not the defense. The admin command prints to its own terminal and writes one scrubbed line per action to stderr (D-261129-22). Those lines never reach the server's log, so a lasting record of the owner's actions waits for the admin page.

## 9. Where the code comes from

**From core v0.2.0, unchanged:** `core/server/tokens.ts` (`randomToken`, `sha256`, `isToken`) and `core/server/passwords.ts` with its list (`PasswordHasher`, `BusyError`, `DEFAULT_HASHING_QUEUE`, `passwordProblem`). Core's `PASSWORD_MIN` is 8 and its length count skips NFC, so Hoard's `server/auth/passwords.ts` normalizes to NFC, refuses under 15 code points, then calls `passwordProblem()` for the 128 cap and the list. Then it refuses context words (D-261129-16): a password that, lowercased with spaces and punctuation removed, is the address, its part before the `@`, the display name or `raccoonhoard` answers `too_personal`, and one character or one group of up to 4 characters repeated answers `too_common`.

**Copied from RaccoonVTT at `d2768be0258d`**, each file's header naming that commit and its source path: `clientIp.ts`, `ipKey.ts`, `device.ts`, `tx.ts`, `ratelimit.ts`, `sessions.ts`, `http.ts` and `turnstile.ts` from `server/auth/`, the strict part of `server/assets/egress.ts`, `server/printable.ts`, the shape of `scripts/admin.ts`, `shared/passphrase.ts` and `shared/words.ts`, and `client/components/Turnstile.tsx`. [Appendix E](#appendix-e-files-copied-from-raccoonvtt) says what changes in each.

**New:** accounts and `deleteAccount()`, email links and their flows, `normalizeEmail()`, sign-up invites and the sign-up mode, the mailer and its queue, the address HMAC, the queue-after-answer pattern, the fixed-hash sign-in, the per-address challenge, `checkCurrentPassword()`, `startSession()`, `endSessions()`, `mintResetLink()`, `SlowLimits.reserve()`, the account routes and screens, the client's small path router, `safeNext()`, and the egress entrypoint. New dependencies, at RaccoonVTT's versions where it has them and otherwise past the 14-day cooldown: `@fastify/cookie`, `@fastify/rate-limit`, `ipaddr.js`, `undici` and `nodemailer`.

**Candidates for raccoon-core later**, not edited here: the session store, `SlowLimits` with `reserve()`, `clientIp()` and `ipKey()`, Turnstile, `tx.ts` and the egress dispatcher (already in core's design section 3), and from this milestone `deviceLabel()`, `printable()`, the passphrase generator, the mailer, and `passwordProblem()` taking its minimum as a parameter and normalizing to NFC (core rule 4 says budgets are parameters).

## 10. Hooks for later milestones

[Appendix G](#appendix-g-hooks-for-later-milestones) says where campaign invites, the confirmation gate, row-level security, the campaign rules for deleting an account, WebSockets, Download my data, backups, Discord, passkeys, demo mode and suspension hook in.

## 11. Tests

Unit tests are `*.test.ts`, integration tests on Postgres `*.itest.ts`, property tests `*.prop.test.ts` (or `*.prop.itest.ts` when they need Postgres) on a fixed seed, and browser tests `e2e/*.e2e.ts`.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 0's, the format stays 1, and the checks refuse bad rows | integration |
| Settings | Each check of section 2 fails boot with its message, `SMTP_HOST` refuses an IP, a leading dot and a bad label, and production refuses `DEV_MAIL_DIR` and the development cookie | unit |
| Password rules | Code points after NFC, 14, 15, 128 and 129, the list in any case, the context words of D-261129-16, repeats answering `too_common`. A decomposed password of 129 code points that NFC makes 65 signs up and then signs in | unit, property, integration |
| Addresses | Case and space variants are one account and share one `signin:addr` and one `mail:to` count. A comma list, CR LF, a quoted local part and a trailing dot answer `400 invalid_body` on sign-in and sign-up alike | property, integration |
| Hashing queue | The eleventh sign-in at once answers `429 busy` before any verify | integration |
| Same answer | Sign-in, sign-up, forgot password and email change give identical status, body and headers (less `Date`) for a known and an unknown address, over generated addresses, for live, unconfirmed and deleted accounts | property, integration |
| Same time | A counting hasher sees one verify for each sign-in, and a recording pool sees the same statements. The queued flows answer before their job runs (a latch holds the job). `/api/sign-up/finish` with a made-up token never reaches the hasher. A coarse check: 40 interleaved real sign-ins, medians within 25 percent | integration |
| Tokens | Model-based: random issues, uses, password changes, email changes, newer requests and expiries (set in SQL). A link works at most once, never after it expires or is voided, never at a route for another purpose (every token is posted to every link route), and two uses at once let one through. Four Forgot password requests in an hour leave the third link working. The spent sign-up row is gone at commit | property, integration |
| Sessions | Model-based: random sign-ins on several devices, sign-outs, revokes, Sign out all other devices, password changes, resets, email changes and deletions leave exactly the model's sessions live. A sign-in whose verify a latch holds across a password change, a reset and an email change answers `401` and leaves no session. The 51st session ends the least recently used. Each `startSession()` caller replaces the cookie's session. Only hashes are stored, another account's session ID or a non-UUID answers as a missing one, the expiry slides | property, integration |
| Races | Two app instances on one database: two link replacements leave one live link, two reserves at a budget's last slot let one through, two finishes or two invite sign-ups for one address make one account and one `409`, and sign-ins that swap two devices between accounts A and B at once both finish | integration |
| Limits | `signin:try`, `signin:ok`, `signin:ip`'s free 20 and growing delays, the challenge at 10 for known and unknown addresses alike, 1,000 failures then the right password and a solved check still sign in, the sign-up, redeem and mail budgets, a skipped email with an unchanged answer, counts that survive a new app on the same database, and pruning. A flood of Forgot password from 20 addresses still lets an invitee's link and a member's **Send link** go out, and a notice still goes when `mail:to` is spent, and when its account's notices of the other kinds have spent their budgets or wait in the lane. The 31st sensitive change in an hour answers `429` without reaching the counting hasher. With the transport blocked and the anonymous lane full, a notice, a member's link and an invited sign-up still enqueue | integration |
| Request limiter | Counted by session or by address, classified by route so a percent-encoded path counts, static files exempt, no `x-ratelimit-*` headers | integration |
| Email change | The link moves and confirms the address after **Confirm**, keeps the asking session, voids reset links, sends the old-address notice and dies with a password change. The link passes the check route and the spend. A taken address at the tap answers `409` and changes nothing, the current address answers `400`, and a job delayed across another email change, or whose asking session has ended, sends nothing. A change link and the old-address notice queued on one instance still send after the worker's recheck | integration, browser |
| Deletion | Deleting before the prune runs leaves no `email_tokens` row with the address, sign-up rows included. Mail queued on one app instance is not sent after a deletion through another instance or through the admin command. Through the worker, each purpose follows its rule: reset, confirm and "you already have an account" mail drop after an address change, a change link drops once its token dies, and a change notice and the taken email still go after an address change | integration |
| Turnstile | A stub dispatcher: solved, refused, a 5xx, a timeout and a network error (`503`), a wrong host in production, an overlong token. The CSP adds its hosts only when configured | unit, integration |
| Turnstile in the page | The widget loads under the CSP and Trusted Types with the script routed to a stub that keeps the real widget's minimum sizes, renders `compact` at 320 px, and nothing loads without a key. A forced fallback loads the widget page in its iframe under its own CSP and takes its token, and ignores a message from another origin or another window | browser |
| Email | The transport gets the strict proxy, TLS settings and address objects, every link uses `PUBLIC_ORIGIN` under a forged `Host`, every email is plain text with no display name, a full queue drops and logs, nodemailer's logger is off, and one email goes through the pinned squid to a stub on an allowed name | unit, integration |
| Egress | The entrypoint writes the host lists and refuses an `SMTP_HOST` with a space, a newline, a slash or a leading dot, and accepts exactly what config.ts accepts | unit |
| CSRF | Every new route that changes anything refuses `Sec-Fetch-Site: cross-site` and a wrong `Origin`, sign-in and sign-up included, and refuses `text/plain` | integration |
| Same-origin return | `safeNext()` on any string returns a path that resolves to `PUBLIC_ORIGIN` | property |
| Logs | Canary passwords, tokens, addresses, display names and SMTP credentials through every flow, a relay error quoting an address, and none of them in the captured log. With `TRUST_CF_CONNECTING_IP=1`, request lines carry the header's address | integration |
| Admin command | `invite` works for its uses then answers `invite_gone`, `invites` and `revoke-invite`, `signup-mode` shows and sets and refuses `open` without email, `accounts` prints a name with control characters safely, `reset-link` works once and voids older links, `sign-out` ends every session, `delete-account` refuses a mistyped address and deletes the address's link rows, `test-email` reports a refused send without the password | integration |
| Flows end to end | The owner's invite, sign-up, sign-out, sign-in, a wrong password, two devices and signing one out, a password change ending the other, forgot and reset through `DEV_MAIL_DIR` ending on **Sign in**, open sign-up, confirmation and deletion. Each fragment is gone from the address bar before the first render | browser |
| Narrow screens | Every screen and state of Appendix F at 320, 360, 390 and 768 px with no sideways overflow, a 64-character local part and a long device label among them, 44 px targets, keyboard-only sign-in | browser |

## 12. Build plan

One commit per creation point. Each carries its tests, and updates FEATURES.md, docs/operations.md, `.env.example`, the `hoard` service's environment in `docker-compose.server.yml` (commits 2, 8, 11 and 12 add variables) and the assurance case's claims it makes true (from "must" to "does", with links) in the same commit. Commit 5 adds docs/operations.md with the admin command, and commit 6, the first with a screen, adds FEATURES.md.

1. `feat(db): tables for accounts, sessions, sign-up invites, email links and rate limits`
2. `feat(server): client address, request limits and slow limits kept in postgres`, with `reserve()` and log.ts's client address
3. `feat(auth): password rules for accounts and a suggested passphrase`, with the word list's cut list (Appendix A)
4. `feat(auth): sessions in a __Host- cookie, with sign-out`
5. `feat(admin): admin command for sign-up invites, the sign-up mode and accounts`
6. `feat(auth): sign up from an invite and sign in`, with the path router, the signed-out shell and both screens
7. `feat(account): account page with signed-in devices, password and name changes and delete account`, with the admin command's `delete-account`
8. `feat(email): smtp settings and mail through the strict egress port`, with the queue, the mail budgets, squid's lines, a send through squid and `test-email`
9. `feat(auth): sign-up by email, open sign-up, confirmation and password reset`, with `reset-link` and the screens
10. `feat(account): email change` (D-261129-14)
11. `feat(auth): turnstile on open sign-up and on accounts under attack`
12. `feat(auth): optional breached-password check`

## 13. Choices the sources leave open

Where the sources leave room and no owner decision was needed, the design chooses in these places, each explained where it is made: every flow that sends email answers before its address-dependent work, which the assurance case asks only of reset (4.8), the mail queue stays in memory (5), a session keeps a device label rather than the user agent (1), `startSession()` replaces the cookie's old session and a password change gives this device a new token (4.3, 4.6), routes that need email are absent without it (3), emails carry no typed text (5), wrong current passwords have a limit per account (4.6), the attempt budget, the success limit and the 50-session cap (6), Forgot password asks for no Turnstile check (6), the breached-password check fails open (6), and the SMTP host reaches squid from the same `.env` value (5).

After a reset the person signs in again with the new password (D-261129-24), in place of this note's first choice to sign the device in. It also adds these to mvp.md's list: the display name change, the admin command's `delete-account` (D-261129-25), `sign-out` and `test-email`, the email change link's epoch binding (4.1), and the invite and link check routes (3).

## 14. Decisions

The owner's decisions on this note, logged on 2026-11-29. The body cites each by its ID.

- **D-261129-12.** Sign-up with SMTP is address first: the account is made from the emailed link (section 4.2).
- **D-261129-13.** Closed sign-up means only the owner's sign-up invites make accounts, and campaign invites take existing accounts only (section 4.2).
- **D-261129-14.** Email change is in this milestone (sections 4.6 and 12).
- **D-261129-15.** The admin command's reset link works for 24 hours (sections 4.1 and 4.7).
- **D-261129-16.** Passwords also refuse context words and repeated characters (section 9), since only 1 of the common list's 10,001 entries has 15 or more characters ([Appendix A](#appendix-a-measured-numbers)).
- **D-261129-17.** The labels are **Signed-in devices** and **Sign out all other devices**, in place of mvp.md's Sessions and Sign out everywhere (sections 4.3 and 7).
- **D-261129-18.** The password suggestion is five words from RaccoonVTT's list without its SRD names, so milestone 1 ships no CC BY work (section 7, Appendix A).
- **D-261129-19.** SHA-1 is allowed only as the Pwned Passwords range lookup key (section 6).
- **D-261129-20.** The under-attack challenge counts failures per typed address, never per account (sections 4.8 and 6).
- **D-261129-21.** There is no 7-day deletion of unconfirmed accounts. Accounts made before a server had SMTP are kept and asked to confirm (section 4.5).
- **D-261129-22.** Admin command actions log one scrubbed line each to stderr, and a lasting record waits for the admin page (section 8).
- **D-261129-23.** J was told of D-261129-20 and 21 with D-261129-17, so nothing more is owed.
- **D-261129-24.** After a password reset, the person is sent to **Sign in** with the new password, not signed in, as OWASP's reset guidance advises (section 4.5). The one exception is a server with password sign-in turned off ([D-261223-505](sso.md#12-decisions)).
- **D-261129-25.** The admin command keeps `delete-account` in this milestone, with an owner exception in the assurance case's "The owner's access" (section 4.7).
- **D-261129-26.** Trusted Types never gives way on the app's pages. If Cloudflare's script fails under it, the widget moves to a same-origin iframe page (section 6).
- **D-261129-27.** Mail a signed-in account asks for itself has its own allowance keyed by account (sections 4.5, 4.6 and 6).
- **D-261129-39.** Each sign-up invite has its own mail budget, 3 × its uses a day, and invited sign-up mail holds at most half the protected lane (sections 5 and 6), from the build's review round 2.
- **D-261129-40.** A rotated session's previous token can still sign it out for 2 minutes, and do nothing else ([As built](#review-round-2-fixes)), from the same review.
- **D-261129-41.** The session cookie is set only when a token is minted, for 400 days, and the stored 180-day expiry decides ([As built](#review-round-2-fixes)), from the same review.
- **D-261129-42.** The budget-split account check is an accepted channel, recorded with its cost (section 4.8), from the same review.
- **D-261129-43.** Mail to an address a member chose, the email change link and the "address taken" email, has its own per-recipient budget and a server-wide cap, `mail:dest:<hmac>` at 3 an hour and `mail:changes` at 100 an hour, charged alike by both (section 6), from the build's review round 3.
- **D-261129-44.** Security notices keep 25 reserved places in the protected queue lane that no other job may take (section 5), from the same review.

## As built

Where the build departs from this note, commit by commit, and why.

### Commits 1 and 2: the tables, the client address and the limits

- **Settings.** Commit 2 adds `TRUST_CF_CONNECTING_IP` only. `SIGNUPS_PER_IP_PER_DAY` and `SIGNUPS_PER_DAY` arrive with open sign-up in commit 9, which reads them, so no build documents a setting that does nothing. Section 12 names commit 2, not commit 9, among the commits that add variables, so commit 9 joins that list.
- **`TRUST_CF_CONNECTING_IP` in compose** is `${TRUST_CF_CONNECTING_IP:-0}`, set in `.env`, where RaccoonVTT's compose fixes it at `1`. This file names a reverse proxy as well as a tunnel for the front end, and a proxy that passes the header on would let anyone claim any address, so trusting it is the operator's choice, as section 2's default says.
- **The request limiter's 429** is `{error: "rate_limited"}`, which the app's error handler sends for the limiter's own error, with the `Retry-After` the limiter set. RaccoonVTT leaves that answer to Fastify's default handler, which Hoard's handler would turn into a `500`. Each refusal logs `rate limited` with `limit` set to the key's family, `ip` or `s` (Appendix I).
- **The request limiter takes a session lookup**, which commit 4 passes. Until then every request counts per address.
- **`SlowLimits`** keeps RaccoonVTT's window, record and growing delay as public methods, since the keys that use them arrive with their routes. A window longer than the day of rows the prune keeps is refused, since it would count short.
- **`reserve()`'s lock** is `pg_advisory_xact_lock` on 64 bits of a SHA-256 of the key, so two budgets share a lock only by a collision too rare to plan for. It is taken in its own statement before the count, which under read committed then sees the slot that the lock's last holder took.
- **The hourly cleanup** is a timer in `server/app.ts`, where RaccoonVTT keeps its in `server/auth/plugin.ts`, a file Hoard has no other use for yet. In commit 2 it prunes `rate_events` only, and the commits that add sessions, links and invites add theirs to it.
- **`ip-address`**, which `@fastify/rate-limit` needs, is pinned to 10.7.4 in the lockfile, RaccoonVTT's version, since the newest was days old.

### Commit 3: password rules and the suggested passphrase

- **Five different words.** `generatePassphrase()` redraws a word it already picked, where RaccoonVTT's allows repeats. Words of three or more letters joined by hyphens repeat with a period of 4 or less only when one three-letter word fills all five places, which the repeat rule refuses, so different words make every suggestion pass the rules. The cost is about 0.01 bits of the 51.
- **Repeats include a cut-off group.** "One group of up to 4 characters repeated" is read as code points with a period of at most 4, so `abcabcabcabcabcab`, whose last group is cut short, answers `too_common` too. The check runs on the lowercased NFC password, so `AbAbAbAbAbAbAbAb` is a repeat.
- **What "spaces and punctuation removed" removes.** Everything but letters, combining marks and digits (Unicode `L`, `M` and `N`), so symbols such as `@` and `+` drop out as well. A context word with nothing left, such as a display name of only punctuation, matches no password.
- **The dictionary is compared in lowercase.** Appendix A does not say how case is compared. web2 capitalizes proper nouns, and a case-sensitive test cuts 42 words where Appendix A counts 32 (`cactus`, `camellia`, `cyclops`, `dahlia`, `limerick`, `odyssey`, `orca`, `petunia`, `sequoia` and `zinnia` are in web2 only capitalized). In lowercase the counts are Appendix A's: 362, then 32, leaving 1,201. `tr` runs with `LC_ALL=C`, so BSD and GNU `tr` split the same bytes.
- **The cut list's check needs a RaccoonVTT checkout.** The SRD files are not in this repository, so `scripts/wordCut.test.ts` compares the committed list with the script's output only when web2 and a RaccoonVTT checkout holding `d2768be0258d` are both present (`RACCOON_VTT_DIR`, or `raccoon-vtt` beside this repository). With web2 alone it checks the dictionary's half: every kept word is in web2 and every word cut for it is not. Without web2 both are skipped, and `shared/words.test.ts` still checks the counts and that no cut word is listed.
- **Hashing helpers.** `server/auth/passwords.ts` also exports `hashPassword()` and `verifyPassword()`, which pass the NFC form to core's `PasswordHasher`, so no route can hash a password in another form.

### Commit 4: sessions and sign-out

- **`endSessions()` writes its own log line.** It takes the logger as a fifth argument and writes `sessions ended` once its transaction commits, one line per call that ended a session, where section 4.4 has the route write it. A call that ended none writes nothing. So no flow can end sessions without the line. `startSession()` passes the request's logger for the `replaced` and `over_cap` ends, and the admin command passes its stderr line (commit 5).
- **`endSessions()` locks the account's row itself** before it deletes, so rule 2 of section 4.9 holds for every caller. A caller that holds the lock already, as `startSession()` does, takes nothing new. It checks a `{one}` target's shape before the query, so an ID that is not a UUID matches nothing rather than reaching Postgres as an error.
- **`startSession()` returns null** when `accountId`'s epoch moved and also when the account is gone, and then has written nothing. Its caller answers as section 4.3 says. It finds the cookie's session even when that has expired, so the row goes at once rather than at the hourly cleanup.
- **Sign-out answers `204` without a live session too**, clearing the cookie and sending `Clear-Site-Data`, as RaccoonVTT's sign-outs do, where section 3's "Who" column could read as `401 no_session`. A device whose session ended elsewhere then still drops its cookie and its stored data. Only a sign-out that ended a session logs.
- **One error handler.** `HttpError` is answered by the app's own handler through `sendHttpError()`, not by a handler per route module as RaccoonVTT's `accessErrors` is, so a refusal thrown from any route keeps its status and code, and everything else still answers milestone 0's bare codes. `BusyError` joins it with the first route that hashes (commit 6). `shared/apiErrors.ts` gains `no_session` and `invalid_body`, the codes this commit can answer. `parseBody()` has no caller until commit 6, and `http.test.ts` checks it through a test route.
- **`rotate()` waits for commit 7**, whose password change is its only caller.
- **`GET /api/config` waits for commit 6.** Two of its three fields, `email` and `turnstileSiteKey`, come from settings that commits 8 and 11 add, and commit 6's screens are its first reader.
- **`emailConfirmed` is always null** in `GET /api/account` until commit 8 adds the SMTP settings, since until then every server is one without email.
- **The routes live in `server/http/account.ts`**, as `server/app.ts` registers each area's routes from a module in `server/http/`. The account reads are in `server/accounts/account.ts`.
- **`Cache-Control: no-store`** is set by one hook in `server/app.ts` for every request whose routed path, or raw path when no route matched, starts with `/api/`. It runs before the CSRF check, so that refusal carries it too.
- **The hourly cleanup** also deletes expired sessions.
- **Tests make accounts** with `insertAccount()` in `server/itesting.ts`, which writes a row whose password hash is no hash, since no route makes an account yet.

### Commit 5: the admin command

- **`normalizeEmail()` arrives here**, since `sign-out` is its first caller. "Trims" is read as spaces and tabs only, so a line break never passes, even at either end, and "lowercases" as A to Z only, since JavaScript's own lowercasing turns a few other characters, such as the Kelvin sign, into ASCII letters, and two texts would then pass as one address. `shared/accounts.ts` also holds `SIGNUP_MODES`.
- **An invite's note** is 1 to 100 characters after trimming and NFC, with no control or format characters, the rule section 4.6 sets for a display name. Section 1 gives the column no limit.
- **Only changes write a stderr line**: `invite made` (its ID, uses and days), `invite revoked`, `sign-up mode set` and, through `endSessions()`, `sessions ended` with reason `admin`. `invites`, `accounts` and `signup-mode` with no mode only read, and write none. D-261129-22's "each action" is read as each change.
- **`signup-mode open` is always refused** in this commit, since every server is one without email until commit 8 adds the SMTP settings. `hasEmail()` in `server/admin.ts` answers false until then. With no mode it shows the mode that applies, and says so when a stored `open` reads as `invite`.
- **`revoke-invite`** takes an ID in any case. Revoking an invite twice keeps the first time, and an ID that is not a UUID or names no invite exits 2.
- **`accounts`** prints a header line and tab-separated columns, addresses through `printable()` as well as names. Its devices are live sessions, and its last use the latest of theirs.
- **The hourly cleanup** deletes sign-up invites that ended over 7 days ago. An invite ends when it is revoked or expires. No row records an invite's last use, so a used-up invite goes 7 days after it expires, at most 37 days after it was made.
- **A failure** that is no mistake in the command prints one scrubbed line, as `server/main.ts` does at boot, where RaccoonVTT's command prints the error whole, since a Postgres error's `detail` can quote a row. A setting that fails its check exits 2 with the check's own message. The command has no `--json`, which RaccoonVTT keeps for its desktop app.
- **`invite` working for its uses and then answering `invite_gone`** (section 11, Admin command) needs commit 6's sign-up and check routes, so it is tested there. This commit checks what the command stores and lists.

### Commit 6: sign-up from an invite and sign-in

- **`GET /api/config` arrives here**, as commit 4 said. Until commits 8 and 11 add their settings, it answers `email: false` and `turnstileSiteKey: null`, and `signup` is the mode that applies, so a stored `open` reads as `invite`.
- **The Turnstile hook of step 3 is a comment** in `server/http/signIn.ts`, before the account lookup and the hash, where commit 11 puts the check. The `signin:addr` row of step 6 is recorded already, so the count the challenge reads is there from the first failure.
- **The address HMAC** is `server/auth/addressKey.ts`: HKDF-SHA256 of the secret key with an empty salt and the info `raccoon-hoard address key`, then HMAC-SHA256 in base64url, so `mail:to` can count under the same key.
- **The budgets and keys of section 6** are in `server/auth/budgets.ts`, with `limitIp()` (`clientIp()` then `ipKey()`) and `budgetSpent()`, which reads a budget without taking a slot, for the reads before the hash. `SlowLimits` itself is unchanged.
- **A sign-in whose epoch moved** throws inside its success transaction, so the `signin:ok` slot it took rolls back, records no failure rows, since no password was wrong, and logs `sign-in failed` with `reason: "epoch_moved"`. An account deleted during the verify answers and logs the same, since `startSession()` returns null for both.
- **Sign-up logs `signed in` as well as `account created`**, since it makes a session as a sign-in does.
- **The hashing queue is a `buildApp()` dependency** (`hasher`), so tests count and hold verifies. `BusyError` is answered by the app's one error handler as `429 busy` with `Retry-After: 2`, RaccoonVTT's value.
- **zod runs without its compiled checks** (`z.config({ jitless: true })` in `shared/accounts.ts`), since the client uses the schemas and zod's test for `new Function` is a Trusted Types violation on every page.
- **A body's password field** is capped at 4,096 bytes as sent in the schema, before NFC. A password typed to sign in that is over 128 code points after NFC answers `400 invalid_body`, and the page shows the `too_long` words for it.
- **The return path** travels in the sign-in page's query: a signed-out device at an app path goes to `/signin?next=<path>` by `replaceState`, and a signed-in device at `/signin` goes on to that path. `safeNext()` also refuses a backslash or a control character anywhere, and anything over 2,048 characters, since a browser drops tabs and line breaks before it reads a URL.
- **The invite waits in memory only** once it leaves the address bar, so a reload of the sign-up page shows "You need an invite to sign up here." and the link must be opened again. Any value after `#invite=` is kept and checked by the server, so a mangled link answers as an invite that no longer works.
- **Words Appendix F does not give**, each a guess: a malformed address, "Enter an email address, such as bree@example.com.", a display name out of bounds, "Use 1 to 40 characters.", an empty password at sign-in, "Enter your password.", the check in flight, "Checking your invite…", for a signed-in device on Sign up, "You're signed in as Bree (bree@example.com). To make another account, sign out first." with **Sign out** and **Back to Home**, for an answer a screen has no words of its own for, "Something went wrong. Try again in a moment.", **Try again** on the page that could not load and on Sign up when the invite check failed, and "Your password:" before a suggested password. Sign in has no link to Sign up or Forgot password yet: without email, sign-up needs the invite's own link, and Forgot password is commit 9's page.
- **The header's menu** is a button with the display name at the right of the header. It opens a panel with the name, the address and **Sign out**, hung from the page so it scrolls with it.
- **The index's links** now change the page without a reload, through the router, and close the phone's menu when they do.
- **Files outside this commit's own**: `server/log.test.ts` renames its test route from `/api/sign-in`, which the real route now takes, and `server/itesting.ts` gains the test hasher and helpers. The browser tests clear the loopback addresses' rows in `rate_events` before they run, so a run never waits out the last one's limits, and `e2e/layout.ts` no longer counts a text field's own scrolling text as overflow.

### Commit 7: the Account page, signed-in devices and delete account

- **`lockForChange()`** sits beside `checkCurrentPassword()` in `server/accounts/reauth.ts`: the account's row lock, the epoch the check read, then this session, still live. **Sign out all other devices** and a revoke from **Signed-in devices** take it too, with no epoch, so a device whose own session ended meanwhile ends nothing. A revoke that matches nothing throws inside its transaction, so it rolls back and logs no `sessions ended` line with a count of 0.
- **`rotate()`** gives the session a new token and slides its expiry and last use, in the password change's transaction, after `lockForChange()`, as RaccoonVTT's does.
- **`deleteAccount(tx, accountId, {by, log})`** ends the sessions through `endSessions()` (reason `deleted`) before it deletes the `users` row, where section 4.6 lets them go by the cascade, so every end of sessions still writes its line. Like `endSessions()`, it writes its own `account deleted` line once the transaction commits, so neither caller can forget it.
- **What waits for email**: the password change's notice, and the mail queue dropping a deleted account's waiting jobs, arrive with the queue (commits 8 and 9). No mail is sent by a server without email, so nothing waits now.
- **`DELETE /api/sessions/:id` with this device's own ID** answers `404 not_found`, as section 3 says of any ID that is not one of the caller's other sessions. This device signs itself out with **Sign out**, which also clears its cookie and stored data.
- **The display name change** is one `update ... returning` with no row lock or session recheck beyond the request's own lookup, since no password authorizes it and no session ends for it.
- **`delete-account`** prints the account's name through `printable()` and its address, asks for the address again on a prompt that echoes, since an address is no secret, and compares the two in `normalizeEmail()`'s form. A different or empty answer exits 2 with "The addresses differ, so nothing was deleted." It writes `sessions ended` and `account deleted` with `by: "owner"` to stderr.
- **The Account page** is in the signed-in shell, with "Account" in the breadcrumb and no index row current, one card per area. It has since become one card of lines that open, with **Back** in the breadcrumb's place ([ux-pass.md](ux-pass.md), section 6). It has no **Change email** yet, which commit 10 adds. Words Appendix F does not give, each a guess: "Name saved.", "Every other device is signed out." after **Sign out all other devices**, "Loading your devices…", "This device" and "Last used" with the browser's own date and time format, and **Cancel** in Delete account's confirm step.
- **Delete my account is a danger button, armed**, red words with a red outline and tint, where ux-pass.md's rule 5 draws an area's primary action in crest yellow, so the one tap that deletes looks unlike every yellow button that saves. **Delete account**, which opens the step, is the danger button at rest. `client/lib/theme.ts` gains `dangerText`, `danger` and `dangerTint` from core, and `theme.test.ts` checks the red words at 4.5:1 on every ground and on the tint over each.
- **The session model test** (`sessions.prop.itest.ts`) now makes accounts with real hashes, and adds password changes, deletions, revokes through `DELETE /api/sessions/:id` and **Sign out all other devices** through its route.

### Commit 8: email through the strict egress port

- **Settings.** Section 2's email settings arrive with their checks, and `hasEmail()` in `server/config.ts` says whether a server has email. `SMTP_USER` and `SMTP_PASSWORD` are capped at 1,000 characters, and `SMTP_FROM` is kept in `normalizeEmail()`'s form. `DEV_MAIL_DIR` is not in `docker-compose.server.yml`, since production refuses it, and without `SMTP_FROM` its emails come from `hoard@example.com`.
- **`DEV_MAIL_DIR`'s files** are JSON files of nodemailer's message fields, not raw messages: a raw message's quoted-printable encoding breaks a long link across lines, and the browser tests read links from these files.
- **`emailConfirmed` stays null** in `GET /api/account` until commit 9, which brings confirmation and the banner that reads it, where commit 4's notes have it change here. Changing `readAccount()` now would collide with the callers that commits 6 and 7 add beside this commit.
- **`signup-mode open`** works on a server with email from this commit, since the admin command now asks `hasEmail()`. Open sign-up's routes arrive in commit 9.
- **No app instance makes a queue yet.** No route of this commit queues mail, so `buildApp()` is unchanged. Commit 9 makes the queue with its routes, calls `dropAccount()` after `deleteAccount()` commits and closes the queue on shutdown.
- **The address HMAC is the caller's.** The queue takes `addressKey` as a parameter, so `mail:to` counts an address with the same HMAC as `signin:addr`, which commit 6 builds beside this commit. Commit 9 passes that one. The tests pass one of their own.
- **One job shape for every email.** A job's `prepare` step runs in the worker's transaction. It calls `charge()` for the kind it sends before it locks any row, does its own writes, such as storing a link's token, and returns the email. The kind decides the lane, the budgets and the rule before the send, from one table in `server/mail/budgets.ts`, so no caller picks its own. A sign-up job may send "you already have an account" instead, and is charged for what it sends. A job that returns an email it did not charge, or about another account than the one it was queued for, fails.
- **The rule before the send is the transaction's last statement.** Section 5 has the worker read the account right before a send. Here that read locks the account's row and runs before the commit, and the send follows the commit. So a skip or a drop also rolls back the charge and the job's writes, and a deletion or an address change through another instance either commits first and stops the email, or waits for the commit.
- **`mail:to` covers invited sign-ups too.** Section 6 counts the mail "a request without a session can cause", and a sign-up that carries an invite is one, so its email takes `mail:to` beside `mail:invited`.
- **Log fields.** `email dropped` names its `reason` (`lane_full`, `closed`, `account_deleted`, `account_gone`, `address_changed`, `link_dead` or `nothing_to_send`), and `email skipped` the `limit` that was spent, as the key's family, as `rate limited` does. Appendix I lists neither. A relay's refusal logs `email failed` at warn with `responseCode` only. A job's own failure, such as a database error, logs `email failed` at error with `err`, which the logger cuts to its type, message and stack. A full lane logs at warn.
- **A deadline for the whole send.** Each send has 60 seconds in all, beside section 5's 10 seconds to connect and greet and 30 seconds of silence, since the silence limit alone lets a relay that sends a byte now and then hold the one worker.
- **More transport settings.** TLS asks for `SMTP_HOST` by name, EHLO names `PUBLIC_ORIGIN`'s host rather than the container's ID, and nodemailer's file and URL access are off. Development without squid connects to the relay directly, without the guarded lookup that the strict dispatcher's own direct path has: the operator names the relay, and production always goes through squid.
- **`-n` on squid's name lists.** Appendix C's two `dstdomain` lines gain `-n`. Without it squid looks up an IP address in reverse when no name matches, so a `CONNECT` to an address whose PTR record names the relay passed. `server/egress.itest.ts` shows the difference against the pinned image.
- **The strict list is empty in this commit.** The entrypoint writes an empty `strict-hosts`, and compose passes the egress service `SMTP_HOST` alone. `challenges.cloudflare.com`, `api.pwnedpasswords.com` and the two settings behind them arrive with commits 11 and 12.
- **The entrypoint** runs through `/bin/sh` from a read-only mount beside `squid.conf`, so the checkout needs no execute bit, and runs `entrypoint.sh` by name, as the image's `ENTRYPOINT` does. Compose passes the image's own command, which setting an entrypoint clears, and the script refuses to start without one. `HOARD_EGRESS_DIR` moves the lists for the unit tests, and compose never sets it.
- **The send through squid** runs the real `squid.conf` with only its two private-address denies taken out, since Docker gives the stub relay a private address, and runs the real file to show it refuses that relay. The stub is reached through a small TCP relay in a container of the same image, listening on 587. The test needs Docker and names its containers by `HOARD_DOCKER_PREFIX`.
- **`server/egress.ts`** keeps `proxyAgent()` and the strict dispatcher with its guarded direct path. `untilAborted()` and the public dispatcher wait for their callers.
- **`test-email`** needs no database, so it runs before the schema step. It sends through the server's own transport, charged to no budget, and on a failure prints what failed in its own words with the relay's code, never the relay's text, which can quote the address or the login, and exits 1. Its stderr line is `email sent` or `email failed` with `kind: "test"`.
- **nodemailer 10.5.0** is under MIT-0, as section 5 says, and ships its own types, so `@types/nodemailer` is not added. 10.6.0 was under 14 days old. undici is 8.12.4, RaccoonVTT's.
- **The forged `Host` clause** of section 11's Email row waits for commit 9's routes, the first that build a link from a request. Here every text takes the origin it is given and nothing from a request.
- **Test helpers** for mail (a stub SMTP server, a `CONNECT` proxy, a fake transport and a recording log) live in `server/fixtures/`, which the image leaves out, and the stub's certificate comes from the `openssl` command when the tests run.

### Commit 9: sign-up by email, open sign-up, confirmation and password reset

- **Settings.** `SIGNUPS_PER_IP_PER_DAY` and `SIGNUPS_PER_DAY` arrive here, as commit 2's notes say, with section 2's checks, and take digits only, so `1e3` or `5.0` stops the boot rather than reading as a number.
- **`mintResetLink(tx, accountId, minutes)` charges nothing itself.** In commit 8's job shape the job charges its budgets first in the worker's transaction, so the Forgot password job and the "you already have an account" job call `charge()` and then `mintResetLink()`, a skip still writes nothing, and the admin command calls it with no charge. It returns null when the account is gone, and a job then sends nothing.
- **The queue is a `buildApp()` part.** `buildApp()` makes the queue on a server with email, with the app's logger and the sign-in limits' address HMAC, and closes it, then the transport, when the app closes, so a shutdown drops what waits and waits for the send in flight before the pool ends. Tests pass a `transport` of their own, and `mailQueueOf(app)` gives them the queue.
- **Queued after the answer.** `answerThenQueue()` in `server/mail/jobs.ts` sends the answer, then queues the job on the response's `close` event, which follows the write, or a connection that dropped, so a route that decided to answer queues its job even if the client hung up.
- **The check route's answer.** `invite` is a boolean, whether a sign-up link carries an invite, so Finish signing up can say "Ask the person who invited you for a new invite." when its finish later meets `410 link_gone`, which the check itself cannot say. `purpose` is the kind of page (`signup`, `reset` or `confirm`), each the purposes its spending route takes. `confirm` takes `confirm` links alone until commit 10 adds `email_change` to it and to `POST /api/email/confirm`, so this commit's confirm page always uses the confirm link's words.
- **A `429` from sign-up, the finish and Forgot password names its budget** in `limit`: `signup:ip`, `signup:site`, `mail:ip` or `redeem:ip`, so the pages show Appendix F's different words for each. Each is the client address's or the server's own count, read before anything looks at the address typed, so the field says nothing about an account. The finish's `redeem:ip`, which Appendix F gives no words of its own, shows "Too many tries from your network. Try again in 4 minutes." with the wait.
- **The open sign-up limits are read before a link is sent** as well as at the finish, so a request they would refuse never costs an email, and the finish reads them, and `redeem:ip` for an invite, before the hash, as sign-up from an invite does, then takes them in its transaction. The mode is checked at both points, and at the finish before the hash and again in the transaction.
- **The finish checks the spent row against its read.** A sign-up link's row is never changed, only deleted, so the spend returning another invite than the read saw cannot happen, and it answers `410 link_gone` if it ever does.
- **The sign-up job checks the invite again** when it runs, and sends nothing for one that ended while the job waited, since its link could never make an account. A "you already have an account" or reset job whose account moved to another address since the lookup sends nothing too.
- **Confirmation links are not replaced.** Section 4.1's table voids one only by use and an address change, so **Send link** adds a link and older ones keep working. A job for an account whose address is already confirmed sends nothing.
- **Reset and confirmation work without email**, as section 3's table has them, so a link the admin command prints works on a server without SMTP settings. Forgot password and **Send link** exist only with email.
- **The notices.** A completed reset queues `password_reset` after its answer, and the password change, whose notice commit 7 left for the queue, queues `password_changed`. **Delete account** calls `dropAccount()` once its transaction commits. The admin command's `delete-account` runs in another process, where the worker's own read stops the mail.
- **`emailConfirmed`** comes from `readAccount(q, id, email)`, which every caller now passes whether the server has email, and stays null on a server without it, even for an address confirmed while it had SMTP.
- **The hourly cleanup** also deletes spent and expired email links (`pruneEmailLinks()`).
- **The boot line `sign-up mode`** (Appendix I) is written by `server/main.ts` once the app is built, with the stored and the effective mode, so `buildApp()` runs no query at build time.
- **`reset-link`** prints the link after "A link that sets a new password for bree@example.com, for 24 hours. Every device is signed out when it is used:", and writes `reset link made` with the account's ID to stderr, a line Appendix I does not list.
- **Turnstile on open sign-up** waits for commit 11: its place is a comment in `POST /api/sign-up`, after the open sign-up limits and before `mail:ip` and anything that reads the address.
- **Screens.** A link's token leaves the address bar as an invite does, by `#token=` on any page, and waits in memory, so a reload shows the link-gone words. Reset password leaves the address and the "Password saved" words for Sign in in memory, never in the address bar. The confirm banner sits at the top of the main column on every signed-in page. Each "sent" state replaces its form. Words Appendix F does not give, each a guess: "Checking your link…", the banner's "Your email address isn't confirmed yet. We'll send a link to bree@example.com.", **Back to Sign in** on Forgot password, **Back to Home** or **Sign in** after "Email confirmed.", and on Sign in, **Forgot password?** and, when sign-up is open, **Sign up**. `Notice` and `SignedInAlready` moved from Sign up to `client/components/Notice.tsx`, since Finish signing up shows them too.
- **The browser tests of a server with email** run it with `TRUST_CF_CONNECTING_IP=1`, and each page sends an address of its own in `CF-Connecting-IP`, so the file's requests count as many visitors and never meet the request limiter's 120 a minute for one address. Each test first clears what earlier runs on the database spent of those visitors' slow limits and of the server-wide sign-up and mail counts. `startServer()` and the tests' `admin()` take extra settings for `DEV_MAIL_DIR`.
- **Section 11 rows that wait for later commits.** Commit 10: the email change's same answer, its links in the token model and at every link route, its latch in Sessions, the change link at the confirm route, and the change link and old-address notice through the routes in Deletion. Commit 11: Turnstile, the challenge on sign-up, and 1,000 failures then the right password with a solved check. Commit 12: the breached-password check.

### Review round 1 fixes

The build's first review adopted every finding but one, which waits for milestone 2 (Appendix G). Where the fixes depart from what that review asked for, or add to it:

- **The `CF-Connecting-IP` warning** is one line per app instance, which is one per process, since `server/main.ts` builds one app. It is `CF-Connecting-IP ignored` at warn with `setting` (Appendix I), from the first request's logger, so it carries that request's ID and never the header's value.
- **Which reads skip the request limiter.** The review asked for `/healthz` to count. The limiter now exempts only routes marked as the build's files, a mark that `server/http/static.ts` sets on the routes `@fastify/static` adds while it registers, rather than every read outside `/api/`. So `/healthz`, the socket's path and any later route outside `/api/` count like the rest. A path no route matches, such as the app's own page at `/people`, never reaches the limiter, as before.
- **Invite sign-up's address check** runs in its own transaction under `SlowLimits.lockedDelay()`, the `signin:ip` key's advisory lock with the growing delay read again under it, and records the failure row before that transaction ends. The read before the password rules stays, so a client already slowed is refused before them. The second `email_taken`, from two tabs meeting the unique key, records without the lock, since it passed the locked check and a hash, which the hashing queue bounds. Commit 9 adds no route of that shape: the finish's `email_taken` comes only from a link mailed to that address, so it tells nobody about an address they do not hold.
- **A session's refresh** is shared by every call in one request, which all wait for its answer. When it finds the session rotated, ended or expired, the request holds no session from then on, so a later `lookup()` in the same request answers null too.
- **The sign-in count** replaces `setAccount()` with three calls in `client/lib/session.ts`: `signedIn()`, `signedOut(since)` and `accountChanged(account, since)`. A late `401 no_session` signs out only the sign-in its request began under. A `loadSession()` whose answer is about a sign-in that has ended asks again rather than staying on "Loading". Commit 9's pages use them too: Finish signing up signs in, the confirm banner's `401` and a reset of this device's own account sign out, and Confirm email's "confirmed" is an account change.
- **A password change that answers late signs out again** (D-261129-38). Its answer sets the rotated session's cookie, so one that arrives after this device signed out, or signed in again, leaves a live session behind a screen that shows none, since the sign-out went with the token the change replaced. The page sees the sign-in count moved and sends Sign out once more with that cookie, then shows the device signed out: after another sign-in, the answer's cookie has already taken the place of the newer one. The browser tests hold such answers outside the browser, since Playwright's `route.fetch()` stores an answer's cookies the moment it arrives.
- **The shared words** take any error. One that is no `ApiError`, such as an answer that is not JSON, reads as "Something went wrong. Try again in a moment.", not as a lost connection. Sign in's and Sign up's own refusals use them too, as do commit 9's pages, the email link check and the confirm banner, which keep their own words only for the limits Appendix F names.
- **The menu's keyboard order** also takes Tab past its last item on to what follows its button, and Shift+Tab before its first back to the button, and **Account** returns focus to the button as the page changes. A new window width now moves the menu with its button rather than closing it, so a full-page screenshot that resizes the window cannot close it.
- **After a device action** focus moves to the card's status line. Signing out one device has no outcome words, as before, so that line can be empty.
- **Focus on commit 9's pages** follows the same rule through `client/lib/outcomeFocus.ts`: an action whose outcome takes the place of its control, such as **Send reset link**, **Confirm**, **Try again**, a link refused at its step, **Sign out** on a sign-up page or **Save password**, which ends on Sign in, leaves focus on the outcome's words, or on the first field of the form that replaced the control. "Checking your link…" is not an outcome, so focus waits for what follows it. The outcome takes focus only when focus has fallen to the page, so focus a person moved meanwhile stays put.
- **A link's fragment** leaves the address bar by the whole address with the hash cleared, for `#token=` as for `#invite=`, so `/reset#token=` under a path such as `//evil.example/x` stays on this origin too.
- **The suggestion's live region** is in the page from the first render and hidden while empty, so the words are announced as they appear.
- **The short password check** before a password change uses `newPasswordTooShort()` and `NEW_PASSWORD_MIN`, now in `shared/accounts.ts`, which `server/auth/passwords.ts` reads, so the page and the rules count alike.
- **The slowed words for a sensitive change** without email end "...or ask the person who runs this server to reset your password." A server with email keeps Appendix F's "or use Forgot password."
- **The admin command's errors** name no address, `test-email`'s failure and commit 9's `reset-link` included: "No test email went out." before what failed. A command missing its address says "That command needs an email address." `sign-out` of an account with no devices now writes no stderr line, since `endSessions()` ended nothing.
- **`rate limited` from the slow limits** is written by `enforce()`, which now takes the limit's family and the request's logger, so no route can refuse without the line. `enforceNamed()`, which also names the budget in commit 9's answers, writes it the same way, and the families gain `signup:ip`, `signup:site`, `mail:ip` and `mail:account` (the confirm banner's **Send link**). `reauth failed` is written after the failure rows.
- **The boot line `sign-up mode`** reads email from `hasEmail()`, as the admin command's `signup-mode` does.

### Commit 10: email change

- **The change link names its kind.** It is `/confirm#change=<token>`, where Appendix B has `/confirm#token=`. Appendix F gives Confirm email different words for a confirmation link and a change link that no longer work, and the server answers every refused link with one `410 link_gone`, so only the link itself can say which kind it was. The fragment never reaches the server, and the page takes `#change=` out of the address bar as it does `#token=`. The check route and `POST /api/email/confirm` take both purposes for the `confirm` kind of page, as section 4.1 says.
- **`limit: "mail:account"` in the answer.** An email change refused by the account's own mail allowance answers `429` with `limit: "mail:account"`, through `enforceNamed()`, so the Account page shows the confirm banner's "You've asked for a lot of links. Try again in an hour." rather than the slowed words for too many current passwords, which Appendix F gives for every other `429` of a sensitive change. Only the account's own session reaches that budget, so the name tells nobody about another account. Without email the route reads no mail budget, since it sends no mail.
- **"Waiting for you to confirm" lives in the page's memory.** `GET /api/account` is unchanged. The server cannot say whether a change waits: a link is stored only for an address with no account, so an answer that showed it would tell a signed-in person which addresses have accounts, which section 4.8's same answer forbids. The words show from the change's `202` until the account reaches that address, a newer request, a sign-in or sign-out, or a reload.
- **A request to a taken address voids the older change links too**, as a newer request, and stores none, so a person who holds an older link sees it stop working whether or not the new address had an account. Section 4.6 does not say. The job reads whether the address is taken before its charge, without a lock, so it charges for the email it sends (rule 5), and then takes the account's lock and checks the epoch either way, so a taken email for a request whose epoch moved is not sent either.
- **The job stores a link only while the asking session is live.** Its insert selects the session's row, since `email_tokens.session_id` references it and a session that ended would fail the insert, and the account's row lock keeps the session from ending before the commit, as every end of a session takes it. A job whose session ended has nothing to send, rolls back, voided older links included, and logs `email dropped` with `nothing_to_send`. The worker's `link` recheck stays, and finds the link live. The taken email still goes after the asking session ends, by section 5's rule for mail with a fixed recipient. **Changed by round 3's H:** the job now checks the asking session under the account's lock before either branch, so a taken email for a session that has ended is dropped with `nothing_to_send` too, and sends nothing.
- **The tap's `409 email_taken` adds no `signin:ip` row**, as the finish's does not (round 1's notes): only the new address's mailbox holds the link, so the answer tells nobody else anything.
- **Without email**, the transaction takes `SlowLimits.lockedDelay()` on `signin:ip` first, then `lockForChange()`, then reads the address and records its failure row before it ends, so a burst of probes meets the delay after exactly 20 (round 1's item C). Two accounts racing to one address meet the unique key, and the loser records its row without the lock, as sign-up from an invite does. "Deletes the account's unused links" is read as every purpose. The answer's account is the moved one, unconfirmed, and this device keeps its token.
- **`spendAccountLink()` returns the asking session**, which the tap's `{allBut}` needs. A link whose session is gone is not spent, since `session_id` becomes null with it and the spend's rule needs a live session.
- **Log lines.** `email change requested` is written as the `202` goes out, since the route has no transaction. `email changed` is written after the tap's commit, and after the change without email. `sessions ended` has reason `email_change`.
- **Confirm email after a move** asks `GET /api/account` again (`reloadAccount()` in `client/lib/session.ts`), since only the server knows whether this device is the one that asked, which keeps its session at the new address, another device of the account, which is now signed out, or a device of another account.
- **Words Appendix F does not give**, each a guess: the fields "New email" and "Current password", "Email changed. Every other device is signed out." after a change without email, and **Back to Home** or **Sign in** after "Your account now uses this address." and after the taken words, as after "Email confirmed." A malformed or current address is refused in the page before any request, as a short new password is, since the server checks the current password before it can answer.
- **Status lines break anywhere**, in `client/components/Form.tsx`, since an email change's outcome names an address, which ran off a 320 px screen otherwise.
- **Tests.** `server/http/emailChange.itest.ts` holds the Email change row and this commit's parts of the Tokens, Sessions, Same time, Limits, Deletion and Logs rows. `TestHasher` gains `holdAnswers` and a queue size, so a burst's current-password checks can all answer at once and meet the address check together. The token model issues change links through the route, sends some to addresses with accounts, signs the asking device out and moves accounts to addresses it knows. A sign-up link to an address an account moved to still passes the check, and its finish answers `409`, so the model expects that. The session model gives each email change a spare session of the account to end.
- **Section 11 rows.** This commit covers the Email change row, the email change's part of Same answer, Same time, Tokens (the model and every token at every route), Sessions (the model and the latch), Deletion (the change link and the old-address notice through the routes and the admin command), CSRF, Logs, Flows end to end and Narrow screens. What waits is commit 9's list for commits 11 and 12.

### Commit 11: Turnstile

- **The trial of section 6 passed.** Cloudflare's script, loaded through the `hoard-turnstile` policy, runs under the app's CSP with `require-trusted-types-for 'script'` and `trusted-types hoard-turnstile`, with Cloudflare's test keys that pass, that ask for a click and that refuse, in Chrome 156, with no violation. So the widget stays in the page. The widget page of D-261129-26 is built anyway, as a fallback at run time, since section 11 tests a forced one: the loader moves the widget to it when Cloudflare's script does not load, does not start, throws as it renders, or breaks the page's policy (a `securitypolicyviolation` naming Cloudflare's host), and every later widget on that page goes there too. The app's pages therefore always carry `frame-src 'self'` with Turnstile. The widget page also ran the real script with the test keys and posted its token.
- **`trusted-types hoard-turnstile`** is in the policy only with Turnstile. Without it the policy had no `trusted-types` directive, as before, so section 6's "the CSP names it" applies to a server that has the check. Review round 3 adds `trusted-types 'none'` without it (SEC-15).
- **The widget page** is `client/turnstile.html`, a second entry of the Vite build (`vite.config.ts`), served from `dist/` at `/turnstile.html`. `registerSecurity()` gives that route its own policy, and without Turnstile it gets the app's, under which nothing from Cloudflare loads. The page reads the site key from `GET /api/config` itself, draws the widget at its frame's width, and posts `{source: "hoard-turnstile", kind, token}` to `location.origin`, which is `PUBLIC_ORIGIN`, since the page is served from it. The parent takes a message only when its origin is its own and its source is the frame it made, and only in that shape, with a token of at most 2,048 characters. The frame is 150 by 140 px for `compact` and the form's width by 65 px for `flexible`, so the page inside it picks the same size. Both policies are in `server/http/security.ts`, where the app's already was.
- **The strict dispatcher is the app's own.** `verifyTurnstile()` takes the dispatcher as a parameter, and `buildApp()` makes one with `createStrictEgress()` and closes it with the app, where RaccoonVTT's module builds and caches its own and has setters for tests. Tests pass a stand-in through `buildApp()`'s `strict`, as they pass a hasher. So development without squid connects through the guarded lookup of `server/egress.ts` rather than a plain `Agent`, and a CONNECT squid never answers fails at that dispatcher's 10 seconds, which `server/egress.test.ts` already shows.
- **`requireSolvedCheck()`** in `server/auth/turnstile.ts` turns a result into section 4.2's refusals: no token is `403 turnstile_required` before any call, a refused one `403 turnstile_failed`, and no answer `503 turnstile_unavailable` with one `turnstile unavailable` warn line. A token over 2,048 characters never reaches it: the routes' body schemas refuse it first, as `400 invalid_body`. `verifyTurnstile()` still counts one as failed, for a caller without a schema.
- **The challenge's count** is `SIGNIN_CHALLENGE` in `server/auth/budgets.ts`, 10 in an hour, read with `SlowLimits.window()` only on a server with Turnstile, after the client address's budgets and before the lookup. A sign-in it refuses records no `signin:ip` or `signin:addr` row, as RaccoonVTT's challenged join records none, since no password was checked, and has taken its `signin:try` slot. It logs `sign-in failed` with `reason: "challenge_failed"` and no `accountId`, since the lookup has not run. A token sent for an address that is not challenged goes nowhere and is not checked.
- **Open sign-up's check** sits where commit 9 left its place: after the mode and the open sign-up limits, so a client they refuse never costs a call to Cloudflare, and before `mail:ip`. The finish takes no check, since its link already came from the mailbox.
- **The client.** `useTurnstile(siteKey)` takes the site key from the config the app already holds, where RaccoonVTT's reads `GET /api/config` again. Its loader and the widget page's messages are in `client/lib/turnstile.ts`, without React, so the widget page's script stays small, and the forms' choices are in `client/lib/challenge.ts`, the shape of RaccoonVTT's `client/pages/joinChallenge.ts`. Sign in shows the check once the server asks for it, sends the sign-in again once the check gives a token after `turnstile_required`, and keeps the check for the page's life. Sign up shows it from the start for open sign-up without an invite, and **Send sign-up link** waits for its token. After each answer to a request that sent a token, the widget starts again, since a token works once.
- **Words Appendix F does not give**, each a guess: a refused token keeps the check's words and starts a fresh check, with focus on the words, a check that cannot load shows the "Check unavailable" words, the frame's title is "Cloudflare's check that you're a person", and the empty box waits without words while Cloudflare's script loads, where RaccoonVTT says "Loading the human check…".
- **Settings.** Each key is printable ASCII without a space, at most 256 characters, so a key pasted with a line break stops the boot, and no message names a value. The `egress` service gets `TURNSTILE_SITE_KEY`, which is public, and the entrypoint writes the fixed name `challenges.cloudflare.com`, never a value from the environment.
- **Test helpers.** The browser tests route Cloudflare's script to a stub of the widget's sizes that draws an iframe from Cloudflare's host. A stub that sets `innerHTML` forces the fallback. The server's siteverify call goes through a CONNECT proxy, as the strict port's would, to an HTTPS stub on the machine whose certificate the server trusts through `NODE_EXTRA_CA_CERTS`. `server/egress.itest.ts` shows squid allowing `challenges.cloudflare.com` on 443 only with the key set.
- **Files outside this commit's own**: `shared/apiErrors.ts` gains the three `turnstile_*` codes, `shared/turnstile.ts` (new) holds the policy's name and the widget page's path that the server and the client share, `server/http/deps.ts` gains `strict`, `server/auth/budgets.ts` gains `SIGNIN_CHALLENGE`, and `vite.config.ts` builds the widget page.

### Commit 12: the breached-password check

- **One check for every route that sets a password.** `requireNewPassword()` in `server/auth/pwned.ts` runs `newPasswordProblem()` first, so a password the length, list or context rules refuse is never looked up, then, with `PWNED_PASSWORDS=1`, the range lookup, and answers `400 password_rejected` with the reason. Finish signing up, sign-up from an invite, Reset password and the password change call it where they called the rules, before the hash: the password change after the current password's check, and sign-up from an invite before the address check.
- **The lookup key is the SHA-1 of the NFC form**, the form every password is counted, hashed and verified in, so a decomposed and a composed typing are one password at the API too. The suffix is compared in either case, and a line counted 0, which `Add-Padding: true` adds, is no match. An error status, a timeout of 5 seconds, a network failure and an answer over 256 KiB, far beyond a padded range's 1,000 lines, are all "did not answer", and the password is taken.
- **The dispatcher is the app's strict one**, as Turnstile's is (commit 11), so tests pass a stand-in for the API through `buildApp()`'s `strict`.
- **Log lines.** A lookup the API does not answer writes `breach check unavailable` at warn with nothing else (Appendix I). A refusal as `breached` writes no line, as the other password reasons write none.
- **Settings.** `PWNED_PASSWORDS` takes `0` or `1` and nothing else, as `TRUST_CF_CONNECTING_IP` does, and the egress entrypoint refuses anything else too, since it reads the same value to allow `api.pwnedpasswords.com`.
- **Test helpers.** `e2e/services.ts` serves the range API beside siteverify: every prefix answers with padding, and a password the test names answers with its suffix counted. The browser test shows Reset password's `breached` words at the four widths.
- **Files outside this commit's own**: `server/auth/passwords.ts`, whose `PasswordRejection` gains `breached`.

### Review round 2 fixes

The build's second review adopted every finding (D-261129-39 to 42). Where the fixes depart from what that review asked for, or add to it:

- **Security notices are queued at the change's commit**, through `afterCommit()`, for a password change, a reset and an email change's **Confirm**, whose notice goes to the address the account left. `afterCommit()` also runs when the commit's answer was lost, so such a change can send its notice without having committed. That costs a notice saying a change was made when it may not have been, and it beats losing one for a change that did commit. Every other email still goes through `answerThenQueue()`, which queues at once when the response is already closed: the anonymous flows, the confirm banner's **Send link** and the email change request. The tests (`server/http/hangUp.itest.ts`) send each request over a real socket and hold the route in a `preHandler` hook until that socket has closed, so the whole route runs after the hang-up, as it does when a client closes during a hash.
- **An invite's own budget** (D-261129-39) is `mail:invite:<invite>`, read by `POST /api/sign-up` after the invite and before `mail:ip`, so a request it refuses takes none of the client address's 20 an hour, and taken at the send after `mail:to` and before `mail:invited`. Its answer names it, and Sign up says "This invite has sent all the sign-up links it can today. Try again tomorrow, or ask the person who sent it.", words Appendix F now gives. A "you already have an account" email for a sign-up that carries an invite takes it too, since the invite caused it. `INVITED_PLACES`, half of `LANE_SIZE`, counts the invited jobs waiting in the protected lane, the running one apart, and one past it is dropped as `lane_full`.
- **`DEV_MAIL_DIR`'s folder and files** are made `0700` and `0600` whatever the umask, since the files hold live links. A folder that is already there keeps its own mode, since it is the developer's.
- **The cookie is set only when a token is minted** (D-261129-41), which departs from section 4.3: sign-in, both sign-ups and the password change's rotation set it, with `Max-Age=34560000`, 400 days, the most browsers keep. A read that slides the row's expiry sends no cookie, so `session()` and `requireSession()` no longer take the reply. The row's 180 days after last use still slide at most once a day and decide, so a device unused for 180 days is signed out as before, and one used every day keeps its session past the cookie's 400 days only until the browser drops the cookie, when it signs in again.
- **A rotated session's previous token** (D-261129-40) is kept in two new columns of `auth_sessions`, `previous_token_hash` and `rotated_at`, added by `alter table ... add column if not exists` with a partial index, and the format stays 1, since milestone 1 has not shipped. Only `DELETE /api/session` reads them, through `SessionStore.signOutTarget()`: the cookie's live session first, then a session rotated within 2 minutes whose previous hash the cookie holds and whose expiry is live. A second rotation replaces the kept hash. That read skips the memory of unknown tokens, since the request limiter's lookup has already put the previous token there. The browser test holds one tab's password change answer while another tab of the same browser signs out. The late-answer tests of round 1's D-261129-38 now age the rotation past 2 minutes first, so the second sign-out they check is still the one that ends the session.
- **The admin command's account commands** compare the account's address under its row lock with the one typed, and roll back on a mismatch with "No account uses that address.": `reset-link` checks the address `mintResetLink()` read under the lock, so the link and the voiding of the older ones go together, and `sign-out` and `delete-account` lock and check in `lockAtAddress()` before they act. The tests hold the row while the command waits on it and move the account under that lock. The server's routes that find an account by address already check what they act on: sign-in through the epoch, which every address change raises, and the mail jobs through the address `mintResetLink()` returns.
- **A second sign-out that fails** after a late password change (D-261129-38) leaves the device signed in on screen as the account whose rotated session the browser now holds, through `signOutFailed()` in `client/lib/session.ts`, which starts a new sign-in as `signedIn()` does. Every signed-in page then shows a box above itself, `client/components/SignOutFailed.tsx`, with "Signing out didn't finish, so this device is still signed in as bree@example.com." and the failure's shared words, which take focus, and **Sign out**, which tries again and goes to Sign in. The words are a guess, since Appendix F leaves them out. A sign-in or sign-out since it began wins, as for any late answer.
- **A link's outcome belongs to its link.** `useLinkOutcome()` in `client/lib/linkFragment.ts` keeps Confirm email's outcome, for a confirmation link and an email change link alike, and Sign up's "Check your email" with the link they came from. Dropping the spent secret keeps the outcome, and any other link opened in the tab, which changes only the hash, clears it, so the page checks the new link. Every capture makes a new secret object, so even the same link opened again counts as new.
- **Reset password on a device signed in to another account** says the password was saved in place, through the sign-up pages' signed-in notice with its own words, which Appendix F now gives, and leaves no hint for Sign in. Its **Sign out** leaves the hint as it signs out and goes on to Sign in, so the address and "Password saved." show only on a device that ends up signed out. A device signed in to the account whose password it reset, or to none, goes on to Sign in as before.
- **Refused link words.** Reset password's no longer names a lifetime: "This link no longer works. Each link works once, until it expires.", since the page cannot tell an emailed link of 30 minutes from the admin command's of 24 hours. An email change link's words drop their lifetime too, for one rule across the refused links whose kind sets no single lifetime in the reader's mind: "This link no longer works. Each link works once, until it expires, and only while you stay signed in on the device that asked." Sign-up and confirmation links, which always last 24 hours, keep theirs. Appendix F has the new words.
- **Signing out one device** now says "That device is signed out." in the status line that takes focus, which round 1's notes left empty. It says "Signed out" in the button's place since the page became one card of lines, and those words take the focus.
- **Finish signing up and Reset password** show the link's address as text that breaks anywhere above the form, as Confirm email does, and keep the read-only `username` field below it for password managers, so a long address shows twice on those two screens.
- **Docs.** Section 5 now says nodemailer is MIT-0, and commit 8's item cites section 5. Section 4.8 records the bucket split as a second accepted channel with its cost (D-261129-42), and the assurance case's account-check claim names both channels. Section 14 gains D-261129-39 to 42, and the status line says every commit is built.
- **Section 11 rows.** These fixes add to the Same time row (a hang-up before the answer), the Sessions row (the previous token and the cookie), the Limits row (an invite's own budget and half the protected lane), the Email row (the development mail folder's modes), the Admin command row (an account that moves while a command waits), and the Flows end to end and Narrow screens rows (the still-signed-in box, a new link in the same tab, a reset for another account).

### Review round 3 fixes

The build's third review adopted every finding (D-261129-43 and 44). Where the fixes depart from what that review asked for, or add to it:

- **The teardown flake** (L). Every integration test makes its pools with `testPool()` in `server/itesting.ts`, whose `error` listener lets only 57P01 pass and throws anything else, as a pool with no listener would. `drop()` polls `pg_stat_activity` for the database's backends for up to 5 seconds, then drops without `force`, so a connection a test truly left open fails the drop where it is. Postgres's own `DROP DATABASE` also waits a few seconds for other sessions, so a mutant that removes the poll survives the helper's tests. The poll stays, since Postgres's documentation does not promise that wait. The browser tests' pools are left as they are: they reach the long-lived database the run is given, which nothing drops or ends.
- **Mail to an address a member chose** (G, D-261129-43). `POST /api/account/email` reads `mail:dest:<hmac>` and `mail:changes` right after `mail:account`, before the current-password check, so a refusal spends none of the account's checks, and names the budget in its `429`. The Account page says "That address has had a lot of email from this server lately. Try again in 40 minutes." under the new address's field, or "This server has sent all the email change links it can for now. Try again in 40 minutes.", words Appendix F now gives, each a guess. The send charges `mail:account`, then `mail:dest`, then `mail:changes`, for the link and the "address taken" email alike. The confirm banner's **Send link** goes to the account's own address and keeps `mail:account` alone. The browser tests clear `mail:changes` with the other server-wide counts, since their runs share one database.
- **The asking session** (H) is checked in `voidEmailChangeLinks()`, under the account's row lock and before anything is deleted, so both of the job's branches start from that one check. `mintEmailChangeLink()`'s insert still checks the session, though the lock keeps it live.
- **The notices' 25 places** (OPUS-23, D-261129-44) are `NOTICE_PLACES` in `server/mail/budgets.ts`. Any protected job that is not a notice, a member's own link, an email change's mail or an invited sign-up's, is dropped as `lane_full` once 75 wait in the lane, and invited sign-ups still hold at most 50.
- **A breach answer** (ASTRA-17) counts only when every line that is not blank is 35 hex characters, a colon and a count, and there is at least one. Anything else, an empty answer included, is unavailable, with the warn line.
- **Turnstile's `remoteip`** (SEC-14) goes only with `TRUST_CF_CONNECTING_IP=1`, through `turnstileRemoteIp()`, a departure from RaccoonVTT that Appendix D now lists.
- **`trusted-types 'none'`** (SEC-15) is in the app's policy without Turnstile, and a browser test shows a page then cannot make a policy, a `default` one included.
- **The replaced token's 2 minutes** (SEC-13, under D-261129-40). Whoever holds a copy of the token a password change replaced can sign the rotated session out for those 2 minutes, a thief who stole the cookie included. It is a nuisance and only that: it signs out, and nothing else. It is the cost of D-261129-40, accepted.
- **A failed sign-out on every page** (I). The signed-out shell shows `SignOutFailed` above Sign up, Finish signing up, Forgot password, Reset password and Confirm email when the session holds a failed sign-out. Sign in sends a device that is signed in on to where it was headed, which shows the box as before. The box takes a `place`, the column or the campaign shell, for its margins.
- **A stale link answer** (J). A page reads the link's secret as it sends, and `linkStillOpen()` in `client/lib/linkFragment.ts` checks it when the answer comes. Only then does the page drop the secret, show an outcome or error words, or navigate. What the answer did to the session still applies, since it is true whatever the tab shows: a finished sign-up signs the device in, so Finish signing up then shows the signed-in notice, a reset of this device's own account signs it out, and a confirmation updates the account. `useLinkOutcome()`'s setter takes the link the request read, and each link's form is keyed by its token, so a new link gets a fresh form rather than one still waiting. Round 4's M keys it by the link's opening instead, so the same link opened again does too. Sign up from an invite on a server without email follows the same rule.
- **The check's start** (K, ASTRA-15). `START_MS` in `client/lib/turnstile.ts` is 10 seconds for the script's load and 10 for the widget page, which now posts `ready` once it has drawn the widget, and any message from it ends that wait. A script that never answers on the app's page moves the widget to the widget page, as a failed load did, so the unavailable words come after both waits, about 20 seconds. **Try again** stands in the check's place once it has failed, takes the unavailable words away and moves focus to the check's own words. A page that once fell back keeps using the widget page, so its **Try again** draws there.
- **The widget's width** (ASTRA-16) is watched with a `ResizeObserver`. Crossing 300 px draws a new widget, in the page or as a new widget page, keyed by its size, and drops the old widget's token, since that widget can no longer say when the token expires. No test shows the token's drop, so a mutant without it survives.
- **The waiting line** (OPUS-24). A successful password change on the Account page also takes away "Check your email at new@example.com to finish.", since that link no longer works either.
- **Docs.** Commit 8's item says MIT-0, and commit 11's says an overlong token answers `400 invalid_body` at the route and that round 3 adds `trusted-types 'none'` (OPUS-25). Section 6's table gains `mail:dest` and `mail:changes`, section 5 the notices' places, and section 14 D-261129-43 and 44.
- **Section 11 rows.** These fixes add to the Limits row (a recipient's and the server's budgets for email change mail, the notices' places), the Same answer row (the asking session checked before anything is voided, and the budgets alike for both outcomes), Turnstile in the page and Narrow screens (a check that cannot start, Try again, and a width that changes), Flows end to end (a failed sign-out on a signed-out page, a stale link answer, the waiting line after a password change), the Email change row (an older link left by a request whose session ended) and the Password rules row (a breach answer that is not range rows). The integration helpers have their own tests, `server/itesting.itest.ts`.

### Review round 4 fixes

The build's fourth review adopted every finding. Where the fixes depart from what that review asked for, or add to it:

- **The same link opened again** (M). Each link the tab opens gets a number of its own, `opened` on the secret in `client/lib/linkFragment.ts`, counted by the tab. `linkStillOpen()` compares it, `useLinkCheck()` and Sign up's invite check run again when it changes, and Confirm email, Reset password, Finish signing up and both Sign up forms are keyed by it, so the same link opened while its first opening's answer is on its way gets a fresh check and a fresh form. That answer then leaves the page alone, as a different link's would. Every such answer also clears the form's busy state, since open sign-up's form stays on screen when a link of another kind opens over it. The key alone adds nothing the check does not: the check shows "Checking your link…" in the form's place, which unmounts it, so a mutant that keys by the token again survives. Both stay, as the review asked. The other pages' forms always unmount on a new opening, so removing their busy clear survives too.
- **Answers about part of the account** (ASTRA-20). A confirmation's answer marks the address confirmed only while the account on screen still has it, through `addressConfirmed()` in `client/lib/session.ts`, and never writes the account the page held when it asked. The same class reached two more answers: a name change's and a move's without email each wrote the whole account the server returned, which could put back an older address or name that an answer landing first had changed. Both now set only their own fields, through `accountFieldsChanged()`. A password change's answer still writes the whole account, since nothing in it changes with a password. It could put back a name changed while it was on its way only if the server read the account before the name change committed and answered after it, which no browser test can arrange: holding its answer leaves the browser with the old token, which can only sign out.
- **A password change voids an email change still on its way** (ASTRA-21). `linksVoided` in `client/pages/Account.tsx` counts this device's password changes, beside `asked`, since an email change's `202` can land after the page has gone. A `202` that lands after one shows neither "Waiting for you to confirm" nor "Check your email", on the page or after a visit elsewhere.
- **One account's notices** (OPUS-28, under D-261129-44). `ACCOUNT_NOTICE_PLACES` in `server/mail/budgets.ts` is 3, which [Follow-up SEC-17](#follow-up-sec-17) replaces with `NOTICE_PLACES_PER_KIND`, one place for each kind. A fourth notice for an account while 3 wait, the one being sent apart, is dropped as `lane_full`, as the invited sign-ups' cap does, so `email dropped` names no new reason. The random queue test gains bursts of one account's notices, since its other events reached 3 waiting notices in none of its runs.
- **The email change caps can hold email changes for an hour** (SEC-16, under D-261129-43). About 20 accounts asking for 5 email changes an hour each spend `mail:changes`, and every member's email change then answers `429` for up to an hour. One account can also spend `mail:dest` for an address it guesses another member will move to. Only members can do either, and no notice or other link is held. It is the same trade as the other server-wide caps, and is accepted.
- **Docs** (ASTRA-22). Commit 10's item on the taken email says round 3's H changed it, round 3's item on a stale link answer says round 4 keys the forms by the link's opening, and section 5 gives one account's 3 notices.
- **Section 11 rows.** These fixes add to Flows end to end (the same link opened again at Confirm email, Reset password, Finish signing up and both Sign up forms, an open sign-up form under a link of another kind, a confirmation that lands after a move, a name change and a move that land late, and an email change answer that lands after a password change) and to the Limits row (one account's waiting notices, in the queue's tests and its random sequences).

### Follow-up SEC-17

Round 5's security review found that an account thief could keep the "email changed" notice from the old address. All three kinds of notice shared `notice:<account>` and one account's 3 waiting places, so 10 password changes in an hour, or 3 waiting while the relay stalls, left the email change's notice skipped or dropped. The fix covers every pair of kinds, not only the email change's:

- **A budget for each kind.** The key is `notice:<kind>:<account>`, at 10 an hour each, in `KIND_RULES` in `server/mail/budgets.ts`. The review asked for `notice:email_changed:<account>` alone. The password change's and the reset's notices get their own too, so neither can spend the other's either. One account can now have 30 notices an hour sent, 10 of each kind. The skipped line's `limit` stays `notice`, since its `kind` already says which.
- **One waiting place for each kind.** `NOTICE_PLACES_PER_KIND` is 1 and replaces `ACCOUNT_NOTICE_PLACES`, so one account still holds at most 3 places. A second email change while the first one's notice waits drops its own notice, the one to the address the first change moved to, since one notice of a kind already tells the owner to look. While the first change's notice to the account's original address waits, it is the one that stays, since the lane keeps its order. That drop is accepted: a waiting notice of a kind drops a later one of that kind even to another address, so a thief's email change made while the owner's earlier notice still waits sends no notice of its own, and the owner's waiting one still tells them to look.
- **Tests.** `server/mail/queue.itest.ts` checks each kind's key, that no number of an account's notices of the other two kinds keeps a notice of one kind out of the lane or spends its budget, and the one place for each kind. The random queue test's bursts now mix kinds, and its model caps each kind on its own. Each test fails with a shared key, a shared cap of 3, a cap of 2 for each kind, or the review's own fix with the two password notices still sharing a key.
- **Section 11 rows.** This adds to the Limits row.

## Appendix A. Measured numbers

- **The common-password list at 15 characters:** of its 10,001 entries, one has 15 or more characters (`films+pic+galeries`), counted with `awk 'length($0)>=15'` over `core/server/common-passwords.txt` without its header.
- **argon2id at m=19456, t=2, p=1:** 5.8 ms a verify one at a time, and 285 verifies a second two at a time, on an Apple M5 Pro with Node 26.12.1 (the repository pins 24) and `@node-rs/argon2` 2.2.2. The two-wide queue therefore bounds the whole server to about 1.0 million password checks an hour. A slower server allows fewer.
- **One /64 under `signin:ip`:** a simulation of RaccoonVTT's growing delay, with a guesser that retries the moment it may, gives 88, 86, 62 and 87 guesses in its first four hours, about 80 an hour.
- **The word list's cut (D-261129-18):** a word of RaccoonVTT's 1,595 stays only if it is in no file of RaccoonVTT's `shared/srd/` at `d2768be0258d` (all 31, tests included) and is in Webster's Second International (`/usr/share/dict/web2` on macOS and BSD, public domain). The files are read with `git show`, lowercased, and split at every character that is not `a` to `z`, so underscores and digits split words too, which is `tr 'A-Z' 'a-z' | tr -cs 'a-z' '\n'`. The first test cuts 362 words and the second 32 more, such as `tiefling`, `barkskin` and `bracers`, which leaves 1,201 words of 3 to 8 letters. Commit 3 commits the 394 cut words as `shared/words-cut.txt`, with the rule and that command in its header, and rewrites the copied header of `shared/words.ts` to say that no SRD names remain.
- **Worked example without Turnstile:** a guesser holding 1,000 /64s reaches about 80,000 guesses an hour at one account, under the queue's million, and `signin:try` caps each /64 at 100 an hour whatever the result. A five-word suggestion from 1,201 words has about 2^51 choices, and even the queue's whole rate needs about 143,000 years to try half of them. A 15-character password made of one repeated letter falls in the first guesses, which is the case D-261129-16 refuses. With Turnstile, each guess after the typed address's tenth in an hour needs a solved check.

## Appendix B. Email texts

Each email names the server's host (`hoard.example.com` below) and ends with "Raccoon Hoard at hoard.example.com". Subjects first, then bodies.

- **Finish signing up for Raccoon Hoard:** "Someone asked to sign up at hoard.example.com with this address. To finish, open this link within 24 hours: https://hoard.example.com/welcome#token=... If it wasn't you, ignore this email. No account is made until the link is opened."
- **You already have a Raccoon Hoard account:** "Someone asked to sign up at hoard.example.com with this address, which already has an account. Sign in: https://hoard.example.com/signin. Forgot your password? This link sets a new one within 30 minutes: https://hoard.example.com/reset#token=... If it wasn't you, ignore this email. Your account is unchanged." For an account linked to the sign-in provider, the middle says "Forgot your password, or never set one? This link sets one within 30 minutes, and unlinks {name}:".
- **Reset your Raccoon Hoard password:** "Open this link within 30 minutes to set a new password: https://hoard.example.com/reset#token=... Every device is signed out when you do, and you then sign in with the new password. If you didn't ask, ignore this email."
- **Confirm your email for Raccoon Hoard:** "Open this link within 24 hours and tap Confirm to confirm this address: https://hoard.example.com/confirm#token=..."
- **Confirm your new email for Raccoon Hoard:** "Someone asked to move a Raccoon Hoard account at hoard.example.com to this address. Open this link and tap Confirm: https://hoard.example.com/confirm#token=... It works for 24 hours, while you stay signed in on the device that asked. If it wasn't you, ignore this email and nothing changes."
- **This address already has a Raccoon Hoard account:** "Someone asked to move another account at hoard.example.com to this address, but it already has one, so nothing changed."
- **Your Raccoon Hoard password was changed:** "Every other device was signed out. If this wasn't you, reset your password: https://hoard.example.com/forgot"
- **Your Raccoon Hoard password was reset:** "Every device was signed out. If this wasn't you, reset it again: https://hoard.example.com/forgot"
- **Your Raccoon Hoard email was changed**, to the old address: "The account that used this address now uses another one, and every other device was signed out. If this wasn't you, contact the person who runs hoard.example.com."
- **Your Raccoon Hoard account has a new way to sign in** ([sso.md](sso.md#32-linking-and-unlinking)): "It was linked to {name}, which can now open it. If this wasn't you, reset your password, which also unlinks {name}: https://hoard.example.com/forgot"
- **Your Raccoon Hoard account lost a way to sign in:** "Signing in with {name} no longer opens it, and every other device was signed out. If this wasn't you, reset your password: https://hoard.example.com/forgot"
- **Test email from Raccoon Hoard:** "The SMTP settings on hoard.example.com work."

## Appendix C. Egress proxy lines

`docker/squid.conf` gains these, after the two private-address denies and before `http_access deny CONNECT !SSL_ports`, since that line would otherwise refuse ports 465 and 587:

```
acl smtp_host dstdomain "/run/hoard-egress/smtp-host"
acl smtp_ports port 465 587
acl strict_hosts dstdomain "/run/hoard-egress/strict-hosts"
http_access allow strict_port CONNECT smtp_host smtp_ports
# ...the existing denies of non-443 CONNECT and of plain http...
http_access allow strict_port strict_hosts
```

`docker/egress-entrypoint.sh`, mounted read-only and set as the `egress` service's entrypoint, checks `SMTP_HOST` against the pattern config.ts uses and refuses to start on anything else, so a newline cannot add a line to squid's lists and a leading dot cannot widen one. It writes `SMTP_HOST` to `smtp-host`, `challenges.cloudflare.com` to `strict-hosts` when `TURNSTILE_SITE_KEY` is set and `api.pwnedpasswords.com` when `PWNED_PASSWORDS=1`, all on the `/run` tmpfs, then runs the image's own entrypoint. Compose passes the egress service those three values and no secret. Commit 8 checks against the pinned squid image that an empty list file matches nothing and that the image's entrypoint path is the one the script runs.

## Appendix D. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Identity | A session holds grants per room, and a password per room | A session belongs to an account | Hoard has accounts with a role per campaign |
| Session table | `sessions`, with `user_agent` and `purpose` | `auth_sessions`, with `user_id` and `device_label` | exploration.md's table name, play sessions get their own later, and the Personal data section lists a device label only |
| Cookie | `__Host-rvtt`, `rvtt` | `__Host-hoard`, `hoard` | Cookies ignore ports, so both apps on `localhost` must not share a name |
| Password rules | 8 characters, three-word suggestion | 15 after NFC, five-word suggestion, context words (D-261129-16) | NIST 800-63B rev 4 for a password as the only factor, and the assurance case's NFC count |
| Failure key | `fail:<room>:<ip>`, per room and address | `signin:ip:<ip>`, across every account at an address | One address spraying many accounts is held as one. One person's typos at a shared address slow every account's sign-in there, which the free 20 in 10 minutes keeps rare |
| Under-attack challenge | Per room, at 20 wrong passwords an hour | Per typed address, at 10 an hour | The assurance case's number, and per account would show which addresses have accounts (D-261129-20) |
| Successful sign-ins | 30 an hour per address and 60 per room | 30 an hour per address, every attempt 100 an hour, and at most 50 sessions per account | Each new session starts a fresh request bucket, and rows would otherwise grow without bound |
| Email | None | nodemailer through the strict port on 465 and 587 | Confirmation and resets |
| Admin command | `scripts/admin.ts`, room commands | `server/admin.ts`, account commands | The image carries `server/` and leaves `scripts/` out |
| Turnstile loader | No Trusted Types | A `hoard-turnstile` policy | Hoard's CSP requires Trusted Types (D-261129-26) |
| Turnstile `remoteip` | Always `clientIp()` | Only with `TRUST_CF_CONNECTING_IP=1` | Without it the socket address is the front end's, often a private one, which Cloudflare would compare with the visitor's |
| Caching | `no-store` route by route | `no-store` on every `/api/` answer | Every API answer carries account or campaign data |
| Re-authentication | None | `checkCurrentPassword()` with its own limit | Sensitive changes need the current password |
| Open creation | Rooms open to anyone, with limits | Sign-up invite only by default, the mode set by the admin command | J's decision, and a server without SMTP is never open |

## Appendix E. Files copied from RaccoonVTT

Each comes from `d2768be0258d`, and its header names that commit and the source path.

| Hoard file | From | What changes |
| --- | --- | --- |
| `server/auth/clientIp.ts`, `ipKey.ts`, `device.ts`, `tx.ts` | `server/auth/` | Nothing but comments |
| `server/auth/ratelimit.ts` | `server/auth/ratelimit.ts` | `registerRequestLimits` with its rate headers off, and from `SlowLimits` only the window, record, growing delay and prune, with `reserve()` added. Room, ask, display, log and receipt limits are dropped, and Hoard's keys added |
| `server/auth/sessions.ts` | `server/auth/sessions.ts` | Sessions belong to an account, store a device label, and lose ask tokens, display sessions and promotion |
| `server/auth/http.ts` | `server/auth/http.ts` | `HttpError`, `enforce`, `parseBody` and the error handler only |
| `server/auth/turnstile.ts` | `server/auth/turnstile.ts` | Nothing but config names |
| `client/components/Turnstile.tsx` | the same path | The loader sets the script's URL through the `hoard-turnstile` Trusted Types policy, and the widget renders `compact` in a container under 300 px |
| `server/egress.ts` | `server/assets/egress.ts` | `proxyAgent()` and the strict dispatcher only, until images by URL need the rest |
| `server/printable.ts` | `server/printable.ts` | Nothing |
| `server/admin.ts` | `scripts/admin.ts` | The shape (usage, flags, prompts, exit codes) only. The commands are Hoard's |
| `shared/passphrase.ts`, `shared/words.ts` | the same paths | Five words, and the list without its SRD names (D-261129-18) |

## Appendix F. Screen states and words

Each screen's primary action is in bold. Every screen can also meet `429 busy` ("The server is busy. Try again in a moment.") and a lost connection ("Can't reach the server. Check your connection and try again."). A password field with a rule broken shows its reason's words:

| Reason | Words |
| --- | --- |
| `too_short` | "Use at least 15 characters." |
| `too_long` | "Use at most 128 characters." |
| `too_common` | "That password is too common or too simple to guess. Pick another." |
| `too_personal` | "Don't use your email address or your name in your password." |
| `breached` | "That password has turned up in a data breach. Pick another." |

| Screen | Primary action | States, with their words |
| --- | --- | --- |
| Sign in | **Sign in** | Wrong: "That email and password don't match. Check both and try again." Slowed: "Too many tries from your network. Try again in 4 minutes." Check needed: the widget, with "Confirm you're a person to sign in with this address." Check unavailable: "The check that keeps out bots isn't answering. Try again in a minute.", with **Try again** in the check's place when it could not load |
| Sign up, with email | **Send sign-up link** | Invite gone: "This invite no longer works. Ask the person who sent it for a new one." Needs an invite: "You need an invite to sign up here." Closed: "This server isn't taking new accounts." Slowed: "Too many sign-ups from your network today. Try again tomorrow.", or for the server's own limit "This server has taken all the sign-ups it can today. Try again tomorrow.", or for mail "Too many emails from your network. Try again in an hour.", or for an invite's own mail "This invite has sent all the sign-up links it can today. Try again tomorrow, or ask the person who sent it." Check needed and unavailable, as on Sign in, with "Confirm you're a person to sign up." Sent: "Check your email at bree@example.com for the next step." |
| Sign up, without email | **Create account** | Invite gone and closed, as above. Taken: "That email already has an account." with **Sign in**. Slowed: "Too many tries from your network. Try again in 4 minutes." Each password reason |
| Finish signing up | **Create account** | Link gone: "This link no longer works. Each link works once, for 24 hours." with **Start again**, or for a link that carried an invite, "Ask the person who invited you for a new invite." Invite gone, as above. Taken: "That email already has an account." with **Sign in**. Slowed, as for sign-ups. Each password reason |
| Forgot password | **Send reset link** | Sent: "If an account uses that address, we sent a link. It works for 30 minutes." Slowed, as for mail. No email on this server: "This server can't send email. Ask the person who runs it to reset your password." |
| Reset password | **Save password** | Saved: on **Sign in**, "Password saved. Every device is signed out. Sign in with your new password." Saved on a device signed in to another account, in place: "Password saved. Every device signed in as bree@example.com is signed out. This device is still signed in as Corin (corin@example.com). To sign in as bree@example.com, sign out first." with **Sign out**, which goes on to Sign in as above, and **Back to Home**. Link gone: "This link no longer works. Each link works once, until it expires." with **Send a new link**. Each password reason |
| Confirm email | **Confirm** | Confirmed: "Email confirmed." Moved: "Your account now uses this address." Taken: "This address already has an account, so it can't be added to yours." Link gone, for a confirm link: "This link no longer works. Each link works once, for 24 hours." For a change link: "This link no longer works. Each link works once, until it expires, and only while you stay signed in on the device that asked." |
| Account | One per area: **Save** (name), **Change password**, **Change email**, and **Delete my account** in Delete account's confirm step | The email shows "Only you and the person who runs this server see this", and while a change waits, "Waiting for you to confirm new@example.com." Wrong current password: "That isn't your current password." Slowed, for a sensitive change: "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or use Forgot password." Slowed, for an email change's mail: the account's own as on the confirm banner, the new address's under its field, "That address has had a lot of email from this server lately. Try again in 40 minutes.", and the server's, "This server has sent all the email change links it can for now. Try again in 40 minutes." Change sent: "Check your email at new@example.com to finish." Taken, without email: "That email already has an account." Same address: "That's already your email address." Password changed: "Password changed. Every other device is signed out." A device signed out from Signed-in devices: "Signed out" in the button's place. Delete says "This deletes your account and signs out every device. This can't be undone." |
| Confirm banner | **Send link** | Sent: "Check your email for the link." Slowed: "You've asked for a lot of links. Try again in an hour." |

The account words, beside ux-pass.md's glossary:

| Say | Not |
| --- | --- |
| Sign in, Sign up, Sign out | Log in, login, register |
| Invite | Invitation, code, token |
| The person who runs this server | Admin, operator, owner |
| Forgot password, Reset password | Recover account |

## Appendix G. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Campaign invites (milestone 2) | The sign-up flows of section 4.2 carry a campaign invite as they carry a sign-up invite, through a new nullable column on `email_tokens`, and the mode table says which modes let one make an account |
| The confirmation gate (milestone 2 on) | Each gated route adds the check of section 4.5, and `email_unconfirmed` joins `shared/apiErrors.ts` with its first route |
| Roles and row-level security (milestone 2) | The account tables are not campaign-scoped and stay outside it. The actor for campaign rows comes from the session's `user_id` |
| Deleting an account in campaigns (milestones 2, 3 and 6) | `deleteAccount()` gains the only-DM refusal, the membership removal, and deleting "only me" notes and the Journal |
| WebSockets (milestone 5) | `endSessions()` closes the ended sessions' sockets after commit |
| Download my data and backups (milestone 10) | The account part is `/api/account` and the devices list. `deleteAccount()` is where the deletion record beside the backups is written |
| Single sign-on ([sso.md](sso.md)) | A sign-in and an account made with the provider call `startSession()`. `users.password_hash` allows null, and `authorizeChange()`, in front of `checkCurrentPassword()`, then takes a fresh sign-in at the provider instead. A reset removes the account's link. With `OIDC_PASSWORD_LOGIN=false` every route that takes or sets a password to get in is off but the reset, which signs its browser in. The trip to the provider needs no `SameSite=Lax` cookie, since the page it returns to finishes it with a request of its own |
| Discord and passkeys (v1) | A sign-in by either calls `startSession()`. `authorizeChange()` is the one place a second way to confirm a sensitive change goes. Discord's state cookie is the only `SameSite=Lax` cookie, and a Discord identity links only from a signed-in session |
| Demo mode (v1) | A setting that forces sign-up closed and email off. Its temporary accounts need `users.email` and `password_hash` to allow null, which `alter table ... alter column ... drop not null` does idempotently |
| The admin page and suspension (later) | `users.suspended_at` arrives there, and suspension calls `endSessions()` |
| Display names other members see (milestone 2) | A display name shown to other members needs a visible character. Today's rule refuses control and format characters only, so a name of fillers such as U+3164 or U+2800, or of lone combining marks, reads as blank. The rule needs care: default ignorables, `White_Space`, lone marks and the braille blank, since a letter or symbol test alone still passes U+3164 and U+2800 (D-261129-36) |

## Appendix H. Error codes

| Code | Status | When |
| --- | --- | --- |
| `no_session` | 401 | A route that needs a session has none, or its session ended during the request |
| `invalid_body` | 400 | A body fails its schema, with `field` |
| `wrong_sign_in` | 401 | Sign-in with a wrong password or an unknown address, one code for both |
| `wrong_password` | 403 | The current password on a sensitive change is wrong, or changed during the request |
| `password_rejected` | 400 | A new password breaks a rule, with `reason`: `too_short`, `too_long`, `too_common`, `too_personal` or `breached` |
| `rate_limited` | 429 | A slow or request limit |
| `busy` | 429 | The hashing queue is full |
| `turnstile_required`, `turnstile_failed` | 403 | A check is needed, or Cloudflare refused it |
| `turnstile_unavailable` | 503 | Cloudflare did not answer, so the request fails closed |
| `invite_gone` | 410 | A sign-up invite that is unknown, expired, used up or revoked, one code for all four |
| `link_gone` | 410 | An email link that is unknown, used, expired, voided or for another purpose, one code for all |
| `signup_closed` | 403 | The sign-up mode does not let this request make an account |
| `email_taken` | 409 | Without email, where section 4.8 accepts that the answer shows it, and wherever a write to `users.email` meets its unique key (rule 4 of section 4.9) |
| `password_login_off` | 403 | A route that takes or sets a password to get in, on a server where only the sign-in provider does ([sso.md](sso.md#34-with-passwords-off)) |
| `sso_...` | 400 to 503 | A trip to the sign-in provider, its question or its answer ([sso.md](sso.md#4-routes)) |

## Appendix I. Log lines

| Message | Fields |
| --- | --- |
| `signed in`, `signed out` | `accountId`, `sessionId`, and for the first `method`, `password` or `sso` |
| `sign-in failed` | `accountId` when the address matches one, never the address typed, and `reason` (`wrong_password`, `no_password`, `no_account`, `challenge_failed`, `epoch_moved`) |
| `sessions ended` | `accountId`, `count`, `reason` (section 4.4) |
| `account created` | `accountId`, `inviteId` or `open: true` |
| `email queued`, `email sent`, `email skipped`, `email dropped`, `email failed` | `kind`, `accountId` when known, and for a failure the SMTP response code |
| `password changed`, `password reset`, `email confirmed`, `email change requested`, `email changed`, `name changed` | `accountId` |
| `account deleted` | `accountId`, `by` (`self` or `owner`) |
| `rate limited` | `limit`, the key's family (such as `signin:ip`), never the key. Written by the request limiter and by every slow limit's refusal |
| `reauth failed` | `accountId`, `reason: "wrong_password"`: a wrong current password on a sensitive change |
| `CF-Connecting-IP ignored` | warn, with `setting: "TRUST_CF_CONNECTING_IP"`, once per process: the first request that carries the header while the setting is `0` |
| `turnstile unavailable`, `breach check unavailable` | warn, with nothing else |
| `sign-up mode` | at boot: the stored and the effective mode |
| `sso linked`, `sso unlinked`, `account recovered` | `accountId` |
| `sso confirmed` | `accountId`, and `change`, `password`, `email` or `delete` |
| `sso failed` | `reason`, from the list in [server/sso/oidc.ts](../../server/sso/oidc.ts), and with it the `hosts` the settings do not name or the `providerIssuer` as the provider spells it, or the `cause` a request got no answer for, by its code ([sso.md](sso.md#8-limits-and-logs)) |
