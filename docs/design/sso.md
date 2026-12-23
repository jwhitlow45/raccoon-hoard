# Single sign-on

Status: design, 2026-12-23, with round 1 of its review settled. It builds on milestone 1 ([m1-accounts.md](m1-accounts.md)) at `main` `dbc17fc0`.

A server's owner can add one OpenID Connect provider, such as Authelia, Pocket ID, authentik, Keycloak or Google, and people then sign in with it. Passwords stay the default and keep working beside it. The model is Zuke, another app of the same author: the same `OIDC_` settings, the same redirect path and the same protocol rules. This note says where Hoard differs, and section 12 gives the reasons. Nothing changes on a server that sets no `OIDC_ISSUER`.

## Scope

- **In:** signing in, accounts made with the provider, linking and unlinking in Account, accounts with no password, a fresh sign-in at the provider in place of the current password, and the egress proxy's way to the provider.
- **Out:** several providers at once, signing out at the provider, roles or campaigns from the provider's groups, refresh tokens, and any use of an access token but one read of userinfo. **Sign in with Discord** and passkeys stay [v1 items](mvp.md#1-accounts-campaigns-and-security) of their own.

## 1. Settings

| Setting | Value |
| --- | --- |
| `OIDC_ISSUER` | The provider's issuer, an `https://` address on port 443 with no query, kept and compared exactly as written. Unset turns single sign-on off |
| `OIDC_CLIENT_ID` | The client's ID at the provider |
| `OIDC_CLIENT_SECRET`, or `OIDC_CLIENT_SECRET_FILE` | The client's secret, or the path of a file that holds it. Neither for a public client |
| `OIDC_PROVIDER_NAME` | What the buttons call the provider, 1 to 40 characters. The issuer's host by default, whatever its length |
| `OIDC_AUTO_CREATE` | `true` lets a person with no invite make an account with the provider. `false` by default |
| `OIDC_PASSWORD_LOGIN` | `false` leaves the provider as the way in (section 3.4). `true` by default |
| `OIDC_HOSTS` | Other hosts the provider's own endpoints use, up to 8 DNS names with commas between them, as Google needs. Empty by default |
| `OIDC_ADDRESS` | The issuer host's private IPv4 address, for a provider on the local network. Empty by default |

The redirect address to register at the provider is `<PUBLIC_ORIGIN>/api/sso/callback`. The server refuses to start, and names the setting, when an issuer has no client ID, when both forms of the secret are set or the file cannot be read, when `OIDC_PASSWORD_LOGIN` is `false` without an issuer, and when a value is malformed. Without an issuer the other settings wait unread. Outside production, `http://127.0.0.1:<port>` also passes as an issuer, for tests and development.

## 2. Data model

`users.password_hash` loses its `not null`. Null means the account has no password. An older build still starts on the database, so its format stays 1, and it answers such an account's sign-in `401 wrong_sign_in`.

```sql
create table if not exists sso_identities (
  issuer text not null,                  -- OIDC_ISSUER, exactly as written
  subject text not null,                 -- the provider's `sub`, 1 to 255 characters
  user_id uuid not null unique references users on delete cascade,
  label text not null,                   -- what the provider calls the person, shown to them alone
  created_at timestamptz not null default now(),
  primary key (issuer, subject)
);

create table if not exists sso_flows (   -- a trip to the provider, then the question it ended on
  token_hash bytea primary key,          -- of the flow cookie's token
  kind text not null check (kind in ('sign_in', 'link', 'confirm')),
  change text check (change in ('password', 'email', 'delete')),
  session_id uuid references auth_sessions on delete cascade,
  user_id uuid references users on delete cascade,
  auth_epoch int,                        -- the account's, as the trip began
  issuer text, subject text, label text, -- whom the provider sent back, while the question waits
  email text,                            -- their address, when the provider verified it
  created_at timestamptz not null default now()
);

create table if not exists sso_proofs (  -- a fresh sign-in, in place of the current password
  token_hash bytea primary key,          -- of the proof cookie's token
  change text not null check (change in ('password', 'email', 'delete')),
  session_id uuid not null unique references auth_sessions on delete cascade,
  user_id uuid not null references users on delete cascade,
  auth_epoch int not null,
  created_at timestamptz not null default now()
);
```

