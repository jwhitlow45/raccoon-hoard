# Single sign-on

Status: design, 2026-12-23. It builds on milestone 1 ([m1-accounts.md](m1-accounts.md)) at `main` `dbc17fc0`.

A server's owner can add one OpenID Connect provider, such as Authelia, Pocket ID, authentik, Keycloak or Google, and people then sign in with it. Passwords stay the default and keep working beside it. The model is Zuke, another app of the same author: the same `OIDC_` settings, the same redirect path and the same protocol rules. This note says where Hoard differs, and section 12 gives the reasons. Nothing changes on a server that sets no `OIDC_ISSUER`.

## Scope

- **In:** signing in, accounts made on the first sign-in when the owner allows it, linking and unlinking in Account, accounts with no password, a fresh sign-in at the provider in place of the current password for those accounts, and the egress proxy's way to the provider.
- **Out:** several providers at once, signing out at the provider, roles or campaigns from the provider's groups, refresh tokens, and any use of an access token but one read of userinfo. **Sign in with Discord** and passkeys stay [v1 items](mvp.md#1-accounts-campaigns-and-security) of their own.

## 1. Settings

| Setting | Value |
| --- | --- |
| `OIDC_ISSUER` | The provider's issuer, an `https://` address on port 443 with no query. Unset turns single sign-on off. A slash at its end is dropped |
| `OIDC_CLIENT_ID` | The client's ID at the provider |
| `OIDC_CLIENT_SECRET`, or `OIDC_CLIENT_SECRET_FILE` | The client's secret, or the path of a file that holds it. Neither for a public client |
| `OIDC_PROVIDER_NAME` | What the buttons call the provider, 1 to 40 characters. The issuer's host by default |
| `OIDC_AUTO_CREATE` | `true` makes an account for a new person. `false` by default |
| `OIDC_PASSWORD_LOGIN` | `false` turns off signing in with a password. `true` by default |
| `OIDC_HOSTS` | Other hosts the provider's own endpoints use, up to 8 DNS names with commas between them, as Google needs. Empty by default |
| `OIDC_ADDRESS` | The issuer host's IPv4 address, for a name that public DNS does not answer or that should be reached on the local network. Empty by default |

The redirect address to register at the provider is `<PUBLIC_ORIGIN>/api/sso/callback`. The server refuses to start, and names the setting, when an issuer has no client ID or no `PUBLIC_ORIGIN`, when any other `OIDC_` setting is set without an issuer, when both forms of the secret are set or the file cannot be read, and when a host, an address, a name or a flag is malformed. Outside production, `http://127.0.0.1:<port>` also passes as an issuer, for tests and development.

## 2. Data model

`users.password_hash` loses its `not null`. Null means the account has no password. An older build still starts on the database, so its format stays 1, and that build refuses such an account's sign-in with an error.

```sql
create table if not exists sso_identities (
  issuer text not null,                  -- OIDC_ISSUER, without a slash at its end
  subject text not null,                 -- the provider's `sub`, 1 to 255 characters
  user_id uuid not null references users(id) on delete cascade,
  label text not null,                   -- what the provider calls the person, shown in Account alone
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  primary key (issuer, subject),
  unique (user_id, issuer)
);

create table if not exists sso_flows (   -- a trip to the provider, then the fresh sign-in it proved
  id uuid primary key,
  token_hash bytea unique,               -- of the flow cookie's token, null once the trip ended
  kind text not null check (kind in ('sign_in', 'link', 'confirm')),
  change text check (change in ('password', 'email', 'delete')),
  session_id uuid references auth_sessions(id) on delete cascade,
  user_id uuid references users(id) on delete cascade,
  auth_epoch int,                        -- the account's, as the trip began
  created_at timestamptz not null default now(),
  proven_at timestamptz                  -- set when a confirm trip ended well
);
```

Named checks keep the columns in step: a sign-in names no session, a link and a confirm name a session, an account and an epoch, only a confirm names a change or is proven, and a row has a token until it is proven. A trip lasts 10 minutes and a proof 5, by the database's clock, and the hourly cleanup deletes rows older than that. Neither table holds a token, a code, or an address other than one the provider gives as a label.

## 3. The trip

Every trip has the same three steps, whatever it is for.

