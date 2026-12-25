# Single sign-on

Status: designed and built, 2026-12-23, with the four rounds of the design's review settled. [As built](#as-built) says where the code departs from this note. It builds on milestone 1 ([m1-accounts.md](m1-accounts.md)) at `main` `dbc17fc0`.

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

The redirect address to register at the provider is `<PUBLIC_ORIGIN>/api/sso/callback`. The server refuses to start, and names the setting, when an issuer has no client ID, when both forms of the secret are set or the file cannot be read, when `OIDC_PASSWORD_LOGIN` is `false` without an issuer, and when a value is malformed. Without an issuer the other settings wait unread, whatever they hold. Outside production, `http://127.0.0.1:<port>` also passes as an issuer, for tests and development.

## 2. Data model

`users.password_hash` loses its `not null`. It drops only while it is there: after its first run, `db/schema.sql` locks no account table whole. The owner's commands run the file while the site serves, an `alter table` locks its table whole even when it changes nothing, and the run holds that lock until its end. A request that held a row of `users` and went on to its sessions would wait for the command, and the command for the request. Null means the account has no password. An older build still starts on the database, so its format stays 1, and it answers such an account's sign-in `401 wrong_sign_in`.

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
  taken boolean not null default false,  -- a finish has begun
  made_session uuid references auth_sessions on delete cascade,  -- the session the trip signed in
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