Named checks keep a trip's columns in step: a sign-in names no session, a link and a confirm name a session, an account and an epoch, only a confirm names a change, and only a sign-in or a link waits on a question. A trip lasts 10 minutes, its question included, and a proof 5, by the database's clock. The hourly cleanup deletes older rows, and backups leave out both tables' rows, as they do sessions.

An account has one link (D-261223-507). A link at an earlier issuer counts for nothing and goes when a new one is saved. The label is the provider's `preferred_username`, else its `email`, `name` or `sub`, without control characters and cut at 200.

## 3. The trip

Every trip has the same three steps, whatever it is for.

1. **Start.** The page asks `POST /api/sso/start`. The server makes 32 random bytes, stores their SHA-256 in `sso_flows`, sets them in the flow cookie, and answers the provider's address. The trip's `state`, `nonce` and PKCE verifier are each an HMAC-SHA256 of a fixed word under those bytes, so the database holds none of them, and the verifier never reaches the page (D-261223-502). The page then notes in `sessionStorage` where to return to, goes to the address, and the person signs in there.
2. **Return.** The provider sends the browser to `GET /api/sso/callback`. This route reads no cookie and no row and asks the provider nothing. It answers `303` to `/sso`, with `code`, `state`, `iss` and `error` in the fragment. The code in its query buys nothing without the verifier.
3. **Finish.** The page at `/sso` takes the fragment out of the address before it draws, as it does an invite's, and sends it in `POST /api/sso/finish`. That is a same-origin request, so it carries the session cookie, which the return itself did not, passes the cross-site check, and carries the flow cookie. The server compares `state`, deletes the row as it reads it, and only then exchanges the code.

So a link to the callback made by somebody else reaches a page whose browser has no matching flow cookie, and nothing happens. The flow cookie is `__Host-hoard-sso` (`hoard-sso` in development), `Secure`, `HttpOnly` and `SameSite=Strict`, and lives 10 minutes. No cookie of Hoard's needs to be `Lax`, since none is read on the return (D-261223-501).

**The question.** The finish of a link, or of a sign-in by an identity nobody has linked, binds nothing (D-261223-508). It puts the trip's row back with whom the provider named, for the rest of its 10 minutes, and `/sso` asks. `POST /api/sso/answer` needs the flow cookie and deletes the row in the transaction that acts on it, so a refusal such as a spent budget or an ended invite leaves the question for another try. **Cancel** uses it up, and so does an address that an account here already has.

**Where the person ends up.** `sessionStorage` holds the path to return to, and a campaign invite or a sign-up invite the tab held, since the full-page trip drops the app's memory (D-261223-509). The app takes it out as it loads, drops it when it is over 10 minutes old, and passes the path through `safeNext()`. With nothing there, a sign-in goes to Campaigns, and a link or a confirm to Account.

### 3.1 Signing in, and making an account

The server looks up the identity by issuer and `sub` alone, never by an address or a name. A linked one signs in: `startSession()` as after a password, which locks the account's row, and the link is read again under that lock, so an unlink that committed meanwhile wins. A campaign invite the tab held is still there, with its **Join campaign**.

An identity nobody has linked gets the question, since **Sign in with {name}** never makes an account by itself. **I already have an account** goes to Sign in and then to the link card. **Make a new account** is offered to whoever could make one without the provider (D-261223-504):

| The tab holds | The account is made |
| --- | --- |
| A sign-up invite | In every sign-up mode |
| A campaign invite | In `invite` and `open`, and joins the campaign |
| No invite | With `OIDC_AUTO_CREATE=true`, unless the mode is `closed` |