1. **Start.** The page asks `POST /api/sso/start`. The server makes 32 random bytes, stores their SHA-256 in `sso_flows`, sets them in the flow cookie, and answers the provider's address. The trip's `state`, `nonce` and PKCE verifier are each an HMAC-SHA256 of a fixed word under those bytes, so the database, its backups and the page hold none of them (D-261223-502). The page then notes in `sessionStorage` where to return to, goes to the address, and the person signs in there.
2. **Return.** The provider sends the browser to `GET /api/sso/callback`. This route reads no cookie and no row and asks the provider nothing. It answers `303` to `/sso`, with `code`, `state`, `iss` and `error` in the fragment.
3. **Finish.** The page at `/sso` takes the fragment out of the address before it draws, as it does an invite's, and sends it in `POST /api/sso/finish`. That is a same-origin request, so it carries the session cookie, which the return itself did not, passes the cross-site check, and carries the flow cookie. The server compares `state`, deletes the row as it reads it, and only then exchanges the code.

So nothing happens on the strength of the return alone: a link to the callback made by somebody else reaches a page whose browser has no matching flow cookie. The flow cookie is `__Host-hoard-sso`, `Secure`, `HttpOnly`, `SameSite=Strict` and lives 10 minutes. No cookie of Hoard's needs to be `Lax`, since none is read on the return (D-261223-501).

**Where the person ends up.** `sessionStorage` holds the trip's kind, the path to return to, and a campaign invite or a sign-up invite the tab held, since the full-page trip drops the app's memory (D-261223-509). The app takes it out as it loads, drops it when it is over 10 minutes old, and passes the path through `safeNext()`. So a page's address and an invite opened before signing in are both still there after.

### 3.1 Signing in

The server looks up the identity by issuer and `sub` alone, never by an address or a name.

- **Linked:** `startSession()` as after a password, which locks the account's row, and the link is read again under that lock, so an unlink that committed meanwhile wins.
- **Not linked, `OIDC_AUTO_CREATE` off:** `403 sso_unknown`.
- **Not linked, `OIDC_AUTO_CREATE` on:** a new account with no password, when the provider gives an address with `email_verified` true. The address passes `normalizeEmail()` and counts as confirmed. The display name is the provider's `name`, else its `preferred_username`, when it passes the name rule and holds no `@`, else "New member", and never a part of the address, which other members must not see (D-261223-508). Without a verified address: `403 sso_no_email`. When an account here has the address: `409 sso_email_taken`, with nothing linked. The server says so only for an address the provider verified, since that person owns it, and the answer tells anyone else nothing.

An account made this way needs no invite and passes every sign-up mode, since the setting hands that question to the provider. It counts against open sign-up's daily budgets (D-261223-504).

### 3.2 Linking and unlinking

**Link** asks for the current password through `checkCurrentPassword()` before the trip starts. The finish needs the session that began it, with the account's `auth_epoch` unmoved, under `lockForChange()`. An identity linked to another account answers `409 sso_taken`, and an account that already has a link `409 sso_linked`.

**Unlink** asks for the current password and removes the account's links at every issuer, so none comes back if the owner returns to an earlier provider. It is refused with `409 sso_only_way_in` when the account has no password or `OIDC_PASSWORD_LOGIN` is `false`.

Each sends a notice to the account's address when the server sends mail. Neither signs out other devices (D-261223-512).

### 3.3 Confirming without a password

An account with no password confirms a password change, an email change or **Delete account** with a fresh sign-in (D-261223-506). The page starts a trip of kind `confirm` that names the change. The request to the provider carries `max_age=0`, and the finish needs an ID token whose `auth_time` is no earlier than the trip's start, less 60 seconds of clock difference, for the identity linked to this account, in the session that began the trip. The row then becomes the proof, for that session, that change and that epoch.

`checkCurrentPassword()` accepts a live proof only when the account has no password, and `lockForChange()` deletes it in the transaction that makes the change, so it works once, and a refused new password does not spend it. Without a proof the change answers `403 sso_confirm_needed`. An email change on a server with mail deletes it before it queues the mail. A provider that sends no `auth_time` answers `403 sso_no_auth_time`, and the person sets a password with **Forgot password** or the owner's `reset-link` command instead.

## 4. Routes