alter table email_tokens add column if not exists by_owner boolean not null default false;  -- section 3.4
```

Named checks keep a trip's columns in step: a sign-in names no session, a link and a confirm name a session, an account and an epoch, only a confirm names a change, and only a sign-in or a link waits on a question. A row is a trip under way until a finish takes it, which happens once, and a question while it has a subject. One that signed somebody in names the session, and nothing else, until the cleanup deletes it (D-261223-519). Another check allows `by_owner` on a reset link alone. A trip lasts 10 minutes, its question included, and a proof 5, by the database's clock. The hourly cleanup deletes older rows, and one that names a session a minute later, so that a sign-out sent as the 10 minutes end still finds it. Backups leave out the rows of `sso_flows` and `sso_proofs`, as they do sessions.

An account has one link (D-261223-507). A link at an earlier issuer counts for nothing and goes when a new one is saved. The label is the provider's `preferred_username`, else its `email`, `name` or `sub`, without control characters. It is cut at 200, but an address longer than that is passed over, since a cut one names another domain.

## 3. The trip

Every trip has the same three steps, whatever it is for.

1. **Start.** The page asks `POST /api/sso/start`. The server makes 32 random bytes, stores their SHA-256 in `sso_flows`, sets them in the flow cookie, and answers the provider's address. The trip's `state`, `nonce` and PKCE verifier are each an HMAC-SHA256 of a fixed word under those bytes, so the database holds none of them, and the verifier never reaches the page (D-261223-502). The page then notes in `sessionStorage` the trip's `state` and where to return to, goes to the address, and the person signs in there. One page sends its starts one after the other, one taken back included, since each answer writes the browser's one flow cookie. A start with no answer for 20 seconds is given up.
2. **Return.** The provider sends the browser to `GET /api/sso/callback`. This route reads no cookie and no row and asks the provider nothing. It answers `303` to `/sso`, with `code`, `state`, `iss` and `error` in the fragment. The code in its query buys nothing without the verifier.
3. **Finish.** The page at `/sso` takes the fragment out of the address before it draws, as it does an invite's, and out of an open page's address too, and sends it in `POST /api/sso/finish`. That is a same-origin request, so it carries the session cookie, which the return itself did not, passes the cross-site check, and carries the flow cookie. The server compares `state`, marks the row as taken as it reads it, and only then exchanges the code. A taken row can't be taken again, so a second finish answers `sso_expired`, also while the first still runs, and leaves a waiting question alone. Whatever the finish makes, a session, a question, a link or a proof, needs that row in the transaction that makes it. When a sign-out has deleted the row meanwhile, the finish makes nothing and answers `sso_expired` too (D-261223-519).

So a link to the callback made by somebody else reaches a page whose browser has no matching flow cookie, and nothing happens. The flow cookie is `__Host-hoard-sso` (`hoard-sso` in development), `Secure`, `HttpOnly` and `SameSite=Strict`, and lives 10 minutes. No cookie of Hoard's needs to be `Lax`, since none is read on the return (D-261223-501). No answer of a trip clears it: once its row is used up the token starts nothing, a new trip replaces it, and a late answer to an old tab could otherwise take a newer tab's. **Sign out** and **Delete account** delete the row and clear the cookie, whether they found a session or not, since a trip to sign in belongs to none, and its return in another tab would sign the last person in again. They end the session that the row names too: its cookie may still be on its way to the browser, and would arrive after theirs was cleared.

**The question.** The finish of a link, or of a sign-in by an identity nobody has linked, binds nothing (D-261223-508). It writes whom the provider named into the trip's row, for the rest of its 10 minutes, and `/sso` asks. `POST /api/sso/answer` acts on the question the page showed, and on no other:

- Every answer, **Cancel** included, carries the trip's `state`, compared as in the finish. A newer trip in another tab has another cookie, so an older tab's answer is refused and the newer question stays.
- The row says what may be answered, never the body: `link` only to a link's question, in the session that began it, and `new` only to a sign-in's. Without that rule a stolen session could link its thief's identity with no password asked.
- The row's issuer must still be the setting's.
- The question is used up in the transaction that acts on it, after the account's lock where there is one. So a refusal that can pass, such as a spent budget or an ended invite, leaves the question for another try. **Cancel** uses it up, and so does an address that an account here already has. Cancel may be sent again, and answers `204` whether it found the question or not, since the question is gone either way. That `204` does not say that nothing was made: a yes from another tab may have come first.

The page keeps the trip's `state` and the question's words in `sessionStorage`, with the invite, the campaign it is for and the path to return to, until the question is answered, cancelled or 10 minutes old, somebody signs in or out in the tab, or another tab ends the device's sign-in. So a reload, or a tab the phone dropped, shows the question again, still with **Make a new account**. **Use another {name} account** drops the stored `state` and words as it leaves, and keeps the label and address the question named, to compare with the next. Otherwise Back from the provider would show a question whose answer always expires. Back shows the words of `sso_expired` instead, where **Try again** still goes on to the path the person came for, with their invite. Once the new trip has begun, the page itself says that it is going to the provider and offers **Try again** and **Cancel** in place of the question, since the old question is over, the provider may never answer, and nothing tells the page that its person stopped the load. **Cancel**, and any other page opened in the tab, stop a browser that is on its way there. The question, or the words of a failure, take the focus after the return, so a screen reader says what the trip ended in. With neither a question nor a return to finish, `/sso` shows the words of `sso_expired`. It never stays on "Signing in with {name}...".

**Whoever comes next at this browser** meets nothing of the last person's trip. A sign-in or a sign-out in the tab ends the trip there. The address that its question or failure names goes with it, and an answer still on its way shows nothing, so Back shows neither. Another tab that signs the device out, deletes the account or signs in as another one ends the trip too, whether or not this tab showed anybody signed in. The trip keeps the device's end mark from when it began ([m4-audiences.md](m4-audiences.md#as-built), `hoard.ended`), so a tab that slept meanwhile or loads later finds the mark moved, and forgets the trip with every address it names. On `/sso` the words of `sso_expired` take the question's place, and the focus with it. The mark of a device's first sign-in is told apart, since that ends nothing. The invite that the trip kept goes with a sign-out as well, also on the page the trip began on when Back shows it as it was (D-261223-520). A failure is over once its page is left. A new person's question that finds somebody signed in, by another tab, shows **You're signed in as** instead, as Sign up does.

**Where the person ends up.** `sessionStorage` holds the path to return to, and a campaign invite or a sign-up invite the tab held, since the full-page trip drops the app's memory (D-261223-509). The app takes it out as the trip returns, uses none of it for a return whose `state` is another trip's, drops it when it is over 10 minutes old, and passes the path through `safeNext()`. Only an invite that is spent, or has ended, is dropped with a question. When a question ends without spending it, by **I already have an account**, **Cancel**, or an account that another tab made meanwhile, the tab holds the invite and goes on to the path as after any trip. With nothing there, a sign-in goes to Campaigns, and a link or a confirm to Account.

### 3.1 Signing in, and making an account

The server looks up the identity by issuer and `sub` alone, never by an address or a name. A linked one signs in: `startSession()` as after a password, which locks the account's row, and the link is read again under that lock, so an unlink that committed meanwhile wins. A campaign invite the tab held is still there, with its **Join campaign**.

An identity nobody has linked gets the question, since **Sign in with {name}** never makes an account by itself. **I already have an account** ends the question and goes to Sign in, then to the line that links on **Account**. With passwords off that would lead back to the same question, so the page names the owner's reset link in its place. **Use another {name} account** begins a new sign-in that asks the provider to let the person choose (D-261223-514), and keeps the tab's invite and return path for it. Its new cookie ends the old question. When it names the same person again, the page says so. **Make a new account** is offered to whoever could make one without the provider (D-261223-504):

| The tab holds | The account is made |
| --- | --- |
| A sign-up invite | In every sign-up mode |
| A campaign invite | In `invite` and `open`, and joins the campaign |
| No invite | With `OIDC_AUTO_CREATE=true`, unless the mode is `closed` |

The answer carries the invite and the display name, for which the page suggests the provider's. It runs through sign-up's own code: the limited check that shows an invite's preview, then `redeem:ip` and the join budgets, or `signup:ip` and `signup:site` with no invite, then `lockSignupAddress()`, the trip's row and the campaign's lock. The invite is spent only when the account is made, and an ended one makes none. No Turnstile check is asked for without an invite, since the person has just signed in at the provider and the daily budgets still count. An invite code keeps its own.

The account has no password. Its address must be one the provider calls verified, passes `normalizeEmail()` and is saved as confirmed, with mail set or not. Without one the page says so at once and offers no **Make a new account**, and the route answers `403 sso_no_email`. An address an account here already has answers `409 sso_email_taken`, binds nothing and counts in `signin:ip`, as sign-up's `email_taken` does. That failure and the end of the question commit together, and an answer that finds the question gone counts none, so each address tried costs a trip and two answers at once are one failure. When another tab made this identity's account first, the second signs in to it, whatever that tab took before it: the invite's last use, the campaign's last seat or a budget's last slot. So any refusal is followed by one more look for the link, and stands when there is none, or when that sign-in is refused too. The link is saved with `on conflict do nothing`, since a unique violation would end the transaction. When it saves no link, nothing of the new account stays: the account, the invite's use and the seat in its campaign roll back, and the person signs in to the account that has the identity.

### 3.2 Linking and unlinking

**Link** takes the current password through `checkCurrentPassword()` before the trip, which asks for a sign-in at most a minute old with `max_age=60`, as a request alone (D-261223-513). The finish and the answer both need the session that began it, with the account's `auth_epoch` unmoved, under `lockForChange()`. An identity linked to another account answers `409 sso_taken`, also when two accounts link it at once and the key decides, and an account linked at this issuer `409 sso_linked`.

**Unlink** takes the current password, deletes the link and ends every other session, with the reason `unlinked`. It answers `409 sso_only_way_in` when the account has no password or passwords are off. Linking ends no session. Each sends a notice to the account's address when the server sends mail.

A finished password reset deletes the account's link in every mode, so whoever holds the mailbox takes the account back (D-261223-512). The reset page, the "you already have an account" email and the link's notice say so. A password change keeps the link, and its page names it.

### 3.3 Confirming with the provider

An account with no password confirms a password change, an email change or **Delete account** with a fresh sign-in, and so may any linked account while passwords are off (D-261223-506). For any other account the start and `authorizeChange()` take the password alone. The page starts a `confirm` trip that names the change. Its request carries `max_age=60` and asks for `auth_time` in `claims` as essential. The finish needs an `auth_time` no earlier than 60 seconds before the trip's start and no later than 60 seconds ahead of the clock, for the identity linked to this account, in the session that began the trip. A missing `auth_time` and one out of those bounds both answer `403 sso_not_fresh`, and the log tells them apart. Another identity answers `403 sso_wrong_person`.

The finish then uses the trip's row up and writes a proof under the account's lock, with the link read again, in place of the session's last one. Its new token goes into a cookie of its own, `__Host-hoard-sso-proof`, with the flow cookie's flags and 5 minutes. `authorizeChange()` takes a live proof for that cookie, session, change and epoch, and `lockForChange()` deletes exactly one row in the transaction that makes the change, so a proof works once and a refused new password does not spend it. An email change on a server with mail spends it before the mail is queued. Without a live proof the change answers `403 sso_confirm_needed` before it takes a `reauth:try` slot, since nothing was guessed.

### 3.4 With passwords off

`OIDC_PASSWORD_LOGIN=false` turns off the five routes that take or set a password to get in, each with `403 password_login_off`: `/api/sign-in`, `/api/password/forgot`, `/api/sign-up`, `/api/sign-up/finish` and `/api/sign-up/invite`. Invites go through the provider, so an account made in this mode is linked from its start (D-261223-505). A sensitive change takes a live proof, or the password where the account has one.

The owner's `reset-link` is then the only source of a reset, and the way in for an account that has no link. The command alone sets `by_owner`, and in this mode a reset link's check and its use take no other, so one mailed before the change, or by a route somebody forgot to turn off, answers `410 link_gone`. It is refused and not spent, so it works again if passwords come back on within its 30 minutes. That reset sets a password, removes any link, signs this browser in and ends every other session, in one transaction with `startSession()` first for the lock order. The cookie is set after the commit, and the link card opens. The page and the link card name the account's address, a browser signed in to another account is asked to sign out first, and the command says that whoever opens the link is signed in. The `accounts` command shows who has a password and who is linked, and in every password mode the start logs how many accounts cannot sign in.

Whoever gets into an account can change it, through its link or with a password they set, and each change ends every unused reset link, the owner's too. So `recover <email>` ends all of it in one transaction under the account's lock ([recover.ts](../../server/accounts/recover.ts)): the password, the link, every session with its trips and fresh sign-ins, and every link sent for the account. It raises the epoch, which refuses what was checked before it and has not committed yet, and makes the owner's reset link. `reset-link` names it for that case (D-261223-517). A reset link that is mailed leaves the owner's alone, and whichever is used first ends the other.

While passwords are on and the server sends mail, whoever reads the mailbox at the account's address can still ask for one, and gets the mail that says the owner's was used. So `recover <email> <new address>` moves an account that somebody changed to a mailbox of theirs to its person's own address, in the same transaction and before the link is made (D-261223-518). The address is checked as any new one is and stays unconfirmed, and one another account uses is refused with nothing changed. No mail goes to either. Without a new address the command says what the mailbox can still do, where that holds.

With a provider that sends no `auth_time`, an account with no password needs one such reset before it can change its address, and the owner's `delete-account` to be deleted. That is accepted. Without `auth_time`, somebody at an open browser that is signed in to Hoard and to the provider could confirm any change with one tap. operations.md says so beside the setting, with what the common providers send.

## 4. Routes

A bound request names the session its page was opened under, as in [m1-accounts.md](m1-accounts.md#3-routes).

| Route | Needs | Answers |
| --- | --- | --- |
| `GET /api/config` | nothing | gains `sso: {name, newAccounts} \| null` and `passwordLogin` |
| `POST /api/sso/start` `{kind: "sign_in", another}`, where `another` asks for a choice of account | nothing | `200 {url}`, `503 sso_unavailable` |
| the same, `{kind: "link", password}` | session, bound, and password | also `403 wrong_password`, `409 sso_linked` |
| the same, `{kind: "confirm", change}` | session, bound, and a link | also `409 sso_not_linked`, and `409 sso_use_password` where only the password counts |
| `GET /api/sso/callback` | nothing | `303` to `/sso` |
| `POST /api/sso/finish` `{code, state, iss, error}` | flow cookie, and for a link or a confirm its session | `200` with `{kind: "sign_in", account}`, `{kind: "confirm", change}`, `{kind: "ask_link", label, email}` or `{kind: "ask_new", label, name, email}` |
| `POST /api/sso/answer` with `state` and `{answer: "link"}`, `{answer: "new", displayName}` with an invite and `turnstileToken` as sign-up takes them, or `{answer: "cancel"}` | flow cookie, and for a link its session | `200 {kind: "link"}`, `200 {kind: "sign_in", account, campaignId}` or `204` |
| `GET /api/account/sso` | session, bound | `{link: {label, linkedAt} \| null, confirmed}`, the change this browser holds a proof for, or null |
| `DELETE /api/account/sso` `{password}` | session, bound, and password | `204`, `409 sso_only_way_in` |
| `DELETE /api/session` | nothing | ends the browser's trip too, and the session that trip made. `204`, or `200 {linked: true}` when an account it signed out is linked at this provider |

Every `/api/sso` route answers `404 not_found` when no provider is set. A finish or an answer with no flow cookie, a wrong `state`, a row that is used, unknown, old or of another kind, another session or a moved epoch answers one code, `400 sso_expired`. `access_denied` answers `400 sso_cancelled`, and everything else that goes wrong with the provider `400 sso_failed`.

A null password hash is refused by rule, whatever was typed, after the one hash an unknown address costs. The account's own shape gains `hasPassword`, and a reset link's check says whether the account has a link.

## 5. The protocol

`server/sso/oidc.ts` holds the protocol and imports nothing of Hoard's: it is given a fetch and a clock, so raccoon-core can take it later.

- Discovery from `<issuer>/.well-known/openid-configuration` alone, whose `issuer` must be the setting exactly. When it is not, the log names the provider's spelling, since a slash at the end is the likely cause. Discovery and keys are kept an hour, one request at a time. An unknown `kid` fetches the keys again, at most every 30 seconds, whether the last fetch worked or not. Until then the keys held still count, and with none held the last refusal is the answer. A discovery that failed is tried again at the next start.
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
| A shared browser's open provider session gets linked, or an account, for the wrong person | The question names whom the provider sent back before anything is bound, a link's with the address the provider gives too |
| A stolen session cookie links the thief's identity | Linking takes the current password first, only a link's own trip can end in one, the address gets a notice, and a reset removes the link. Somebody who copies the flow cookie as well can finish that trip as themselves within its 10 minutes |
| A stolen session of an account with no password | A sensitive change needs a sign-in as the same `sub` at most a minute older than the request, and the proof cookie of the browser that got it, once, for the one change. What remains is that minute at an open browser, and somebody who copies both cookies within 5 minutes |
| A provider account with somebody's address | No lookup by address. A new account is made only for a verified address no account here has. A provider that calls a typed address verified lets a person make an account under somebody's, or learn that one has an account at `signin:ip`'s pace. operations.md warns of it beside `OIDC_ISSUER`, and the mailbox's owner takes such an account with a reset, or with the link from the server owner's `recover` |
| A forged, replayed or swapped token, another client's token, another issuer's answer, a code from another trip | Section 5's checks, PKCE, `nonce`, and a row that works once |
| The provider's settings, or a taken-over app container, used to reach the local network | The names the owner set, on 443, from the strict port, and a private address only as `OIDC_ADDRESS`. A taken-over container can ask whatever answers there, usually a reverse proxy, for any site it serves |
| The provider's operator | Can enter every linked account and confirm its changes, as operations.md says |
| A `sub` that is a username, or is used again after the provider is rebuilt | Its next holder gets the account. operations.md asks for a stable one and gives the statement that drops every link |
| An open provider, such as Google, fills the server with accounts | `OIDC_AUTO_CREATE` is off by default, `signup-mode closed` stops it, open sign-up's daily budgets apply, and operations.md says to limit the client first |
| **Sign out** on a shared computer | Ends the browser's trip and its question, also while the provider answers its finish, and the session it made, so nothing under way signs the last person in, and nothing the tab kept shows the next one their address. The provider's own session stays, so one tap signs in again, and the page says so |
| The provider is down, or somebody is removed there | Passwords keep working unless turned off. Hoard sessions last until they end here, and `sign-out <email>` ends them |
| A restore of an older backup | Brings back links removed since, as `finish-restore` says |

## 8. Limits and logs

`sso:start` and `sso:finish` allow 60 an hour each from one client address, and `sso:finish:burst` 10 finishes in 10 seconds. Without the last, an hour's finishes sent at once with made-up codes would keep the 4 requests everybody shares busy past the next person's 10 seconds. A finish takes both before it takes the trip, so one refused there works a moment later. A sign-in also takes a `signin:ok` slot, a new account section 3.1's budgets, and a link and an unlink a `reauth:try` one with the password's own failure delays. A sign-in's start and its finish look first whether a `signin:ok` slot is left, so nobody is sent to the provider for nothing or loses a trip to it. A link's and a confirm's start look first whether the page's session is still the browser's, so one from a tab left open takes no `sso:start` slot, and is told to stop even with none left. An answer needs a finish's row, so it has no limit of its own. Lines: `signed in` gains `method`, `sso failed` has a `reason` from a fixed list that operations.md explains, and for a request that never got its answer the `cause`, which is the error's code or else its name, and `proxy_refused_` with the status where the egress proxy refused the tunnel, and `sso linked`, `sso unlinked`, `sso confirmed` and the sign-up lines name accounts by ID. No line holds a code, a token, a `sub`, a label or an address, and the provider's texts appear only as the issuer or the hosts that sections 5 and 6 refused.

## 9. Screens

Words that send a person to a password, or to **Forgot password**, show only where that works, in emails too, and otherwise say "Ask whoever runs this server for a reset link." Where the provider fails, the half about a password is left out instead, since a reset link is no cure for that.

| Where | Words |
| --- | --- |
| Sign in | **Sign in with {name}**, "or with a password" as the line between, then the form. Both buttons are main steps, since each is a whole way in by itself. The provider's button alone when passwords are off |
| Sign up and an invite's page | The same, when the tab holds an invite or anyone may make an account. The button stands alone where nobody can sign up with a password, as without an invite on a server whose sign-up is by invite |
| `/sso` | "Signing in with {name}...", "Linking {name}..." or "Confirming with {name}..." |
| A link's question | "Link {label} to this account?" with the account's address, and the one the provider gives. "Someone else? Sign out at {name} first." **Link**, and **Cancel**, which goes back to the line of Account it began on |
| A new person's question | "No account here is linked to {label}." **I already have an account**, and **Make a new account** with **Display name** and "It will use {email}." Then **Use another {name} account**, "Or sign out at {name} first.", and **Cancel**. When no account can be made: "To make a new one, ask whoever runs this server for an invite.", or in `closed` "This server isn't taking new accounts.", or where anybody may sign up by email "To make a new one, sign up with your email address, then link {name} in your account." and **Sign up**. With passwords off, in place of the first button: "Already have an account here? Ask whoever runs this server for a reset link." |
| On the way there from **Use another {name} account** | "Going to {name}... If its page doesn't open, try again." **Try again**, and **Cancel**, which goes back to the page the trip began on |
| The same person after **Use another {name} account** | "Still {label}. Sign out of {name} in this browser, or wait a minute, then try again." above the question |
| `sso_email_taken` | "An account here already uses {email}. Sign in with your password, then link {name} in your account." |
| `sso_no_email` | "{name} didn't say that your email address is verified, so it can't be used for a new account. Whoever runs {name} can change that.", in place of **Make a new account** |
| `sso_cancelled`, `sso_expired` (but **Cancel** closes quietly on it), `rate_limited` | "Signing in with {name} was cancelled.", "Linking was cancelled." or "Nothing was confirmed." "That took too long, or was started somewhere else. Try again." "Too many tries from your network. Try again in {time}." |
| `sso_failed`, `sso_unavailable` | "Signing in with {name} didn't work. Try again, or use your password." "{name} isn't answering. Try again soon, or use your password." A trip from Sign up leaves the password out, since nobody there has one yet |
| Account, **Single sign-on**, not linked | "Sign in with {name} instead of a password. Your password keeps working too." **Current password**, **Link {name}** and **Cancel**. The line says "Not linked" while it is shut. Shut before the browser has gone to {name}, by **Cancel** or by its title, it takes that way back, so nobody is sent there late and no draft in another line is lost. **Confirm with {name}** does the same |
| Linked | "Linked to {label} on {name}." "Unlinking signs out your other devices." **Current password**, **Unlink** and **Cancel**. The opened line is the step that asks, so no other comes first. The line says {label} while it is shut. With no password: "It's the only way into this account. Set a password to unlink it." With passwords off: "To link another, ask whoever runs this server for a reset link." |
| Neither a password nor a link at this provider | In the line, and in place of a confirm: "This account has no password. Set one with **Forgot password** first." |
| Notices there | "Linked. You can now sign in with {name}." and "Unlinked. Sign in with your password from now on." take the form's place until the line is opened again, so that **Link** never comes up where **Unlink** was. `sso_taken`: "{label} is already linked to another account here. Sign in with {name} to use that one." `sso_linked`: "This account is already linked. Unlink it first." |
| Email, Password and Delete account, with a fresh sign-in | "Confirm it's you by signing in to {name} again." **Confirm with {name}**, beside **Current password** where either works. After it: "Confirmed. Make this change within 5 minutes." and the form without **Current password**. Where the page can't read whom the account is linked to, and the account has no password: "Can't tell how you sign in right now. Try again under Single sign-on." |
| `sso_confirm_needed`, `sso_wrong_person`, `sso_not_linked` | "That confirmation ran out. Confirm again." "That isn't the {name} account linked here." "Link {name} first." `sso_use_password`: "Use your current password." |
| `sso_not_fresh` | "{name} didn't show a new sign-in. Try once more. If that fails too, set a password with **Forgot password** and use that.", or "use your current password." where there is one. On **Delete account** with passwords off: "ask whoever runs this server to delete your account." |
| `password_login_off`, on a page from before the change | "Signing in with a password is turned off on this server." |
| Forgot password, with passwords off | The same, then "If you can't sign in, ask whoever runs this server for a reset link." and **Back to Sign in** |
| Reset, on a linked account | "This also unlinks {name}. If you didn't link it, whoever did loses the account." |
| After a reset with passwords off | "You're signed in. Link {name} now, since this browser is the only way into your account until you do." |
| After any **Sign out** of a linked account, and one of any account in another tab, also by another account's sign-in there, or whose answer was lost, which can't tell | "You may still be signed in to {name}." above the provider's button on every page that has it, and above **Try again** where that begins a sign-in on `/sso`, until the page loads anew |

## 10. Tests

The tests bring their own provider, which signs real tokens and can lie in each way below. It can also treat `max_age` as each common provider does: ask without end on 0, ignore 0, and count the age from the request or from the present. It runs on another site than the app, `127.0.0.1` beside `localhost`, since another port alone would pass a design that reads `Strict` cookies on the return.

- **Protocol, unit:** each check of section 5 against a wrong value, each algorithm, a key of another type or curve, key rotation and its 30 seconds, both proofs of the client, a hanging, huge, redirecting and malformed answer, and a randomized test that changes one part of a good answer at a time and expects a refusal.
- **Routes, integration:** the three trips and each question, with a second finish or answer, a finish after the question, an answer before the finish, two at once with a question that can still be answered, a link and a new account for one identity at once, with the accounts, links and uses of the invite counted, an old trip, another browser's cookie, another or an ended session, and a password change meanwhile. Two tabs with two identities, the older one answered. A sign-out and **Delete account** while a finish of each kind waits for the provider or for the account's lock, and after the finish or an answer made a session whose cookie the browser does not have yet. A `link` answer to a sign-in's question with a session there, a `new` answer to a link's, and a question from before a change of issuer. An `auth_time` that is old, missing or ahead of the clock. A proof with the session alone, in another session, for another change, twice, by two changes at once and after 5 minutes, and a trip's own token as one. Section 3.1's table in every mode, an ended invite, a full campaign, two first sign-ins at once. A reset, an unlink and a password change on a linked account, and section 3.4, with a mailed and an owner's link each made before and after the change, and no email that holds a reset link. Password sign-in to an account with no password beside an unknown address, with an empty password and the decoy's own text too: the same answer, statements and one hash. Every route the app registers, asked with no session and passwords off, so that a new one which takes a password fails the test. Budgets, logs searched for every secret the provider gave, and every route in the cross-site test.
- **Races, randomized:** starts, finishes, answers, unlinks, resets, password changes and sign-outs in random order for two accounts. An identity belongs to one account, an account has one link, one made for a person is linked to them, none loses its only way in but by the reset that signs its browser in, a proof changes one thing once, no session or link outlives the unlink or reset that ended it, and a sign-out leaves its browser no session of the trip it was on.
- **Taking an account back, integration:** `recover` on an account with and without a password and a link, whose holder has sessions, a fresh sign-in, trips under way and each kind of link, on a server with passwords on, off and without single sign-on. Each thing a holder can be doing, first and second in line for the account's lock: signing in both ways, a password change by password and by a fresh sign-in, a confirm, a link, an email change asked for and finished, a confirmation and a reset. Only the owner's link is left, and it works. The same with a new address, where a request for a link at the old one is answered as at an unknown address and changes nothing, and an address another account uses changes nothing at all.
- **Settings and egress:** each refusal in section 1 in the app and the entrypoint from one table of cases. In the pinned Squid image: the issuer's host allowed at `OIDC_ADDRESS` on 443 from the strict port, and refused at another private address, on another port and from the public port, as is a name of `OIDC_HOSTS` with a private address.
- **Browser:** the three trips by mouse and by keyboard, each question and failure, a question reloaded with an invite held, `/sso` opened with nothing to finish, an invite and a page's address kept, Back and then Forward, a load stopped on the way there, a sign-out in another tab, also while the server finishes this one's trip and while this one sleeps, and axe, at 320, 360, 390, 768 and 1,280 px, with a 40-character name and a long label at 320. The trips on an iPhone, in Safari and from the Home Screen, which As built records.

## 11. Commits

1. The protocol and the test provider. 2. The tables. 3. The settings and egress. 4. Signing in, the question and accounts made with the provider. 5. Linking, unlinking, resets and the notices. 6. Confirming with the provider. 7. Passwords off, and the owner's commands. 8. The screens. 9. operations.md, FEATURES.md and the assurance case, with As built.

operations.md says what each common provider sends and does: whether it sends `auth_time`, how it counts `max_age`, and that at Authelia before 4.38.16 and Pocket ID 2.6 **Use another {name} account** alone fails.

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
- **D-261223-513. A link and a confirm ask for a sign-in at most a minute old, with `max_age=60`.** Rejected: 0, which Authelia answers with a new sign-in every time, even right after one, and which authentik before 2026.11 takes for not sent, and `prompt=login`, which Google does not document. Why 60: the finish takes an `auth_time` up to 60 seconds before the trip, so the request asks for what the finish accepts. A slow second factor or consent page starts nothing over. By their public source, Authelia 4.39 counts the age up to the request, and authentik, Keycloak 26 and Pocket ID 3 look at it only before a consent page.
- **D-261223-514. Use another account sends `prompt=select_account` beside `max_age=60`.** Google and Pocket ID show a choice of accounts for the first. The others ignore it and may show a sign-in page for the second. Authelia before 4.38.16 and Pocket ID 2.6 refuse the first, so there that button alone fails. Rejected: offering it on a link's question, since a new link's trip needs the password again.
- **D-261223-515. Once its changes are in, a run of `db/schema.sql` locks no account table whole.** Each `alter table` on one is made only while its change is missing, two older ones on `auth_sessions` and `email_tokens` included. Rejected: only `users`, since a run that waits elsewhere would still hold every request at its session. The campaign tables stay as they were, locked by each run, since every policy and trigger there is dropped and made again.
- **D-261223-516** was replaced by D-261223-517 in round 1 of the review of the screens.
- **D-261223-517. The owner's `recover <email>` ends every way into an account together, and makes the owner's reset link in the same transaction.** Replaces D-261223-516, whose `unlink <email>` ended the link and the sessions alone. Whoever had set a password by then still signed in with it, and ended the next `reset-link` with a change of it, and whoever had unlinked the provider themselves was not touched at all. `recover` works whatever the account has, however the server signs people in, and keeps the account's pages and campaigns. It mails no notice. Rejected: a `reset-link` that does this when it is printed, since it is also printed for a person who only forgot a password and may never use it, an owner's link that no change of the account ends, since a person who changed their password expects every older link to be dead, and a guide that gives commands to run in order, with a moment between two of them. A mail from **Forgot password** no longer ends the owner's link, since anybody who knows the address can ask for one.
- **D-261223-518. `recover <email> <new address>` gives the account its person's own address in the same transaction.** Somebody who had moved the account to their own mailbox could ask for a link there again and again, and win against the owner's link. The owner vouches for the address, as they do when they hand over the link, so it counts at once, unconfirmed. Rejected: a mail to the new address first, since the other one keeps the account until it is answered, a command of its own for the address, with a moment between the two, and the guide's advice to change the address back once the person is in, which is that race.
- **D-261223-519. A finish marks its trip's row and does not delete it, everything it makes needs the row, and the row keeps the session it made until the cleanup deletes it.** A sign-out can come while the provider answers, which may take seconds, or after the session is saved and before its cookie reaches the browser. It carries the trip's cookie each time, so the row is where the two meet: before the finish saves, the sign-out finds the row and deletes it, and after that it finds the session's name in it and ends that session. The sign-out deletes the row on its own, before it locks an account, since the finish locks the account first and the row after. Rejected: deleting the row as the finish takes it, which left the sign-out nothing to find, a transaction held open over the provider's answer, which keeps a database connection for up to 10 seconds, and a token from the page that names the finish it ends, which another tab does not have. What remains: a browser with trips from two tabs carries the newer one's cookie alone, so a sign-out in those seconds does not end the older one's finish.
- **D-261223-520. A sign-out takes the invite that a trip kept, and leaves one the tab opened itself.** The full page load would drop the invite, and the tab keeps it past that for one person alone. Whoever is next would see which campaign it is for, and could use it. It goes from the tab's memory and its storage, so Sign up and Join open without it, while the link still works for whoever has it. A link the tab opened becomes the trip's when a trip begins with it. Rejected: keeping it, and dropping every invite, since Sign up asks somebody signed in to sign out first and then takes the invite they opened.

## As built

Where the build departs from the sections above, and why.

- **`authorizeChange()`** in [reauth.ts](../../server/accounts/reauth.ts) decides between the password and a proof, and `checkCurrentPassword()` still checks a password alone, since linking and unlinking take nothing else (section 3.3).
- **Unlinking an account that has no link** answers `204` and changes nothing, so a repeat of a request whose answer was lost says that it worked.
- **`sso failed`** has one reason beside the protocol's list, `wrong_person`, with the account's ID: somebody else than the one linked confirmed a change.
- **A finish the limits refused** keeps its trip on the server, so **Try again** sends the same finish once more, as it does after one no answer came to. After any other failure it begins a new trip.
- **A failed link or confirm** opens the line of Account that began it with its words in view, or the step of **Delete account**, and only a failed sign-in stays on `/sso`, which has no other page to go back to.
- **I already have an account** goes on to the path the tab kept, where there is one, so an invite's page opens again after the password.
- **Cancel** goes back at once and does not wait for the server, whose question ends by itself within 10 minutes.
- **Back from the provider** opens the page the trip began on with its invite, and the tab keeps the trip until its return, a sign-out or its 10 minutes, so **Forward** still finds them.
- **The provider's button** works again as soon as the browser is on its way there, since nothing tells the page that its person stopped the load. Another press gives the old load up first, so that it can't take the new trip's cookie.
- **The form of a sensitive change** appears only after the fresh sign-in, so nobody types a new address or password that the trip then loses.
- **An account with no password** has **Set password** on its line in place of **Change password**, and then "Password set. Every other device is signed out." in the form's place until the line is opened again.
- **The provider's buttons** may take a second line, since a name can have 40 characters.
- **The integration tests** run in two shards on GitHub, since the suite with these tests no longer fits in one job's 45 minutes.
- **axe** is no dependency of this app, so the browser tests find every control by its role and name and check the layout, the sizes to tap and the focus instead.

Not checked yet: the trips on an iPhone, in Safari and from the Home Screen, and any provider but the tests' own. [operations.md](../operations.md#changes-that-ask-for-a-fresh-sign-in) marks what it says of the common ones as read, not tried.