The answer carries the invite and the display name, for which the page suggests the provider's. It runs through sign-up's own code: the limited check that shows an invite's preview, then `redeem:ip` and the join budgets, or `signup:ip` and `signup:site` with no invite, then `lockSignupAddress()`, the trip's row and the campaign's lock. The invite is spent only when the account is made, and an ended one makes none. No Turnstile check is asked for without an invite, since the person has just signed in at the provider, and an invite code keeps its own.

The account has no password. Its address must be one the provider calls verified, else `403 sso_no_email`, passes `normalizeEmail()` and is saved as confirmed, with mail set or not. An address an account here already has answers `409 sso_email_taken`, binds nothing, uses the question up and counts in `signin:ip`, as sign-up's `email_taken` does. When another tab made this identity's account first, the second signs in to it.

### 3.2 Linking and unlinking

**Link** takes the current password through `checkCurrentPassword()` before the trip, which asks for a new sign-in with `max_age=0`, as a request alone. The finish and the answer both need the session that began it, with the account's `auth_epoch` unmoved, under `lockForChange()`. An identity linked to another account answers `409 sso_taken`, and an account linked at this issuer `409 sso_linked`.

**Unlink** takes the current password, deletes the link and ends every other session, with the reason `unlinked`. It answers `409 sso_only_way_in` when the account has no password or passwords are off. Linking ends no session. Each sends a notice to the account's address when the server sends mail.

A finished password reset deletes the account's link in every mode, so whoever holds the mailbox takes the account back (D-261223-512). The reset page, the "you already have an account" email and the link's notice say so. A password change keeps the link, and its page names it.

### 3.3 Confirming with the provider

An account with no password confirms a password change, an email change or **Delete account** with a fresh sign-in, and so may any linked account while passwords are off (D-261223-506). The page starts a `confirm` trip that names the change. Its request carries `max_age=0` and asks for `auth_time` in `claims` as essential. The finish needs an `auth_time` no earlier than the trip's start, less 60 seconds of clock difference, for the identity linked to this account, in the session that began the trip. A missing one and an old one both answer `403 sso_not_fresh`, another identity `403 sso_wrong_person`.

The finish then writes a proof under the account's lock, with the link read again, in place of the session's last one. Its new token goes into a cookie of its own, `__Host-hoard-sso-proof`, with the flow cookie's flags and 5 minutes. `checkCurrentPassword()` takes a live proof for that cookie, session, change and epoch, and `lockForChange()` deletes exactly one row in the transaction that makes the change, so a proof works once and a refused new password does not spend it. An email change on a server with mail spends it before the mail is queued. Without a live proof the change answers `403 sso_confirm_needed` before it takes a `reauth:try` slot, since nothing was guessed.

### 3.4 With passwords off

`OIDC_PASSWORD_LOGIN=false` turns off password sign-in, **Forgot password** and every sign-up that sets a password, each with `403 password_login_off`. Invites go through the provider, so an account made in this mode is linked from its start (D-261223-505). A sensitive change takes a live proof, or the password where the account has one.

The owner's `reset-link` is then the only source of a reset, and the way in for an account that has no link. That reset sets a password, removes any link and ends every session as always, then signs this browser in and opens the link card, with `startSession()` first in its transaction for the lock order. The page and the link card name the account's address, a browser signed in to another account is asked to sign out first, and the command says that whoever opens the link is signed in. The `accounts` command shows who has a password and who is linked, and the start logs how many accounts could not sign in.

## 4. Routes