| Route | Needs | Answers |
| --- | --- | --- |
| `GET /api/config` | nothing | gains `sso: {name, newAccounts} \| null` and `passwordLogin` |
| `POST /api/sso/start` `{kind: "sign_in"}` | nothing | `200 {url}`, `503 sso_unavailable` |
| the same, `{kind: "link", password}` | session, password | also `403 wrong_password`, `409 sso_linked` |
| the same, `{kind: "confirm", change}` | session, no password on the account, a link | also `409 sso_not_linked` |
| `GET /api/sso/callback` | nothing | `303` to `/sso` |
| `POST /api/sso/finish` `{code, state, iss, error}` | flow cookie, and for a link or a confirm its session | `200` with `{kind: "sign_in", account}`, `{kind: "link"}` or `{kind: "confirm", change}`, else a code from this note |
| `GET /api/account/sso` | session | `{link: {label, linkedAt} \| null, confirmed: [{change, until}]}` |
| `DELETE /api/account/sso` `{password}` | session, password | `204`, `409 sso_only_way_in` |

Every `/api/sso` route answers `404 not_found` when no provider is set. A finish with no flow cookie, a wrong `state`, a used, unknown or old row, another session or a moved epoch answers one code, `400 sso_expired`. `access_denied` answers `400 sso_cancelled`, and everything else that goes wrong with the provider `400 sso_failed`. The finish clears the flow cookie except when `state` is wrong, so a stray link to the callback does not end a trip under way.

With `OIDC_PASSWORD_LOGIN=false`, `POST /api/sign-in` and `POST /api/forgot` answer `403 password_login_off`. Signing up from an invite still sets a password and signs the new account in, which is how a first account comes to be linked (D-261223-505). A sign-in to an account with no password answers `401 wrong_sign_in` after one hash, as an unknown address does. The account's own shape gains `hasPassword`.

## 5. The protocol

`server/sso/oidc.ts` holds the protocol and imports nothing of Hoard's: it is given a fetch and a clock, so raccoon-core can take it later.

- Discovery from `<issuer>/.well-known/openid-configuration` alone, whose `issuer` must be the setting, with or without a slash at its end. Discovery and keys are kept an hour, one request at a time, and an unknown `kid` fetches the keys again at most every 30 seconds.
- Authorization code with PKCE S256, `state` and `nonce`, and scope `openid profile email`. A provider that lists its PKCE methods without S256 is refused. `iss` in the return must match when present, and must be present when discovery says the provider sends it (RFC 9207).
- The client proves itself with `client_secret_basic`, else `client_secret_post`, or with PKCE alone when it has no secret.
- ID tokens signed with RS, PS or ES at 256, 384 or 512 bits, or EdDSA, with a key whose type and curve fit the algorithm. `none`, HMAC, a `crit` header and a key marked for another use are refused.
- The claims: `iss` exactly as discovery gives it, `aud` holding the client with `azp` when there are several, `exp`, `iat` and `nbf` within 60 seconds of the clock, `nonce`, and `sub` of 1 to 255 characters.
- Names and the address come from the ID token, else from userinfo, whose `sub` must match. `email` and `email_verified` always come from the same one of the two. Userinfo is read only to make an account or a link (D-261223-511).

## 6. Reaching the provider

Every request to the provider goes from the app through the egress proxy's strict port. The app refuses a discovered token, keys or userinfo endpoint unless it is `https:` on port 443 at the issuer's host or one `OIDC_HOSTS` names, and logs the host it refused. It follows no redirect, reads at most 1 MiB, gives up after 10 seconds, and runs at most 4 provider requests at once, so a provider that hangs leaves the strict port's other tunnels to Turnstile and the breached-password check. The authorization endpoint is opened only by the person's browser, and must be `https:`.

`docker/egress-entrypoint.sh` checks the issuer's host and `OIDC_HOSTS` by the rule `SMTP_HOST` has and writes them to a list of their own. `docker/squid.conf` allows a tunnel to those names on port 443, from the strict port alone, before the rule that refuses private addresses, as it does for no other name (D-261223-503). The proxy still looks names up at `1.1.1.1`. `OIDC_ADDRESS` becomes a line of the hosts file it reads first, for the issuer's host alone. The proxy's container gets neither the client's ID nor its secret.

