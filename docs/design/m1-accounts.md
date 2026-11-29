# Milestone 1: accounts

Status: draft for review, 2026-11-29. Nothing here is built yet. It builds on milestone 0 (`main` at `21d05ca43d38`) and raccoon-core v0.2.0.

[build-plan.md](build-plan.md) gives the milestone as "Sign-up (invite only by default, open or closed by setting), sign-in, sessions, the password rules, email when SMTP is set, confirmation and resets, the admin command, rate limits and optional Turnstile, account deletion". The features come from [mvp.md section 1](mvp.md#1-accounts-campaigns-and-security). The rules that bind them are the [assurance case](../assurance-case.md#requirements-for-hoards-own-features)'s sections Accounts and sign-in, Sessions, Rate limits, Email confirmation and reset tokens, the sign-up parts of Invites, The owner's access, Personal data and Logs. RaccoonVTT's access code at `d2768be0258d` is the model, and [Appendix D](#appendix-d-departures-from-raccoonvtt) lists every place this design departs from it. Section 14 holds the questions this note cannot settle, and everything above it follows each recommendation there.

## Scope

- **In:** accounts (an email address, a display name and a password), sign-up from a sign-up invite or by open sign-up, sign-in, sign-out, the list of signed-in devices, **Sign out everywhere**, password change, email change (question 3), display name change, **Delete account**, email confirmation, **Forgot password** and reset, SMTP through the egress proxy, the admin command, the request and slow limits, Turnstile and the optional breached-password check.
- **Out**, each with the hook it needs in section 10: campaign invites, roles and row-level security (milestone 2), WebSockets closing when a session ends (milestone 5), **Download my data** (milestone 10), Sign in with Discord, passkeys and demo mode (v1), and the admin page with suspension (later).
- **Fixed by J:** sign-up is invite only by default, and the owner can make it open, which needs SMTP, or closed. Passwords of 15 to 128 characters checked against the common-password list, with the breached-password check off by default. Hashed session tokens in `__Host-` cookies, and argon2id behind a bounded queue. Slow limits kept in Postgres, and Turnstile optional and failing closed. The same answer whether or not an address has an account, and a challenge, never a lockout, for an account under attack. The owner's first account from a sign-up invite made with the admin command. With SMTP, a confirmed address before the gated actions, and a reset link that works for 30 minutes. A list of signed-in devices that signs any of them out. **Sign out everywhere** and a password change sign out every other device. **Delete account** needs the current password.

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
  email text not null unique,             -- trimmed and lowercased, ASCII only, at most 254
  email_confirmed_at timestamptz,         -- set only by a link, so always null on a server without SMTP
  display_name text not null,
  password_hash text not null,            -- argon2id PHC string of the password's NFC form
  password_epoch int not null default 1,  -- raised by every password change, which voids every reset and email change link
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
create index if not exists auth_sessions_user on auth_sessions (user_id);

create table if not exists signup_invites (
  id uuid primary key,
  token_hash bytea not null unique,
  note text,                              -- the owner's own label, shown only by the admin command
  max_uses int not null check (max_uses between 1 and 50),
  uses int not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create table if not exists email_tokens (
  token_hash bytea primary key,
  purpose text not null check (purpose in ('signup', 'confirm', 'reset', 'email_change')),
  email text not null,                    -- where the link went, and the only address it can prove
  user_id uuid references users on delete cascade,
  password_epoch int,
  signup_invite_id uuid references signup_invites on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  check ((purpose = 'signup') = (user_id is null)),
  check ((purpose in ('reset', 'email_change')) = (password_epoch is not null))
);
create index if not exists email_tokens_user on email_tokens (user_id, purpose);
create index if not exists email_tokens_email on email_tokens (email, purpose);

create table if not exists rate_events (key text not null, at timestamptz not null);
create index if not exists rate_events_key_at on rate_events (key, at);
```

Only ASCII addresses are taken, so `unique` on the lowercased text needs no collation rules. IDs are UUID version 4 from `randomUUID()` (development.md, Random IDs). If question 3 drops email change, `'email_change'` leaves the check before the table ships, since a check on a created table cannot change through an edit to its create statement.

Never stored: a session token, email link token or invite token in plain form, a password in any form but its argon2id hash, the user agent (the Personal data section lists a session as a device label and its last use), an email body or link (the mail queue is memory only, section 5), a Turnstile token, an email address inside `rate_events` (an HMAC stands in, section 6), and the SMTP password (environment only). Client addresses appear only in `rate_events` keys, which are deleted after a day, and in request logs.

## 2. Settings

`server/config.ts` gains these, checked at boot like the rest. A server has email when `SMTP_HOST` or `DEV_MAIL_DIR` is set.

| Variable | Default | Check |
| --- | --- | --- |
| `TRUST_CF_CONNECTING_IP` | `0` | `0` or `1`, as in RaccoonVTT |
| `SIGNUPS_PER_IP_PER_DAY` | `5` | 1 to 1,000 |
| `SIGNUPS_PER_DAY` | `50` | 1 to 100,000 |
| `SMTP_HOST` | unset | A DNS name of lowercase letters, digits, dots and hyphens, at most 253 characters, never an IP literal, since TLS checks the certificate against the name and the proxy allows it by name |
| `SMTP_PORT` | `587` | `465` (TLS from the start) or `587` (STARTTLS, required) |
| `SMTP_USER`, `SMTP_PASSWORD` | unset | Both or neither |
| `SMTP_FROM` | unset | An address, required with `SMTP_HOST` |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | unset | Both or neither |
| `PWNED_PASSWORDS` | `0` | `0` or `1`. `1` turns on the breached-password check |
| `DEV_MAIL_DIR` | unset | Development and tests only, refused in production and beside `SMTP_HOST`. Each email becomes a file there instead of being sent |

The sign-up mode is not a setting. It lives in `server_settings`, set by the admin command, and the server reads it on each sign-up request. A server without email treats a stored `open` as `invite` and logs that at boot.

## 3. Routes

Every route is under `/api/` and answers `Cache-Control: no-store`. Every route that changes anything passes the scaffold's CSRF check (`Sec-Fetch-Site: same-origin`, or an exact `Origin`) and takes only `application/json`, sign-in and sign-up included, so another site cannot sign a visitor in. Every request also passes the everyday limiter of section 6. Bodies are zod schemas from `shared/accounts.ts`, which the client uses too. Routes marked "email" are registered only on a server with email, and `/api/sign-up/invite` only on one without, so a route that does not apply answers `404 not_found` and no code path on a server without email can try to send one.

| Route | Who | Body, then answer | Slow limits |
| --- | --- | --- | --- |
| `GET /api/config` | anyone | `{signup: "open" \| "invite" \| "closed", email, turnstileSiteKey}` | |
| `GET /api/account` | session | `{account}`: `{id, email, displayName, emailConfirmed}`, with `emailConfirmed` null without email | |
| `POST /api/sign-in` | anyone | `{email, password, turnstileToken?}`, then `200 {account}` and the cookie | `signin:ip`, `signin:addr` |
| `DELETE /api/session` | session | `204`, the cookie cleared, `Clear-Site-Data: "cache", "storage"` | |
| `POST /api/sign-up-invites/check` | anyone | `{invite}`, then `204` or `410 invite_gone` | |
| `POST /api/sign-up` | anyone, email | `{email, invite?, turnstileToken?}`, then `202 {}` | `mail:*`, `signup:*` without an invite |
| `POST /api/sign-up/finish` | link holder, email | `{token, displayName, password}`, then `201 {account}` and the cookie | `signup:*` or `redeem:ip` |
| `POST /api/sign-up/invite` | invite holder, no email | `{invite, email, displayName, password}`, then `201 {account}` and the cookie | `redeem:ip`, `signin:ip` |
| `POST /api/password/forgot` | anyone, email | `{email}`, then `202 {}` | `mail:*` |
| `POST /api/password/reset` | link holder | `{token, password}`, then `200 {account}` and the cookie | |
| `POST /api/email/confirm` | link holder | `{token}`, then `200 {email}` | |
| `POST /api/email/confirm/send` | session, email | `202 {}` | `mail:*` |
| `POST /api/account/name` | session | `{displayName}`, then `200 {account}` | |
| `POST /api/account/password` | session | `{password, newPassword}`, then `200 {account}` and a new cookie | `reauth`, `signin:ip` |
| `POST /api/account/email` | session | `{password, email}`, then `202 {}` with email or `200 {account}` without | `reauth`, `signin:ip`, `mail:*` |
| `DELETE /api/account` | session | `{password}`, then `204`, the cookie cleared, `Clear-Site-Data` | `reauth`, `signin:ip` |
| `GET /api/sessions` | session | `{sessions: [{id, device, createdAt, lastUsedAt, current}]}` | |
| `DELETE /api/sessions/:id` | session | `204`, or `404 not_found` for any session not the caller's | |
| `POST /api/sessions/sign-out-others` | session | `204` | |

`shared/apiErrors.ts` gains these codes. A `429` carries `Retry-After`.

| Code | Status | When |
| --- | --- | --- |
| `no_session` | 401 | A route that needs a session has none |
| `invalid_body` | 400 | A body fails its schema, with `field` |
| `wrong_sign_in` | 401 | Sign-in with a wrong password or an unknown address, one code for both |
| `wrong_password` | 403 | The current password on a sensitive change is wrong |
| `password_rejected` | 400 | A new password breaks a rule, with `reason`: `too_short`, `too_long`, `too_common`, `too_personal` or `breached` |
| `rate_limited` | 429 | A slow or request limit |
| `busy` | 429 | The hashing queue is full |
| `turnstile_required`, `turnstile_failed` | 403 | A check is needed, or Cloudflare refused it |
| `turnstile_unavailable` | 503 | Cloudflare did not answer, so the request fails closed |
| `invite_gone` | 410 | A sign-up invite that is unknown, expired, used up or revoked, one code for all four |
| `link_gone` | 410 | An email link that is unknown, used, expired or voided, one code for all |
| `signup_closed` | 403 | The sign-up mode does not let this request make an account |
| `email_taken` | 409 | Only where section 4.8 accepts that the answer shows it |

## 4. Flows

### 4.1 Tokens and links

Every token (session, email link, sign-up invite) is core's `randomToken()`: 32 random bytes as 43 base64url characters. Only `sha256` is stored. A link carries its token in the fragment (`/welcome#token=`, `/reset#token=`, `/confirm#token=`, `/signup#invite=`). The page reads it, removes it with `history.replaceState` before it renders, and posts it in a body, so it never reaches a request line, a `Referer` or a log. Links are built from `PUBLIC_ORIGIN`, never the `Host` header. A token that fails the shape check answers as an unknown one does.

| Purpose | Lifetime | Bound to | Voided by |
| --- | --- | --- | --- |
| `signup` | 24 hours | The address, and the invite when there is one | Use, a newer sign-up link to the same address, the invite ending |
| `confirm` | 24 hours | The account and the address | Use, the account's address changing |
| `reset` | 30 minutes (from the admin command, question 4) | The account and its password epoch | Use, any password change, a newer reset link |
| `email_change` | 24 hours | The account, its password epoch and the new address | Use, a newer change request, any password change |

A token is spent by one statement, which marks it used only while it is unused, unexpired and still current, and returns nothing otherwise. For `reset` and `email_change` that statement also requires `password_epoch` to equal the account's, so a password change or reset also kills a move to another address that someone else started with the old password. For `confirm` it requires the stored address to equal the account's.

### 4.2 Sign-up

| Mode | Sign-up invite | Campaign invite (milestone 2) | No invite |
| --- | --- | --- | --- |
| `invite` (the default) | Makes an account | Makes an account | `403 signup_closed` |
| `open` (needs email) | Makes an account | Makes an account | Makes an account, with the open sign-up limits and Turnstile when configured |
| `closed` | Makes an account (question 2) | Takes existing accounts only | `403 signup_closed` |

**With email**, sign-up starts from the address alone, and the account is made only from the emailed link (question 1). `POST /api/sign-up`:

| Case | Answer | Then, from the mail queue |
| --- | --- | --- |
| The invite is gone | `410 invite_gone` | Nothing |
| No invite, and the mode is not open | `403 signup_closed` | Nothing |
| No invite, open, over `SIGNUPS_PER_IP_PER_DAY` or `SIGNUPS_PER_DAY` | `429 rate_limited` | Nothing |
| No invite, open, Turnstile configured, and the check missing, refused or unreachable | `403 turnstile_required`, `403 turnstile_failed` or `503 turnstile_unavailable` | Nothing |
| Over the mail limit for the client address or the server | `429 rate_limited` | Nothing |
| A new address | `202 {}` | A sign-up link |
| An address with an account | `202 {}`, the same bytes | An email saying so, with a sign-in link and a reset link |
| An address that had 3 emails this hour | `202 {}`, the same bytes | Nothing, and a log line |

The invite is checked here but never spent, and its ID rides on the sign-up link. `POST /api/sign-up/finish` checks the password rules and hashes the password outside any transaction. Then one transaction spends the link, spends one use of the invite (`uses < max_uses`, not revoked, not expired) or, with no invite, checks that the mode is still open and takes the open sign-up limits under an advisory lock, as RaccoonVTT's room creation does. It inserts the account with `email_confirmed_at = now()`, inserts a session, and commits. A gone invite rolls it all back with `410 invite_gone`. An address that gained an account after the link went out answers `409 email_taken`, which only that mailbox's owner can see.

**Without email**, `POST /api/sign-up/invite` takes the invite, address, display name and password in one form and signs the person in at once. The address is never confirmed. In order: the invite (`410`), `redeem:ip`, the password rules, the address (`409 email_taken`), then the hash and one transaction that spends a use and inserts the account and its session.

A signed-in device that opens a sign-up page is told who it is signed in as, and to sign out to make another account.

### 4.3 Sign-in, sign-out and Sign out everywhere

`POST /api/sign-in` runs these steps in order:

1. The body: an address of at most 254 characters, a password of 1 to 128 code points (no other rule, since rules apply only to a new password), and a Turnstile token of at most 2,048 characters.
2. The client address's failure verdict (`429 rate_limited`).
3. When Turnstile is configured and the typed address has 10 or more failures in the last hour, a solved check (`403` or `503`). This comes before the hash, so a challenged guess never takes a place in the queue.
4. The account by address.
5. One verify of the NFC password in the hashing queue (`429 busy`): against the account's hash, or against a fixed hash made at boot when there is no account.
6. On failure: one `signin:ip` and one `signin:addr` row, a log line, and `401 wrong_sign_in`.
7. On success: one transaction deletes the session the request's cookie named, if any, and inserts a new one. The answer sets the cookie, so a session planted before sign-in is useless and a device never holds two.

The cookie is `__Host-hoard=<token>; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=15552000`, and `hoard` without `Secure` over plain `http://localhost`. A production server refuses to start with the development cookie. A session lasts 180 days after its last use: the row's expiry and the cookie's `Max-Age` slide at most once a day, and `last_seen_at` moves at most every 10 minutes, as in RaccoonVTT. A cookie that names no live session counts as none, and its miss is remembered for a minute, as RaccoonVTT does. That is safe here because a token becomes valid only when it is minted.

**Sign out** deletes the session, clears the cookie and sends `Clear-Site-Data: "cache", "storage"`. **Sign out everywhere** deletes every other session of the account and keeps this one (question 6).

### 4.4 Signed-in devices

`GET /api/sessions` lists the account's live sessions, most recent use first: the label stored at sign-in (RaccoonVTT's `deviceLabel()`), when it began, its last use and whether it is this device. `DELETE /api/sessions/:id` deletes one of the caller's other sessions. Any other ID, another account's included, answers `404 not_found`, as a missing one does. Every way a session ends (sign out, a revoke, Sign out everywhere, a password change, a reset, an email change, deletion and the admin command) goes through one function, `endSessions(tx, accountId, {except, reason})`, which logs the count and the reason.

### 4.5 Forgot password, reset and confirmation

**Forgot password** (email only) answers `202 {}` once the body and the mail limits pass. The queue then looks up the address. For an account it deletes the account's unused reset links, inserts a new one and sends it. For an unknown address it sends nothing, so the app never mails an address no account uses.

**Reset** reads the token's account without spending it, checks the new password's rules with that account's address and name, and hashes it. Then one transaction spends the token at the current epoch, writes the hash, raises `password_epoch`, ends every session of the account and inserts one for this device. The answer signs this device in, since the link proved the mailbox and the person has set the password in the same request, and the queue sends a notice to the address.

**Confirmation:** an account whose address is unconfirmed on a server with email gets a banner with **Send link** (`POST /api/email/confirm/send`). With question 1's sign-up, the only such accounts are those made before the server had SMTP. `POST /api/email/confirm` spends a `confirm` link and sets `email_confirmed_at`, or spends an `email_change` link (section 4.6). Opening a link confirms an address and never signs anyone in.

The gated actions (creating a campaign, making or redeeming a campaign invite, making a share link) arrive in later milestones, each with the same check: a server with email needs `email_confirmed_at`. A sign-up invite is redeemed only at sign-up, where the link has already proved the address.

### 4.6 Password, email and name changes, and Delete account

Every sensitive change runs one check, `checkCurrentPassword()`. It reads the account's `reauth` verdict and the client address's `signin:ip` verdict, then verifies the password in the hashing queue. A wrong password adds a row to both and answers `403 wrong_password`. The account's own limit is there so a stolen session cookie cannot try passwords without end from many addresses.

- **Password change:** the check, the new password's rules and its hash, then one transaction writes the hash, raises `password_epoch`, ends every other session and puts a new token in this session's row, as RaccoonVTT's `rotate()` does and as ASVS asks after re-authentication. The answer sets the new cookie, and with email the queue sends a notice.
- **Email change (question 3)**, with email: the check, then `202 {}`. The queue sends an `email_change` link to the new address, or, when that address has an account, an email saying it cannot be used. The account keeps its address until the link is opened. Opening it writes the new address as confirmed, ends every other session of the account and sends a notice to the old address. Without email: the check, then the address changes at once, unconfirmed, and every other session ends. An address in use answers `409 email_taken` and counts in `signin:ip`.
- **Display name:** 1 to 40 code points after trimming and NFC, with no control or format characters. No session ends.
- **Delete account:** the check, then one transaction runs `deleteAccount(tx, accountId)`. In this milestone that deletes the `users` row, and its sessions and email links go with it. The answer clears the cookie and sends `Clear-Site-Data`. It cannot be undone, because the assurance case asks that personal data go at once, so the screen says so instead of offering undo.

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

An invite is 1 use for 7 days by default, with 1 to 50 uses and 1 to 30 days allowed. The link is `PUBLIC_ORIGIN/signup#invite=<token>`, shown once and never stored. `signup-mode open` refuses without email in the command's own environment, which is the server's. `reset-link` works with or without SMTP and voids older reset links. Names and notes print through RaccoonVTT's `printable()`, so a display name cannot send escape sequences to the owner's terminal. `--no-schema` skips the schema run, as in RaccoonVTT. The owner's first account: run `invite`, open the link, sign up.

### 4.8 Same answers, same time

| Flow | What is the same for an address with and without an account | How the time stays the same |
| --- | --- | --- |
| Sign-in | `401 wrong_sign_in`, the same body and headers | One argon2id verify each, the fixed hash for an unknown address, and the same two failure rows |
| Sign-up with email | `202 {}` | Everything that depends on the address runs in the mail queue after the answer |
| Forgot password | `202 {}` | The same |
| Email change with email | `202 {}` | The same |
| Turnstile challenge | Counted per typed address, so an unknown address is challenged as a known one is | Before any lookup |
| Mail to one address | Over its 3 an hour, the answer is unchanged and nothing is sent | In the queue |
| Sign-up from an invite and email change, without email | Not hidden: `409 email_taken`, as the assurance case's Security decisions, item 3, accepts | Reaching it takes an invite or a session, and each answer counts in `signin:ip`, so probing slows after 20 |

The assurance case counts the challenge per account. Counting per account would itself show which addresses have accounts, so this design counts per typed address, which covers every account and every address without one.

## 5. Email

What is sent ([Appendix B](#appendix-b-email-texts) has the texts): the sign-up link, "you already have an account" with sign-in and reset links, the reset link, the confirmation link, the email change link or "this address is taken" to the new address, notices of a password change, a reset and an email change (to the old address), and the admin command's test email.

- **Transport:** nodemailer (MIT) SMTP with `proxy: EGRESS_STRICT_PROXY`, which tunnels through squid with `CONNECT`. Port 465 uses `secure: true`, and 587 uses `requireTLS: true`. Certificates are always checked. Its `logger` and `debug` are off, since its debug output holds the SMTP login. Connection and greeting time out after 10 seconds and the socket after 30. Development without squid connects directly, as RaccoonVTT's egress does.
- **Queue:** in memory, one email at a time and at most 100 waiting. A full queue drops the email and logs it. A restart drops what waits. A table in Postgres would survive a restart, but each link holds its token in plain form, which must never be stored.
- **Content:** plain text only, links from `PUBLIC_ORIGIN`, the server's host named in each email, and no text a person typed: no display name, no note. Plain-text mail clients turn anything shaped like a URL into a link, so a display name could otherwise become one. From is `Raccoon Hoard <SMTP_FROM>`.
- **Egress:** squid's strict port allows `CONNECT` to `SMTP_HOST` on ports 465 and 587 only. The same `.env` value reaches squid through a small entrypoint that checks the name and writes the proxy's host lists before squid starts, so the host is set in one place ([Appendix C](#appendix-c-egress-proxy-lines)).
- **Without email:** the email routes answer `404`, the **Forgot password** page says to ask the person who runs the server, the owner prints a link with `reset-link`, no address is ever confirmed and nothing is gated on it, and sign-up is never open. If SMTP is added later, accounts made before it are unconfirmed and see the banner (section 4.5).
- **Errors** are logged by kind, account ID and SMTP response code only. A relay's message can quote the address, as in `550 <bree@example.com>: rejected`.

## 6. Rate limits and Turnstile

One function, RaccoonVTT's `clientIp()`, gives the client address, and limits count it through `ipKey()`, which counts an IPv6 /64 as one. A typed address is counted as an HMAC-SHA256 under a key derived from `SECRET_KEY` with HKDF (`raccoon-hoard address key`), so `rate_events` never holds an address and a dictionary of addresses cannot be matched against it.

| Key | Counts | Limit | When reached |
| --- | --- | --- | --- |
| `s:<session>` (memory) | Requests with a live session, static files exempt | 600 a minute | `429` |
| `ip:<ip>` (memory) | Requests without one | 120 a minute | `429` |
| `signin:ip:<ip>` | Failed sign-ins, wrong current passwords, `email_taken` answers | 20 in 10 minutes free, then each retry waits 2^(n - 20) seconds after the latest, n counted over 15 minutes, up to 15 minutes | `429 rate_limited` |
| `signin:addr:<hmac>` | Failed sign-ins to the typed address, from all client addresses | 10 in a sliding hour | A solved check for each sign-in to it, when Turnstile is configured. Never a refusal |
| `reauth:<account>` | Wrong current passwords | As `signin:ip` | `429 rate_limited` |
| `signup:ip:<ip>`, `signup:site` | Accounts made by open sign-up | `SIGNUPS_PER_IP_PER_DAY` (5) and `SIGNUPS_PER_DAY` (50) a day | `429 rate_limited` |
| `redeem:ip:<ip>` | Accounts made from sign-up invites | 30 an hour | `429 rate_limited` |
| `mail:ip:<ip>`, `mail:site` | Requests that queue an email | 20 and 200 an hour | `429 rate_limited` |
| `mail:to:<hmac>` | Emails to one address | 3 an hour | The email is skipped, and the answer is unchanged |

Sign-ups from invites never count against `signup:site`, so a stranger filling it with open sign-ups cannot keep the owner's invitees out. Every window is at most a day, and rows older than a day are deleted hourly, with expired sessions, spent or expired email links, and invites that ended over 7 days ago. The slow limits live in Postgres, so a restart resets nothing.

**Turnstile** is RaccoonVTT's `verifyTurnstile()`: the token and the visitor's own `clientIp()` go to Cloudflare's siteverify through the strict egress port with an explicit dispatcher, for 10 seconds. A production server counts a token only when Cloudflare reports it solved on `PUBLIC_ORIGIN`'s host. No answer means `503 turnstile_unavailable`. It is asked for on open sign-up with no invite, and on each sign-in to a typed address over its 10 failures. Devices already signed in never see it. **Forgot password** does not ask, since the mail limits bound it and the assurance case asks for the check only in those two places. When it is configured, the CSP adds `https://challenges.cloudflare.com` to `script-src` and `frame-src`. Hoard's CSP has `require-trusted-types-for 'script'`, which RaccoonVTT's lacks, so the loader sets the script's URL through a Trusted Types policy, `hoard-turnstile`, that allows that one URL, and the CSP names it in `trusted-types`. Whether Cloudflare's script itself runs under Trusted Types is unproven, and commit 11 checks it with Cloudflare's test keys before merge. If it does not run, that goes back to the owner. Without Turnstile, the per-address limits and the hashing queue are the only bound on guessing one account's password, and docs/operations.md says so ([Appendix A](#appendix-a-measured-numbers) has the numbers).

The hashing queue is core's `PasswordHasher` at `DEFAULT_HASHING_QUEUE`: 2 hashes at once and 8 waiting, then `429 busy`. No transaction is held open across a hash.

**Breached-password check** (`PWNED_PASSWORDS=1`): a new password's SHA-1 prefix, 5 hex characters, goes to `https://api.pwnedpasswords.com/range/<prefix>` with `Add-Padding: true` through the strict port, for 5 seconds. A match refuses it as `breached`. If the API does not answer, the password is taken and the failure logged, since the check is an extra on top of the length and list rules, and failing closed would stop every sign-up and reset while the API is down.

## 7. Screens

They follow ux-pass.md section 2: one crest-yellow action per area, plain words, a single column on phones that stays at most 400 px wide on wider screens, 44 px targets and 16 px fields, and labels that never wrap. Each field has its `autocomplete` (`email`, `current-password`, `new-password`), email fields add `inputmode="email"` with no autocapitalize, and pasting and password managers work. An error shows under its field and in a status line that screen readers announce, and focus moves to the first error. Signed out, every app path shows **Sign in**, and after it the app returns to the path it came from only when that is a same-origin path (`shared/safeNext.ts`, which refuses `//`, `/\` and anything with a scheme).

| Screen | Path | Primary action | States beyond the form |
| --- | --- | --- | --- |
| Sign in | `/signin` | **Sign in** | Wrong ("That email and password don't match. Check both and try again."), slowed ("Too many tries from your network. Try again in 4 minutes."), check needed (the Turnstile widget, "Confirm you're a person to sign in to this account."), check unavailable, busy |
| Sign up | `/signup`, `/signup#invite=` | **Send sign-up link** with email, **Create account** without | Invite gone ("This invite no longer works. Ask the person who sent it for a new one."), needs an invite, closed, sent ("Check your email at bree@example.com for the next step."), taken (without email: "That email already has an account." with **Sign in**) |
| Finish signing up | `/welcome#token=` | **Create account** | Link gone, with **Start again** |
| Forgot password | `/forgot` | **Send reset link** | Sent ("If an account uses that address, we sent a link. It works for 30 minutes."), no email on this server |
| Reset password | `/reset#token=` | **Save password** | Saved (signed in, "Password saved. Every other device is signed out."), link gone, with **Send a new link** |
| Confirm email | `/confirm#token=` | None: it runs on open | Confirming, confirmed, link gone |
| Account | `/account` | One per area: **Save** (name), **Change password**, **Change email**, **Delete account** | The email shows "Only you and the person who runs this server see this". The devices list has **Sign out** on each other row and **Sign out everywhere** below it, all secondary. Delete says "This deletes your account and signs out every device. It can't be undone." |
| Confirm banner | the shell | **Send link** | Sent |

Every new password field has the hint "At least 15 characters. A few words in a row work well." and **Use a suggested password**, which fills the field with five words from RaccoonVTT's passphrase list (question 7) and shows it so it can be saved. The account screen opens from the header's menu, beside **Sign out**. The browser tests take each screen and state at 320, 360, 390 and 768 px and fail on any sideways overflow.

| Say | Not |
| --- | --- |
| Sign in, Sign up, Sign out | Log in, login, register |
| Signed-in devices (question 6) | Sessions, which the campaign index uses for play |
| Invite | Invitation, code, token |
| The person who runs this server | Admin, operator, owner |
| Forgot password, Reset password | Recover account |

## 8. Logs

Request lines stay as log.ts writes them: method, route pattern, status, time and client address, never a body, header, cookie or query. Fragments never reach the server. Every security event is one info line with IDs only:

| Message | Fields |
| --- | --- |
| `signed in`, `signed out` | `accountId`, `sessionId` |
| `sign-in failed` | `accountId` when the address matches one, never the address typed, and `reason` (`wrong_password`, `no_account`, `challenge_failed`) |
| `sessions ended` | `accountId`, `count`, `reason` (`sign_out_others`, `revoked`, `password_change`, `reset`, `email_change`, `deleted`, `admin`) |
| `account created` | `accountId`, `inviteId` or `open: true` |
| `email queued`, `email sent`, `email skipped`, `email dropped`, `email failed` | `kind`, `accountId` when known, and for a failure the SMTP response code |
| `password changed`, `password reset`, `email confirmed`, `email change requested`, `email changed`, `name changed` | `accountId` |
| `account deleted` | `accountId`, `by` (`self` or `owner`) |
| `rate limited` | `limit`, the key's family (such as `signin:ip`), never the key |
| `turnstile unavailable`, `breach check unavailable` | warn, with nothing else |
| `sign-up mode` | at boot: the stored and the effective mode |

No line holds a password, token, invite link, address, address HMAC, display name, SMTP setting or Turnstile token. log.ts's scrubbing of secret field names and of anything shaped like an address stays the backstop, not the defense. The admin command prints to its own terminal and writes one scrubbed line per action to stderr. Those lines never reach the server's log, so a lasting record of the owner's actions waits for the admin page.

## 9. Where the code comes from

**From core v0.2.0, unchanged:** `core/server/tokens.ts` (`randomToken`, `sha256`, `isToken`) and `core/server/passwords.ts` with its list (`PasswordHasher`, `BusyError`, `DEFAULT_HASHING_QUEUE`, `passwordProblem`). Core's `PASSWORD_MIN` is 8 and its length count skips NFC, so Hoard's `server/auth/passwords.ts` normalizes to NFC, refuses under 15 code points, then calls `passwordProblem()` for the 128 cap and the list, then applies question 5's rule.

**Copied from RaccoonVTT at `d2768be0258d`**, each file's header naming that commit and its source path: `clientIp.ts`, `ipKey.ts`, `device.ts`, `tx.ts`, `ratelimit.ts`, `sessions.ts`, `http.ts` and `turnstile.ts` from `server/auth/`, the strict part of `server/assets/egress.ts`, `server/printable.ts`, the shape of `scripts/admin.ts`, `shared/passphrase.ts` and `shared/words.ts`, and `client/components/Turnstile.tsx`. [Appendix E](#appendix-e-files-copied-from-raccoonvtt) says what changes in each.

**New:** accounts and `deleteAccount()`, email links and their flows, sign-up invites and the sign-up mode, the mailer and its queue, the address HMAC, the queue-after-answer pattern, the fixed-hash sign-in, the per-address challenge, `checkCurrentPassword()`, the account routes and screens, the client's small path router, `safeNext()`, and the egress entrypoint. New dependencies, at RaccoonVTT's versions where it has them and otherwise past the 14-day cooldown: `@fastify/cookie`, `@fastify/rate-limit`, `ipaddr.js`, `undici` and `nodemailer`.

**Candidates for raccoon-core later**, not edited here: the session store, `SlowLimits`, `clientIp()` and `ipKey()`, Turnstile, `tx.ts` and the egress dispatcher (already in core's design section 3), and from this milestone `deviceLabel()`, `printable()`, the passphrase generator, the mailer, and `passwordProblem()` taking its minimum as a parameter and normalizing to NFC (core rule 4 says budgets are parameters).

## 10. Hooks for later milestones

| Later work | Where it hooks in |
| --- | --- |
| Campaign invites (milestone 2) | The sign-up flows of section 4.2 carry a campaign invite as they carry a sign-up invite, through a new nullable column on `email_tokens`, and the mode table says which modes let one make an account |
| The confirmation gate (milestone 2 on) | Each gated route adds the check of section 4.5, and `email_unconfirmed` joins `shared/apiErrors.ts` with its first route |
| Roles and row-level security (milestone 2) | The account tables are not campaign-scoped and stay outside it. The actor for campaign rows comes from the session's `user_id` |
| Deleting an account in campaigns (milestones 2, 3 and 6) | `deleteAccount()` gains the only-DM refusal, the membership removal, and deleting "only me" notes and the Journal |
| WebSockets (milestone 5) | `endSessions()` closes the ended sessions' sockets after commit |
| Download my data and backups (milestone 10) | The account part is `/api/account` and the devices list. `deleteAccount()` is where the deletion record beside the backups is written |
| Discord and passkeys (v1) | A sign-in by either inserts an `auth_sessions` row as section 4.3 does. `checkCurrentPassword()` is the one place a second way to confirm a sensitive change goes. Discord's state cookie is the only `SameSite=Lax` cookie, and a Discord identity links only from a signed-in session |
| Demo mode (v1) | A setting that forces sign-up closed and email off. Its temporary accounts need `users.email` and `password_hash` to allow null, which `alter table ... alter column ... drop not null` does idempotently |
| The admin page and suspension (later) | `users.suspended_at` arrives there, and suspension calls `endSessions()` |

## 11. Tests

Unit tests are `*.test.ts`, integration tests on Postgres `*.itest.ts`, property tests `*.prop.test.ts` (or `*.prop.itest.ts` when they need Postgres) on a fixed seed, and browser tests `e2e/*.e2e.ts`.

| Requirement | Test | Suite |
| --- | --- | --- |
| Schema | Applies twice to a fresh database and once to milestone 0's, the format stays 1, and the checks refuse bad rows | integration |
| Settings | Each check of section 2 fails boot with its message, and production refuses `DEV_MAIL_DIR` and the development cookie | unit |
| Password rules | Code points after NFC (an emoji counts once, a decomposed `é` once), 14, 15, 128 and 129, the list in any case, question 5's rule | unit, property |
| Hashing queue | The eleventh sign-in at once answers `429 busy` before its lookup | integration |
| Same answer | Sign-in, sign-up, forgot password and email change give identical status, body and headers (less `Date`) for a known and an unknown address, over generated addresses in mixed case, with and without spaces, for live, unconfirmed and deleted accounts | property, integration |
| Same time | A counting hasher sees one verify for each sign-in, and a recording pool sees the same statements. The queued flows answer before their job runs (a latch holds the job). A coarse check: 40 interleaved real sign-ins, medians within 25 percent | integration |
| Tokens | Model-based: random issues, uses, password changes, newer requests and expiries (set in SQL). A link works at most once, never after it expires or is voided, a confirm link never confirms a later address, and two uses at once let one through | property, integration |
| Sessions | Model-based: random sign-ins on several devices, sign-outs, revokes, Sign out everywhere, password changes, resets, email changes and deletions leave exactly the model's sessions live. Only hashes are stored, a planted cookie is useless after sign-in, another account's session ID answers as a missing one, the expiry slides | property, integration |
| Limits | `signin:ip`'s free 20 and growing delays, the challenge at 10 for known and unknown addresses alike, 1,000 failures then the right password and a solved check still sign in, the sign-up, redeem and mail limits, a skipped email with an unchanged answer, counts that survive a new app on the same database, and pruning | integration |
| Request limiter | Counted by session or by address, classified by route so a percent-encoded path counts, static files exempt | integration |
| Turnstile | A stub dispatcher: solved, refused, a 5xx, a timeout and a network error (`503`), a wrong host in production, an overlong token. The CSP adds its hosts only when configured | unit, integration |
| Turnstile in the page | The widget loads under the CSP and Trusted Types with the script routed to a stub, and nothing loads without a key | browser |
| Email | The transport gets the strict proxy and TLS settings, every link uses `PUBLIC_ORIGIN` under a forged `Host`, every email is plain text with no display name, a full queue drops and logs, and nodemailer's logger is off | unit, integration |
| Egress | The entrypoint writes the host lists and refuses an `SMTP_HOST` with a space, a newline or a slash, and accepts exactly what config.ts accepts | unit |
| CSRF | Every new route that changes anything refuses `Sec-Fetch-Site: cross-site` and a wrong `Origin`, sign-in and sign-up included, and refuses `text/plain` | integration |
| Same-origin return | `safeNext()` on any string returns a path that resolves to `PUBLIC_ORIGIN` | property |
| Logs | Canary passwords, tokens, addresses, display names and SMTP credentials through every flow, a relay error quoting an address, and none of them in the captured log | integration |
| Admin command | Each command against a test database: an invite works for its uses then answers `invite_gone`, `signup-mode open` refuses without email, `reset-link` works once and voids older links, a display name with escape codes prints safely | integration |
| Flows end to end | The owner's invite, sign-up, sign-out, sign-in, a wrong password, two devices and signing one out, a password change ending the other, forgot and reset through `DEV_MAIL_DIR`, open sign-up, confirmation, and deletion. Each fragment is gone from the address bar before the first render | browser |
| Narrow screens | Every screen and state above at 320, 360, 390 and 768 px with no sideways overflow, 44 px targets, keyboard-only sign-in | browser |

## 12. Build plan

One commit per creation point. Each carries its tests, and updates FEATURES.md, docs/operations.md, `.env.example` and the assurance case's claims it makes true (from "must" to "does", with links) in the same commit. Commit 5, the first that a person can use, adds FEATURES.md, docs/operations.md and CONTRIBUTING.md's line that docs change with the feature.

1. `feat(db): tables for accounts, sessions, sign-up invites, email links and rate limits`
2. `feat(server): client address, request limits and slow limits kept in postgres`
3. `feat(auth): password rules for accounts and a suggested passphrase`
4. `feat(auth): sessions in a __Host- cookie, with sign-out`
5. `feat(admin): admin command for sign-up invites, the sign-up mode and accounts`
6. `feat(auth): sign up from an invite and sign in`, with the path router, the signed-out shell and both screens
7. `feat(account): account page with signed-in devices, password and name changes and delete account`
8. `feat(email): smtp settings and mail through the strict egress port`, with the queue, the mail limits, squid's lines and `test-email`
9. `feat(auth): sign-up by email, open sign-up, confirmation and password reset`, with `reset-link` and the screens
10. `feat(account): email change` (question 3)
11. `feat(auth): turnstile on open sign-up and on accounts under attack`
12. `feat(auth): optional breached-password check`

## 13. Choices the sources leave open

Where the sources leave room, the design chooses in these places, each explained where it is made: every flow that sends email answers before its address-dependent work, which the assurance case asks only of reset (4.8), the challenge counts per typed address (4.8), the mail queue stays in memory with no outbox table (5), a session keeps a device label rather than the user agent (1), sign-in replaces the cookie's old session and a password change gives this device a new token (4.3, 4.6), reset signs the device in while a confirmation link does not (4.5), routes that need email are absent without it (3), emails carry no typed text (5), wrong current passwords have a limit per account (4.6), Forgot password asks for no Turnstile check (6), the breached-password check fails open (6), the email link that moves an account dies with a password change (4.1), and the SMTP host reaches squid from the same `.env` value (5).

## 14. Open questions

1. **Sign-up with email: address first, or account first?** Recommended: address first. The form takes the address, and the account is made from the emailed link with its name and password, so nobody can make an account on someone else's address, and the answer is the same whether the address is new or taken. The other option makes the account at once, unconfirmed, and must still answer "Check your email" without signing in. That lets someone holding an invite, or anyone while sign-up is open, park an account on a stranger's address until a reset. Address first changes two things in the assurance case: no unconfirmed account is ever made while SMTP is set, so the 7-day deletion of unconfirmed accounts has nothing to delete, and accounts made before the server had SMTP are kept and asked to confirm, rather than deleted after 7 days.
2. **What closed means.** Recommended: only the owner's sign-up invites make accounts, and campaign invites take existing accounts only, so the owner can still add a friend. The other option: no new accounts at all, and the owner switches to invite only first.
3. **Email change in this milestone?** Recommended: yes. The mvp.md list leaves it out, but the assurance case gives its rules, and the links, notices and session ending it needs are built here anyway. Without it, a mistyped address on a server without SMTP can be fixed only in the database. The other option: leave it for later and drop commit 10.
4. **How long the admin command's reset link works.** Recommended: 24 hours, since the owner passes it on by hand, and it still works once and dies with any password change. The other option: 30 minutes, as an emailed one does.
5. **Personal words in passwords.** Only 1 of the list's 10,000 entries has 15 or more characters, so at 15 the list refuses almost nothing ([Appendix A](#appendix-a-measured-numbers)). NIST 800-63B rev 4 also asks for context words. Recommended: also refuse (`too_personal`) a password that, lowercased with spaces and punctuation removed, is the address, its part before the `@`, the display name, or `raccoonhoard`, or one character or one group of up to 4 characters repeated. The other option: the list alone, as decided.
6. **The names "Sessions" and "Sign out everywhere".** The campaign index already has **Sessions** for play, and **Sign out everywhere** keeps this device signed in, while ux-pass rule 6 asks that a label say what happens. Recommended: **Signed-in devices** and **Sign out all other devices**. The other option: keep mvp.md's names, with a line under the button saying this device stays signed in.
7. **The passphrase word list.** RaccoonVTT's list mixes SRD 5.2.1 names (CC BY 4.0) with common nouns. Shipping it now makes milestone 1 the first CC BY work, which per policies.md and CONTRIBUTING.md brings its credit and the About page forward from milestone 9. Recommended: copy the list without the SRD names and use five words. The other options: the whole list with its credit and the About page now, or random letters in groups, as RaccoonVTT's admin command makes its passwords.

## Appendix A. Measured numbers

- **The common-password list at 15 characters:** of its 10,000 entries, one has 15 or more characters (`films+pic+galeries`), counted with `awk 'length($0)>=15'` over `core/server/common-passwords.txt` without its header.
- **argon2id at m=19456, t=2, p=1:** 5.8 ms a verify one at a time, and 285 verifies a second two at a time, on an Apple M5 Pro with Node 26.12.1 (the repository pins 24) and `@node-rs/argon2` 2.2.2. The two-wide queue therefore bounds the whole server to about 1.0 million password checks an hour. A slower server allows fewer.
- **One /64 under `signin:ip`:** a simulation of RaccoonVTT's growing delay, with a guesser that retries the moment it may, gives 88, 86, 62 and 87 guesses in its first four hours, about 80 an hour.
- **Worked example without Turnstile:** a guesser holding 1,000 /64s reaches about 80,000 guesses an hour at one account, under the queue's million. If about 1,000 words remain once the SRD names are out, a five-word suggestion has about 2^50 choices, and even the queue's whole rate needs about 57,000 years to try half of them. A 15-character password made of one repeated letter falls in the first guesses, which is question 5's case. With Turnstile, each guess after the typed address's tenth in an hour needs a solved check.

## Appendix B. Email texts

Each email names the server's host (`hoard.example.com` below) and ends with "Raccoon Hoard at hoard.example.com". Subjects first, then bodies.

- **Finish signing up for Raccoon Hoard:** "Someone asked to sign up at hoard.example.com with this address. To finish, open this link within 24 hours: https://hoard.example.com/welcome#token=... If it wasn't you, ignore this email. No account is made until the link is opened."
- **You already have a Raccoon Hoard account:** "Someone asked to sign up at hoard.example.com with this address, which already has an account. Sign in: https://hoard.example.com/signin. Forgot your password? This link sets a new one within 30 minutes: https://hoard.example.com/reset#token=... If it wasn't you, ignore this email. Your account is unchanged."
- **Reset your Raccoon Hoard password:** "Open this link within 30 minutes to set a new password: https://hoard.example.com/reset#token=... Every other device is signed out when you do. If you didn't ask, ignore this email."
- **Confirm your email for Raccoon Hoard:** "Open this link within 24 hours to confirm this address: https://hoard.example.com/confirm#token=..."
- **Confirm your new email for Raccoon Hoard:** "Someone asked to move a Raccoon Hoard account at hoard.example.com to this address. Open this link within 24 hours to confirm it: https://hoard.example.com/confirm#token=... If it wasn't you, ignore this email."
- **This address already has a Raccoon Hoard account:** "Someone asked to move another account at hoard.example.com to this address, but it already has one, so nothing changed."
- **Your Raccoon Hoard password was changed** (or **was reset**): "Every other device was signed out. If this wasn't you, reset your password: https://hoard.example.com/forgot"
- **Your Raccoon Hoard email was changed**, to the old address: "The account that used this address now uses another one, and every other device was signed out. If this wasn't you, contact the person who runs hoard.example.com."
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

`docker/egress-entrypoint.sh`, mounted read-only and set as the `egress` service's entrypoint, checks `SMTP_HOST` against the pattern config.ts uses and refuses to start on anything else, so a newline cannot add a line to squid's lists. It writes `SMTP_HOST` to `smtp-host`, `challenges.cloudflare.com` to `strict-hosts` when `TURNSTILE_SITE_KEY` is set and `api.pwnedpasswords.com` when `PWNED_PASSWORDS=1`, all on the `/run` tmpfs, then runs the image's own entrypoint. Compose passes the egress service those three values and no secret. Commit 8 checks against the pinned squid image that an empty list file matches nothing and that the image's entrypoint path is the one the script runs.

## Appendix D. Departures from RaccoonVTT

| Area | RaccoonVTT | Hoard | Why |
| --- | --- | --- | --- |
| Identity | A session holds grants per room, and a password per room | A session belongs to an account | Hoard has accounts with a role per campaign |
| Session table | `sessions`, with `user_agent` and `purpose` | `auth_sessions`, with `user_id` and `device_label` | exploration.md's table name, play sessions get their own later, and the Personal data section lists a device label only |
| Cookie | `__Host-rvtt`, `rvtt` | `__Host-hoard`, `hoard` | Cookies ignore ports, so both apps on `localhost` must not share a name |
| Password rules | 8 characters, three-word suggestion | 15 after NFC, five-word suggestion, question 5's rule | NIST 800-63B rev 4 for a password as the only factor, and the assurance case's NFC count |
| Under-attack challenge | Per room, at 20 wrong passwords an hour | Per typed address, at 10 an hour | The assurance case's number, and per account would show which addresses have accounts |
| Email | None | nodemailer through the strict port on 465 and 587 | Confirmation and resets |
| Admin command | `scripts/admin.ts`, room commands | `server/admin.ts`, account commands | The image carries `server/` and leaves `scripts/` out |
| Turnstile loader | No Trusted Types | A `hoard-turnstile` policy | Hoard's CSP requires Trusted Types |
| Caching | `no-store` route by route | `no-store` on every `/api/` answer | Every API answer carries account or campaign data |
| Re-authentication | None | `checkCurrentPassword()` with its own limit | Sensitive changes need the current password |
| Open creation | Rooms open to anyone, with limits | Sign-up invite only by default, the mode set by the admin command | J's decision, and a server without SMTP is never open |

## Appendix E. Files copied from RaccoonVTT

Each comes from `d2768be0258d`, and its header names that commit and the source path.

| Hoard file | From | What changes |
| --- | --- | --- |
| `server/auth/clientIp.ts`, `ipKey.ts`, `device.ts`, `tx.ts` | `server/auth/` | Nothing but comments |
| `server/auth/ratelimit.ts` | `server/auth/ratelimit.ts` | `registerRequestLimits`, and from `SlowLimits` only the window, record, growing delay and prune. Room, ask, display, log and receipt limits are dropped, and Hoard's keys added |
| `server/auth/sessions.ts` | `server/auth/sessions.ts` | Sessions belong to an account, store a device label, and lose ask tokens, display sessions and promotion |
| `server/auth/http.ts` | `server/auth/http.ts` | `HttpError`, `enforce`, `parseBody` and the error handler only |
| `server/auth/turnstile.ts` | `server/auth/turnstile.ts` | Nothing but config names |
| `client/components/Turnstile.tsx` | the same path | The loader sets the script's URL through the `hoard-turnstile` Trusted Types policy |
| `server/egress.ts` | `server/assets/egress.ts` | `proxyAgent()` and the strict dispatcher only, until images by URL need the rest |
| `server/printable.ts` | `server/printable.ts` | Nothing |
| `server/admin.ts` | `scripts/admin.ts` | The shape (usage, flags, prompts, exit codes) only. The commands are Hoard's |
| `shared/passphrase.ts`, `shared/words.ts` | the same paths | Five words, and the list per question 7 |