| Route | Needs | Answers |
| --- | --- | --- |
| `GET /api/config` | nothing | gains `sso: {name, newAccounts} \| null` and `passwordLogin` |
| `POST /api/sso/start` `{kind: "sign_in"}` | nothing | `200 {url}`, `503 sso_unavailable` |
| the same, `{kind: "link", password}` | session, password | also `403 wrong_password`, `409 sso_linked` |
| the same, `{kind: "confirm", change}` | session, a link | also `409 sso_not_linked` |
| `GET /api/sso/callback` | nothing | `303` to `/sso` |
| `POST /api/sso/finish` `{code, state, iss, error}` | flow cookie, and for a link or a confirm its session | `200` with `{kind: "sign_in", account}`, `{kind: "confirm", change}`, `{kind: "ask_link", label}` or `{kind: "ask_new", label, name, email}` |
| `POST /api/sso/answer` `{answer: "link"}`, `{answer: "new", displayName}` with an invite as sign-up takes one, or `{answer: "cancel"}` | flow cookie, and for a link its session | `200 {kind: "link"}`, `200 {kind: "sign_in", account, campaignId}` or `204` |
| `GET /api/account/sso` | session | `{link: {label, linkedAt} \| null, confirmed}`, the change this browser holds a proof for, or null |
| `DELETE /api/account/sso` `{password}` | session, password | `204`, `409 sso_only_way_in` |

Every `/api/sso` route answers `404 not_found` when no provider is set. A finish or an answer with no flow cookie, a wrong `state`, a used, unknown or old row, another session or a moved epoch answers one code, `400 sso_expired`. `access_denied` answers `400 sso_cancelled`, and everything else that goes wrong with the provider `400 sso_failed`. The finish clears the flow cookie unless a question waits or `state` is wrong, so a stray link to the callback does not end a trip under way.

A null password hash is refused by rule, whatever was typed, after the one hash an unknown address costs. The account's own shape gains `hasPassword`, and a reset link's check says whether the account has a link.

## 5. The protocol

`server/sso/oidc.ts` holds the protocol and imports nothing of Hoard's: it is given a fetch and a clock, so raccoon-core can take it later.

- Discovery from `<issuer>/.well-known/openid-configuration` alone, whose `issuer` must be the setting exactly. When it is not, the log names the provider's spelling, since a slash at the end is the likely cause. Discovery and keys are kept an hour, one request at a time, and an unknown `kid` fetches the keys again at most every 30 seconds.
- Authorization code with PKCE S256, `state` and `nonce`, and scope `openid profile email`. A provider that lists its PKCE methods without S256 is refused. `state` is compared before an `error` is read. `iss` in the return must match when present, and must be present when discovery says the provider sends it (RFC 9207).
- The client proves itself with `client_secret_basic`, else `client_secret_post`, or with PKCE alone when it has no secret.
- ID tokens signed with RS, PS or ES at 256, 384 or 512 bits, or EdDSA, with a key whose type and curve fit the algorithm. `none`, HMAC, a `crit` header and a key marked for another use are refused.
- The claims: `iss` exactly as discovery gives it, `aud` holding the client, `azp` the client whenever it is there and required when `aud` names several, `exp` and `nbf` within 60 seconds of the clock, `iat` not in the future, `nonce`, and `sub` of 1 to 255 characters with no control character.
- Names and the address come from the ID token, else from userinfo, whose `sub` must match. `email` and `email_verified` always come from the same one of the two. Userinfo is read only when the finish will ask a question (D-261223-511).

## 6. Reaching the provider

Every request to the provider goes from the app through the egress proxy's strict port. The app refuses a discovered token, keys or userinfo endpoint unless it is `https:` on port 443 at the issuer's host or one `OIDC_HOSTS` names, and logs every host it refused at once. It follows no redirect, reads at most 1 MiB, gives up after 10 seconds, and runs at most 4 provider requests at once, so a provider that hangs leaves the strict port's other tunnels to Turnstile and the breached-password check. The authorization endpoint is opened only by the person's browser, and must be `https:`.

`docker/egress-entrypoint.sh` checks the issuer's host, `OIDC_HOSTS` and `OIDC_ADDRESS` by the app's own rules and adds the names to the strict port's list, which comes after the refusal of private addresses. `OIDC_ADDRESS` alone passes that refusal: a tunnel from the strict port on 443, to the issuer's host at that one address, in `10/8`, `172.16/12`, `192.168/16` or `100.64/10` (D-261223-503). The proxy still looks names up at `1.1.1.1`, and the address is a line of the hosts file it reads first. Its container gets neither the client's ID nor its secret.

