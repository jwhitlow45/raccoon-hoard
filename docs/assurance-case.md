# Security assurance case

**Status: draft, November 2026.** Raccoon Hoard is not built yet. This page
is the security design the app must meet, written before the code, so it
says "must" and "will" where RaccoonVTT's says "does". As each part is
built, its claims become statements of fact with links to the code and the
tests behind them. Until then nothing here describes running software. The
limits and lifetimes are starting values: RaccoonVTT's where it has one,
and otherwise a proposal that the design note building the feature
confirms or changes.

This page sets out what Raccoon Hoard will promise about security, what it
will not promise, and why there will be good reason to believe the promises
hold. It covers who might attack a server, where trust changes hands, the
design principles the app follows and the common weaknesses it guards
against. Most of it carries over from
[RaccoonVTT's assurance case](https://github.com/jwhitlow45/raccoon-vtt/blob/main/docs/assurance-case.md),
whose practices are built and tested there.
[Requirements for Hoard's own features](#requirements-for-hoards-own-features)
adds what user accounts, live co-editing and sharing outside a campaign
need, and [Running a server on the internet](#running-a-server-on-the-internet)
says what an operator adds to put a server online. The
product design is in [exploration.md](design/exploration.md), and
[SECURITY.md](../SECURITY.md) explains how to report a vulnerability.

## What you can expect

These will be the software's security requirements, on every server. The
sections below say how the design meets each one.

1. **Each person sees only what their audience allows.** A page, secret
   block, DM-only field value, true name, note, session log entry, map pin
   or image outside a viewer's audience must never leave the server for
   that viewer's device, and neither may anything that points at it:
   links, search results, backlinks, counts, timestamps, notifications,
   history or exports. A reload or the browser's developer tools will
   reveal nothing more
   ([exploration.md section 4](design/exploration.md#4-the-visibility-model)).
2. **A note marked "only me" is for its author alone.** No DM, no other
   member and no admin page view of the campaign receives it. "Me and the
   DM" is the choice that shares a note with the DMs.
3. **Only members get into a campaign, and only as far as their role
   allows.** Every read and every change is checked on the server against
   the caller's membership and role in that campaign (DM, Player or Viewer)
   and the audience of the row it touches, never trusted from the device. A
   member who is removed or whose role changes loses access at once.
4. **Accounts are hard to take over.** Passwords are kept as argon2id
   hashes, sign-in attempts are limited per client address, an address
   under attack asks for a challenge, and sign-in, sign-up and password
   reset answer the same whether or not an email address has an account.
   A password change signs out every other session, and a reset signs out
   every session.
5. **Secrets are stored safely.** Session tokens, email confirmation and
   reset tokens, invites, share links and API tokens are 256-bit random
   values, and the server keeps only their SHA-256 hashes. Invite codes
   typed by hand are 50-bit values with their own failure limits. A copy the
   app must show again is encrypted with AES-256-GCM under a key that never
   enters the database.
6. **One account, campaign or visitor cannot take the server down.** Rate
   limits, quotas per account and per campaign, size limits on every
   document and upload, and socket caps bound what any address, session,
   account or campaign can cost.
7. **The server cannot be turned against its own network.** The app will
   have no direct route to the internet. It reaches out only through a
   proxy that allows a short list of hosts, and fetches an image from its
   address only from an address it looked up and checked, refusing every
   private one ([Outbound requests](#outbound-requests)).
8. **Uploaded and imported files are treated as hostile.** Images are
   checked by their contents, decoded only by a short list of image
   loaders, re-encoded and stripped of metadata. Campaign imports, pasted
   rich text and co-editing updates are validated and bounded before
   anything is kept.
9. **Browsers get the usual protections.** A strict Content Security
   Policy, HSTS, `SameSite=Strict` cookies, cross-site request checks and an
   exact Origin check on the WebSocket. Text people write is never turned
   into HTML, and links in it open only `https:` and `mailto:` addresses.
10. **Personal data is kept to what the app needs.** An account holds an
    email address, a display name and a password hash, and other members
    never see the address. Campaign text never goes to an outside service:
    the app has no AI features, and its emails carry links, never note
    text. Logs never hold passwords, tokens, email addresses or note text.
    A person can export their data and delete their account.
11. **Releases can be verified.** Every release's image, source archive and
    SBOM will be signed in GitHub Actions and carry build provenance, as
    RaccoonVTT's are.

## What you cannot expect

- **The server's operator can read everything.** Campaigns are not
  end-to-end encrypted. Whoever runs a server, or can read its database,
  can read every campaign, every "only me" note and every account's email
  address. The admin page records each time it opens a private campaign,
  but someone with the database needs no admin page. Use a server run by
  someone you trust.
- **A campaign's DMs are trusted with it.** Every DM of a campaign can read
  all of it apart from players' "only me" pages and notes, other DMs'
  secrets included, and can remove any member. Of what a player wrote, a
  DM writes the text of a page or note the party can edit, as every party
  editor does, renames a page in it through an alias, adds secrets and
  DM-only fields to a Character page shared with the DMs, and can take a
  shared page or note down into its owner's trash, where only its owner
  and the DMs see it. A DM never deletes it: its owner restores it as "only
  me" or deletes it, a DM can restore it, and otherwise it goes with the
  trash after 30 days. A member who leaves or is removed loses their "only
  me" pages in that campaign 30 days later unless they rejoin, or sooner
  when a DM frees their seat, and what they shared passes to the
  campaign's DMs then.
- **What a device received stays on it.** Narrowing an audience hides the
  content from then on, but cannot take back what a player already read,
  copied or saved. A party page's history keeps what the party could read at
  the time.
- **Invite links, share links and API tokens are bearer secrets.** Anyone
  holding one has what it grants until it expires or a DM revokes it.
  Campaign and page IDs are not secrets.
- **A public share link is public.** Anyone who gets it can read the
  party's view of the campaign, copy it and pass it on, until a DM revokes
  it.
- **An email address is only as safe as its mailbox.** Whoever can read an
  account's email can reset its password. A self-hosted server with no SMTP
  settings sends no email, so its owner resets passwords with an admin
  command and no address is ever confirmed but one a sign-in provider
  verified.
- **A linked account is only as safe as the sign-in provider.** Whoever
  runs it, or gets into a person's account there, can enter the accounts
  linked to it. The operator picks the provider, and
  [operations.md](operations.md#single-sign-on) says what to check first.
- **HTTPS is the front end's job.** The app speaks plain HTTP on a private
  Docker network and relies on the reverse proxy or tunnel in front of it
  for TLS. A production server will refuse to start with an origin that is
  not `https://`.
- **Limits are not a shield against a large flood.** They bound what each
  address, session, account and campaign can spend, but a large attack
  from many addresses needs help from the front end, such as Cloudflare.
- **Live editing's timing can show that a campaign is busy.** From
  milestone 5, a campaign's live work runs one task at a time, so a
  member's open or edit can wait behind DMs' work on pages that member
  cannot read. Every server-wide cap keeps a fixed floor free for each
  of up to 400 accounts, so a member inside its floors meets no answer
  that shows it, and only an account above its own floor may be answered
  `busy` or closed when a cap is full. Named load answers can come
  inside a floor too. A request that waits on the campaign's live work
  answers `429 busy` before it is accepted when the server's room for
  waiting requests is full, and, unless it narrows access, when it has
  not started within 10 seconds. An image upload answers `503 busy` when
  the server's memory leaves no room for its decode, and when the decode
  is ended for memory, however often. `422` stays for an image the
  decoder itself refuses, never for a decode ended by memory. When the
  server's HTTP connections are all busy, a new connection is refused
  before anything is read from it, so a live editing connection that has
  not yet asked to upgrade is refused with it, and when answers waiting
  on slow readers fill their room, the connection holding the most is
  closed. A request to the internet that waits out its deadline for one
  of the server's few outbound connections answers as its timeout does:
  an image fetched by its address fails, Cloudflare's check counts as
  unavailable, the breached-password check is skipped and logged, or an
  email is not sent. Above its
  floor, an owner's page can open read-only when other owners' pages
  fill the room kept for them, with words that do not name the cause.
  A save of a page anyone holds open waits on the campaign's live work,
  which runs on one executor for the whole campaign, so a DM's save of a
  page or a part hidden from a member, held open by the DM alone, slows
  that member's own answers a little, though nothing of the page reaches
  them. Which socket a full share of the send buffer closes follows the
  size of the message that did not fit, so a member at a DM's address,
  with a client made by hand and a queue of its own standing nearly full,
  can learn the rough size of documents it cannot read, never their
  text. The server's cap of 64 MiB reads the same size, and from any
  address once the queues of about five accounts stand nearly full. The delay, the answers above a floor and the named load answers
  are the accepted channels, and they show load and that one size, never
  content
  ([D-261222-21](design/m5-coediting.md#15-decisions),
  [D-261225-11](design/m5-coediting.md#15-decisions),
  [D-261225-13](design/m5-coediting.md#15-decisions),
  [D-261222-23](design/m5-coediting.md#15-decisions),
  [D-261222-30](design/m5-coediting.md#15-decisions),
  [D-261222-33](design/m5-coediting.md#15-decisions),
  [D-261222-34](design/m5-coediting.md#15-decisions),
  [D-261222-40](design/m5-coediting.md#15-decisions),
  [D-261222-44](design/m5-coediting.md#15-decisions),
  [D-261222-45](design/m5-coediting.md#15-decisions)). Per-page queues
  under a campaign gate are the fallback if measurement shows the delay
  large.
- **Unsaved live text can show that hidden storage is full.** A reader
  who watched a DM type and then sees that text revert when the page's
  live copy unloads learns that the DMs' storage budget, the page's size
  bound or the server's disk was full. It is a coarse, named channel: it
  shows storage use, never content
  ([D-261222-35](design/m5-coediting.md#15-decisions)).
- **Only the latest release is fixed.** Older releases do not receive
  security fixes.

## Threat model

**What is worth protecting:** the hidden parts of each campaign (DM pages,
secret blocks, DM-only field values, true names, unrevealed handouts and
pins, and notes and journals with narrow audiences), accounts and the
secrets that grant access (passwords, sessions, confirmation and reset
tokens, invites, share links and API tokens), members' email addresses,
the server's availability, the host and network the server runs on, and
the integrity of the releases people install.

**Who might attack it:**

| Actor | Can do | Trusted with |
| --- | --- | --- |
| Anyone on the internet | Reach the site, sign up where sign-up is open, try passwords and addresses, send any request they like | Nothing |
| A signed-in account | Everything an account may do outside a campaign: its own settings, the campaigns it creates, the invites it holds | Its own account |
| A former or suspended member | Keep what their device received, retry old IDs, links and tokens | Nothing in that campaign |
| A Viewer | Read what the party reads, and inspect and replay their own traffic | What the party reads |
| A player | Everything a Viewer can, plus write notes, edit party pages and pick their notes' audiences | What their audiences allow |
| A DM | Everything in their own campaign except players' "only me" pages and notes. Of what players wrote, only the text of what the party can edit, renaming through an alias, secrets on a Character page, and taking it down into its owner's trash | Their own campaign only |
| A share link holder | Read one campaign's public view | That view only |
| An API token holder (a RaccoonVTT server) | Read stat blocks and portraits from one campaign | Those, read only |
| A hostile file or document | Arrive as an upload, an image URL, a campaign import, pasted HTML or Markdown, a co-editing update or a D&D Beyond character | Nothing |
| A compromised dependency or CI step | Run code at build or release time | As little as possible (see below) |
| The server's operator | Everything on their server | Everything: they are outside this model |

The attacks considered include credential stuffing and password guessing,
account enumeration, stolen or planted sessions, stolen or replayed reset,
confirmation and invite tokens, cross-site requests, login CSRF and
WebSocket hijacking, script injection through rich text, pasted HTML and
links, SQL injection, reading or writing another campaign's rows by ID,
leaks of hidden content through side channels and the co-editing protocol,
server-side request forgery, path tricks in file names, decompression bombs
and oversized inputs, resource exhaustion, spam and mailbox flooding
through the app's own emails, and leaks of personal data through logs,
backups and exports.

## Trust boundaries

| Boundary | What crosses it | How it is guarded |
| --- | --- | --- |
| The internet to the front end | Every request and WebSocket message | TLS at the front end, then every check below |
| The front end to the app | Requests and the client's address | The app believes a forwarded client address only when `TRUST_CF_CONNECTING_IP=1` says the front end overwrites it, as in RaccoonVTT ([clientIp.ts](../server/auth/clientIp.ts)). At `0`, the first request that carries `CF-Connecting-IP` writes one warn line naming the setting, since every visitor then shares the front end's limits ([ratelimit.ts](../server/auth/ratelimit.ts)) |
| The app to Postgres | Queries | An internal network with nothing else on it, and parameterized SQL, the defense against injected SQL. The app's runtime connections log in as a role of their own (`DATABASE_APP_ROLE`) that owns nothing, belongs to no role and cannot become the owner, under row-level security, which bounds a check the app's own code misses. Only the schema run at boot and the admin command use the owner's login, a superuser in the compose files, and the app refuses to start on a pool that is the owner, a superuser, bypasses row-level security, can create in `public` or owns any object, large objects, default privileges and temporary objects aside ([db.ts](../server/db.ts), [app.ts](../server/app.ts), [tests](../server/appRole.itest.ts), [m2-campaigns.md](design/m2-campaigns.md#2-row-level-security)) |
| The app to the internet | Email, Turnstile checks, images by address, requests to the sign-in provider, D&D Beyond characters | An egress proxy with a strict port for named hosts and a public-image port that takes only an address the app looked up and checked and refuses private ones, and every response treated as hostile |
| The sign-in provider to the app, through the person's browser | A code and a `state` in the address | A page that sends both in a same-origin request, a `state` made from a cookie of the browser that began the trip, so no other browser can end it, and a code redeemed with PKCE ([sso.ts](../server/http/sso.ts)) |
| One campaign to another, one role to another, one audience to another | HTTP actions, WebSocket messages and co-editing updates | The caller's membership row read on every request, one permission module for every action, and one projection per viewer for every read |
| A share link to its campaign | Reads of the public view | A projection of its own, read only, with no session |
| An API token to its campaign | Reads of stat blocks and portraits | Routes of its own that take only a bearer token, and that every other route refuses |
| The admin page | Accounts, campaigns and storage | A separate password hash, a separate session cookie and its own login limits, as in RaccoonVTT, and a record of every private campaign it opens |
| Source to release | Code, dependencies and signatures | Pinned dependencies and actions, read-only workflow tokens by default, an approval before an image is published, and builds anyone can repeat |

Every Docker network in the stack will be internal except the egress
proxy's way out, so a container that is taken over has no route of its own
to the internet or the host's network.

## Secure design principles

The app follows the classic principles of Saltzer and Schroeder:

- **Economy of mechanism.** One Node process, one projection function that
  every read path goes through (HTTP, WebSocket, search, exports,
  notifications, emails, share links and View as), and one permission
  module for every change. Hand-written SQL in one schema file, with no ORM,
  and few dependencies.
- **Fail-safe defaults.** A viewer's projection is built from an allowlist,
  so a table or column added later stays DM only until someone allows it on
  purpose. New content starts at its narrowest audience: a DM's new page is
  DM only, and a player's new note is "only me" until they pick otherwise. A
  row the caller cannot read answers exactly as a missing one does. A
  production server will refuse to start without its required settings or
  with development cookies. A Turnstile check that cannot reach Cloudflare
  refuses rather than lets through.
- **Complete mediation.** Every request, WebSocket message and co-editing
  update is validated, authorized and only then applied, on the server. A
  socket's membership is checked again every minute and at once on every
  membership, role or audience change, so a removed member or a narrowed
  audience takes effect at once.
- **Open design.** The code will be public. Security rests on secrets
  (keys, passwords and tokens), never on the code being hidden.
- **Separation of privilege.** The session cookie, invites, share links, API
  tokens and the admin password each grant something different, and one
  never stands in for another. Publishing a release's image needs an
  approval on top of a tag.
- **Least privilege.** Every container drops all Linux capabilities and
  sets `no-new-privileges`, every long-running one has a read-only root
  filesystem, and the app runs as an unprivileged user. The backup service
  never receives the app's encryption key. An API token reads stat blocks
  from one campaign and nothing else, and a Viewer writes nothing.
  Workflows start with no token permissions, and each job asks only for
  what it needs.
- **Least common mechanism.** The expensive limits count per session, per
  account, per address and per campaign, so one busy campaign does not
  starve another.
- **Psychological acceptability.** One audience picker everywhere, and View
  as shows exactly what a player's device receives, apart from that
  player's own "only me" notes, so a DM can check before revealing.
  Password managers and pasting work, passwords have no composition rules,
  and passkeys come later.

## Requirements for Hoard's own features

### Accounts and sign-in

- **Passwords** are 15 to 128 characters, counted as code points after
  Unicode NFC normalization, and are not on the bundled list of common
  passwords (core's copy of RaccoonVTT's, SecLists' 10,000 most common, MIT
  license). Since only one entry on that list has 15 or more characters, a
  new password is also refused when, lowercased with spaces and punctuation
  removed, it is the account's address, the part before its `@`, its
  display name or `raccoonhoard`, and when it is one character or one group
  of up to 4 repeated ([D-261129-16](design/m1-accounts.md#14-decisions)).
  The hash is of the NFC form. There are no composition rules and no forced
  changes ([Security decisions](#security-decisions), item 2). The rules are
  `newPasswordProblem()` in
  [server/auth/passwords.ts](../server/auth/passwords.ts), tested in
  [passwords.test.ts](../server/auth/passwords.test.ts) and
  [passwords.prop.test.ts](../server/auth/passwords.prop.test.ts). Sign-up
  and the password change check every new password with them
  ([signUp.ts](../server/http/signUp.ts),
  [account.ts](../server/http/account.ts),
  [tests](../server/http/signUp.itest.ts),
  [password change tests](../server/http/accountChanges.itest.ts)), and
  so do the finish of a sign-up by email and the reset
  ([signUp.ts](../server/http/signUp.ts),
  [emailLinks.ts](../server/http/emailLinks.ts),
  [tests](../server/http/signUpEmail.itest.ts),
  [reset tests](../server/http/emailLinks.itest.ts)). A password field
  takes at most 4,096 bytes as sent, and a password typed to sign in is 1
  to 128 code points after NFC, so every password sign-up takes, sign-in
  takes too ([shared/accounts.ts](../shared/accounts.ts),
  [tests](../shared/accounts.test.ts)). With the owner's breached-password
  check on, each of those routes also refuses a new password the Pwned
  Passwords range API reports, as `breached`, before the hash. Only the
  first 5 hex characters of the SHA-1 of its NFC form leave the server,
  asking for a padded answer, and an API that does not answer within 5
  seconds, or answers with anything but well-formed range rows, lets the
  password through with a log line, never as clear without one, since the check is
  an extra on top of the rules above ([Security decisions](#security-decisions),
  item 2, [pwned.ts](../server/auth/pwned.ts),
  [tests](../server/auth/pwned.test.ts),
  [property test](../server/auth/pwned.prop.test.ts),
  [route tests](../server/http/pwned.itest.ts)).
- **The suggested password** is five different words joined by hyphens,
  drawn uniformly with the platform's cryptographic random source from a
  list of 1,201, about 51 bits
  ([shared/passphrase.ts](../shared/passphrase.ts)). The list is
  RaccoonVTT's less every word in its SRD files or missing from Webster's
  Second International, so it holds no SRD name
  ([D-261129-18](design/m1-accounts.md#14-decisions),
  [shared/words.ts](../shared/words.ts),
  [shared/words-cut.txt](../shared/words-cut.txt)). A suggestion always
  passes the password rules, which
  [passwords.prop.test.ts](../server/auth/passwords.prop.test.ts) checks.
- **Hashing** uses argon2id at OWASP's minimum (m=19456 KiB, t=2, p=1),
  behind a queue of 2 hashes at once and 8 waiting. Beyond the queue the
  answer is `429 busy`, before any work, so a flood of sign-ins cannot
  starve the event loop or the thread pool
  ([app.ts](../server/app.ts),
  [tests](../server/http/signIn.itest.ts)). sharp does not share that pool:
  it decodes in a child process with a pool of its own, one image at a
  time behind a queue of 8, at a lower priority than the server
  ([decode.ts](../server/images/decode.ts),
  [decoder.ts](../server/images/decoder.ts),
  [tests](../server/images/decode.test.ts),
  [m4b-images.md](design/m4b-images.md#54-the-pipeline)).
- **Sign-in failures** are limited per address, with an IPv6 /64 counted as
  one: 20 per 10 minutes, then delays that grow up to 15 minutes, as
  RaccoonVTT's join limits do. When Turnstile is configured, a typed address
  with 10 or more failures in a sliding hour, from all client addresses
  together, needs a solved check for every sign-in to it. The failures are
  counted per typed address, as an HMAC of it, never per account, so an
  address with no account is challenged the same way and the check tells
  nothing ([D-261129-20](design/m1-accounts.md#14-decisions)). It is a
  challenge, never a lockout, since a lockout would let anyone who knows an
  address keep its owner out. Devices already signed in are never affected.
  The challenge comes before the account lookup and the hash, so a
  challenged guess never takes a place in the hashing queue, and the right
  password with a solved check signs in after any number of failures
  ([budgets.ts](../server/auth/budgets.ts),
  [signIn.ts](../server/http/signIn.ts),
  [turnstile.ts](../server/auth/turnstile.ts),
  [tests](../server/http/signIn.itest.ts),
  [Turnstile tests](../server/http/turnstile.itest.ts)). Without Turnstile
  the per-address limits and the hashing queue are the only bound, and the
  operator docs say so ([operations.md](operations.md#sign-in-limits)).
- **Successful sign-ins** are limited to 30 an hour per client address and
  every attempt to 100, and an account keeps at most 50 sessions, so a
  new session cannot reset the request limits and sessions cannot pile up.
  A new session past the 50 ends the account's least recently used one
  ([`startSession()`](../server/auth/sessions.ts),
  [tests](../server/auth/sessions.itest.ts)). The success limit is read
  before the hash and taken in the transaction that makes the session, so
  two sign-ins at its last slot let one through
  ([signIn.ts](../server/http/signIn.ts),
  [tests](../server/http/signIn.itest.ts)).
- **No answer tells whether an address has an account.** Sign-in gives one
  error for an unknown address and a wrong password, and an unknown address
  still runs one argon2id verify against a fixed hash, so both take the
  same time. Both run the same statements and record the same two failure
  rows, and a property test checks the same status, body and headers for
  live, deleted and unknown addresses
  ([signIn.ts](../server/http/signIn.ts),
  [tests](../server/http/signIn.itest.ts),
  [sameAnswer.prop.itest.ts](../server/http/sameAnswer.prop.itest.ts)). A
  reset request always answers "If an account uses that
  address, we sent a link", and the email goes out from a queue after the
  answer. With SMTP, sign-up always answers "Check your email", and an
  address that already has an account gets an email saying so, with a
  reset link, instead of a second account. Both routes answer `202 {}`
  once the body and the client address's budgets pass, and only then queue
  the job that reads the address, so a property test sees the same
  status, body, headers and statements for confirmed, unconfirmed, deleted
  and unknown addresses
  ([signUp.ts](../server/http/signUp.ts),
  [emailLinks.ts](../server/http/emailLinks.ts),
  [jobs.ts](../server/mail/jobs.ts),
  [sameAnswer.prop.itest.ts](../server/http/sameAnswer.prop.itest.ts),
  [tests](../server/http/signUpEmail.itest.ts)). An email change with
  SMTP answers `202 {}` once the account's own mail allowance and its
  current password pass, and its job then mails a link to the new address,
  or to an address that already has an account an email saying it cannot
  be used, so the same property test sees one answer and the same
  statements for every new address. Either job voids the account's older
  change links only while the session that asked is still live, so an
  older link left working tells nothing about the address either
  ([account.ts](../server/http/account.ts),
  [jobs.ts](../server/mail/jobs.ts),
  [tests](../server/http/emailChange.itest.ts)). An email invite answers the
  same whether or not the address has an account, and its job never looks
  the address up, so the route and the job run the same statements and
  send the same email for both
  ([invites.ts](../server/http/invites.ts),
  [tests](../server/http/emailInvites.itest.ts)). Without SMTP, sign-up
  and the email change cannot hide this, so such a server is invite only
  or closed ([Security decisions](#security-decisions), item 3), and its
  email change answers `409 email_taken` only after the current password,
  counted as a failed sign-in under that count's own lock, as sign-up from
  an invite is below ([account.ts](../server/http/account.ts),
  [tests](../server/http/emailChange.itest.ts)). Two slow channels are
  accepted, each with its cost: an email arriving one send later when the
  target has an account, and the split between the server-wide mail
  buckets, which someone can read by filling one with their own mailboxes,
  dozens of them, then asking for the target and for their own mailbox,
  at the price of an hour-long outage of that bucket that everyone notices
  ([D-261129-42](design/m1-accounts.md#14-decisions), the accounts design's
  [section 4.8](design/m1-accounts.md#48-same-answers-same-time)).
- **Sign-up** is open, invite only or closed, as the server's owner sets it
  with the admin command, which refuses open on a server without email
  ([admin.ts](../server/admin.ts), [tests](../server/admin.itest.ts)). A
  sign-up invite the owner makes is a link with 32 random bytes in its
  fragment, of which only the SHA-256 is stored, for 1 to 50 sign-ups over
  1 to 30 days, and the owner can revoke it at once
  ([invites.ts](../server/accounts/invites.ts),
  [tests](../server/accounts/invites.itest.ts)). An invite that is
  unknown, malformed, expired, used up or revoked answers one `410
  invite_gone`, and a use is spent only in the transaction that makes the
  account, so two sign-ups at an invite's last use make one account.
  Without SMTP, sign-up from an invite makes the account and signs it in at
  once, at most 30 an hour from one client address, and an address with an
  account answers `409 email_taken`, which counts as a failed sign-in. The
  address check and its failure row run under that count's own lock, so a
  burst of probes from one address, on any number of app instances, meets
  the delay after exactly 20, as hashed sign-ins do
  ([signUp.ts](../server/http/signUp.ts),
  [tests](../server/http/signUp.itest.ts)).
  A campaign invite, by link or code, takes the place of a sign-up invite
  in invite and open mode, and the account joins the invite's campaign in
  the transaction that makes it, with the invite's own role, so an invite
  that ended or a full campaign makes no account. Closed sign-up refuses
  one with `403 signup_closed` before the invite or the address is read,
  so it takes existing accounts only. Each is checked as Join checks one,
  under the same limits on guessing, and with SMTP the emailed link
  carries the invite's ID alone, so it finishes on any device while the
  invite works
  ([D-261129-13](design/m1-accounts.md#14-decisions),
  [D-261201-12](design/m2-campaigns.md#15-decisions),
  [signUp.ts](../server/http/signUp.ts),
  [tests](../server/http/signUpInvites.itest.ts),
  [random finishes and joins](../server/http/signUpInvites.prop.itest.ts)).
  Open sign-up asks for Turnstile when it is configured and is limited to 5
  accounts a day per address and 50 a day across the server
  (`SIGNUPS_PER_IP_PER_DAY` and `SIGNUPS_PER_DAY`). The limits are read
  before a sign-up link is sent and taken in the transaction that makes the
  account, and sign-ups from an invite never count against them
  ([signUp.ts](../server/http/signUp.ts),
  [tests](../server/http/signUpEmail.itest.ts)). The check comes after the
  limits and before the mail budget and anything that reads the address,
  and a sign-up from an invite needs none
  ([Turnstile tests](../server/http/turnstile.itest.ts)). With SMTP, sign-up starts from the address alone and the
  account is made from the emailed link, already confirmed, so sign-up
  never makes an unconfirmed account
  ([D-261129-12](design/m1-accounts.md#14-decisions),
  [signUp.ts](../server/http/signUp.ts),
  [tests](../server/http/signUpEmail.itest.ts)). An account confirms its
  address before it can create a campaign, which answers `403
  email_unconfirmed` until it does
  ([confirmed.ts](../server/campaigns/confirmed.ts),
  [tests](../server/http/campaigns.itest.ts)), and before it can make an
  invite or a new code or join with an invite
  ([invites.ts](../server/http/invites.ts),
  [invite tests](../server/http/invites.itest.ts),
  [join tests](../server/http/joins.itest.ts)), and must before it can
  make a share link. Accounts made before the server had SMTP
  are kept and asked to confirm, never deleted for being unconfirmed
  ([D-261129-21](design/m1-accounts.md#14-decisions)): the app shows them a
  banner whose **Send link** mails a confirmation link
  ([ConfirmBanner.tsx](../client/components/ConfirmBanner.tsx),
  [emailLinks.ts](../server/http/emailLinks.ts),
  [tests](../server/http/emailLinks.itest.ts)).
- **Sensitive changes need the current password**, or the fresh sign-in at
  the provider that stands in for it, in the same request: changing the
  password or email address, deleting the account, and creating an API
  token. The change, like a sign-in, is written only if the account's
  auth epoch, which every password change, reset and email change advances,
  has not moved since the check, under a lock on the account, so a check
  made before a change cannot finish after it. Each account may make 30 such
  password checks an hour, whatever their result, and wrong ones slow the
  account as failed sign-ins slow an address. The password change, the
  email change and **Delete account** do all of this through
  [`authorizeChange()`](../server/accounts/reauth.ts) and
  `lockForChange()` ([account.ts](../server/http/account.ts),
  [tests](../server/http/accountChanges.itest.ts),
  [email change tests](../server/http/emailChange.itest.ts)). With SMTP the
  email change writes only in its mail job, which takes the account's lock
  and sends nothing once the epoch its check read has moved
  ([jobs.ts](../server/mail/jobs.ts),
  [emailLinks.ts](../server/accounts/emailLinks.ts)). API tokens must,
  from the commit that builds them.
- **After sign-in**, the address the app returns to is a path on the same
  origin, never a full URL, so a sign-in link cannot send a person to
  another site ([shared/safeNext.ts](../shared/safeNext.ts), with a
  [property test](../shared/safeNext.prop.test.ts) that any text gives a
  path resolving to the app's own origin).
- **Single sign-on** ([design](design/sso.md)) uses OpenID Connect's
  authorization code flow with PKCE, a `state` and a `nonce` that work once
  in the browser that began the trip
  ([trips.ts](../server/sso/trips.ts),
  [sso.ts](../server/http/sso.ts),
  [tests](../server/http/sso.itest.ts)). The server checks the ID token's
  signature by the provider's published keys, its issuer, audience, times
  and `nonce`, and refuses `none` and every algorithm keyed by a shared
  secret ([oidc.ts](../server/sso/oidc.ts),
  [tests](../server/sso/oidc.test.ts),
  [property tests](../server/sso/oidc.prop.test.ts)). A person is known by
  the provider's issuer and subject, never by an email address or a name
  ([identities.ts](../server/sso/identities.ts)). A sign-in as somebody
  with no account ends in a question, and makes one only for an address
  the provider verified and no account here has, within the limits of
  sign-up by an invite or of open sign-up
  ([ssoAccounts.ts](../server/http/ssoAccounts.ts),
  [tests](../server/http/ssoAccounts.itest.ts)). An identity links to an
  existing account only after its current password and a question that
  names whom the provider sent back, and a password reset removes the link
  ([ssoLinks.ts](../server/http/ssoLinks.ts),
  [tests](../server/http/ssoLinks.itest.ts)). An account with no password
  confirms each sensitive change with a sign-in at the provider at most a
  minute older than the request, which one browser can use once, within 5
  minutes ([proofs.ts](../server/sso/proofs.ts),
  [tests](../server/http/ssoProofs.itest.ts)). The return from the provider
  does nothing by itself: the page it opens finishes with a same-origin
  request, so every cookie stays `SameSite=Strict`. Sign-ins, links,
  confirmed changes, resets and sign-outs of several browsers and people,
  drawn at random and sent at once, are tested together
  ([race tests](../server/http/ssoRaces.prop.itest.ts)).
- **With passwords off**, every route that takes a password from a browser
  with no session, or mails a link to set one, answers `403`, and the
  link the owner prints is the one way around the provider. A test walks the
  routes the app registers, so a new one that takes a password fails it
  until it is off too, or stands there with its reason ([tests](../server/http/passwordsOff.itest.ts)).
- **Sign in with Discord** (v1) will use OAuth 2 with the authorization
  code flow, PKCE and a single-use `state`. Its 10-minute state cookie is
  the only `SameSite=Lax` cookie, since the return from Discord is a
  cross-site navigation. A Discord identity is linked to an account only
  from a session already signed in to it, never by matching an email
  address.
- **Passkeys** (v1) will use WebAuthn, with the host of `PUBLIC_ORIGIN` as
  the relying party and user verification required.

### Sessions

- A session is an opaque 32-byte random token, and only its SHA-256 is
  stored, with an expiry 180 days after last use, as in RaccoonVTT. The
  cookie is `__Host-hoard=<token>; Secure; HttpOnly; SameSite=Strict;
  Path=/`. Development over plain `http://localhost` uses a name without
  `__Host-` and without `Secure`, and a production server refuses to start
  with it. The expiry slides at most once a day, and the last use is
  written at most every 10 minutes. That write names the token the request
  was looked up by and a live expiry, so a request whose session was
  rotated or ended meanwhile acts for nobody. The cookie is set only when a
  token is minted, at sign-in, sign-up and a password change's rotation,
  for 400 days, and the stored expiry decides, so no other answer carries
  a cookie that could arrive late and overwrite a rotated one
  ([D-261129-41](design/m1-accounts.md#14-decisions),
  [sessions.ts](../server/auth/sessions.ts),
  [tests](../server/auth/sessions.test.ts),
  [integration tests](../server/auth/sessions.itest.ts)).
- Every sign-in creates a new token and ends the session the device's
  cookie named, whichever account it belonged to, so a session planted
  before sign-in is useless. One function,
  [`startSession()`](../server/auth/sessions.ts), makes every session, for
  sign-in, sign-up and the provider's way in alike
  ([signIn.ts](../server/http/signIn.ts),
  [signUp.ts](../server/http/signUp.ts),
  [sso.ts](../server/http/sso.ts)). A sign-in whose password check
  was under way when the password changed makes no session
  ([tests](../server/http/signIn.itest.ts)).
- A password change's rotation keeps the token it replaced for 2 minutes,
  and only sign-out takes it, so a sign-out sent from another tab with the
  cookie it read before the change answered still ends the session. No
  other route counts it as a session
  ([D-261129-40](design/m1-accounts.md#14-decisions),
  [sessions.ts](../server/auth/sessions.ts),
  [tests](../server/auth/sessions.itest.ts),
  [browser tests](../e2e/account.e2e.ts)).
- One function, [`endSessions()`](../server/auth/sessions.ts), ends every
  session. It takes the account's row lock first and ends only that
  account's sessions, so another account's session ID, or anything that
  is not one, ends nothing. A model-based test checks that random
  sign-ins on several devices, sign-outs and ends of one, all or all but
  one session leave exactly the model's sessions live
  ([sessions.prop.itest.ts](../server/auth/sessions.prop.itest.ts)).
- Changing the password, changing the email address and **Sign out all other
  devices** ([D-261129-17](design/m1-accounts.md#14-decisions)) delete every
  other session of the account and close their sockets at once. Completing a
  reset, suspending the account and deleting it delete all of them, and
  after a reset the person signs in with the new password
  ([D-261129-24](design/m1-accounts.md#14-decisions)). The password change
  does so and gives this device's session a new token, and **Sign out all
  other devices** and deleting the account do so, each through
  `endSessions()` ([account.ts](../server/http/account.ts),
  [sessions.ts](../server/http/sessions.ts),
  [tests](../server/http/accountChanges.itest.ts), and the model test,
  [sessions.prop.itest.ts](../server/auth/sessions.prop.itest.ts)). A
  completed reset ends every session through `endSessions()`, the device
  that reset included, and a sign-in whose password check was under way
  when the reset committed makes no session
  ([emailLinks.ts](../server/http/emailLinks.ts),
  [tests](../server/http/emailLinks.itest.ts), and the model test). An
  email change ends every session but the one that asked, when its link's
  **Confirm** moves the account, or, without SMTP, every other session at
  once, through `endSessions()`, and a sign-in whose password check was
  under way when it committed makes no session
  ([emailLinks.ts](../server/http/emailLinks.ts),
  [account.ts](../server/http/account.ts),
  [tests](../server/http/emailChange.itest.ts), and the model test).
  Each session `endSessions()` ends closes its sockets right after the
  change commits, with `4001`, but for the admin command's, which runs in
  a process the server's listener does not hear and reaches no socket
  until milestone 5a's 60-second check. The session a password change
  gives a new token closes its sockets once the answer carrying the new
  cookie is sent, or at once after the change commits when that answer's
  connection was already lost. The tab reads its account and the campaign
  again before it connects again
  ([socket.ts](../server/live/socket.ts),
  [tests](../server/live/sessions.itest.ts)). Suspension will, from the
  commit that builds it.
- A **Signed-in devices** list in account settings
  ([D-261129-17](design/m1-accounts.md#14-decisions)) shows each session's
  device label and last use, and signs any of them out. Any ID that is not
  one of the caller's other sessions answers as a missing one
  ([sessions.ts](../server/http/sessions.ts),
  [tests](../server/http/accountChanges.itest.ts)).
- Sign out deletes the session on the server, clears the cookie and sends
  `Clear-Site-Data: "cache", "storage"`. It does the same for a device
  whose session already ended, so that device still clears its data
  ([account.ts](../server/http/account.ts),
  [tests](../server/auth/sessions.itest.ts)). It also ends a trip to the
  sign-in provider that the browser is on, as deleting the account does,
  since its return in another tab would sign the last person in again.
  That holds while the server still waits for the provider's answer, and
  a session the trip has just made ends with it
  ([tests](../server/http/sso.itest.ts)). And every open tab forgets
  the trip, the address its question named and the invite it kept, as one
  that slept through the sign-out does when it is shown again, and one
  that loads later
  ([ssoTrip.ts](../client/lib/ssoTrip.ts),
  [tests](../client/lib/ssoTrip.test.ts)). After a sign-out the page writes
  back the interface size and the font it drew in, when they are not the
  usual ones, so **Sign in** stays readable. They name no account and hold
  nothing of a campaign ([look.ts](../client/lib/look.ts),
  [tests](../client/lib/look.test.ts),
  [D-261223-603](design/m6-players.md#15-decisions)).
- Every `/api/` answer, a refusal included, is `Cache-Control: no-store`,
  since any of them can carry campaign content or account data
  ([app.ts](../server/app.ts), [tests](../server/auth/http.test.ts)).
  Milestone 4b makes one exception: an image's bytes, cached privately
  for a year since an image's ID never names other bytes, with
  `Vary: Cookie`, while the image route's refusals and previews stay
  `no-store`. A device that already read an image keeps it in its cache
  after **Hide again**, a removal, a role change, a session's expiry,
  **Sign out all other devices** or a password reset, until sign-out
  clears it or its next request with a cookie that names no live session
  meets a `401` that also sends `Clear-Site-Data: "cache"`
  ([serve.ts](../server/images/serve.ts),
  [sessions.ts](../server/http/sessions.ts),
  [tests](../server/http/images.itest.ts),
  [m4b-images.md](design/m4b-images.md#51-who-reads-an-image),
  [D-261208-133](design/m4b-images.md#15-decisions)).

### Rate limits

- One function, [`clientIp()`](../server/auth/clientIp.ts) as in
  RaccoonVTT, is the only source of a client address. The request limiter
  and the request log use it
  ([ratelimit.test.ts](../server/auth/ratelimit.test.ts),
  [log.test.ts](../server/log.test.ts)), and so do the sign-in and sign-up
  limits, through [`limitIp()`](../server/auth/budgets.ts) and
  [`ipKey()`](../server/auth/ipKey.ts), which counts an IPv6 /64 as one
  address. Every later slow limit that counts per address must too.
- Everyday limits count per session: 600 requests a minute for a signed-in
  session, and 120 a minute per address without one. Only the build's own
  files are exempt, marked by their routes, so `/healthz`, which queries
  the database, counts like any other request. Requests are classified by
  the route they reach, never the raw URL, so a percent-encoded path cannot
  skip a limit. A limited request answers
  `429` with `Retry-After` and no `x-ratelimit-*` headers, so no header
  tells two answers apart. The limiter does all of this
  ([ratelimit.ts](../server/auth/ratelimit.ts),
  [tests](../server/auth/ratelimit.test.ts)). A request counts per session
  only when its cookie names a live one, so an invented cookie counts
  against its address like none at all
  ([sessions.itest.ts](../server/auth/sessions.itest.ts)).
- Every expensive action also has a limit per address, account or
  campaign that a new session does not reset. A new campaign counts
  against its account's daily budget, `NEW_CAMPAIGNS_PER_DAY`, under that budget's
  lock, so parallel requests cannot pass the cap of campaigns an account
  is a DM of either ([campaigns.ts](../server/http/campaigns.ts),
  [tests](../server/http/campaigns.itest.ts)). Invites and new codes count
  against their maker's 100 a day, and joins against 30 an hour from one
  address and 60 an hour to one campaign, each budget taken under its own
  lock ([invites.ts](../server/campaigns/invites.ts),
  [tests](../server/http/invites.itest.ts),
  [join tests](../server/http/joins.itest.ts)). New pages count against
  their account's daily budget for their audience, and every route that
  writes a page takes `page:writes`, 120 a minute per session, in memory
  as the everyday limit is ([pages.ts](../server/pages/pages.ts),
  [writes.ts](../server/pages/writes.ts),
  [tests](../server/http/pages.itest.ts)).
- Slow limit state (sign-ups a day, failure counts and challenges, and
  emails sent) is kept in Postgres, so a restart resets nothing, and rows
  older than a day are deleted hourly
  ([ratelimit.ts](../server/auth/ratelimit.ts),
  [tests](../server/auth/ratelimit.itest.ts)). When two requests reach a
  budget's last slot at once, on one app instance or several, a lock on the
  budget's key lets only one of them take it
  ([race tests](../server/auth/ratelimit.prop.itest.ts)).

### Email confirmation and reset tokens

- Each token is 32 random bytes. Only its SHA-256 is stored, with the
  account, its purpose and an expiry: 30 minutes for a reset (24 hours for
  one the owner prints with the admin command,
  [D-261129-15](design/m1-accounts.md#14-decisions)), and 24 hours for
  finishing a sign-up, confirming an address or moving the account to a new
  one.
- A token is single use: one statement marks it used only if it is
  unused, unexpired, of a purpose its route accepts and still current, and
  returns nothing otherwise. A sign-up link's row is deleted instead, in
  the transaction that makes the account, since it holds an address no
  account owns. Every refusal is one `410 link_gone`, and a token of the
  wrong shape answers as an unknown one, before any query
  ([server/accounts/emailLinks.ts](../server/accounts/emailLinks.ts),
  [tests](../server/accounts/emailLinks.itest.ts)).
- A reset token is bound to the account's auth epoch, which every password
  change, reset and email change advances, and to the address it went to, so
  any of those voids every reset outstanding, and a new reset request voids
  the older ones. It leaves one that the server's owner printed, which
  anybody who knows the address could otherwise end by asking for a mail. A confirmation token is bound to the address it confirms,
  so it cannot confirm a later one. A sign-up token is bound to its address
  and its invite, and a newer sign-up link to the address voids it. An
  email change token is bound to the account's auth epoch when its
  password check ran, to the session that asked and to the new address,
  so a newer change request, any password, reset or address change, and
  that session ending void it, and its use moves the account only while
  no other account has the address. A model-based test issues, uses,
  races and voids random links, email change links among them, and posts
  every token to every link route, and only the model's live links work,
  each once and only at its own route
  ([emailLinks.prop.itest.ts](../server/accounts/emailLinks.prop.itest.ts),
  [route tests](../server/http/emailLinks.itest.ts),
  [sign-up tests](../server/http/signUpEmail.itest.ts),
  [email change tests](../server/http/emailChange.itest.ts)).
- The token travels in the link's fragment (`/reset#token=...`, and
  `/confirm#change=...` for an email change). The page reads it, removes
  it from the address bar with `history.replaceState` before it renders
  and posts it in a request body, so it never reaches a request line, a
  `Referer` or a log
  ([client/lib/linkFragment.ts](../client/lib/linkFragment.ts),
  [tests](../client/lib/linkFragment.test.ts), and the browser tests,
  [email.e2e.ts](../e2e/email.e2e.ts)). A link's page acts only on a tap,
  so a mail scanner that opens it changes nothing.
- Every link in an email is built from `PUBLIC_ORIGIN`, never from the
  request's `Host` header, so a forged header cannot point a reset link at
  another site. Each email's text takes the origin and a token and nothing
  else but the campaign invite's two names, below, and its role and days,
  which come from the server's own lists
  ([texts.ts](../server/mail/texts.ts),
  [tests](../server/mail/texts.test.ts)), and the routes' emails use
  `PUBLIC_ORIGIN` under a forged `Host`
  ([tests](../server/http/signUpEmail.itest.ts)).
- Emails are plain text. A display name or campaign name in one is bounded
  and carries no link, since the campaign invite names each only when
  `mailSafeName()` passes it
  ([shared/campaigns.ts](../shared/campaigns.ts),
  [tests](../server/mail/texts.test.ts)), and no email holds a password or
  note text. The
  account emails hold no text a person typed at all, and each goes to one
  address, passed to the mailer as an address object so it can never be
  read as a list ([transport.ts](../server/mail/transport.ts),
  [tests](../server/mail/transport.test.ts)).
- The app sends at most 3 emails an hour to one address that requests
  without a session can cause, and takes 20 such requests an hour from one
  client address, so it cannot be used to flood a mailbox. Server-wide it
  sends at most 200 open sign-up links and 200 emails to addresses with
  accounts an hour, so open sign-up links cannot use up the allowance for
  resets, though both still wait in one queue. Each email is counted when it
  is sent, so requests that send nothing cannot spend the server's mail.
  Sign-ups on an invite, the mail a member asks for themselves and security
  notices have allowances of their own, so no stranger can use them up.
  Each invite also has its own, 3 emails a day for each of its uses, and
  its sign-ups hold at most half the protected lane, so a leaked invite can
  neither mail strangers without end nor crowd out the notices. Sign-ups
  from a campaign invite spend, beside their invite's own, at most 50 a
  day for all the invites one DM made, and 100 an hour across the server,
  never the allowance of the owner's own invites, and hold, with the
  DMs' invites sent by email, at most 25 of that half of the lane, so no
  DM can crowd out the owner's invites either. A spent invite's or DM's
  budget answers the sign-up `429`, which tells its holder only that the
  invite, or its DM's invites, have sent all they can today
  ([D-261201-98](design/m2-campaigns.md#15-decisions),
  [D-261201-104](design/m2-campaigns.md#15-decisions),
  [budgets.ts](../server/mail/budgets.ts),
  [queue tests](../server/mail/queue.itest.ts),
  [sign-up tests](../server/http/signUpInvites.itest.ts)). The
  lane's last 25 places take only security notices, so members queueing
  their own links and email changes while the relay stalls cannot crowd
  one out either, and one account's notices wait in at most one place of
  each kind at once, so one member cannot take those 25 with notices of
  their own, nor crowd out a notice of another kind. An email change mails
  an address the member typed, so its link and its "address taken" email
  go at most 3 an hour to one address from all accounts together, and at
  most 100 an hour server-wide. Both are read before the answer and
  charged at the send, alike for both emails, so a refusal never says
  whether the address has an account
  ([D-261129-27](design/m1-accounts.md#14-decisions),
  [D-261129-43 and 44](design/m1-accounts.md#14-decisions),
  [account.ts](../server/http/account.ts),
  [email change tests](../server/http/emailChange.itest.ts), and the accounts
  design's [section 6](design/m1-accounts.md#6-rate-limits-and-turnstile)).
  The mail queue does all of this: a stranger's mail and the protected
  mail wait in lanes of their own, the protected lane goes first, each
  email is charged in the transaction that sends it, and a spent budget
  writes nothing ([budgets.ts](../server/mail/budgets.ts),
  [queue.ts](../server/mail/queue.ts),
  [tests](../server/mail/queue.itest.ts),
  [random sequences](../server/mail/queue.prop.itest.ts),
  [an invite's share](../server/http/signUpEmail.itest.ts)). Sign-up and
  Forgot password take one of the client address's 20 an hour before they
  answer, and a flood of Forgot password from 20 addresses still lets an
  invitee's link and a member's own link go first
  ([signUp.ts](../server/http/signUp.ts),
  [emailLinks.ts](../server/http/emailLinks.ts),
  [tests](../server/http/emailLinks.itest.ts)).
- Right before each send, the queue reads the account in the send's own
  transaction and drops the email when the account is gone, when the
  address a reset link, a confirmation link or a "you already have an
  account" email was made for has changed, or when an email change link no
  longer works, so a deletion or a change through any app instance
  or the admin command stops mail still waiting
  ([queue.ts](../server/mail/queue.ts),
  [tests](../server/mail/queue.itest.ts)).
- A completed reset or a password or email change sends a notice to the
  account's address, and an email change sends it to the old address. They
  do, on a budget per account for each kind, so a spent `mail:to` never
  stops one. Whoever has taken an account can change its password or
  reset it as often as they like and still cannot spend the budget of the
  notice an email change sends, and neither of those two kinds can spend
  the other's. A notice of a kind that still waits drops a later one of
  that kind, even to another address, which is accepted: a thief's email
  change made while the owner's earlier one still waits sends no notice
  of its own, and the owner's waiting notice already tells them to look
  ([budgets.ts](../server/mail/budgets.ts),
  [queue tests](../server/mail/queue.itest.ts), the accounts design's
  [Follow-up SEC-17](design/m1-accounts.md#follow-up-sec-17)).
  Each is queued as its change commits, so a client that hangs up before
  the answer cannot stop it either, and every other email is queued at
  once when its client has already gone
  ([emailLinks.ts](../server/http/emailLinks.ts),
  [account.ts](../server/http/account.ts),
  [jobs.ts](../server/mail/jobs.ts),
  [tests](../server/http/emailLinks.itest.ts),
  [email change tests](../server/http/emailChange.itest.ts),
  [hang-up tests](../server/http/hangUp.itest.ts)).

### Invites

- A DM mints an invite with its role baked in: DM, Player or Viewer. Only
  the stored role counts, never anything in the redeeming request. A DM
  invite works for one person, as a link only, since it reads every secret
  in the campaign
  ([D-261201-8](design/m2-campaigns.md#15-decisions),
  [invites.ts](../server/http/invites.ts),
  [tests](../server/http/invites.itest.ts),
  [join tests](../server/http/joins.itest.ts)).
- An invite link carries 32 random bytes in its fragment
  (`/join#invite=...`), which the Join page takes out of the address bar
  before it first draws. An invite code typed by hand is 10 Crockford
  base32 characters (50 bits) and lasts at most 24 hours. Only the SHA-256
  of either is stored, with the campaign, the role, the member who minted
  it, an expiry (7 days by default, 30 at most) and a use limit (1 to 50),
  and each shows once, in the answer that made it
  ([invites.ts](../server/campaigns/invites.ts),
  [inviteCode.ts](../shared/inviteCode.ts),
  [code tests](../shared/inviteCode.prop.test.ts),
  [tests](../server/http/invites.itest.ts),
  [browser tests](../e2e/invites.e2e.ts)). A campaign holds at most 50
  invites that still work, and an archived campaign makes none, while its
  invites answer as gone until it reopens.
- An invite by email sends the link to the address with the campaign's
  name and the inviter's display name, and no message of the inviter's
  own, so it cannot carry spam. A name that holds anything a mail client
  could turn into a link, a phone number included, reads "Someone" or
  "a campaign" instead
  ([D-261201-14](design/m2-campaigns.md#15-decisions),
  [texts.ts](../server/mail/texts.ts),
  [tests](../server/mail/texts.test.ts)). A DM sends at most 20 a day, one
  address receives at most 3 a day, and the server sends at most 100 an
  hour, each read before the answer and charged when the email is sent,
  and invite emails wait in at most 25 places of the mail queue, shared
  with sign-ups from campaign invites
  ([D-261201-15](design/m2-campaigns.md#15-decisions),
  [budgets.ts](../server/mail/budgets.ts),
  [queue tests](../server/mail/queue.itest.ts),
  [tests](../server/http/emailInvites.itest.ts)). The invite is for one
  person, for 7 days, with no code, and is made when its email's turn
  comes in the mail queue, under the campaign's lock, while its sender is
  still a DM of a campaign that is open and holds fewer than 50 invites
  that still work. It is made before the email goes to the relay, so a
  relay's refusal leaves it listed until it expires, and a DM can revoke
  it. The server keeps no record of the address
  ([invites.ts](../server/campaigns/invites.ts),
  [jobs.ts](../server/mail/jobs.ts),
  [tests](../server/http/emailInvites.itest.ts)).
- Redeeming needs a signed-in account, with a confirmed address where the
  server sends email, or a sign-up from the invite, whose account joins as
  it is made, confirmed by its emailed link where the server sends email
  ([signUp.ts](../server/http/signUp.ts),
  [tests](../server/http/signUpInvites.itest.ts)). One statement checks that the invite is for this
  campaign, unexpired, not used up and not revoked, under the campaign's
  lock, so two joins at an invite's last use make one member, and a
  campaign at `MEMBERS_PER_CAMPAIGN` takes no more. An account that is
  already a member keeps its role and spends nothing. Every invite that
  does not work, for whatever reason, answers one `410 invite_gone`, at the
  preview and at the join alike
  ([invites.ts](../server/campaigns/invites.ts),
  [tests](../server/http/joins.itest.ts),
  [same answers](../server/http/invitesSameAnswer.prop.itest.ts),
  [random joins](../server/http/joins.prop.itest.ts)).
- Any DM can revoke an invite at once, and **New code** voids the old
  code at once ([tests](../server/http/invites.itest.ts)). Removing a DM, or taking DM away,
  deletes the unused invites they minted, in the same transaction and
  before the role changes, and so does a DM's leaving
  ([membership.ts](../server/campaigns/membership.ts),
  [tests](../server/http/members.itest.ts)). Removing a member also ends,
  unless the DM unticks the box, every live invite of the campaign for
  more than one person, so a group link still in the group's chat lets
  neither the removed person nor a new account of theirs back. Unticked,
  the confirm step says plainly that the removed person can come back
  through a shared invite that still works. An invite for one person
  that still works, such as an unused email invite, still lets its
  holder in, and the confirm step says so
  ([D-261201-101](design/m2-campaigns.md#15-decisions),
  [tests](../server/http/members.itest.ts),
  [the confirm step](../e2e/members.e2e.ts)).
- Successful redemptions are limited to 30 an hour per address and 60 per
  campaign. Wrong codes count in a failure bucket per address, 20 per 10
  minutes with growing delays, and in one for the whole server, 1,000 an
  hour, past which a code needs a Turnstile check where the server has one
  and is refused otherwise, while links keep working
  ([D-261201-11](design/m2-campaigns.md#15-decisions)). The address's
  count is read and recorded under its lock in the transaction that looks
  the invite up, so parallel guesses meet the free 20 exactly, and the
  server's is read with no lock and its check verified before any
  transaction opens, so a stalled Turnstile holds no lock and no
  connection ([D-261201-103](design/m2-campaigns.md#15-decisions),
  [invites.ts](../server/http/invites.ts),
  [tests](../server/http/joins.itest.ts)). Both sign-up paths check a
  campaign invite through the same code, so the counts are the same there
  ([sign-up tests](../server/http/signUpInvites.itest.ts)).

### Authorization on every row

- Membership is a row (campaign, account, role), read on every request.
  Every route gets its actor from a membership read that takes the
  campaign from the path and the account from the session and refuses
  non-members, and every query on campaign data takes its campaign ID from
  that actor. The read is `requireMember()`, the first step of each
  campaign route's transaction in the campaign's scope, which answers a
  member without the role a route needs `403 dm_only`, as a Player or
  Viewer gets at a DM's rename, archive, reopen or delete. The one
  exception is `GET /api/campaigns/:id`, whose first step is
  `readMembership()`, which reads the role and the campaign in one
  statement, so a deletion between two reads cannot leave a member with no
  campaign ([membership.ts](../server/campaigns/membership.ts),
  [campaigns.ts](../server/campaigns/campaigns.ts),
  [routes](../server/http/campaigns.ts),
  [tests](../server/http/campaigns.itest.ts),
  [route tests](../server/http/campaignSettings.itest.ts)). A change to
  a campaign takes the campaign's lock and then reads the role again, so a
  DM made a Player while the request waited is refused as one
  ([tests](../server/http/campaignSettings.itest.ts),
  [random races](../server/http/campaignSettings.prop.itest.ts)). Role
  changes, removals and leaving take the same steps in one transaction, so
  two DMs making each other Players at once leave one DM, and the first
  request a removed or narrowed member makes once the change commits is
  refused or narrowed. A deadlock, which no flow's lock order should meet,
  answers `429 busy`, never a `500`
  ([membership.ts](../server/campaigns/membership.ts),
  [members.ts](../server/http/members.ts),
  [tests](../server/http/members.itest.ts),
  [random changes](../server/http/members.prop.itest.ts)).
- An ID the request names (a page in a link, a secret in an update, an
  asset in a document, a member in an audience) must belong to the same
  campaign and be readable by the caller. A member a role change or a
  removal names, and the member a hand-over names, is read in the path's
  campaign, so one of another campaign answers `404 not_found` or `400
  invalid_hand_to` and changes nothing
  ([tests](../server/http/members.itest.ts)). A writer can link only to pages
  they can read, and a link to an unreadable page is refused exactly as one
  to a missing page. A field or link names its page together with the
  page's campaign, so none can point into another campaign, and a link to
  another campaign's page fails as one to a missing page does, with no key
  values in the error ([schema.sql](../db/schema.sql),
  [tests](../server/pages/schema.itest.ts),
  [access tests](../server/pages/access.itest.ts)). An image's use names
  its page and its image together with their campaign in the same way,
  and the database takes a use only on a page its writer writes and only
  of an image of that page's own budget, the DMs' on a DM page and a
  member's own on their only-me pages, whatever a route checked, so no use
  joins two budgets or two campaigns
  ([schema.sql](../db/schema.sql),
  [schema tests](../server/pages/imageSchema.itest.ts),
  [image tests](../server/images/access.itest.ts),
  [random checks](../server/images/access.prop.itest.ts)). A save names
  its images by the IDs its body holds, and one naming an image that is
  missing, swept, of another budget or of another campaign answers `400
  image_refused` alike, with the refused IDs sorted, and writes nothing.
  Every save writes the page's uses from its body under the images'
  locks, taken in ID order, so uses follow the body, and **Duplicate**
  copies them under the same locks
  ([images.ts](../server/pages/images.ts),
  [body.ts](../server/pages/body.ts),
  [duplicate.ts](../server/pages/duplicate.ts),
  [tests](../server/http/pageImages.itest.ts),
  [random saves](../server/http/saves.prop.itest.ts)). A page's cover is a
  use the database holds to the same rules, at most one a page by a unique
  index, with its point and description only on a cover. The cover route
  checks its image as a save checks a new one, answering `400
  image_refused` alike for the same four cases, and replaces its row
  under the same locks, so a save never touches the cover, the cover never
  touches the body's uses, and **Duplicate** copies it once
  ([cover.ts](../server/pages/cover.ts),
  [tests](../server/http/pageCover.itest.ts),
  [races](../server/http/coverRaces.itest.ts),
  [schema tests](../server/pages/imageSchema.itest.ts)). A secret, a true
  name or DM-only field value, and an order change between two secrets
  each name their page together with its campaign, and a link row, a
  history row or an image's use inside a secret or such a value names that
  item by its page, so none points into another page or campaign
  ([schema.sql](../db/schema.sql),
  [schema tests](../server/pages/secretSchema.itest.ts)).
- Reading and writing are separate rights. A player who can edit a party
  page, which milestone 6 brings, may change its body but must never be
  able to change its audience, its secrets or its DM-only fields, so
  editing a page never widens what the editor reads. The pages policies
  write the two apart: who reads a page widens with its audience, so the
  party reads a DM's page shared with it and a chosen Player one shared
  with them, outside the trash, while who writes it follows its owner
  alone, so every DM writes a page with no owner whatever its audience, a
  member writes their own only-me pages, and no Player or Viewer writes a
  page shared with them ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts),
  [m4-audiences.md](design/m4-audiences.md#2-row-level-security)). A
  page's secrets, true names and DM-only field values are written under
  its write policy on a page with no owner, so only a DM who writes the
  page writes or deletes one, and no Player writes one of a page shared
  with them, whatever a route checks
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts)). A
  Viewer, and every member of an archived campaign, writes none. Every page route that writes starts
  with `requireWriter()`, which answers a Viewer `403 read_only`, then
  takes the campaign's lock in shared mode, or for **Delete now**
  exclusively in its place, and reads the write right again, so a role
  change, a removal or an archive waits for a page write in flight, and a
  write that starts after one is refused
  ([writer.ts](../server/pages/writer.ts),
  [pages.ts](../server/pages/pages.ts),
  [tests](../server/http/pages.itest.ts)). A write to a page its asker
  reads but does not write answers `403 read_only`, and one they cannot
  read `404 not_found`, decided before the page's revision or trash state
  is read: each write path's lock misses a page outside the write policy
  and reads it again under the read policy alone, and the body save checks
  who writes the page by role before it looks for a save already applied,
  so a Player's save on a page shared with them answers the same at any
  revision and carries no revision back
  ([writer.ts](../server/pages/writer.ts),
  [body.ts](../server/pages/body.ts),
  [trash.ts](../server/pages/trash.ts),
  [tests](../server/http/audiences.itest.ts), OPUS-4 and OPUS-26 in
  [m4-audiences.md](design/m4-audiences.md#2-row-level-security)). Fields and links follow
  their page's rights, and the app's database role cannot change a page's
  campaign, owner or maker, or a link's source or target, after the
  insert. It changes a page's audience and readers only where it writes
  the page, and the checks keep a DM's page off only me and a Player's on
  it, so no write widens a Player's own page or gives a DM's page an owner
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts)).
- A Player who leaves, is removed or stops being a Player reads nothing
  through a reader list from their next request, since a list shared with
  chosen Players lets a name read only while its account is a Player of
  the campaign. Every answer that shows a list, the audience shown, the
  picker, **Who knows what** and the counts, reads it through the current
  Players, and a list with none left reads as only you. The account
  then leaves every reader list in the campaign, those of its pages,
  secrets, true names and DM-only field values alike, through a trigger
  the app's database role cannot run or attach to a table of its own: the
  first 2,000 rows in the leave's own transaction, which in nearly every
  campaign is all of them, and the rest in batches of 2,000 after its
  commit, each under the campaign's lock, with a sweep at the start and
  every hour for what a crash or a failed batch left. A cleanup ends only
  once a last look finds no list and no stamp still naming the account.
  A list left empty falls back to only you. While its cleanup is open
  the account cannot become a Player there again: the database refuses
  it and the routes
  answer that the server is busy, so a rejoin never reads what an old list
  still names it in. One whose role changes from then on reads what the
  new role reads, so a Player made a Viewer still reads the party's pages
  and no page shared with chosen Players. One who rejoins, or becomes a
  Player again, starts in no list. An account's deletion, and a restore's
  deleting again of an account deleted after its backup, only open the
  cleanups, which the server runs after the commit or at its next start.
  So a leave, a removal or a role change ends well inside the 30 seconds
  the database pool gives a query whatever the campaign holds, and an
  account's deletion takes its campaigns one query at a time.
  finish-restore's deletions, which take every account deleted since the
  backup in one query, have the schema run's 10 minutes, since no server
  runs then. One that fails anyway is undone whole and answers an error,
  never a leave that half happened
  ([schema.sql](../db/schema.sql),
  [readerCleanups.ts](../server/campaigns/readerCleanups.ts),
  [tests](../server/campaigns/readerCleanups.itest.ts),
  [history tests](../server/pages/history.itest.ts),
  [the cap's tests](../server/http/secretCap.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts),
  [D-261206-3, D-261223-44](design/m4-audiences.md#15-decisions)).
- Every change of a page's audience goes through one module, which writes
  the change and its history row in one transaction, under the campaign's
  lock in shared mode, the page's row lock and the note's lock order, and
  a source test fails any other file that writes an audience, a reader list
  or a history row. Only a DM who writes the page changes it: a Player at
  a page shared with them meets `403 read_only`, and an only-me page keeps
  its owner's audience. Each reader it names is read again under the lock
  as a current Player of the campaign, or the change answers `409
  readers_changed` with those IDs, so a share that waited behind a removal
  is refused. The same audience sent twice records one change, a change
  moves neither the page's time nor its revision, and hiding a page never
  waits for space ([audiences.ts](../server/audiences/audiences.ts),
  [source test](../server/audiences/source.test.ts),
  [tests](../server/http/audiences.itest.ts),
  [m4-audiences.md](design/m4-audiences.md#52-sharing-a-page-and-hiding-it-again)).
- A reader list, a page's, a secret's, a true name's or a DM-only field
  value's, holds only current Players of its campaign, each once, and for a
  while after a leave the name of a former Player whose cleanup has not
  reached it yet, which reads nothing. The database refuses any other ID a
  write puts in a list, a Viewer's, a DM's, a stranger's or another
  campaign's member's, so no role change later lets one of them read what
  is shared with chosen Players ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [D-261207-2](design/m4-audiences.md#15-decisions)).
- A member who leaves or is removed holds a seat, and their only-me pages
  stay, read by no one, for 30 days. The app's database role cannot write
  those departures: a trigger records one, under a new ID, each time a
  member row is deleted by a leave or a removal, so none can be planted
  early to cut a later one's 30 days short or to block a leave, and a
  renewed one starts unfreed. The purge never deletes the only-me pages of
  someone who is a member again, whatever departure names them. Only a DM
  of the campaign, or the departed account itself through Leave's box,
  frees a seat, through a function that refuses a missing actor, campaign
  or ID first, takes the campaign's lock, then checks the right and goes
  on only when the check is true, so a DM demoted meanwhile, a stale ID
  and a seat freed already change nothing, and only a DM reads the held
  seats ([schema.sql](../db/schema.sql),
  [membership.ts](../server/campaigns/membership.ts),
  [tests](../server/pages/departures.itest.ts),
  [route tests](../server/http/seats.itest.ts)).
- A page or list open in the browser drops what a narrowed role or an
  archive takes away as soon as the campaign is read again, at the next
  tap or when the tab is shown again, before the page itself answers, and
  is read again then. A page hides at every change of role or archive
  until a read under the new one answers, and no answer to a read sent
  before the change is shown. A page's reads and writes go one at a time.
  Closing its screen still sends the writes it queued, but no read, and
  none goes out once the sign-in it began under has ended in that tab.
  Every page request also names the session it began under, and the
  server refuses one whose session is not the cookie's with
  `409 session_changed`, writing nothing. Each page screen takes that
  session, the one its tab loaded under, as it opens, and New page takes
  no typing until it has it. On that answer the campaign open in the tab
  stops, its index and counts with its page, list or form, clears what it
  read and says another sign-in took over, so an edit made as one account
  is never stored as the next, even after a sign-in in another tab
  ([App.tsx](../client/App.tsx),
  [pageState.ts](../client/lib/pageState.ts),
  [pageStore.ts](../client/lib/pageStore.ts),
  [pageSession.ts](../client/lib/pageSession.ts),
  [useCampaign.ts](../client/lib/useCampaign.ts),
  [`requireBoundSession()`](../server/auth/http.ts),
  [pages.ts](../server/http/pages.ts),
  [model test](../client/lib/pageState.prop.test.ts),
  [server tests](../server/http/pages.itest.ts),
  [browser tests](../e2e/pages.e2e.ts)).
  Every other request that acts for the signed-in account names its session
  the same way: the changes of the account and its sign-ins, a new campaign,
  joining one, and every change of a campaign, its members and its invites.
  One test walks every route the app registers that can write, and fails for
  one that is neither held to its page's session nor on a short list with
  the reason it needs none, such as signing in or an emailed link
  ([tests](../server/http/csrf.itest.ts),
  [in a browser](../e2e/campaignSettings.e2e.ts)).
- A row the caller cannot read answers `404` with the same body as a
  missing one, and no constraint error may depend on a row the caller
  cannot read. A campaign the account is not a member of, one that does not
  exist and a path that is no campaign ID answer one `404 not_found`, with
  the same status, body and headers, and a campaign read as it is deleted
  answers as that one read saw it, or `404`, never an error
  ([tests](../server/http/campaigns.itest.ts)).
- IDs are random (UUID version 4), never sequential or ordered by time, so
  an ID a player sees says nothing about the rows they cannot see.
- Tests run every route under every role and as a member of another
  campaign ([development.md](development.md#security-tests)). The campaign
  routes so far are run as a DM, a Player, a Viewer, a member of another
  campaign, signed out and with a made-up ID, and no answer of theirs, to
  any role, holds an email address. A DM of two campaigns who renames,
  archives or deletes one changes nothing of the other, and the other's
  name deletes nothing, and naming one's invite in the other's path gets
  `404` and changes nothing
  ([tests](../server/http/campaigns.itest.ts),
  [rename, archive and delete](../server/http/campaignSettings.itest.ts),
  [invites and members](../server/http/invites.itest.ts)). The page
  routes are run the same way, and a page in another campaign, one the
  caller cannot read, a missing one and a path that is no page ID answer
  one `404 not_found`, with the same body and headers
  ([tests](../server/http/pages.itest.ts)).

### The projection and its side channels

One function decides what each viewer receives, and every read path calls
it. For pages it is [project.ts](../server/pages/project.ts), which builds
each answer that carries page content field by field under the pages
policies, and a source test keeps reads of a page's text and of its links
there ([projectSource.test.ts](../server/pages/projectSource.test.ts)).
Its property test compares every answer it builds, the page with its
fields and links, the lists, the counts, the matches, the previews,
**Linked from** and the trash, with an independent model of who reads what, for every
member of random campaigns, and finds that a change to rows a member
cannot read changes none of that member's answers
([project.prop.itest.ts](../server/pages/project.prop.itest.ts)). The
same holds through the routes: every route that carries page content is
called as each DM, each Player, a Viewer, a member who left and no
session, against two databases that differ only in rows that viewer
cannot read, and gives the same status, body and headers but `Date`, and
the same spend against every rate limit. No answer holds a title, body,
field value, sentence, page ID, reader ID or history row planted in those
rows, and a route Fastify registers that is neither in that test nor on
the list of routes that carry no page content, each with its reason,
fails the suite ([twin test](../server/http/twins.prop.itest.ts),
[harness](../server/fixtures/twins.ts),
[route catalog](../server/http/routes.itest.ts), OPUS-21 and OPUS-22 in
[m4-audiences.md](design/m4-audiences.md#12-tests)). Beside the content
itself, these must not leak:

- **Links and mentions.** A link or mention in a body or a field holds a
  random handle, and the page ID it names sits in a row of its own, which
  reaches a viewer only through the link map, built under the pages
  policies, for a viewer who can read that page outside the trash
  ([m3-pages.md](design/m3-pages.md#1-data-model),
  [project.ts](../server/pages/project.ts)). For any other viewer, it
  renders as its stored text, with nothing to click, in the editor and in
  the body drawn without it
  ([linkView.ts](../client/editor/linkView.ts),
  [bodyElements.ts](../client/components/bodyElements.ts)). A link's text
  is what its author typed. A mention's and a pages field entry's is the
  server's label, kept in the link row and set by every save whatever the
  device sent: a page-wide name of the target, its title or an Other name
  everyone reads, never a real name or a value only some read, and a
  mention with no row and no label is refused with `400 link_refused`
  until the writer removes it ([labels.ts](../server/pages/labels.ts),
  [links.ts](../server/pages/links.ts),
  [tests](../server/http/trueValues.itest.ts),
  [D-261206-46](design/m4-audiences.md#15-decisions)). A handle
  resolves only among its own page's rows, so a save answers the same
  whatever handles other pages hold, and a new link names its target in the
  save's request, which the server reads under the policies, answering
  `400 link_refused` for one that is missing, unreadable or in another
  campaign ([links.ts](../server/pages/links.ts),
  [tests](../server/http/pageLinks.itest.ts)). A page with an alias shows
  the alias wherever its reader would see the title, and the real name
  only to its readers: each title, Status mark, Other name and field value
  in an answer is the viewer's own, read under the true value's policy,
  each live mention and entry draws the title its viewer reads from the
  link map, and each excerpt and sentence reads as that title too
  ([project.ts](../server/pages/project.ts),
  [labels.ts](../server/pages/labels.ts),
  [tests](../server/http/trueValues.itest.ts),
  [random checks](../server/pages/project.prop.itest.ts),
  [D-261206-35](design/m4-audiences.md#15-decisions)). A document or a
  field in an answer holds each mention's and entry's stored label for
  every viewer, so no step of a DM's editor turns a mention into a name
  only the DMs read: a cut and paste, a drag copy, **Undo**, the HTML and
  plain-text copies of the editor and of the body drawn without it each
  give the stored label, and an editor opened before a name was hidden
  takes every label from its next read or save
  ([pageLinks.ts](../client/editor/pageLinks.ts),
  [bodyElements.ts](../client/components/bodyElements.ts),
  [tests](../client/editor/storedText.test.ts),
  [browser tests](../e2e/trueValues.e2e.ts),
  [as built](design/m4-audiences.md#milestone-4c-commit-3s-review-fixes)). A write that sets or
  changes an alias, or hides Other names, rewrites every label that links
  to the page in every DM page's body, secrets, fields and Yjs state in
  the same transaction, holding the campaign's writes, so no stored text
  keeps a hidden name for a member who joins, rejoins or is promoted
  later, and it is refused whole when a page would pass a limit or the
  DMs' budget ([rewrite.ts](../server/pages/rewrite.ts),
  [canaries](../server/http/twins.prop.itest.ts),
  [D-261206-43](design/m4-audiences.md#15-decisions),
  [D-261206-47](design/m4-audiences.md#15-decisions)).
- **Backlinks**, from the links table kept per source block, so a link
  inside a secret stays secret. A link row inside a secret, or in a DM-only
  field value, reads only to that item's readers,
  its target and sentence with it, under the item's own policy
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts)). A save writes
  each link with the source it sits in, the public body or one secret, and
  a handle moved into or out of a secret moves its row with it. A handle
  the public body holds stays the public body's, whatever secret holds it
  too, so no secret takes away a link the public text shows its readers,
  a document whose two secrets hold one handle is refused, so no
  audience decides which secret owns a row, and a handle a secret kept
  from another device shares with any other secret is renewed in the
  kept one, the public body's included, so each secret's readers read a
  live link and no stored state holds one handle in two secrets
  ([check.ts](../shared/editor/check.ts),
  [links.ts](../server/pages/links.ts),
  [tests](../server/http/reveals.itest.ts),
  [more tests](../server/http/secrets.itest.ts),
  [random checks](../server/pages/secrets.prop.itest.ts)). Each row's
  sentence is cut by its own length alone, 300 code points and 256
  bytes, from the part its row names, so no other row's text, no
  audience and no reveal or hide changes it, and no reader learns from a
  sentence that text they cannot read stands beside it
  ([sentences.ts](../server/pages/sentences.ts),
  [rewrite.ts](../server/pages/rewrite.ts),
  [tests](../server/http/reveals.itest.ts),
  [random checks](../server/pages/sentences.prop.itest.ts)). **Linked from** reads the target's link
  rows, then joins their source pages under the pages policies, so a page
  and the sentence around its link reach only readers of that page, and a
  page in the trash or a detached link lists nothing
  ([project.ts](../server/pages/project.ts),
  [tests](../server/http/pageLinks.itest.ts)).
- **Search**, indexed per audience, so results, snippets, counts and
  ranking come only from text the viewer can read, and a true name never
  matches for a player who sees the alias. Each key of the index starts
  with its entry's audience, so a search reads only its viewer's entries
  and its time follows them alone. It reads the index through definers
  that name only the viewer's tags, then reads each row back under the
  policies
  ([design](design/m8-search.md#54-who-reads-an-entry-and-what-a-search-reads)).
- **Mention suggestions, the quick switcher and stub pages.** For a player,
  a name that matches only a hidden page behaves as if no page had it. The
  `@` menu's matches run under the pages policies and never name a page
  in the trash, and match a real name or an Other name only the DMs read
  only for a viewer who reads it, so such a name offers the create row
  ([tests](../server/http/trueValues.itest.ts)), and a stub made
  there takes its maker's own audience, cap and budgets
  ([project.ts](../server/pages/project.ts),
  [tests](../server/http/pageLinks.itest.ts)). The typed text travels in
  the request's body, never its URL.
- **Counts, tags, sort positions and activity**, computed over what the
  viewer can read. Positions a player receives say nothing about the rows
  between them. The index's counts, a type's list and the list of every
  type, which a DM's Home shows, count and order only the pages their
  reader can read outside the trash, and a list's cursor is a page ID whose
  place is read under the policies, so an unreadable one answers as a
  missing one ([project.ts](../server/pages/project.ts),
  [tests](../server/http/pages.itest.ts), and for every type together
  [tests](../server/http/preview.itest.ts)).
- **Timestamps.** A page's "edited" time for a viewer is the newest change
  among the parts they can read: its public body and fields, each secret
  and DM-only field value they read, each swap of two such secrets'
  order, and the deletion of a secret or a field value they read, which
  leaves a stamp read only by its readers, in the page, the lists and
  their "changed" order alike. One residual: a page-wide change of the
  title, a field or the cover moves the time of a reader who reads a
  revealed real name or value in its place. A change of its audience, or of a secret's, a true name's
  or a field value's, moves no time, nor does another secret coming,
  going or moving beside one they read, and a page's body revision goes
  only to those who may write it, so a reader
  never sees a number move for a change they cannot see
  ([project.ts](../server/pages/project.ts),
  [tests](../server/http/audiences.itest.ts),
  [secrets' tests](../server/http/secrets.itest.ts),
  [reveal tests](../server/http/reveals.itest.ts),
  [random checks](../server/pages/project.prop.itest.ts),
  [D-261206-15](design/m4-audiences.md#15-decisions)).
- **Who else reads a page.** A DM reads a page's chosen Players by name. A
  chosen Player reads only that the page is shared with them, never who
  else reads it, and anyone else its audience's kind alone, each shaped in
  the statement by the viewer the policies read for. A page in the trash,
  and when it goes for good, read only to those who write it by role
  ([project.ts](../server/pages/project.ts),
  [random checks](../server/pages/project.prop.itest.ts),
  [D-261206-14 and D-261206-32](design/m4-audiences.md#15-decisions)).
- **Notifications, digests and emails**, built through the projection when
  they are sent.
- **History**, per audience as exploration.md's
  [rule 6](design/exploration.md#rules) sets out. A secret's text lives in
  its own document, so it never sits in the history of the page that shows
  it. The changes of a page's audience, and of each secret's, real name's
  and field value's, read to its campaign's DMs alone, and no preview
  reads them. A page's history route answers anyone but a
  DM `403 dm_only` before it reads the page, and names each Player and the
  DM who made a change only while they are still members
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/history.itest.ts),
  [route tests](../server/http/audiences.itest.ts),
  [reveal tests](../server/http/reveals.itest.ts)).
- **View as**, which uses the same server path as the player's own device,
  minus that player's "only me" notes and journal. A DM's **Preview as**
  sends a header naming a Player or the party, which one global hook lets
  through only to the routes that read page content and answers anywhere
  else with `400 previewing` before the route runs. Those routes read it
  in one transaction begun read only at read committed, as the Player's
  own reads run, through the same projection, with the content policies'
  viewer functions reading for the Player or the party, so the answer is
  the Player's own without any only-me page, with `canEdit` false and no
  revision, and the party's a Viewer's. Anyone but a DM of the campaign
  meets `403 dm_only`, an account that is no Player now `409
  not_a_player`, a write inside the transaction fails, and a DM demoted
  between two of its statements reads nothing from the next on. The
  database refuses a write to a campaign's rows in a preview on its own
  too, in any transaction: every insert, update and delete policy, every
  definer that writes and the trigger on an account's deletion first check
  that no preview is set. The account and server tables have no policy and
  take other writes in a preview, which reach no campaign row
  ([schema.sql](../db/schema.sql),
  [tests](../server/campaigns/previewWrites.itest.ts)). A
  previewed answer changes only the preview's view: the tab's role, its
  device copies and their marks read only answers sent without the
  header, an answer sent before the preview started or ended is dropped,
  and every queued write and the copies' sender wait while it lasts
  ([preview.ts](../server/http/preview.ts),
  [scope.ts](../server/campaigns/scope.ts),
  [tests](../server/http/preview.itest.ts),
  [random checks against the Player's own answers](../server/http/preview.prop.itest.ts),
  [twins](../server/http/twins.prop.itest.ts),
  [the projection's](../server/pages/project.prop.itest.ts),
  [the tab's preview](../client/lib/preview.ts),
  [unit tests](../client/lib/preview.test.ts),
  [browser tests](../e2e/preview.e2e.ts)). Every picture a previewing tab
  draws, a body's image and a page's cover alike, in the header and in
  every list, names the previewed viewer in its address, since an `<img>`
  sends no header of its own, and the cover shows with none of its
  controls ([coverView.ts](../client/lib/coverView.ts),
  [unit tests](../client/lib/coverView.test.ts),
  [browser tests](../e2e/covers.e2e.ts)).
- **Exports and printouts.** A member's export is their own projection. A
  DM's campaign export carries nothing a player marked "only me", and
  no member's email address, password hash, session, invite or token.
- **Images**, served only to a viewer who can read a page or block that
  uses them, or who writes the budget they belong to, under random IDs.
  The budget's writers are a stated exception to exploration.md's rule 5,
  "Images follow their page", so an upload shows before a save uses it.
  No reader gains by it, since a budget's writers read every page that
  could use its images. An upload is reused only within its own budget,
  whose writers read all of it, so a reuse reveals nothing
  ([m4b-images.md](design/m4b-images.md#2-row-level-security)). The
  images policy already holds the rule for every query the app's database
  role runs: a DM reads every image of the DMs' budget and a member every
  image of their own, while they are a member, or one a page they read
  uses, under that page's read policy, so a page in the trash, hidden
  again or of a departed owner counts for nothing, and a DM's preview
  reads as the Player or the party it names, never by budget
  ([schema.sql](../db/schema.sql),
  [tests](../server/images/access.itest.ts),
  [random checks](../server/images/access.prop.itest.ts),
  [the projection's](../server/pages/project.prop.itest.ts)). The image
  route serves a file only for an image `projectImage()` read under that
  policy, from a path only that read can make, and answers every miss,
  a missing file included, with one `404`. Twin campaigns apart only in
  the images a viewer cannot read answer that viewer alike on every route
  ([images.ts](../server/http/images.ts),
  [paths.ts](../server/images/paths.ts),
  [tests](../server/http/images.itest.ts),
  [twin tests](../server/http/twins.prop.itest.ts)). A page's cover is
  one more use of the page, of part `cover`, so the same policies give a
  cover, its point, its description and its picture to exactly the page's
  readers, and its picture also to its budget's writers. Every answer that
  names a page with its cover, the page, the lists of one type and of
  every type, the menu's matches and recent pages, the link maps, a preview, **Linked from**,
  **Who knows what** and the trash, reads it through one join in the
  projection under those policies, after the answer's own limit, so a page
  the viewer cannot read is never a row to join, and twin campaigns apart
  only in the covers of pages a viewer cannot read, their pictures, points
  and descriptions, answer that viewer alike on every route, the cover
  route's own included. An image's use inside a secret reads only to that
  secret's readers, and an alias's true cover only to those who read the
  real name and to a DM with no preview, under the same policies, so an
  image only they use serves to them and to its budget's writers alone,
  and a true cover goes only on a page with no owner
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts))
  ([m4b-covers.md](design/m4b-covers.md#52-who-reads-a-cover),
  [project.ts](../server/pages/project.ts),
  [cover.ts](../server/pages/cover.ts),
  [tests](../server/http/pageCover.itest.ts),
  [access tests](../server/images/access.itest.ts),
  [the projection's](../server/pages/project.prop.itest.ts),
  [plan tests](../server/pages/coverPlans.itest.ts),
  [twin tests](../server/http/twins.prop.itest.ts)).
- **Errors, limits and timing.** A request costs the same against a rate
  limit, and answers the same, whether or not hidden content changed. A
  new page counts against its writers' cap and daily budget, and a write
  that grows page text against its writers' bytes: the DMs' pages whatever
  their audience, or the asker's own only-me pages. So a Player's `409 page_limit`,
  `409 page_space` and daily `429` answer the same whatever pages the DMs
  or other members hold, and a DM's never count a Player's
  ([pages.ts](../server/pages/pages.ts),
  [tests](../server/http/pages.itest.ts)). A join counts members and
  departures, never pages, so its `409 campaign_full` answers the same
  whatever pages departed members own. Members' **Delete now** only marks a
  departure, leaving its pages to the purge, so it answers `204` with the
  same statements whatever the account owned, and the held seats a DM
  reads come from departure rows alone
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/departures.itest.ts),
  [route tests](../server/http/seats.itest.ts)). Live co-editing keeps
  the rule for its answers, and the channels it accepts, the delay of a
  campaign's serial work and pressure answers above an account's floor,
  are listed under What you cannot expect
  ([design](design/m5-coediting.md#52-the-campaigns-executor)).
- **Presence**, per document, so nobody learns that someone has open a page
  or secret they cannot read.
- **The shared document itself.** A co-edited page body is the same bytes
  on every reader's device, so it must not hold a secret's text or a marker
  of where a secret sits. A marker would tell every reader's device that a
  secret exists there, and how many there are. So each secret keeps its
  place as a Yjs relative position on its own row
  ([Security decisions](#security-decisions), item 1). The page's Yjs
  state is built from the public body alone: a save builds it only to
  place the anchors, and keeps the stored one only while the public body
  stays the same, and a
  reader's answer carries only the secrets they read, each with the number
  of public blocks before it, so neither says where another sits
  ([secrets.ts](../server/pages/secrets.ts),
  [tests](../server/http/secrets.itest.ts),
  [source test](../server/pages/projectSource.test.ts)).
- **Views built from other content.** Both homes, "New for you", "What
  you missed", recap drafts, Who knows what, appearances, the quest board,
  calendars, timelines, live list blocks, digests and printouts must each
  be built from the viewer's projection, never from the rows beneath it.
  None of them may show a secret, a DM-only log entry or a session the
  viewer could not open on its own (Saga20's campaign journal showed
  players every session, private ones included). **Who knows what** is
  built in the projection as the DM reads under the policies, and only a
  DM receives it: its route answers anyone else `403 dm_only` before it
  reads anything. What a member reads now comes from each page's current
  audience, readers and trash, and each secret's, real name's and field
  value's on a page they read, never from history, so it is listed
  exactly even after its history is trimmed, and history only dates it
  and lists what the member read before
  ([project.ts](../server/pages/project.ts),
  [route tests](../server/http/whoKnows.itest.ts),
  [random checks](../server/pages/whoKnows.prop.itest.ts),
  [D-261206-39](design/m4-audiences.md#15-decisions)).
- **Groupings.** A type, tag, parent page, pinned list or sidebar section
  must never stand in for an audience. Each item keeps its own audience, a
  page filed under a hidden one is exactly as visible as its own audience
  says, and a grouping shows a viewer only the items they can read
  (Chronica's secret folders left their contents in search).
- **Labels around hidden content.** A tab, section heading, field label,
  column or empty state whose contents a viewer cannot read must not reach
  that viewer, so an empty Stat block tab or a Secrets heading never tells
  a player that something is kept from them (World Anvil's Secrets tab
  shows to everyone).
- **Things that point at a page.** A map pin, calendar event, timeline
  entry, quest card, checklist item, notification or live list row that
  points at a page must reach a viewer only when they can read both the
  item and the page, as RaccoonVTT's map pins do (Kanka hides a reminder
  whose target is hidden). A calendar shows a player only the in-world
  dates and events revealed to them. A link's marks, such as a Dead mark
  beside a name, come only from the field values its reader can read. A
  link's row reaches a reader who does not write its source only when its
  target is no page or one they read, so even a query outside the
  projection reads no pointer to a page its reader cannot read
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [random checks](../server/pages/access.prop.itest.ts),
  [D-261206-7](design/m4-audiences.md#15-decisions)).
- **Copies kept on a device.** The edits a device keeps while a save
  waits hold only what that device was sent and what its reader wrote: a
  page's body as its editor held it, the save in flight and the fields
  changed or being typed, under the account and the sign-in that wrote
  them. A body names its images by their IDs and descriptions alone, so no
  picture, address or adding state reaches a copy, a save or another tab,
  and every `blob:` address an upload made is revoked as it ends
  ([imageAdding.ts](../client/editor/imageAdding.ts),
  [browser tests](../e2e/images.e2e.ts)). A page's cover is set online
  alone, through its own route, so no copy, save or other tab holds one,
  and its sheet revokes the `blob:` address of a picture on its way once
  nothing shows it ([covers.ts](../client/lib/covers.ts),
  [coverSheet.ts](../client/lib/coverSheet.ts),
  [unit tests](../client/lib/coverSheet.test.ts),
  [browser tests](../e2e/covers.e2e.ts)). No tab writes, sends or replays a copy once that sign-in's epoch
  is gone, another account signed in, or another tab holds the page, and
  a writer whose page's record went writes nothing, since only taking the
  page makes a record. A sign-in fences the copies until its own epoch is
  adopted
  ([deviceStore.ts](../client/lib/deviceStore.ts),
  [epoch.ts](../client/lib/epoch.ts),
  [tests](../client/lib/deviceStore.test.ts),
  [model](../client/lib/deviceCopies.prop.test.ts)). Sign out deletes the
  epoch, then every copy, before the server hears, and asks first. The
  sign-out after a password change's late answer deletes them too, and
  says so (D-261202-36). Another account's sign-in deletes the copies of
  every other account. A page or a campaign that answers `404` takes its
  copies with it, as a read, a save or a send meets it, and so does
  leaving or deleting a campaign, whatever tab holds them. Each flow that
  can outlive its start takes one fence as it starts: the sign-in, the
  epoch with its mark, and the acquisition of the page's lock where it
  holds one, which ends for good with that acquisition. A flow that waits
  for the lock takes the fence before it asks
  ([fence.ts](../client/lib/fence.ts),
  [hold.ts](../client/lib/hold.ts)). Every property write the tab made or
  held while it kept a page's copy asks that copy before it goes, and goes
  with it. A background send reads the copy's properties under
  `hoard.storage` just before each request, after any change a page
  screen made to them there. Each of these deletions, like
  every write, take-up and send that waited on an answer or a lock, asks
  it just before it acts and again under `hoard.storage`, so a late
  answer never deletes or writes the next sign-in's copies, the same
  account's under a new mark included, and a take-up never claims a page
  another tab took meanwhile
  ([signOut.ts](../client/lib/signOut.ts),
  [device.ts](../client/lib/device.ts),
  [copySender.ts](../client/lib/copySender.ts),
  [tests](../client/lib/copySender.test.ts), and the browser tests,
  [copies.e2e.ts](../e2e/copies.e2e.ts)). Other names, from a screen or a
  copy, go only over the stored list they were built on, compared under
  the page's row lock, so a copy sent days later never writes over a name
  another device added or removed since: the server answers a stale base
  with the stored list, and the client makes its own adds and removes
  once on it. A copy keeps the lists its writes sent with no answer, so a
  reload or a background send still tells its own stored list from
  another writer's. A second refusal, or a merge past 10 names, keeps the
  names that could not be saved apart as values to add or remove again,
  with words, so no name a person typed goes without one
  ([pages.ts](../server/pages/pages.ts),
  [route tests](../server/http/pages.itest.ts),
  [pageState.ts](../client/lib/pageState.ts),
  [two-device model](../client/lib/namesBase.prop.test.ts)). A role
  narrowed to one that
  still reads the page keeps the reader's own text, read only, to copy or
  discard. Pages kept for reading without a connection are not built: when
  they are, they must hold only what the device was sent, and go the same
  way (LegendKeeper warns that a member can "datamine" its offline copy).

The property tests in [development.md](development.md#property-tests)
check every item on this list.

### Edits, copies and audiences

These come from leaks found in other campaign tools
([research-managers.md section 11](design/research-managers.md#11-new-leak-lessons)).

- **A player's edit cannot delete a secret.** A secret is its own row,
  anchored in the page by a Yjs relative position stored on that row, so a
  player who deletes or rewrites the text around a secret they cannot see
  changes only the body. The secret row stays: a save whose document
  leaves a secret out keeps it at its index, after the secrets the
  document places there, and only a save that names it in `deleted`
  deletes it ([body.ts](../server/pages/body.ts),
  [tests](../server/http/secrets.itest.ts),
  [random checks](../server/pages/secrets.prop.itest.ts)). Its anchor falls
  back to the nearest position left in the body, and the DM sees the secret
  there ([anchor tests](../server/pages/secrets.test.ts)).
  Deleting a secret is an action of its own, open only to those who may
  edit that secret: the database deletes a secret's row only for a DM who
  writes its page, and its history goes with it under the history's lock
  order, as a field value's does when **Remove** or **Change type**
  deletes it, so a later value starts with none ([schema.sql](../db/schema.sql),
  [tests](../server/pages/access.itest.ts),
  [lock tests](../server/pages/history.itest.ts)). Restoring an older version of a page body must
  never delete or move a secret (LegendKeeper refuses such edits, and
  Obsidian Portal's developer asked how an inline DM note would survive a
  player's edit and never built one).
- **Only a note's author changes its audiences.** Who reads a note and who
  edits it are set by its author alone. Nobody else who reads or edits the
  note, a DM included, may add or remove a reader or an editor, so a DM can
  never widen a player's note and a player shown a note can never take the
  DM or anyone else off it (Obsidian Portal lets any reader of a player
  secret change its readers). The one exception is a DM's take-down, which
  moves the note to its author's trash, where only its author and the DMs
  read it, and changes no audience. The author's restore makes it "only
  me".
- **Copies start narrow.** A duplicated page, a page made from a
  template and any later copy of a campaign must start every copied page,
  secret and field value as DM only, with no reveals, notes or reveal
  history (Chronica's duplicates carried their reveal state). Two copies
  keep their reveals on purpose, since those reveals point only at
  placeholders that are not accounts: a copy of the demo campaign keeps
  them for its sample players, and an import keeps them for the
  placeholder members it creates. A real member gains a placeholder's
  reveals only by redeeming an invite a DM made for that placeholder.
  **Duplicate** does this for a page: a DM page's copy is the DMs' alone
  and an only-me page's stays its owner's, with no readers and no
  history, and a link in it keeps its target only where the copier reads
  that page, else it is dead, as a link to a page deleted for good is, so
  a copy never points at a page its maker cannot read
  ([duplicate.ts](../server/pages/duplicate.ts),
  [route tests](../server/http/duplicate.itest.ts),
  [random checks](../server/pages/duplicate.prop.itest.ts),
  [D-261206-48](design/m4-audiences.md#15-decisions)). It copies a page's
  secrets the same way, each the DMs' alone under a new ID, with no readers,
  no history and no order changes
  ([tests](../server/http/secrets.itest.ts)). It copies a real name, with
  " (copy)", the alias as it stands and every value only some read, each
  the DMs' alone, and each link row's label
  ([tests](../server/http/trueValues.itest.ts)). Templates and copies of a
  campaign come later.
- **A spoiler check before an audience widens** (v1). A link renders as
  plain text for a reader who cannot open its page, so the name in it still
  shows. Before a page, block or field value reaches a wider audience, the
  DM must be shown every link in it to a page the new audience cannot read,
  every real name of an aliased page that appears in it as plain text, and
  the title the new audience will see (Grimoire hides such a block
  instead, and TTRPG Manager warns that titles spoil).

### Safety tools

Lines and veils and the X-card (v1) must not reveal who said what.

- **Lines and veils answers stay anonymous.** Each member's answers are
  readable only by that member. The merged list comes only from the
  strictest answer for each topic, shows nothing until at least 3 members
  have answered, and takes in a changed answer only at the next session's
  start, so a change cannot be tied to whoever edited last. A topic a
  member adds carries no author for anyone else. A member's answers are
  deleted when they leave the campaign or delete their account (TiltTek's
  table-safety).
- **The X-card stores nothing about a tap.** A tap travels over the
  WebSocket, whose messages are never logged, and reaches every device in
  the campaign. It must not write any row, update the sender's last-use
  time or appear in any log. A proxy or tunnel in front of the server may
  still log each request's address, and the operator docs must say so.

### Rich text and links

- Rich text is stored as ProseMirror documents, never as HTML. Today each
  save sends the page's whole body as JSON, and live co-editing will carry
  the same documents through Yjs. The server checks every body with
  `checkBody()` before it stores it: a closed list of node and mark types,
  each attribute bounded, no `style` or `class`, every string well formed
  and free of U+0000, at most 20 levels and 20,000 nodes deep and wide and
  256 KiB in all, with at most 500 link handles, read without recursion, so
  no body can exhaust the stack.
  It stores the canonical form the schema gives back, and a data error
  from the database answers as a refusal, never a retry
  ([check.ts](../shared/editor/check.ts),
  [body.ts](../server/pages/body.ts),
  [unit tests](../shared/editor/check.test.ts),
  [property tests](../shared/editor/check.prop.test.ts),
  [save route tests](../server/http/pageBody.itest.ts)). The browser and
  the server build the schema from the same extensions, and tests pin it
  on both sides ([schema.ts](../shared/editor/schema.ts),
  [schema.test.ts](../shared/editor/schema.test.ts),
  [the client's](../client/editor/schema.test.ts)). The schema has no
  colors. When they come, they will come from a fixed list.
- Nothing builds HTML from user content, on the server or in the browser.
  The editor renders through ProseMirror's DOM serializer and React. Every
  TipTap content call takes JSON, never a string TipTap would read as
  HTML, and a source test holds the app to it
  ([content.ts](../client/editor/content.ts),
  [contentSource.test.ts](../client/editor/contentSource.test.ts)). Pasted
  HTML first passes an allowlist that reads it as text and writes out only
  the elements and attributes the schema's parse rules use, around escaped
  text, in one pass however large the clipboard. Its tables are maps, so a
  tag named as an object's own property finds nothing, and ProseMirror's
  own slice data stays only in a form within the body's bounds. ProseMirror
  then parses that into the schema, which drops everything outside it, and
  the page the paste would leave must pass the body's check, or nothing is
  pasted. A paste whose reading throws pastes nothing, so the browser's own
  paste never runs
  ([pastedHtml.ts](../shared/editor/pastedHtml.ts),
  [tests](../shared/editor/pastedHtml.test.ts),
  [plugins.ts](../client/editor/plugins.ts)). The browser test pastes and
  drops hostile HTML, and checks that no script runs, no request leaves
  the page and no attribute off the list renders
  ([editor.e2e.ts](../e2e/editor.e2e.ts)).
- A link opens only `https:` or `mailto:` addresses of at most 2,000
  characters, checked when typed or pasted, when saved and on the server
  ([links.ts](../shared/editor/links.ts)). Outside links open in a new tab
  with `rel="noopener noreferrer"`. Links to Hoard pages are handles that
  name a page in a row, never URLs or page IDs, checked as UUIDs in the
  schema ([check.ts](../shared/editor/check.ts)). A copied mention or page
  link carries its page's ID on the clipboard only where its copier can
  read the page, or where a paste on this device named it and no save has
  stored the link yet, and a paste makes a new handle that the next save
  names for the server to check, a page its writer cannot read turning
  into plain text ([pageLinks.ts](../client/editor/pageLinks.ts),
  [pastedHtml.ts](../shared/editor/pastedHtml.ts)).
- An image in a document is its image's ID and its description, a UUID
  version 4 and at most 300 code points with no control character, and a
  body holds at most 100 ([extensions.ts](../shared/editor/extensions.ts),
  [check.ts](../shared/editor/check.ts),
  [tests](../shared/editor/check.test.ts),
  [property tests](../shared/editor/check.prop.test.ts)). Pasted HTML
  keeps an `img` with its `alt`, `src` and Hoard's own three attributes
  alone, and ProseMirror parses it in a detached document, where nothing
  loads. A picture pasted or dropped is uploaded from its bytes and
  re-encoded, a paste's pictures become transient markers that
  `handlePaste` takes out in the one transaction it checks and
  dispatches, so no state, save or copy holds one, and uploads start only
  after it, so a refused paste sends nothing. A picture pasted by its
  `https:` address is fetched by the server through the egress proxy and
  re-encoded, never linked from its host, and the browser never requests
  it: the fetch starts only once the paste's transaction landed, and an
  address that is not `https:` is dropped with words. An emoji or a small
  icon becomes its cleaned `alt` text in place, so it never spends a
  fetch ([pastedHtml.ts](../shared/editor/pastedHtml.ts),
  [pastedImages.ts](../client/editor/pastedImages.ts),
  [plugins.ts](../client/editor/plugins.ts),
  [imageCalls.ts](../client/lib/imageCalls.ts),
  [imageUpload.ts](../client/lib/imageUpload.ts),
  [browser tests](../e2e/images.e2e.ts), which find no request leave the
  page but to the app's own routes). A copy of an image holds its
  ID, its campaign and its budget, never its address, so a paste into
  another budget or campaign reads the picture as its copier and uploads
  it again as a new image there.
- TipTap runs with `injectCSS: false`, and its CSS ships as a file with
  the editor's own chunk, so `style-src 'self'` holds
  ([editor.css](../client/editor.css)).
- Pasted Markdown parses through core's parser into the same schema
  ([markdown.ts](../shared/editor/markdown.ts)). Markdown export will
  escape text and write only links the schema allows.

### Live co-editing

Live co-editing ships in the first release, so every rule here is a
first-release requirement.

- Each page body, secret block and note is its own Yjs document, with a
  history of its own. A connection opens a page, and the server subscribes
  it to the page's body and to each secret its viewer may read, checking
  read permission when it subscribes and write permission on every message
  that carries changes, in one order with every change to who reads or
  writes the campaign's pages ([design](design/m5-coediting.md)).
- A reader without write permission, such as a Viewer or a player on a page
  they may only read, receives updates, and any update it sends ends its
  subscription.
- Each update is bounded in size and rate, applied to a scratch copy, its
  Yjs structure walked, and checked against the editor schema and the
  document's bounds before the real document takes it, before it is stored
  and before it reaches anyone else. What others receive is the update the
  server's own document emits, never the sender's bytes.
- Audiences, roles and secret anchors live in rows the server writes, never
  inside a Yjs document, since a writer can put anything in a document.
- Garbage collection stays on, so deleted text does not survive in a
  document's stored state. Version history is kept as separate snapshots.
- Presence messages are checked against a schema, bounded in size and rate,
  and sent only to the document's readers, with the display name and color
  taken from the server, so nobody can appear as someone else.
- When an audience widens, the server starts sending the document to its
  new readers. When it narrows, or a member is removed, the server ends
  their subscriptions at once and their devices drop their copies. Every
  write that changes who reads or writes a campaign's pages declares its
  hold, refused inside a transaction and taken only after its session and
  a short read of its caller's role, and its recheck reaches every socket
  it covers, and every upgrade still running there, before anything else
  of the campaign runs. A lost COMMIT
  answer is settled first, and one whose outcome stays unknown closes
  those sockets for a campaign hold, and for a page hold closes that page
  on every socket that has it open, the sockets staying
  ([holds.ts](../server/live/holds.ts),
  [catalog](../server/http/holds.ts),
  [tests](../server/live/holds.itest.ts),
  [route catalog](../server/http/routes.itest.ts)). The recheck closes
  each page its viewer lost and changes each mode and list of secrets
  before the route answers
  ([pages.ts](../server/live/pages.ts),
  [tests](../server/live/access.itest.ts)). The devices dropping their
  copies must arrive with the editor's live pages.

### WebSocket

- The upgrade needs an exact `Origin` match against `PUBLIC_ORIGIN`, a
  missing or `null` Origin refused, a live session cookie and the
  account's membership of the campaign, each checked before the
  connection is upgraded, and the membership and the cookie's own token
  read again just before it is, so a password change's new token in
  between refuses the old cookie. The first message must be `hello`,
  naming the cookie's own session, within 10 seconds, or the socket
  closes ([socket.ts](../server/live/socket.ts),
  [tests](../server/live/upgrade.itest.ts),
  [sessions.itest.ts](../server/live/sessions.itest.ts)). A plain GET of
  the socket's route runs the same checks, the Origin's aside, and only
  says whether an upgrade would pass, taking no seat and changing
  nothing ([tests](../server/live/upgrade.itest.ts)).
- Every message is parsed against a strict zod schema with explicit
  bounds, and a frame that does not parse, a binary frame, an unknown
  type or an extra field closes the socket `4003`, and a frame past
  4 KiB `1009`, before any of it is used
  ([messages.ts](../shared/live/messages.ts),
  [tests](../server/live/messages.itest.ts)). An open is read under its
  viewer's scope, or a preview's under the previewed viewer's, and every
  message about a page leaves through `deliverPage()`, which refuses a
  page or a secret the socket's access table does not hold
  ([pages.ts](../server/live/pages.ts),
  [deliver.ts](../server/live/deliver.ts),
  [tests](../server/live/access.itest.ts),
  [tests](../server/live/deliverPage.test.ts)). Authorizing each edit
  against the document's audience must arrive with the documents.
- A removal, a leave, a campaign's deletion and an account's deletion
  close the departed account's sockets in the campaign at once, and a
  role change takes effect on the open socket at once, no older read
  replacing a newer one's role. A recheck after a change whose read
  fails ends the sockets it was reading
  ([tests](../server/live/sessions.itest.ts)). Every 60 seconds each
  campaign checks every socket's session and role, so a session that ran
  out and a change another process made, as the admin command's, reach
  open sockets within a minute, and a timed check whose read fails reads
  once more 10 seconds later before it ends those sockets
  ([rechecks.ts](../server/live/rechecks.ts),
  [tests](../server/live/rechecks.test.ts),
  [tests](../server/live/sessions.itest.ts),
  [tests](../server/live/holds.itest.ts)). The same check, and at once
  each campaign hold's recheck, reads each socket's open pages again, and
  a page hold's recheck reads that page's subscriptions alone, and each
  closes those its viewer lost
  ([pages.ts](../server/live/pages.ts),
  [tests](../server/live/access.itest.ts)).
- At most 8 sockets per session, 32 per account, 16 per address and 400
  on the server, with bounds on message size, bytes received, message rate
  and the send buffer: each socket, session and address has a share of
  the 64 MiB the server queues, 8, 10 and 12 MiB, and past one the socket
  holding the most inside it, never one whose account is inside its
  floor, is ended at once, so one stalled device cannot grow server memory
  ([registry.ts](../server/live/registry.ts),
  [deliver.ts](../server/live/deliver.ts),
  [tests](../server/live/budgets.test.ts)). Every byte a socket sends
  goes through `deliver.ts`, which a test holds
  ([tests](../server/live/source.test.ts)).
- The server takes at most 64 HTTP connections, closing the longest idle
  one first, and closes the connection holding the most answers once
  slow readers hold 8 MiB of them
  ([connections.ts](../server/live/connections.ts),
  [tests](../server/live/connections.itest.ts)). One server serves a
  database at a time, held by a lock in the database, a second start
  changes nothing there before it holds a boot lock and that one, and a
  server that loses it closes every socket and exits
  ([db.ts](../server/db.ts), [tests](../server/live/startupLock.itest.ts)).

### Browser protections

- `Content-Security-Policy: default-src 'self'; img-src 'self' blob: data:;
  connect-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors
  'none'; base-uri 'none'; form-action 'self'; require-trusted-types-for
  'script'; trusted-types ProseMirrorClipboard`. Turnstile adds
  `https://challenges.cloudflare.com` to `script-src` and `frame-src` when
  it is configured. Trusted Types holds with the editor running: the
  browser refuses every string that reaches an HTML or script sink, and a
  script may make only the policies `trusted-types` names, each once, with
  no `default` policy and no duplicates. ProseMirror's `ProseMirrorClipboard`
  is the one policy without Turnstile. It parses pasted HTML into a
  detached document, where nothing runs or loads, and only after the paste
  allowlist (Rich text and links) has cut it to plain elements, since the
  browser checks the page's policy there too and a refused style attribute
  would take the bold and italic of a Docs or Word paste with it. The
  bundle holds one copy of prosemirror-view, so one script makes that
  policy. The editor loads in a chunk of its own when a page first opens.
  With Turnstile the pages also name `hoard-turnstile`, which makes
  Cloudflare's script URL and nothing else, and add `'self'` to
  `frame-src` for the widget page, where the widget moves if Cloudflare's
  script ever fails under Trusted Types
  ([D-261129-26](design/m1-accounts.md#14-decisions)). The browser test
  fails on any `securitypolicyviolation` event or Trusted Types error
  through every editor flow, typing, the bar, `/`, links, undo, Docs,
  Word, Markdown and hostile pastes and drops, conflicts and the handoff
  between tabs, and through the hostile pastes under Turnstile's policy
  too ([editor.e2e.ts](../e2e/editor.e2e.ts)), and through every screen
  of a page's cover. A paste into the cover's sheet parses no HTML: it
  reads the first picture's tag as text, in one pass whatever the paste
  holds, and classifies it as the editor does, so it needs no policy of
  its own
  ([coverPaste.ts](../client/lib/coverPaste.ts),
  [unit tests](../client/lib/coverPaste.test.ts),
  [browser tests](../e2e/covers.e2e.ts)).
  That page alone has
  its own policy, with Cloudflare's script and frame, no Trusted Types and
  `frame-ancestors 'self'`. It posts its token to the app's own origin
  only, and a page takes a message only from that origin and from the
  frame it made ([security.ts](../server/http/security.ts),
  [Turnstile.tsx](../client/components/Turnstile.tsx),
  [turnstileFrame.ts](../client/turnstileFrame.ts),
  [tests](../server/http/security.test.ts),
  [integration tests](../server/http/turnstile.itest.ts),
  [browser tests](../e2e/turnstile.e2e.ts), [shell.e2e.ts](../e2e/shell.e2e.ts)).
- `Strict-Transport-Security: max-age=31536000`, `Referrer-Policy:
  no-referrer`, `X-Content-Type-Options: nosniff` and `Permissions-Policy:
  camera=(), microphone=(), geolocation=()`.
- Every request that changes anything must carry `Sec-Fetch-Site:
  same-origin`, or an exact `Origin` match when that header is absent. JSON
  bodies must be `application/json`, no GET changes state, and no CORS
  headers are sent. Sign-in and sign-up are held to it too, so another site
  cannot sign a visitor in ([tests](../server/http/csrf.itest.ts)).

### API tokens for the RaccoonVTT bridge

[exploration.md section 9](design/exploration.md#9-the-raccoonvtt-bridge)
describes the bridge. Its tokens follow these rules:

- A DM creates a token for one campaign, with the current password. It is
  32 random bytes with a fixed prefix, so secret scanners can recognize a
  leaked one.
- The token is shown once. Only its SHA-256 is stored, with the campaign,
  the DM who made it, a name, when it was made, its last use and an
  optional expiry.
- It is read only and reaches only the bridge routes: the campaign's
  creatures and NPCs with their stat blocks and portraits, never page
  bodies, secrets or notes. It stops working when the DM who made it stops
  being a DM of the campaign.
- It travels only in an `Authorization: Bearer` header, never in a URL or a
  cookie. The bridge routes take nothing else, and every other route
  refuses a bearer token.
- Requests are limited per token and per address, and wrong tokens count
  per address.
- The campaign's DMs see every token with its last use, and any of them can
  revoke one at once. Logs name a token by its ID, never its value.

RaccoonVTT must keep its copy encrypted at rest, as it keeps its player
passwords, and out of room exports, snapshots and logs. It must reach
Hoard only through its egress allowlist, over HTTPS or a private Docker
network that the two stacks share.

### Public share links

- A DM mints a share link for a campaign: 32 random bytes in the link's
  fragment. Only its SHA-256 is stored, with an optional expiry, and any DM
  can revoke it at once. A campaign holds at most 5.
- Its view is the party's projection, narrowed further to what the whole
  party can read. It never includes content revealed to chosen players,
  players' notes or journals (whose authors chose a narrower audience than
  the public), members' email addresses, or custom and pasted stat blocks,
  since pasted official text is not the group's to publish.
- It is read only and needs no session. Images are served through the
  link, and only those its view uses.
- Its responses carry `X-Robots-Tag: noindex`, `Referrer-Policy:
  no-referrer` and `Cache-Control: no-store`.
- Views are limited per address and per link, and wrong links count per
  address.

### Outbound requests

- The app container has no route to the internet. It reaches out only
  through the egress proxy, with an explicit proxy agent at each call site
  and never through environment proxy variables, and TLS verification is
  never turned off. Email tunnels through the strict port with TLS that
  checks the relay's certificate against its name, from the start on port
  465 and with STARTTLS required on 587
  ([transport.ts](../server/mail/transport.ts),
  [tests](../server/mail/transport.test.ts)), and Turnstile's check and
  the breached-password lookup go through the strict port's explicit
  dispatcher, for 10 and 5 seconds, the first failing closed when
  Cloudflare does not answer
  ([egress.ts](../server/egress.ts), [turnstile.ts](../server/auth/turnstile.ts),
  [pwned.ts](../server/auth/pwned.ts),
  [tests](../server/egress.test.ts),
  [Turnstile tests](../server/auth/turnstile.test.ts),
  [lookup tests](../server/auth/pwned.test.ts)).
- The strict port allows only the SMTP relay named in the settings (ports
  465 and 587), `challenges.cloudflare.com` when Turnstile is configured,
  the Pwned Passwords range API when the owner turns on the breached-password
  check, `cloudflare-dns.com`, for image fetches' lookups, unless the
  operator turns fetch by address off (`IMAGE_FETCH=0`), and from v1 the
  D&D Beyond character service, until the operator removes it.
  The relay's name comes from the same setting the app reads, checked by
  the proxy's entrypoint as the app checks it, so it is always
  one exact DNS name, and the proxy matches names only, never an IP
  address by its reverse lookup. It refuses private addresses before it
  allows the relay, so a relay on the LAN or on the host is refused
  ([squid.conf](../docker/squid.conf),
  [egress-entrypoint.sh](../docker/egress-entrypoint.sh),
  [tests](../server/egress.test.ts), and one email, Cloudflare's hosts
  and the range API's through the pinned squid image in
  [egress.itest.ts](../server/egress.itest.ts)).
  With single sign-on it allows the provider's hosts, which the owner
  names, on port 443, and lets one private address past that refusal, the one
  the owner gives for the issuer's host
  ([design](design/sso.md#6-reaching-the-provider), and the same two test
  files). An app container that
  was taken over could then ask whatever answers at that address, usually a
  reverse proxy, for any site it serves.
- The public-image port takes a `CONNECT` to an IPv4 address on port 443
  alone, for images fetched by their address, never a name, so squid never
  resolves one there, and refuses every private, loopback, link-local,
  CGNAT, multicast and reserved range, from the IANA special-purpose
  registries. The app looks each name's IPv4 addresses up itself by DNS
  over HTTPS through the strict port, reading a JSON answer of at most
  64 KiB and 32 `A` records and failing closed on anything else, refuses
  the name when any address it answers is reserved or it answers none, by
  the same lists squid reads, and sends the public port a `CONNECT` to
  the address it checked through a connection of the hop's own, with TLS
  checking the certificate for the name, so no answer can change between
  the check and the connect
  ([egress.ts](../server/egress.ts), [squid.conf](../docker/squid.conf),
  [tests](../server/egress.test.ts), and the public port's refusals with
  no lookup and a checked tunnel through the pinned squid image in
  [egress.itest.ts](../server/egress.itest.ts)). Each fetch must be
  `https:` on port 443, with no userinfo, a DNS name and an address of at
  most 2,048 characters. It follows at most 3 redirects, each looked up
  and checked again, stops after 10 seconds or 10 MiB, answers every
  failure past the address's own check with the same `fetch_failed`, logs
  nothing of the address, and is recognized by its first bytes in the
  decoder child, as an upload is
  ([fetch.ts](../server/images/fetch.ts),
  [tests](../server/images/fetch.test.ts),
  [route tests](../server/http/imageFetch.itest.ts)). In development,
  with no squid, each hop goes through a direct connection whose lookup
  refuses the same addresses. docs/operations.md gives three host firewall
  rules on the egress bridge as a required step: one keeps it from the
  host itself, one from private addresses, and one from any port Docker
  publishes on the host's addresses, which Docker forwards rather than
  delivers to the host
  ([operations.md](operations.md#images-by-address),
  [D-261212-4](design/m4b-images.md#15-decisions)), and an
  operator who wants no outbound fetches sets `IMAGE_FETCH=0`, which
  leaves the public port refusing everything and `cloudflare-dns.com` off
  the strict list ([D-261208-142](design/m4b-images.md#15-decisions)).
- Link previews show Hoard pages only, from the projection: the preview
  route reads the page under the pages policies and answers nothing for a
  page in the trash. The app never fetches an outside page to preview it
  ([project.ts](../server/pages/project.ts),
  [linkPreview.ts](../client/lib/linkPreview.ts)).

### Uploads and quotas

- Images follow RaccoonVTT's pipeline, with Hoard's departures. Each is
  recognized by its first bytes, never its name, in a child process of its
  own, and decoded there only by sharp's JPEG, PNG, WebP and GIF loaders,
  with SVG always refused and `failOn: 'warning'`. The server decodes no
  AVIF: an AVIF or HEIC file is refused with words, and the editor redraws
  every AVIF the browser can decode before it sends it
  ([D-261208-139](design/m4b-images.md#15-decisions)). A PNG is decoded
  from a copy that keeps only its image chunks, so no compressed text is
  inflated. Each is held, before any pixel is decoded, to a pixel limit set
  by what its header says of its encoding: 100 million for JPEG and PNG, at
  most 200 MiB of the whole copy a progressive JPEG or an interlaced PNG
  needs, 40 million for GIF and 32 million for WebP, with at most 10,240 px
  on the longer side for PNG and GIF and a JPEG of 1, 3 or 4 channels.
  Every structure a format lets a file repeat, such as JPEG segments, PNG
  chunks and GIF or WebP frames, is counted and capped at 4,096 before
  decoding, and a JPEG's scans at 256
  ([D-261208-145](design/m4b-images.md#15-decisions)). A WebP's lossless
  bitstream repeats Huffman groups that no count sees, so the server
  refuses a WebP that carries one, in a `VP8L` chunk or a compressed
  `ALPH` chunk, at the top level or in any frame, before its header is
  read, and the editor redraws it before upload. The walk that finds them
  is a second reader of the file, so it holds each frame to the
  container's rules as libwebp's demuxer reads them, and a frame nested in
  another, which libwebp would read and the walk would not, is refused
  ([D-261211-13](design/m4b-images.md#15-decisions)). Every
  input the reviews tried that these rules pass peaked under 450 MiB when
  measured on Linux in the app's image, a measurement and not a limit: the
  bound the kernel enforces is the container's memory, with the decoder
  the first process it ends
  ([recognize.ts](../server/images/recognize.ts),
  [structures.ts](../server/images/structures.ts),
  [png.ts](../server/images/png.ts),
  [encoding.ts](../server/images/encoding.ts),
  [decoder.ts](../server/images/decoder.ts),
  [tests](../server/images/decoder.test.ts),
  [m4b-images.md](design/m4b-images.md#appendix-a-measured-numbers),
  [D-261208-143](design/m4b-images.md#15-decisions)). Each
  is oriented, re-encoded to WebP without metadata and stored under a name
  the server makes from the image's random ID, so no file name a user sends
  reaches the disk ([paths.ts](../server/images/paths.ts)). Its small file
  for lists is made from the phone or full file the decoder just wrote,
  never from the file sent, so a hostile file meets no third decode
  ([D-261211-105](design/m4b-covers.md#15-decisions),
  [tests](../server/images/decoder.test.ts)). They are
  served under a fixed type with `nosniff` and a sandboxing CSP
  ([serve.ts](../server/images/serve.ts)).
- PDF handouts follow RaccoonVTT's: the browser draws each page as an image
  and uploads it, so the server never stores or serves a PDF.
- Uploads take one of a few server-wide intake slots, run through a bounded
  processing queue, and are aborted when their bytes trickle in, as in
  RaccoonVTT: 4 slots, 2 a campaign and 1 an account, a queue of 8, and a
  body of at most 10 MiB that must arrive within 60 seconds at 32 KiB a
  second after its first 10, with the connection closed on every answer
  sent before a request's body was read, whichever hook or route sent it,
  and every request ended within 2 minutes, its body included
  ([app.ts](../server/app.ts),
  [slots.ts](../server/images/slots.ts),
  [queue.ts](../server/images/queue.ts),
  [intake.ts](../server/images/intake.ts),
  [tests](../server/http/images.itest.ts)). A fetch by address takes one
  of 4 fetch slots of its own, 1 an account, and its body is held to the
  same 10 MiB and to 10 seconds in all
  ([tests](../server/http/imageFetch.itest.ts)).
- The server's owner sets quotas per account and per campaign for storage,
  campaigns, members and uploads. Campaigns have theirs: an account starts
  at most 5 a day and may be a DM of at most 20 when it starts one, by
  default, which `NEW_CAMPAIGNS_PER_DAY` and `CAMPAIGNS_PER_ACCOUNT` change
  ([config.ts](../server/config.ts), [operations.md](operations.md#campaigns),
  [tests](../server/http/campaigns.itest.ts),
  [D-261201-16](design/m2-campaigns.md#15-decisions)). The other defaults
  are 1 GiB of storage per campaign, and uploads limited per account, 120
  an hour, fetches by address 30 of them, and for DM pages per campaign,
  240 an hour, never per address,
  so a Player's hourly limits and budget never depend on another member's
  uploads, while the intake slots and the queue are shared load
  ([limits.ts](../server/images/limits.ts),
  [tests](../server/http/images.itest.ts)). Images count by who writes the
  page they are added for, as page text does, each image its files
  rounded up to 4 KiB and 1 KiB for its row, in a total per budget that a
  trigger keeps at every commit, which the app's database role cannot
  write and which only the DMs read for the DMs' budget and each member
  for their own ([schema.sql](../db/schema.sql),
  [catalog tests](../server/campaigns/catalog.itest.ts),
  [random checks](../server/images/access.prop.itest.ts)). Their limits are
  the DMs' 336 MiB (`IMAGE_BYTES_DMS`) and each member's own 2 MiB
  (`IMAGE_BYTES_PER_PLAYER`), which with page text and history fill the
  1 GiB at the defaults, checked before the decode and again in the
  commit, while the same bytes again in one budget cost nothing
  ([upload.ts](../server/images/upload.ts),
  [operations.md](operations.md#images),
  [tests](../server/images/budgets.itest.ts),
  [m4b-images.md](design/m4b-images.md#7-limits)). Page text counts against that 1 GiB by who
  writes it: the DMs' pages, whatever their audience, share one budget,
  256 MiB by default (`PAGE_BYTES_DMS`), and each member's only-me pages
  have their own, 2 MiB by default (`PAGE_BYTES_PER_PLAYER`), so a save is
  never refused for what another member stored, and sharing a page moves
  none of its bytes ([pages.ts](../server/pages/pages.ts),
  [tests](../server/pages/caps.itest.ts),
  [D-261206-8](design/m4-audiences.md#15-decisions)). A page counts its body, its field values, each
  of its link rows, the sentence kept for **Linked from** and 256 bytes for
  the row, and 128 bytes for each image its body uses
  ([schema tests](../server/pages/imageSchema.itest.ts)), and keeps at most 500 links in its body, 500 detached ones and
  256 bytes of sentence for each, about 128 KiB in all ([links.ts](../server/pages/links.ts),
  [sentences.ts](../server/pages/sentences.ts),
  [tests](../server/http/pageLinks.itest.ts)). Since milestone 4c a DM
  page also counts each secret's body, each true name and DM-only field
  value, its body's Yjs state, 64 bytes for each change in the order of two
  secrets, and each link row's label and sentence marks, a detached row's
  included, and since milestone 5a each secret's Yjs state and 64 bytes
  for each deleted secret's ID, all against the DMs' budget, which every DM reads whole
  ([schema tests](../server/pages/secretSchema.itest.ts)). Each write stores the page's counted bytes, and
  one that grows its writers' bytes past their budget rolls back, while one that
  shrinks a page always passes ([pages.ts](../server/pages/pages.ts),
  [operations.md](operations.md#pages),
  [tests](../server/http/pages.itest.ts),
  [m3-pages.md](design/m3-pages.md#7-limits),
  [D-261202-29](design/m3-pages.md#15-decisions)). Page writes that grow
  page text stop when the database's disk has under 2 GiB free, and
  uploads stop when `IMAGE_DIR`'s disk has under 2 GiB free, each
  read once in 10 seconds, failing closed when it cannot be read
  ([disk.ts](../server/disk.ts), [tests](../server/disk.test.ts)). Under
  that floor each hourly cleanup first deletes the image trash's files
  that waited 2 hours, so deleted images stop uploads for 2 hours and one
  cleanup at most
  ([cleanup tests](../server/images/cleanup.itest.ts),
  [D-261208-141](design/m4b-images.md#15-decisions)).
  A campaign's history of audience changes has an allowance of its own,
  32 MiB outside every page budget, each change counting 256 bytes and 16
  for each reader it names, and each page keeps its newest 500 changes.
  The change that would pass either bound deletes the oldest in its own
  transaction, through a trigger the app's database role can neither call
  nor attach to a table of its own, and the role deletes no history row
  itself, so both bounds hold at every commit and no change of an
  audience is refused for space ([schema.sql](../db/schema.sql),
  [tests](../server/pages/history.itest.ts),
  [D-261206-44](design/m4-audiences.md#15-decisions)).
  A campaign holds 5,000 DM pages, shared or not, and each member 100 only-me pages, the
  trash included, and an account makes 500 of each a day, by default
  (`PAGES_PER_CAMPAIGN`, `PAGES_PER_PLAYER`, `NEW_PAGES_PER_DAY`), each
  counted under its own lock, so parallel creations at a cap make one page.
  A member who left keeps their seat until their only-me pages are purged
  30 days on, or their seat is freed, and a join counts held seats against
  `MEMBERS_PER_CAMPAIGN` and freed ones whose pages wait for the purge
  against twice it, so a campaign holds at most twice that many owners'
  budgets however long the purge fails or waits
  ([schema.sql](../db/schema.sql),
  [tests](../server/pages/departures.itest.ts)).
- Every collection (pages, secrets, notes, log entries, pins, members) has
  a bound, and every document a size limit, set by the design note that
  adds it.
- **An import is untrusted input**, whether a Hoard export or a Markdown
  folder or Obsidian vault, as RaccoonVTT's room import treats it. The file
  has a size cap. The reader counts entries and their inflated bytes while
  it reads, since a zip's own size fields can lie, and refuses any entry
  path that is absolute, holds a `..` segment or is a link, so nothing can
  land outside the import (zip slip). The JSON is validated by its zod
  schema, with explicit bounds, after any migration step. Every image goes
  through the upload pipeline again and is re-encoded. Members arrive as
  placeholders, never as accounts or roles. Nothing is written until every
  check has passed.

### The owner's access

- The admin page lists accounts, campaigns and storage, and suspends an
  account. A suspended account's sessions end at once, it cannot sign in,
  and its share links and API tokens stop working.
- The admin page opens a private campaign only with a reason typed in, and
  records each opening (when, which campaign and why) in a record the admin
  page itself cannot change or delete. Even then it never shows "only me"
  notes or journals.
- The admin command makes, lists and revokes sign-up invites, sets the
  sign-up mode, lists accounts, prints a reset link for one, which works
  for 24 hours and spends no mail budget
  ([D-261129-15](design/m1-accounts.md#14-decisions)), signs out every
  device of one, takes one back from somebody else who gets into it, and
  puts back its person's own address if that was changed
  ([D-261223-518](design/sso.md#12-decisions)), and
  deletes one, and lists campaigns and deletes one
  ([admin.ts](../server/admin.ts), [tests](../server/admin.itest.ts),
  [operations.md](operations.md#the-admin-command)). It runs in the app's
  container with the server's own settings, takes an account's row lock
  as the server's flows do, and acts only while the account still uses
  the address typed, so an email change that lands meanwhile stops it,
  and prints display names, campaign names and notes through
  [`printable()`](../server/printable.ts), so text someone typed cannot
  send escape sequences to the owner's terminal. Its error messages go to
  stderr with its record lines, so they never repeat an argument that
  failed its check, which can be an address, a campaign's name or a
  sign-up link with its token. Only an ID that passed its check can be
  named, and campaign names print on stdout alone.
- The admin command can delete an account without its password, the one
  exception to the rule in Personal data, so the owner of a server can
  remove a spam or abandoned account before there is an admin page
  ([D-261129-25](design/m1-accounts.md#14-decisions)). It asks for the
  address to be typed again first, refuses the only DM of a campaign as
  **Delete account** does, and deletes through the same
  `deleteAccount()` as the account's own **Delete account**
  ([admin.ts](../server/admin.ts), [tests](../server/admin.itest.ts)).
- The admin command deletes a campaign only after its name is typed
  again, compared as a DM's **Delete campaign** compares it, so the owner
  can remove a spam account's campaigns before the account
  ([operations.md](operations.md#removing-a-spam-account)). It deletes
  through the same `deleteNamedCampaign()` as a DM's deletion, under the
  campaign's lock, so a deletion or a rename that lands while it waits
  deletes nothing, and each member loses the campaign at once, as with a
  DM's deletion ([deletion.ts](../server/campaigns/deletion.ts),
  [admin.ts](../server/admin.ts), [tests](../server/admin.itest.ts)).

### Personal data

- An account holds its email address, display name, password hash and
  sessions (a device label and the last use). Client addresses are kept
  only in rate-limit rows, deleted after a day, and in the request logs,
  which rotate. The app loads no analytics and no third-party script except
  Turnstile where the owner turns it on, and then only on a page that asks
  for the check, and the operator docs say that Cloudflare sees those
  visitors ([operations.md](operations.md#turnstile),
  [browser tests](../e2e/turnstile.e2e.ts)).
- An account linked to a sign-in provider also holds the provider's
  issuer, its identifier for the person and the name or address it calls
  them by, which only that account and the server's operator see
  ([design](design/sso.md#2-data-model),
  [tests](../server/http/ssoLinks.itest.ts)).
- An email address is shown only to its account and to the server's
  operator. Other members, DMs included, see display names.
- A display name that other members see has a character they can see. It
  must be well formed and hold a letter, number, punctuation mark or symbol
  that is not an invisible filler such as U+3164 or the braille blank, so no
  name reads as blank. Sign-up by any path and a name change refuse the
  rest, and names saved before the rule stay as they are
  ([rule](../shared/accounts.ts), [unit tests](../shared/accounts.test.ts),
  [property tests](../shared/accounts.prop.test.ts),
  [sign-up](../server/http/signUp.itest.ts),
  [sign-up by email](../server/http/signUpEmail.itest.ts),
  [name change](../server/http/accountChanges.itest.ts)).
- A person can download their account data, and from each of their
  campaigns everything they can read plus all of their own notes, as a zip.
- Deleting an account needs the current password or a fresh sign-in at the
  provider ([Accounts and sign-in](#accounts-and-sign-in)), except by the owner's
  admin command ([The owner's access](#the-owners-access)). It deletes the
  account, its sessions, tokens and unused invites, and its "only me" notes
  and journal at once. Today that is the account, its sessions, every
  email link sent to its address, sign-up links included, and every email
  change link it asked for, in one transaction
  ([deleteAccount.ts](../server/accounts/deleteAccount.ts),
  [tests](../server/http/accountChanges.itest.ts),
  [email change tests](../server/http/emailChange.itest.ts)), and mail
  still waiting for the account, an email change link or the notice to an
  old address among it, is never sent, whichever app instance, or the
  admin command, deleted it ([tests](../server/http/emailLinks.itest.ts)). The
  campaign parts join it with campaigns. Its only-me pages go in the same
  transaction, in the trash or not, with their fields and links, and a link
  to one of them from another page keeps its row with no target, a dead link
  ([schema.sql](../db/schema.sql), [tests](../server/pages/schema.itest.ts)).
  The images of its own budget go with them, their files queued for the
  trash in the same transaction and moved there once the deletion has
  committed, from **Delete account** and the admin command alike, while a
  deletion whose commit's answer was lost moves nothing until the queue
  shows it committed, and an image it added to the DMs' budget stays, with
  no maker
  ([image tests](../server/images/access.itest.ts),
  [cleanup.ts](../server/images/cleanup.ts),
  [cleanup tests](../server/images/cleanup.itest.ts)).
  Each deletion records the account's ID, by a trigger in the same
  transaction and in a file on the image volume once it has committed, so
  a restore of an older backup deletes the account again
  ([Backups](#backups)). The account's bare ID can stand in its campaigns'
  reader lists after the deletion, reading nothing, until the cleanups the
  deletion opened take it out, in batches the server runs at once after the
  commit, or at the latest at the next hourly sweep or start after a crash
  ([readerCleanups.ts](../server/campaigns/readerCleanups.ts),
  [tests](../server/campaigns/readerCleanups.itest.ts)).
  Campaign content the person wrote stays for the campaign's DMs to keep
  or delete, no longer linked to the account. A
  person who is the only DM of a campaign, a campaign of one included,
  hands it to another DM or deletes it first: **Delete account** and the
  admin command's `delete-account` refuse with every such campaign named,
  before the current password and again once the deletion has locked every
  campaign the account belongs to, holds a departure in, or is named in by
  a page it made or moved to the trash, or an image of its budget or that
  it made, read through a function that
  answers campaign IDs alone and only to the account itself or the owner,
  and then the account itself, so the purge never crosses its cascade and no
  promotion, step-down or new membership slips between the check and the
  deletion, and a trigger keeps a DM in every campaign whatever a race does
  ([membership.ts](../server/campaigns/membership.ts),
  [account.ts](../server/http/account.ts), [admin.ts](../server/admin.ts),
  [tests](../server/http/onlyDm.itest.ts),
  [admin tests](../server/admin.itest.ts),
  [D-261201-97](design/m2-campaigns.md#15-decisions)).
- Data stays until its owner deletes it. A DM deletes a campaign once
  its name is typed as it is, and the campaign, its members, its invites
  and the sign-up links that carry them go at once, in one transaction,
  with no trash, and so do its pages with their fields and links, and its
  images, whose folder is queued for the image trash in the same
  transaction and moved there once the deletion has committed
  ([page tests](../server/pages/schema.itest.ts),
  [image tests](../server/images/access.itest.ts),
  [cleanup tests](../server/images/cleanup.itest.ts)). The server's owner
  deletes one the same way, through the same function, with the admin
  command
  ([deletion.ts](../server/campaigns/deletion.ts),
  [campaigns.ts](../server/campaigns/campaigns.ts),
  [tests](../server/http/campaignSettings.itest.ts),
  [admin tests](../server/admin.itest.ts),
  [D-261201-18](design/m2-campaigns.md#15-decisions)).
- A deleted page goes to the trash, which its readers can restore it from
  with its links. The server deletes it for good 30 days on, archived
  campaigns included, or at once with **Delete now**, with its fields,
  links and images' uses, and a link to it from another page keeps its row
  with no target. **Delete now** holds the campaign's lock exclusively, as
  the purge does, so it never meets a page write in flight, and two of
  them in one campaign wait for each other. It takes that lock only once a
  read with no lock has found the page in the trash and the asker's to
  delete, so no writer holds back the campaign's writes with a page that
  is not theirs ([lock tests](../server/pages/imageLocks.itest.ts)).
  A member who leaves or is removed loses their only-me pages there 30
  days on, unless they rejoin, or at the next purge once a DM or they
  themselves free their seat, and a rejoin after that never brings them
  back. The images of their own budget stay as long as those pages and go
  with the departure's last one, or at a rejoin after a freed seat
  ([image tests](../server/images/access.itest.ts),
  [cleanup tests](../server/images/cleanup.itest.ts)). An image no page
  uses, a page in the trash counting as a use and a removed cover not, is
  deleted 48 hours after its last use went, after the purge and under the
  same lock, so an undo or a device's copy can bring it back meanwhile and
  a save that names it after that is refused with `image_refused`. A
  deleted image's files are never removed at once: they move to the image
  trash once the deletion has committed, read from a queue only a
  committed deletion fills, and wait there 48 to 72 hours, unless the
  disk floor empties them after 2 hours
  ([D-261208-141](design/m4b-images.md#15-decisions)), so a backup
  taken across the deletion still finds them, and a weekly sweep moves
  there any file no row names that is more than 24 hours old, skipping its
  run when the database names none of the folder's campaigns
  ([cleanup.ts](../server/images/cleanup.ts),
  [trash.ts](../server/images/trash.ts),
  [cleanup tests](../server/images/cleanup.itest.ts),
  [trash tests](../server/images/trash.test.ts),
  [randomized test](../server/http/saves.prop.itest.ts),
  [D-261208-122](design/m4b-images.md#15-decisions),
  [D-261208-127](design/m4b-images.md#15-decisions),
  [D-261212-9](design/m4b-images.md#15-decisions)). The purge runs hourly
  and a minute after each start, one campaign a transaction under that
  campaign's lock, so it never meets a page write in flight, and its
  functions, the image cleanup's included, answer and change nothing for
  a caller in a scope ([catalog tests](../server/campaigns/catalog.itest.ts))
  ([trash.ts](../server/pages/trash.ts),
  [purge.ts](../server/pages/purge.ts), [schema.sql](../db/schema.sql),
  [tests](../server/http/trash.itest.ts),
  [purge tests](../server/pages/purge.itest.ts),
  [D-261202-16](design/m3-pages.md#15-decisions),
  [D-261202-25](design/m3-pages.md#15-decisions)).

### Backups

- The nightly backup follows RaccoonVTT's: a service on the database's
  network only, with no route out, a read-only root and no capabilities,
  that never receives the app's encryption key. It keeps 7 daily and 4
  weekly good backups, reads each dump back before counting it good, and
  always leaves 2 GiB free.
- The dumps hold every account's email address and password hash and every
  note. The operator docs say to encrypt any copy that leaves the server,
  with `gpg --symmetric --cipher-algo AES256` and a passphrase kept apart
  from it, and give the command
  ([operations.md](operations.md#encrypt-every-copy-that-leaves-the-server)).
- A deleted account stays in older dumps until they rotate out, about five
  weeks once the nightly service keeps 7 daily and 4 weekly backups, and
  until the operator deletes them before then. Deletions are recorded by
  account ID beside the backups, and a restore deletes those accounts
  again.
- Milestone 4b's backup and restore of the database with its image files,
  which milestone 10's service will run nightly, has this containment and
  this record from the start. The `backup` and `restore` services reach
  postgres alone, on an internal network, with a read-only root, no
  capabilities and `no-new-privileges`, and never receive `SECRET_KEY`.
  They run as the app's user, the one user that can read the images the
  server keeps owner-only, the backup reading them through a read-only
  mount, and they start only when run by hand, under a profile `up` leaves
  out ([docker-compose.server.yml](../docker-compose.server.yml),
  [backup.Dockerfile](../docker/backup.Dockerfile),
  [tests](../server/backup.itest.ts)). Account deletion records the
  account's ID through a trigger on `users`, which the app's role can
  neither read nor write, and in a file on the image volume once the
  deletion has committed ([schema.sql](../db/schema.sql),
  [restore.ts](../server/restore.ts), [tests](../server/restore.itest.ts)).
  The dump leaves out the rows of sessions, email links and rate counts,
  and a backup counts as good only once every image file its rows name is
  copied whole, from its place or from the image trash, with each deleted
  account's ID beside it. It never copies a file over its copy: one at
  another length, which an image's file never is, fails the run, named
  with which side is damaged, and is set aside by hand, which puts the
  copy back only where its WebP header holds its length and the file's
  does not, so a damaged copy never replaces a whole file. Each copy is on
  disk before it takes its final name. Every write of those
  IDs is checked, each list is read against the count its completion
  record holds, and no list is deleted before a newer good backup holds
  its IDs
  ([backup-images.sh](../docker/backup-images.sh),
  [tests](../server/backup.itest.ts)). A restore refuses while the `hoard`
  service answers by name or anything is connected to the database
  ([D-261212-13](design/m4b-images.md#15-decisions)). It marks itself
  unfinished, in a file and in a table the dump leaves out, before it
  touches the database, so the server refuses to start until it is done,
  and finish-restore refuses a restore that did not record reaching its
  end. The one exception is a restore whose database is back with every
  deleted account's ID, which `--images-missing` finishes without the
  image files it could not put back, deleting those accounts all the same
  ([db.ts](../server/db.ts), [tests](../server/restore.itest.ts),
  [D-261212-12](design/m4b-images.md#15-decisions),
  [D-261212-17](design/m4b-images.md#15-decisions)). Before
  the app serves anything, finish-restore deletes every session and
  unspent email link, revokes every invite and deletes those accounts
  again, all in one transaction. It never deletes a campaign with other
  members, or makes anyone a DM, without the operator's choice in that run
  ([admin.ts](../server/admin.ts), [restore.ts](../server/restore.ts),
  [tests](../server/restore.itest.ts),
  [m4b-images.md](design/m4b-images.md#appendix-j-the-backup-and-the-restore),
  [D-261208-137](design/m4b-images.md#15-decisions),
  [D-261208-140](design/m4b-images.md#15-decisions)).

### Logs

- Request logs carry the method, the route's pattern, the status, the time
  taken and the client address, the one the rate limits count
  ([log.ts](../server/log.ts), [log.test.ts](../server/log.test.ts)). They
  never carry headers, cookies, bodies or query strings, since a query
  string can hold search text. Tokens travel in fragments, bodies and
  headers, so they stay out of the logs.
- Security events are logged by ID: sign-ins and failed sign-ins (with the
  account ID when the address matches one, never the address typed),
  password and email changes, resets, session revocations, invites, role
  changes and removals, API tokens and share links made, used and revoked,
  suspensions and admin page actions. The admin command runs in a process
  of its own, so each of its actions writes one scrubbed line to the
  command's stderr, and a lasting record of them waits for the admin page
  ([D-261129-22](design/m1-accounts.md#14-decisions),
  [admin.itest.ts](../server/admin.itest.ts)). A sign-in writes `signed
  in` with the account's and the session's IDs, a failed one `sign-in
  failed` with its reason and the account's ID only when the address has
  one, and a sign-up `account created` with the invite's ID
  ([signIn.ts](../server/http/signIn.ts),
  [signUp.ts](../server/http/signUp.ts)). The account's own changes write
  `password changed`, `name changed` and `account deleted`, the last with
  who deleted it, `self` or `owner`
  ([account.ts](../server/http/account.ts),
  [deleteAccount.ts](../server/accounts/deleteAccount.ts)). A sign-up by
  email writes `account created` with the invite's ID or `open: true`, a
  reset `password reset` and a confirmation `email confirmed`
  ([signUp.ts](../server/http/signUp.ts),
  [emailLinks.ts](../server/http/emailLinks.ts)). A sign-in through the
  provider writes `signed in` with `method: "sso"`, a link made or removed
  `sso linked` or `sso unlinked`, a fresh sign-in `sso confirmed`, each with the account's ID, and a trip that failed `sso failed` with a reason from a
  fixed list
  ([sso.ts](../server/http/sso.ts),
  [ssoLinks.ts](../server/http/ssoLinks.ts)). A sign-up from a
  campaign invite, with or without email, writes `account created` with
  `campaignInviteId`, then `member joined`
  ([tests](../server/http/signUpInvites.itest.ts)). A new campaign writes
  `campaign created` with its ID and the account's once it commits, and
  never its name, and a DM's changes write `campaign renamed`, `campaign
  archived`, `campaign reopened` and `campaign deleted` the same way
  ([campaigns.ts](../server/http/campaigns.ts),
  [tests](../server/http/campaigns.itest.ts),
  [change tests](../server/http/campaignSettings.itest.ts)). The admin
  command's deletion writes `campaign deleted` with the campaign's ID and
  `by: "owner"` to its stderr ([admin tests](../server/admin.itest.ts)). Invites write
  `campaign invite made`, `campaign invite code made`, `campaign invite
  revoked` and `member joined` with IDs and numbers only, and `campaign
  invite refused` with only whether it was a link or a code, never the
  value or the role a refused request asked for
  ([invites.ts](../server/http/invites.ts),
  [tests](../server/http/invites.itest.ts),
  [join tests](../server/http/joins.itest.ts)). Role changes, removals and
  leaving write `member role changed` with the role, the one before and
  who changed it, `member removed` with who removed them and how many
  shared invites ended, and `member left`, with the member a last DM
  handed the campaign to and `seatFreed: true` for Leave's box, each with
  IDs only once it commits, and a deadlock writes `request deadlocked`
  with its code alone
  ([members.ts](../server/http/members.ts),
  [tests](../server/http/members.itest.ts)). Each freed seat writes `seat
  freed`, the trash `page trashed`, `page restored` and `page deleted`,
  and the purge `pages purged` with a campaign's ID and its count, IDs and
  counts only, never a title or a name
  ([seat tests](../server/http/seats.itest.ts),
  [trash tests](../server/http/trash.itest.ts),
  [purge tests](../server/pages/purge.itest.ts)). An invite sent by email
  writes `campaign invite made` with `emailed: true` once its email's job
  commits, and the mail lines name its kind and its DM's ID, never the
  address, its HMAC or a name
  ([jobs.ts](../server/mail/jobs.ts),
  [tests](../server/http/emailInvites.itest.ts)). Every end of
  sessions writes `sessions ended` with the account's ID, the count and
  the reason, and a sign-out also writes `signed out` with the account's
  and the session's IDs, each once its transaction commits
  ([sessions.ts](../server/auth/sessions.ts),
  [tests](../server/auth/sessions.itest.ts)). A call that ends no session
  writes no line. Every refusal by a limit writes `rate limited` with the
  limit's family, such as `signin:ip`, and never its key, which holds an
  address or an account, and a wrong current password writes `reauth
  failed` with the account's ID
  ([http.ts](../server/auth/http.ts),
  [reauth.ts](../server/accounts/reauth.ts),
  [tests](../server/http/accountChanges.itest.ts),
  [sign-up and mail tests](../server/http/signUpEmail.itest.ts)). At boot the server
  writes `sign-up mode` with the stored and the effective mode
  ([main.ts](../server/main.ts), [tests](../server/main.itest.ts)), and
  one `schema warning` line at warn for each warning the schema run
  raises, such as one for each database scope whose settings on the app's
  database role it removed. The line holds Postgres's own words, which
  name the role or the object and no row's values, and the admin command
  writes the same line to its stderr ([db.ts](../server/db.ts),
  [tests](../server/appRole.itest.ts), [boot](../server/main.itest.ts),
  [admin](../server/admin.itest.ts)).
- A live socket writes `socket opened` and `socket closed` with the
  campaign's, the account's and the socket's IDs, the close code and
  counts, and `socket refused` with its reason. No message's content, no
  address and no query string reaches a line, which a test checks by
  sending canaries through every message, a display name, a field the
  schema refuses, a frame that does not parse, a binary frame, a frame
  past 4 KiB and the upgrade's query string
  ([socket.ts](../server/live/socket.ts),
  [tests](../server/live/logs.itest.ts)).
- No log line ever holds a password, a token, an invite, share link or API
  token value, an email address, note or page text, a search, a file name,
  the SMTP credentials, or a Postgres error's `detail`, which can quote a
  row's values, such as an address in a unique-key error.
- The logger's redaction list is a backstop, not the main defense.
- Integration tests plant canary passwords, tokens, addresses and note
  text, and fail if any of them appears in the captured logs. The session
  tests plant tokens, addresses and display names
  ([sessions.itest.ts](../server/auth/sessions.itest.ts),
  [sessions.prop.itest.ts](../server/auth/sessions.prop.itest.ts)). The
  sign-in and sign-up tests plant passwords, invites, addresses, display
  names, tokens and the addresses' HMACs
  ([signIn.itest.ts](../server/http/signIn.itest.ts),
  [signUp.itest.ts](../server/http/signUp.itest.ts)), and so do the
  account's changes
  ([accountChanges.itest.ts](../server/http/accountChanges.itest.ts)). The
  mail tests plant addresses, an SMTP password and a relay's refusal that
  quotes an address, and nodemailer's own logger, whose debug output holds
  the SMTP login, is off
  ([queue.itest.ts](../server/mail/queue.itest.ts),
  [transport.test.ts](../server/mail/transport.test.ts),
  [admin.itest.ts](../server/admin.itest.ts)). The tests of sign-up by
  email, the reset and confirmation plant addresses, their HMACs, link
  tokens, names and passwords
  ([signUpEmail.itest.ts](../server/http/signUpEmail.itest.ts),
  [emailLinks.itest.ts](../server/http/emailLinks.itest.ts),
  [emailLinks.prop.itest.ts](../server/accounts/emailLinks.prop.itest.ts)).
  The Turnstile tests plant check tokens, passwords, addresses and their
  HMACs, and a check Cloudflare cannot answer writes `turnstile
  unavailable` with nothing else
  ([turnstile.itest.ts](../server/http/turnstile.itest.ts)). The single
  sign-on tests look for every code, token, `state`, `sub`, name and address
  of their trips and for the client's secret
  ([sso.itest.ts](../server/http/sso.itest.ts)). The page
  tests plant titles, Other names, field text, addresses and display names
  through every page route, and the page lines hold IDs and a type only
  ([pages.itest.ts](../server/http/pages.itest.ts)). The
  breached-password tests plant new passwords, their SHA-1 hashes and the
  prefixes sent, and an API that does not answer writes `breach check
  unavailable` with nothing else
  ([pwned.itest.ts](../server/http/pwned.itest.ts)). The campaign tests
  plant campaign names, old and new, and the names typed to delete a
  campaign, beside addresses, display names, passwords and session tokens
  ([campaigns.itest.ts](../server/http/campaigns.itest.ts),
  [onlyDm.itest.ts](../server/http/onlyDm.itest.ts),
  [campaignSettings.itest.ts](../server/http/campaignSettings.itest.ts)),
  and the invite tests add invite links, tokens and codes, as made and as
  typed ([invites.itest.ts](../server/http/invites.itest.ts),
  [joins.itest.ts](../server/http/joins.itest.ts)), and the sign-up
  tests from a campaign invite add them beside the sign-up links, the
  addresses' HMACs and the campaign names
  ([signUpInvites.itest.ts](../server/http/signUpInvites.itest.ts)). The
  admin command's tests plant campaign names, which it prints on stdout,
  and pass a name, an address and a sign-up link's token where a command,
  an ID or a word belongs, and find none of them in its stderr
  ([admin.itest.ts](../server/admin.itest.ts)).
  Each later flow adds its own.

## Common weaknesses and how they are countered

This follows the OWASP Top 10 (2021), with the CWE entries that matter most
for a web app like this one, as RaccoonVTT's does.

| Weakness | How Raccoon Hoard counters it |
| --- | --- |
| Broken access control (A01, CWE-639, CWE-862, CWE-863) | Authority comes only from the membership row for that account and campaign, read on every request ([Authorization on every row](#authorization-on-every-row)). One permission module decides every change, and one projection decides what each viewer receives. Postgres row-level security, under a database login of the app's own, backs the membership on every campaign table ([Security decision 6](#security-decisions)). |
| Exposure through side channels (CWE-200, CWE-203) | Links, search, backlinks, counts, timestamps, notifications, history, exports, presence, errors and rate limits all go through the projection, and property tests check each one ([The projection and its side channels](#the-projection-and-its-side-channels)). |
| Cryptographic failures (A02) | Only published algorithms from Node's crypto and argon2: argon2id at OWASP's parameters, SHA-256 of 256-bit tokens with a timing-safe compare, and AES-256-GCM. No SHA-1, MD5 or CBC, apart from the SHA-1 prefix the optional breached-password check sends to the Pwned Passwords range API as its lookup key, never used for storage or integrity ([D-261129-19](design/m1-accounts.md#14-decisions)). SMTP uses TLS with the relay's certificate checked ([transport.ts](../server/mail/transport.ts)). |
| Injection (A03, CWE-89, CWE-79) | Every SQL statement takes its values as parameters, search text included. Rich text is a schema-checked document, never HTML, links are `https:` or `mailto:` only, and the Content Security Policy allows scripts only from the site itself ([Rich text and links](#rich-text-and-links)). |
| Insecure design (A04) | Features are designed in public notes that state their rules, the security ones included, and the cases the tests check. Property tests throw generated campaigns, documents and messages at the projection, the editor schema and the protocol. |
| Security misconfiguration (A05) | Settings are validated once at boot, and a bad one stops the server. The shipped compose files set the container hardening, and every response carries the security headers. |
| Vulnerable components (A06) | Dependabot proposes updates every week after a 14-day cooldown and raises alerts, every release carries an SBOM, and base images and actions are pinned by digest or commit. |
| Authentication failures (A07, CWE-204, CWE-307, CWE-384, CWE-613, CWE-640) | Limits per address and per account with a challenge instead of a lockout, the same answer for every address, common passwords refused, a new session at every sign-in, every other session ended on a password change, and short-lived single-use reset tokens ([Accounts and sign-in](#accounts-and-sign-in), [Sessions](#sessions), [Email confirmation and reset tokens](#email-confirmation-and-reset-tokens)). |
| Integrity failures (A08) | Images, source archives and SBOMs are signed with Cosign and carry provenance. Campaign imports and co-editing updates are checked against their schemas and limits before anything is kept. |
| Logging failures (A09, CWE-532) | Security events are logged by ID, and secrets, email addresses and note text never are ([Logs](#logs)). |
| Server-side request forgery (A10, CWE-918) | Outbound requests go only through the egress proxy, and an image by address goes only to an address the app looked up and checked, through the public-image port, which takes no name and refuses every reserved range ([Outbound requests](#outbound-requests)). |
| Cross-site request forgery (CWE-352) and WebSocket hijacking (CWE-1385) | Every request that changes anything, sign-in and sign-up included, must come from the site itself, so another site cannot sign a visitor into an account it controls. The WebSocket upgrade needs an exact Origin match, and bearer-token routes take no cookies ([Browser protections](#browser-protections)). |
| Clickjacking (CWE-1021) | `frame-ancestors 'none'`. |
| Open redirect (CWE-601) | The address after sign-in is a same-origin path ([safeNext.ts](../shared/safeNext.ts)). |
| Unrestricted upload (CWE-434) | Images are recognized by their bytes, SVG is refused, and each is re-encoded and stored under a name the server makes from its random ID. PDFs never reach the server ([Uploads and quotas](#uploads-and-quotas)). |
| Resource exhaustion (CWE-400) | Body limits on every route, quotas and bounds on every collection and document, bounded co-editing updates, a bounded hashing queue, email limits, socket caps, and counted entries and bytes when a zip is read. |
| Input validation (CWE-20) | Every request body, message, setting, import and outside response is checked against a zod schema with explicit bounds before it is used. The same schemas type the client, so the two never drift apart. |

## Running a server on the internet

Everything above is what the software guarantees, on any server. Raccoon
Hoard is self-hosted software, built the way RaccoonVTT is, and every
server is run by someone for the people they invite, the maintainer's own
included. A server that the internet can reach needs these from its
operator:

- **TLS in front of the app**, from a reverse proxy or tunnel, and an
  `https://` `PUBLIC_ORIGIN`, without which a production server will not
  start.
- **Sign-up left invite only**, the default. A server opened to sign-up
  needs SMTP, and Turnstile is worth setting up first, since it adds a
  check to sign-up and to accounts under attack. The sign-in, sign-up,
  invite and email limits and the hashing queue are always on.
- **SMTP** for confirmation, resets and invites, through a relay on the
  internet ([operations.md](operations.md#email)). Without it, the operator
  resets passwords with the admin command and no address is ever
  confirmed.
- **The egress proxy** as the app's only way out, with its strict port's
  list kept to the hosts the server uses, and the three host firewall
  rules for its bridge while fetch by address is on
  ([operations.md](operations.md#images-by-address)).
- **Quotas** set for the server's disk, which docs/operations.md sums for
  images and their trash ([operations.md](operations.md#images)).
- **Backups**, with every copy that leaves the server encrypted, and a
  restore tested.
- **The latest release**, since only it receives security fixes.
- **The database, the backups and the environment's encryption key** kept
  private.

Account export and deletion work on every server with nothing to set up.
Nothing in the software is built for strangers: it has no report flow,
terms of use or minimum-age check, so a server opened to the public would
need its operator to add those first.

**Demo mode** (v1) is a setting of the normal server, for the demo server
the maintainer will run for each app
([exploration.md section 14](design/exploration.md#14-demo-servers)). It
keeps nothing personal: sign-up, email and invites are off, and a visitor
gets a temporary demo account with no email address or password, held only
by a session cookie. Share links, the RaccoonVTT link, outbound fetches
such as the D&D Beyond import, and uploads beyond a small size are off
too. Everything resets on a schedule, nightly by default, back to the demo
campaign. Every protection on this page stays on: rate limits, the egress
proxy, the Content Security Policy and the rest, and logs keep no note
text.

## How this is checked

- CodeQL will scan every push to `main` and every pull request, and OpenSSF
  Scorecard will check the repository's own practices. Both also run
  weekly. [policies.md](design/policies.md) says which of these wait until
  the repository is public.
- Secret scanning with push protection, Dependabot alerts and private
  vulnerability reporting will be on for the repository.
- Unit and integration tests will cover the permission rules for every
  route and role, the projection and each side channel above, the rate
  limits, the HTTP and WebSocket checks, the enumeration answers, the token
  lifetimes and the log canaries. Browser tests will play through the app
  as a DM, a player, a Viewer and a share link visitor. All of them run in
  CI on every change ([development.md](development.md)).
- Before the first release, the account, session and token features are
  checked against OWASP ASVS 5.0 at level 2, and the result is recorded
  here.

## Security decisions

J asked for security best practice and left these to the recommendation on
2026-11-29. Each is a starting point J can still change.

1. **A secret's place is kept off the page body.** Each secret stores its
   place as a Yjs relative position on its own row, which only readers of
   the secret receive. The co-edited body carries no trace of it, so a
   reader cannot tell that a secret exists, where it sits or how many there
   are. A DM's cursor inside a secret is shared only with that secret's
   readers. The server builds that position at each save, in the body's
   stored Yjs state where the save keeps it and in a build of the public
   body otherwise ([secrets.ts](../server/pages/secrets.ts)).
2. **Passwords are at least 15 characters**, as NIST SP 800-63B revision 4
   asks when a password is the only factor, up to 128, with no rules about
   character classes. The form suggests a generated passphrase, as
   RaccoonVTT does, and refuses passwords on the bundled common-password
   list. A breached-password check through the Pwned Passwords range API
   (only a hash prefix leaves the server, on the strict egress port) is off
   by default, and a server's owner can turn it on with `PWNED_PASSWORDS=1`
   ([operations.md](operations.md#breached-passwords)). Passkeys come later as a
   second factor or a replacement.
3. **A server without SMTP is invite only or closed**, never open, since it
   cannot hide whether an address has an account.
4. **Servers default to invite only.**
5. **Share links can be shown again.** The server keeps an AES-256-GCM copy
   under its secret key, as RaccoonVTT does for its player link, and a DM
   revokes a link by making a new one.
6. **Postgres row-level security** backs the per-request actor on every
   campaign-scoped table, set per transaction, so a missed check in a route
   still cannot return another campaign's rows. The app's connections log
   in as a role of their own that owns nothing, which the schema run and
   the app's start both check, so a query with no actor set, outside
   `withScope()`, reads no campaign row at all
   ([schema.sql](../db/schema.sql), [scope.ts](../server/campaigns/scope.ts),
   [tests](../server/campaigns/rls.itest.ts),
   [scopes](../server/campaigns/scopes.prop.itest.ts),
   [pages](../server/pages/access.prop.itest.ts),
   [catalog](../server/campaigns/catalog.itest.ts)). Injected SQL in those
   connections cannot become the owner, change the schema, turn the
   policies off, run programs or reach another database's grants. It can
   still name any account as the actor and read the account tables, so
   the policies bound a missed check in the app's own code, not injected
   SQL, and parameterized SQL stays the defense against injection. It can
   also change the role's own password, which locks new connections out
   until the server restarts and its boot sets it again. It can make large
   objects, default privileges and temporary objects, which any role can,
   and which take storage only and pass no policy, so the ownership checks
   leave them out rather than let one statement stop every later start. A
   temporary table cannot borrow a trigger function, which would run as the
   owner: the role may execute none of them, and each refuses to run for
   any table but its own
   ([schema.sql](../db/schema.sql), [catalog](../server/campaigns/catalog.itest.ts),
   [tests](../server/pages/schema.itest.ts),
   [m3-pages.md](design/m3-pages.md#as-built)).
   Every setting
   Postgres lets any role store whose value could stop the app's
   connections, change what a query reads or writes, or write the app's
   data into the server's log is pinned when each connection opens, so a
   value it stores on the role for one of them does not reach them. A test
   checks Postgres's own list of those settings against the pins and a
   list of the harmless ones, each with its reason, so a setting a later
   Postgres adds fails it until someone decides. A stored setting that only
   slows queries lasts until the next boot, which removes any setting
   stored on the role. Code running inside the app's process is still
   trusted, since the owner's login stays in its environment for the
   schema run at boot
   ([db.ts](../server/db.ts), [tests](../server/appRole.itest.ts),
   [D-261201-94](design/m2-campaigns.md#15-decisions),
   [D-261201-106](design/m2-campaigns.md#15-decisions),
   [D-261201-108](design/m2-campaigns.md#15-decisions),
   [D-261201-109](design/m2-campaigns.md#15-decisions),
   [D-261201-111](design/m2-campaigns.md#15-decisions),
   [D-261201-112](design/m2-campaigns.md#15-decisions),
   [m2-campaigns.md](design/m2-campaigns.md#2-row-level-security)).
7. **A secret scanner runs in CI while the repository is private**, pinned
   by commit, since GitHub's secret scanning, code scanning, private
   vulnerability reporting and Scorecard need a public repository or a paid
   plan. They turn on when the repository goes public.