A provider on this host or the local network also needs an accept rule ahead of the three host firewall rules in [operations.md](../operations.md#images-by-address). operations.md gives it for one address and port 443. The image port refuses private addresses by its own rules, so the accept rule gives image fetches nothing.

## 7. Threats

| Threat | What stops it |
| --- | --- |
| Somebody sends a person a link that ends a sign-in or a link the sender began | The finish needs the flow cookie of the browser that began the trip, and `state` is derived from it. `__Host-` keeps a sibling subdomain from setting it |
| A stolen session cookie links the thief's identity | Linking asks for the current password first, and the address gets a notice |
| A stolen session of an account with no password | Every sensitive change needs `max_age=0` and a new `auth_time` for the same `sub`. The provider's own open session is not enough |
| A provider account with somebody's address takes over their account | No lookup by address. A new account is made only for a verified address no account here has |
| An unverified address used to learn who has an account | `sso_no_email` comes before the lookup |
| A proof used for another change, twice, or after a password change | The row names the session, the change and the epoch, and the change's own transaction deletes it |
| A forged, replayed or swapped token, another client's token, a code from another trip | Section 5's checks, PKCE, `nonce`, and a row that works once |
| Another issuer's answer | One issuer per server, `iss` in the return and in the token |
| The provider's settings used to reach the local network | The names the owner set, on 443, from the strict port, with a certificate for the name. No name comes from a request |
| A wrong `next` | `safeNext()`, on a value no address carries |
| An open provider, such as Google, fills the server with accounts | `OIDC_AUTO_CREATE` is off by default, open sign-up's daily budgets apply, and operations.md says to limit the client first |
| The provider is down, or somebody is removed there | Passwords keep working unless turned off. Hoard sessions last until they end here, and `sign-out <email>` ends them |

## 8. Limits and logs

`sso:start` and `sso:finish` allow 60 an hour each from one client address. A sign-in also takes a `signin:ok` slot, a new account a `signup:ip` and a `signup:site` one, and a link, an unlink and a confirm a `reauth:try` one, with the password's own failure delays. Lines: `signed in` gains `method`, and `sso failed` (with a `reason` from a fixed list, and a `host` when section 6 refused one), `sso linked`, `sso unlinked`, `sso confirmed` and `sign-up` lines name accounts by ID. No line holds a code, a token, a `sub`, a label, an address or a text the provider sent.

## 9. Screens

| Where | Words |
| --- | --- |
| Sign in | **Sign in with {name}** as the first button, "or with a password" as the line between, then the form. The button alone when passwords are off |
| Sign up | The same button when the provider makes accounts, above "or with a password" |
| `/sso` | "Signing in with {name}..." |
| `sso_unknown` | "That {name} account isn't linked to an account here. Sign in with your password, then link {name} in your account." When passwords are off: "That {name} account isn't linked to an account here. Ask whoever runs this server for an invite." |
| `sso_email_taken` | "An account here already uses this address. Sign in with your password, then link {name} in your account." |
| `sso_no_email` | "{name} didn't share a confirmed email address, so no account was made." |
| `sso_cancelled` | "Signing in with {name} was cancelled." or "Linking was cancelled." or "Nothing was confirmed." |
| `sso_expired` | "That took too long, or was started somewhere else. Try again." |
| `sso_failed`, `sso_unavailable` | "Signing in with {name} didn't work. Try again, or use your password." and "{name} isn't answering. Try again soon, or use your password." Without the password part where it can't help |
| Account, **Single sign-on**, not linked | "Sign in with {name} instead of a password. Your password keeps working too." **Current password**, **Link {name}** |
| Linked | "Linked to {label} on {name}." **Current password**, **Unlink**. With no password: "It's the only way into this account. Set a password to unlink it." With passwords off: "Signing in with a password is off on this server, so it's the only way into this account." |
| Notices there | "Linked. You can now sign in with {name}." "Unlinked. Sign in with your password from now on." `sso_taken`: "That {name} account is already linked to another account here." |
| Email, Password and Delete account, with no password | "This account has no password, so confirm it's you by signing in to {name} again." **Confirm with {name}**. After it: "Confirmed. Make this change within 5 minutes." and the form without **Current password**, whose button is **Set password** in the Password card |
| `sso_no_auth_time`, `sso_wrong_person` | "{name} can't confirm a new sign-in. Set a password with Forgot password, then use that." and "That isn't the {name} account linked here." |

## 10. Tests

The tests bring their own provider, which signs real tokens and can lie in each way below.

- **Protocol, unit:** each check of section 5 against a wrong value, each algorithm, a key swapped for one of another type or curve, key rotation and its 30 seconds, both proofs of the client, a slash at the issuer's end, a hanging, huge, redirecting and malformed answer, and a randomized test that changes one part of a good answer at a time and expects a refusal every time.
- **Routes, integration:** the three trips. A second finish, two at once, an old trip, another browser's cookie, another session, a signed-out session, a password change during the trip. A stale, missing and future `auth_time`, a proof for another change, used twice, after 5 minutes and in another session. Every answer of 3.1, two first sign-ins at once, an address taken during the trip. Unlinking the only way in. Password sign-in to an account with no password beside an unknown address: the same answer, statements and one hash. Budgets, logs searched for every secret the provider gave, and every route in the cross-site test.
- **Races, randomized:** starts, finishes, links, unlinks, password changes and sign-outs in random order for two accounts. An identity belongs to one account at a time, no account loses its only way in, and a proof changes one thing once.
- **Settings and egress:** each refusal in section 1 in the app and the entrypoint from one table of cases. In the pinned Squid image: a named private host allowed on 443 from the strict port, and refused on another port, from the public port, and for any other name.
- **Browser:** the three trips with a mouse and with the keyboard at 1,280 and 390 px, each failure's words, a campaign invite and a page's address kept, the password form's place, and axe on each new state.

## 11. Commits

1. The settings, the schema and the protocol. 2. Egress. 3. Signing in, and accounts it makes. 4. Linking, confirming, unlinking and the notices. 5. The screens. 6. operations.md, FEATURES.md and the assurance case, with As built.

## 12. Decisions

- **D-261223-501. The callback hands its values to a page, which finishes with a same-origin request.** Rejected: a `Lax` flow cookie read by the callback, which would exchange the code and leave its result for the page to collect, and a `Lax` session cookie. Why: the first keeps an identity waiting in the database, does work on a cross-site `GET`, and still needs the same-origin request to see the session cookie. With the finish as the only step that acts, every cookie stays `Strict`.
- **D-261223-502. `state`, `nonce` and the verifier are derived from the flow cookie, and the row holds the cookie's hash.** Rejected: an encrypted cookie as Zuke has, which can be sent twice, and the values in the row, which would put them in backups.
- **D-261223-503. `OIDC_HOSTS` names other hosts, and `OIDC_ADDRESS` gives the issuer's address.** Rejected: following whatever hosts discovery names, which lets the provider's document choose what the proxy may reach, and asking the local network's DNS, which would let it answer for every name on the strict port. Why the address: a provider on the same server can then be reached at its private address, so the firewall opens that one alone.
- **D-261223-504. An account the provider makes passes every sign-up mode and spends open sign-up's daily budgets.** Rejected: needing an invite as well, since an owner who wants invites leaves `OIDC_AUTO_CREATE` off, and no bound, which an open provider would turn into open sign-up without one.
- **D-261223-505. `OIDC_PASSWORD_LOGIN=false` turns off sign-in and Forgot password only.** Rejected: turning off sign-up from an invite too, which would leave no first account to link when `OIDC_AUTO_CREATE` is off.
- **D-261223-506. A fresh sign-in confirms only for an account with no password, comes before the form, and lasts 5 minutes.** Rejected: offering it beside the password, which gives a thief two things to try, and asking for it after the form, since the trip leaves the page and a new password would have to be kept somewhere meanwhile.
- **D-261223-507. Unlinking removes every issuer's link.** Rejected: only the current issuer's, which leaves a way in that Account does not show.
- **D-261223-508. A missing name becomes "New member".** Rejected: the part of the address before the `@`, as Zuke does, since members here never see each other's addresses.
- **D-261223-509. The tab's return path and invite wait in `sessionStorage` for the trip alone.** Rejected: the server keeping them, which would store an invite's token as it is, and the provider's address carrying them.
- **D-261223-510. Only `https:` on port 443, with a certificate from a public authority.** Rejected: other ports and a private authority's certificate, each of which needs its own setting in two containers. A reverse proxy in front of the provider gives both.
- **D-261223-511. Userinfo is read only to make an account or a link.** Rejected: on every sign-in, which adds a request to refresh a label.
- **D-261223-512. Linking and unlinking leave other devices signed in, and send a notice.** Rejected: signing them out, since neither changes the password they signed in with.