A provider on this host or the local network also needs an accept rule ahead of the three host firewall rules in [operations.md](../operations.md#images-by-address), for the address and port 443 as they were before Docker rewrites them (`--ctorigdst`, `--ctorigdstport`). operations.md gives it for iptables and nftables with a command that checks it, and says never to accept a public address, which image fetches could then reach too. The image port refuses private addresses by its own rules, so a private one gives them nothing.

## 7. Threats

| Threat | What stops it |
| --- | --- |
| Somebody sends a person a link that ends a sign-in or a link the sender began | The finish needs the flow cookie of the browser that began the trip, and `state` is derived from it. `__Host-` keeps a sibling subdomain from setting it |
| A shared browser's open provider session gets linked, or an account, for the wrong person | The question names whom the provider sent back before anything is bound |
| A stolen session cookie links the thief's identity | Linking takes the current password first, the address gets a notice, and a reset removes the link |
| A stolen session of an account with no password | A sensitive change needs a new `auth_time` for the same `sub` and the proof cookie of the browser that got it, once, for the one change. Somebody who copies both cookies within 5 minutes can spend the proof |
| A provider account with somebody's address | No lookup by address. A new account is made only for a verified address no account here has. A provider that calls a typed address verified lets a person make an account under somebody's, or learn that one has an account at `signin:ip`'s pace. operations.md warns of it beside `OIDC_ISSUER`, and the mailbox's owner takes such an account with a reset |
| A forged, replayed or swapped token, another client's token, another issuer's answer, a code from another trip | Section 5's checks, PKCE, `nonce`, and a row that works once |
| The provider's settings, or a taken-over app container, used to reach the local network | The names the owner set, on 443, from the strict port, and a private address only as `OIDC_ADDRESS`. A taken-over container can ask whatever answers there, usually a reverse proxy, for any site it serves |
| The provider's operator | Can enter every linked account and confirm its changes, as operations.md says |
| A `sub` that is a username, or is used again after the provider is rebuilt | Its next holder gets the account. operations.md asks for a stable one and gives the statement that drops every link |
| An open provider, such as Google, fills the server with accounts | `OIDC_AUTO_CREATE` is off by default, `signup-mode closed` stops it, open sign-up's daily budgets apply, and operations.md says to limit the client first |
| **Sign out** on a shared computer | The provider's own session stays, so one tap signs in again, and the page says so |
| The provider is down, or somebody is removed there | Passwords keep working unless turned off. Hoard sessions last until they end here, and `sign-out <email>` ends them |
| A restore of an older backup | Brings back links removed since, as `finish-restore` says |

## 8. Limits and logs

`sso:start` and `sso:finish` allow 60 an hour each from one client address. A sign-in also takes a `signin:ok` slot, a new account section 3.1's budgets, and a link and an unlink a `reauth:try` one with the password's own failure delays. An answer needs a finish's row, so it has no limit of its own. Lines: `signed in` gains `method`, `sso failed` has a `reason` from a fixed list that operations.md explains, and `sso linked`, `sso unlinked`, `sso confirmed` and the sign-up lines name accounts by ID. No line holds a code, a token, a `sub`, a label or an address, and the provider's texts appear only as the issuer or the hosts that sections 5 and 6 refused.

## 9. Screens

Words that send a person to a password, or to **Forgot password**, show only where that works, and otherwise say "Ask whoever runs this server for a reset link."

| Where | Words |
| --- | --- |
| Sign in | **Sign in with {name}**, "or with a password" as the line between, then the form, whose button stays the primary one. The provider's button alone, as the primary one, when passwords are off |
| Sign up and an invite's page | The same, when the tab holds an invite or anyone may make an account |
| `/sso` | "Signing in with {name}...", "Linking {name}..." or "Confirming with {name}..." |
| A link's question | "Link {label} to this account?" with the account's address. **Link**, **Cancel** |
| A new person's question | "No account here is linked to {label}." **I already have an account**, and **Make a new account** with **Display name** and "It will use {email}." When none can be made: "To make a new one, ask whoever runs this server for an invite." |
| `sso_email_taken` | "An account here already uses {email}. Sign in with your password, then link {name} in your account." |
| `sso_no_email` | "{name} didn't say that your email address is verified, so no account was made. Whoever runs {name} can change that." |
| `sso_cancelled`, `sso_expired`, `rate_limited` | "Signing in with {name} was cancelled.", "Linking was cancelled." or "Nothing was confirmed." "That took too long, or was started somewhere else. Try again." "Too many tries from here. Try again in {time}." |
| `sso_failed`, `sso_unavailable` | "Signing in with {name} didn't work. Try again, or use your password." "{name} isn't answering. Try again soon, or use your password." |
| Account, **Single sign-on**, not linked | "Sign in with {name} instead of a password. Your password keeps working too." **Current password**, **Link {name}** |
| Linked | "Linked to {label} on {name}." **Current password**, **Unlink**, "Unlinking signs out your other devices." With no password: "It's the only way into this account. Set a password to unlink it." With passwords off: "To link another, ask whoever runs this server for a reset link." |
| Notices there | "Linked. You can now sign in with {name}." "Unlinked. Sign in with your password from now on." `sso_taken`: "{label} is already linked to another account here. Sign in with {name} to use that one." `sso_linked`: "This account is already linked. Unlink it first." |
| Email, Password and Delete account, with a fresh sign-in | "Confirm it's you by signing in to {name} again." **Confirm with {name}**, beside **Current password** where either works. After it: "Confirmed. Make this change within 5 minutes." and the form without **Current password** |
| `sso_confirm_needed`, `sso_wrong_person`, `sso_not_linked` | "That confirmation ran out. Confirm again." "That isn't the {name} account linked here." "Link {name} first." |
| `sso_not_fresh` | "{name} didn't show a new sign-in. Set a password with Forgot password, then use that.", or "Use your current password." where there is one |
| Reset, on a linked account | "This also unlinks {name}. If you didn't link it, whoever did loses the account." |
| After **Sign out**, on a server with a provider | "You may still be signed in to {name}." |

## 10. Tests

The tests bring their own provider, which signs real tokens and can lie in each way below. It runs on another site than the app, `127.0.0.1` beside `localhost`, since another port alone would pass a design that reads `Strict` cookies on the return.

- **Protocol, unit:** each check of section 5 against a wrong value, each algorithm, a key of another type or curve, key rotation and its 30 seconds, both proofs of the client, a hanging, huge, redirecting and malformed answer, and a randomized test that changes one part of a good answer at a time and expects a refusal.
- **Routes, integration:** the three trips and each question, with a second finish or answer, two at once, an old trip, another browser's cookie, another or an ended session, and a password change meanwhile. A stale and a missing `auth_time`. A proof with the session alone, in another session, for another change, twice, by two changes at once and after 5 minutes, and a trip's own token as one. Section 3.1's table in every mode, an ended invite, a full campaign, two first sign-ins at once. A reset, an unlink and a password change on a linked account, and section 3.4. Password sign-in to an account with no password beside an unknown address, with an empty password and the decoy's own text too: the same answer, statements and one hash. Budgets, logs searched for every secret the provider gave, and every route in the cross-site test.
- **Races, randomized:** starts, finishes, answers, unlinks, resets, password changes and sign-outs in random order for two accounts. An identity belongs to one account, an account has one link, none loses its only way in, and a proof changes one thing once.
- **Settings and egress:** each refusal in section 1 in the app and the entrypoint from one table of cases. In the pinned Squid image: the issuer's host allowed at `OIDC_ADDRESS` on 443 from the strict port, and refused at another private address, on another port and from the public port, as is a name of `OIDC_HOSTS` with a private address.
- **Browser:** the three trips by mouse and by keyboard, each question and failure, an invite and a page's address kept, and axe, at 320, 360, 390, 768 and 1,280 px, with a 40-character name and a long label at 320. The trips on an iPhone, in Safari and from the Home Screen, which As built records.

## 11. Commits

1. The protocol and the test provider. 2. The tables. 3. The settings and egress. 4. Signing in and the question. 5. Accounts made with the provider. 6. Linking, confirming, unlinking, resets and the notices. 7. Passwords off, and the owner's commands. 8. The screens. 9. operations.md, FEATURES.md and the assurance case, with As built.

## 12. Decisions

- **D-261223-501. The callback hands its values to a page, which finishes with a same-origin request.** Rejected: a `Lax` flow cookie read by the callback, which would exchange the code and leave its result for the page to collect, and a `Lax` session cookie. Why: the first does work on a cross-site `GET` and still needs the same-origin request to see the session cookie. An identity waits in the database only after that request, for the browser that made it.
- **D-261223-502. `state`, `nonce` and the verifier are derived from the flow cookie, and the row holds the cookie's hash.** Rejected: an encrypted cookie as Zuke has, which can be sent twice, and the values in the row, where a copy of the database would show them.
- **D-261223-503. `OIDC_HOSTS` names other hosts, and only the issuer's may have a private address, the one in `OIDC_ADDRESS`.** Rejected: following whatever hosts discovery names, which lets the provider's document choose what the proxy may reach, letting every named host have one, which leaves that choice to its DNS, and asking the local network's DNS, which would answer for every name on the strict port.
- **D-261223-504. Whoever may make an account without the provider may make one with it.** `OIDC_AUTO_CREATE` stands in for open sign-up alone, and the provider's word on the address is enough. Rejected: `OIDC_AUTO_CREATE` passing every mode, since "closed" that lets accounts in is a trap, invites that work only with a password, which leave no first account when passwords are off, and Hoard's own confirmation email as well, a second step where the owner trusts the provider already.
- **D-261223-505. `OIDC_PASSWORD_LOGIN=false` turns off every way in with a password but the owner's reset link, which signs its browser in.** Rejected: keeping sign-up with a password, which made accounts nobody could enter again, and keeping Forgot password, a way around the provider for whoever reads the mailbox. This is the one exception to [D-261129-24](m1-accounts.md#14-decisions), since the new password could not sign in.
- **D-261223-506. A fresh sign-in stands in for the password where the account has none or passwords are off. It comes before the form, lasts 5 minutes and belongs to one browser.** Rejected: offering it everywhere, which gives a thief two things to try, taking it alone while passwords are off, which leaves no way with a provider that sends no `auth_time`, keeping it with the session, which a copied cookie would share, and asking after the form, since the trip would have to keep a new password somewhere.
- **D-261223-507. An account has one link.** Rejected: one for each issuer, which leaves ways in that Account would have to list. An owner who goes back to an earlier provider finds the links nobody replaced, as operations.md says.
- **D-261223-508. The page asks before an identity is bound, and asks what to call a new person.** Rejected: binding at once, since a shared browser's provider answers for whoever is signed in there, and a member who meant to sign in would get a second account, and a display name from the provider or the address, which other members would see unasked.
- **D-261223-509. The tab's return path and invite wait in `sessionStorage` for the trip alone.** Rejected: the server keeping them, which would store an invite's token as it is, and the provider's address carrying them.
- **D-261223-510. Only `https:` on port 443, with a certificate from a public authority.** Rejected: other ports and a private authority's certificate, each of which needs its own setting in two containers. A reverse proxy in front of the provider gives both.
- **D-261223-511. Userinfo is read only when the finish will ask a question.** Rejected: on every sign-in, which adds a request to refresh a label.
- **D-261223-512. A reset removes the link, unlinking ends every other session, and linking ends none.** Rejected: a reset that asks whether to keep the link, since a person taking an account back may not know who made it, and an unlink that leaves devices signed in, since one of them may be the reason for it.
