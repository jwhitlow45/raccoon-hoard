# Operations

Running a Raccoon Hoard server day to day: the admin command, the
database's logins, email, the owner's first account, open sign-up,
campaigns, pages, images, live connections and the front end, backups
and restores, Turnstile, breached passwords, password resets and the
sign-in limits. The commands here are written for a server that builds its own
image, with `-f docker-compose.server.yml`.

## The admin command

Every command runs inside the app's container, with the server's own
settings, so it can run while the site is in use:

```bash
docker compose -f docker-compose.server.yml exec hoard node server/admin.ts help
```

| Command | What it does |
| --- | --- |
| `invite [--uses N] [--days N] [--note TEXT]` | makes a sign-up invite and prints its link, `https://hoard.example.com/signup#invite=...`. It works for 1 sign-up over 7 days unless you give 1 to 50 uses and 1 to 30 days. The note is your own label for it, 1 to 100 characters, shown only by `invites`. The link is shown once and never stored, so copy it then |
| `invites` | the sign-up invites that still work, with their uses taken and when they end |
| `revoke-invite <id>` | stops an invite at once, by the ID that `invite` and `invites` print |
| `signup-mode` | shows who can sign up |
| `signup-mode invite` | only someone with an invite can make an account. This is the default |
| `signup-mode closed` | only a sign-up invite from this command makes an account. A campaign invite then takes existing accounts only: someone who has an account signs in and joins, and a new address is told the server isn't taking new accounts, with no email sent |
| `signup-mode open` | anyone who reaches the site can make an account, within the limits in [Open sign-up](#open-sign-up). It needs email, so a server without SMTP settings refuses it |
| `accounts` | every account, one per line: its ID, email address, display name, when it was made, when its address was confirmed, its signed-in devices, its last use, whether it has a password, and whether it is linked to the provider of [Single sign-on](#single-sign-on) |
| `reset-link <email>` | prints a link that sets a new password for the account that uses that address, `https://hoard.example.com/reset#token=...`. It works once, for 24 hours, and ends the account's older reset links. While it is unused, whoever is signed in to the account can end it by changing the account, so use `recover` where that is somebody else. Using it signs out every device and unlinks the sign-in provider. With passwords off it also signs the person in (see [Turning passwords off](#turning-passwords-off)). It is printed, not mailed, so it works on a server without SMTP settings too. Send it to the person only at their own address or in person, since anyone who has it can set the password |
| `sign-out <email>` | signs out every device of the account that uses that address. Page edits a device kept unsaved stay on it, and save once the same person signs in there again |
| `recover <email> [<new address>]` | takes the account that uses that address back from somebody else who gets into it. It ends the account's password, its link to the provider of [Single sign-on](#single-sign-on), every signed-in device and every link sent for it, all at once, and prints a link that sets a new password, as `reset-link` does. The account's pages and campaigns stay as they are. A new address, the person's own, takes the place of the account's, for one whose address somebody changed (see [Password resets](#password-resets)). It works on every server, with single sign-on or without |
| `delete-account <email>` | deletes the account that uses that address, with its signed-in devices, once you type the address again. It can't be undone, and it needs no password, so it is how you remove a spam or abandoned account. While the account is the only DM of a campaign it deletes nothing, prints each such campaign's ID and name, and exits with 2, since another member must become a DM of it, or it must be deleted, first (see [Removing a spam account](#removing-a-spam-account)) |
| `campaigns` | every campaign, one per line: its ID, name, number of members, when it was archived or `no`, and when it was made |
| `delete-campaign <id>` | deletes the campaign with that ID, with its members' access, its invites and everything in it, for everyone, once you type its name again, exactly as `campaigns` shows it, though spaces around it don't count. It can't be undone. Any other name deletes nothing and exits with 2 |
| `test-email <address>` | sends one test email to that address with the server's SMTP settings, through the egress proxy, and says why when it fails. It needs no database (see [Email](#email)) |
| `finish-restore [--delete <campaign>] [--hand <campaign>=<account>]` | finishes a restore, after which the server starts again. It runs in a container of its own while `hoard` is stopped, and only while a restore waits for it (see [Restoring a backup](#restoring-a-backup)) |

A display name, campaign name or note prints any control, format,
private-use or unassigned character as an escape such as `\u{1b}` or
`\u{e000}`, so text someone typed cannot change your terminal, and
`delete-campaign` takes a name typed with those escapes, as `campaigns`
shows it. Campaign names print only on stdout, never in an error message.

Each command that changes something also writes one line to stderr, with
IDs only and never a link, an address or a name, for example
`{"level":30,"time":...,"msg":"invite made","inviteId":"...","uses":1,"days":7}`.
The command runs in a process of its own, so these lines reach your
terminal and not the server's log. Keep them if you want a record.

`--no-schema` before the command leaves the database schema as it is,
which the running server has already applied. A mistake in the command,
such as a bad flag or an address no account uses, exits with 2 and says
what was wrong. Any other failure exits with 1. These messages go to
stderr too, so they never repeat an argument that failed its check, which
can be an address, a name or a link with its token: "No account uses that
address.", "That is not an email address." or "That is not a campaign
ID. `campaigns` lists them." An ID that passed its check can be named, as
in "No campaign has the ID ...".

### Removing a spam account

An account that is the only DM of a campaign keeps it until the campaign
has another DM or is deleted, so a spam account that made campaigns
comes out in three steps:

1. Run `delete-account` with its address. It deletes nothing, and prints
   the ID and name of each campaign the account is the only DM of:

   ```bash
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts delete-account spam@example.com
   ```

2. Run `campaigns` to see how many members each of those campaigns has. A
   campaign with other members is theirs too, and deleting it deletes it
   for everyone. Step 3 works only once every campaign step 1 named is
   gone, since this command makes no one a DM: delete each by its ID, and
   type its name when asked, unless the account itself hands it on first.

   ```bash
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts campaigns
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts delete-campaign 6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30
   ```

3. Run `delete-account` again, and type the address when asked. It
   prints "Deleted the account that used spam@example.com." once the
   account is gone.

Each deletion writes its line to stderr, `campaign deleted` with the
campaign's ID and `by: "owner"`, then `account deleted`, with IDs only.

## The database's logins

The server reaches Postgres with two logins. The one in `DATABASE_URL`,
`hoard` in `docker-compose.server.yml`, owns every table, and only the
schema update at each start and the admin command use it. Everything the
app does for a visitor runs as a second role, named for the database with
`_app` added, so `hoard_app` with the compose file. That role owns
nothing, can't become the owner, and reads a campaign's rows only for that
campaign's members. `DATABASE_APP_ROLE` gives it another name, 1 to 63
lowercase letters, digits and underscores, starting with a letter, never
`pg_` first and never `public` or `none`.

The server needs Postgres 17 or later, as both compose files run. On an
older one, each start stops before it changes anything, and its `boot
failed` line names the version it found.

`DATABASE_URL` takes every form node-postgres reads, and the app's role
reaches the same server and database as the login in it:

- `postgres://hoard:password@postgres:5432/hoard`, the compose file's
- without the database, `postgres://hoard:password@postgres:5432`, which
  takes `PGDATABASE`, or else the login's own name, as the database
- over a Unix socket, `postgres://hoard:password@/hoard?host=/var/run/postgresql`
  or `postgres:///hoard?host=/var/run/postgresql`

You keep no password for it. The server derives one from `SECRET_KEY` and
sets it at start whenever the role's login fails for its password, so a new
`SECRET_KEY` takes effect at the next start too. Each start also makes the
role when it is missing, checks it and grants it what the app needs.

A start skips the schema update when the schema, its grants and the app's
role are as its last whole run left them. To make the next start, or the
next admin command without `--no-schema`, run it whole anyway, delete the
record of that run:

```bash
docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -c 'delete from schema_last_run'
```

**The login in `DATABASE_URL`** must be a superuser, as compose's `hoard`
is, or have CREATEROLE and ADMIN on the app's role. Postgres gives a
CREATEROLE login ADMIN only on a role it makes itself, so with a role
another login made, the server stops at start and its `boot failed` line
names the grant to run as a superuser:

```
The database login hoard cannot set the password of the database role hoard_app, which another login made. Run "grant hoard_app to hoard with admin true, inherit false, set false" as a superuser, or set DATABASE_APP_ROLE to another name.
```

A start also stops when the role has any attribute but `LOGIN NOINHERIT`,
is a member of another role, has a member that can act as it, or owns
anything in this database, such as a table, which would let it pass that
table's checks and turn them off, or owns a database. The line names what
it found and the commands that fix it, such as `Run "alter role hoard_app
nosuperuser" as a superuser` or `Run "reassign owned by hoard_app to
hoard", then "drop owned by hoard_app", as a superuser in each database it
owns objects in`. The `drop owned by` also removes the role's grants,
which the next start gives it again. Large objects, default privileges
and temporary tables the role made never stop a start, since any role can
make them and none of them gets past a campaign's checks.

**One role per server.** Two servers on one Postgres use two databases, so
their default role names differ. Two servers given the same
`DATABASE_APP_ROLE` share one role: each start sets its password from that
server's `SECRET_KEY`, and its grants reach both databases, so the server
that started last can log in to both. Give each server its own name, or
leave `DATABASE_APP_ROLE` unset.

**After a rename** of the role or the database, the next start makes the
new role, and the old one keeps its grants. Drop it in each database it
served, here `hoard` with the old default name:

```bash
docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -c 'drop owned by hoard_app' -c 'drop role hoard_app'
```

It prints `DROP OWNED` and `DROP ROLE`.

**Settings stored on the app's role are removed at each start.** The app
fixes the settings that matter on every connection it opens, so a value
stored with `alter role hoard_app set ...` never reaches it, and the start
removes it with a warn line in the log:
`{"level":40,...,"msg":"schema warning","warning":"Removed the settings stored for the database role hoard_app."}`.
A start finds none unless something stored one, so look into where it came
from. To change a setting for the app's connections, set it on the
database, with `alter database hoard set ...`, or in Postgres's
configuration. The settings the app fixes keep the app's values either
way: every setting a role can store whose value could stop a connection,
change what a query reads or writes, or write the app's data into
Postgres's log, such as `statement_timeout`, `search_path`,
`exit_on_error` and `TimeZone`, which the app's connections keep at
`UTC`. Keepalives (`tcp_keepalives_idle`, `_interval` and `_count`) are
not among them, so values tuned in `postgresql.conf` reach the app's
connections.

## Email

The server sends email only when it has SMTP settings, and only through
the egress proxy's strict port, which allows the relay you name and nothing
else. Set them in the `.env` beside `docker-compose.server.yml`:

| Setting | Value |
| --- | --- |
| `SMTP_HOST` | the relay's DNS name, such as `smtp.example.com`, in lowercase. Never an IP address, a port or a name with a leading dot. The server and the egress proxy both refuse to start on anything else |
| `SMTP_PORT` | `587` (the default), where the relay must offer STARTTLS, or `465`, TLS from the start |
| `SMTP_USER`, `SMTP_PASSWORD` | the relay's login. Set both, or neither for a relay that takes none |
| `SMTP_FROM` | the address emails come from, such as `hoard@example.com`. Required with `SMTP_HOST`. The relay must accept mail from it |

Every connection uses TLS, and the relay's certificate must be valid for
`SMTP_HOST`. The emails are plain text and carry links and notices only.
`SMTP_PASSWORD` reaches the app's container and no other, and no log line
holds it.

1. Add the settings to `.env`, then recreate the containers, which picks
   up the new values in both the app and the egress proxy:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

   `hoard`, `postgres` and `egress` should show `(healthy)` in
   `docker compose -f docker-compose.server.yml ps` within about 30
   seconds. If `egress` keeps restarting,
   `docker compose -f docker-compose.server.yml logs egress` starts with
   `egress: SMTP_HOST must be a lowercase DNS name`.
2. Send a test email to an address you can read:

   ```bash
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts test-email you@example.com
   ```

   It prints `Sent a test email to you@example.com through ...` once the
   relay takes it, and the email reads "The SMTP settings on
   hoard.example.com work." A refusal prints what failed and the relay's
   three-digit code, such as `The relay refused the login (535). Check
   SMTP_USER and SMTP_PASSWORD.`, and exits with 1.

Run `test-email` before the first sign-up. On a server with SMTP, an
account is made from a link in an email, so sign-up works only once email
does.

**A relay on your network or on this host is refused.** The egress proxy
refuses every private, loopback and link-local address before it allows the
relay, so a mail server on the LAN, or Postfix on the host itself, cannot
be reached even by its name. `test-email` then says the egress proxy
refused the connection. Use a relay on the internet instead, such as your
mail provider's submission server or a transactional email service.

The server's log notes each email by kind and account ID (`email queued`,
`email sent`, `email skipped`, `email dropped`, `email failed`), with the
budget that was spent for a skip, the reason for a drop and the relay's
three-digit code for a failure, and never an address, and
`docker compose -f docker-compose.server.yml logs egress` lists each
connection to the relay.

## The owner's first account

Sign-up is invite only on a new server, so the first account comes from an
invite you make yourself. On a server with SMTP settings, run `test-email`
first (see [Email](#email)).

1. Behind a Cloudflare tunnel or Cloudflare's proxy, set
   `TRUST_CF_CONNECTING_IP=1` in `.env`, then recreate the containers:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

   Without it, every visitor shares one set of limits (see
   [Sign-in limits](#sign-in-limits)), and the server's log says so once
   with `CF-Connecting-IP ignored`. Leave it at `0` behind any other front
   end, unless that front end overwrites the header with the visitor's
   address as Cloudflare does.
2. Make the invite:

   ```bash
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts invite --note "my account"
   ```

   It prints the invite's ID, then its link.
3. Open the link in your browser. Without SMTP settings, sign up with your
   email address, a display name and a password, and signing up signs you
   in. With SMTP settings, **Sign up** asks for your email address and
   sends a link to it. The link opens **Finish signing up**, where a
   display name and a password make the account and sign you in. If the
   email doesn't come, look in its spam folder and the relay's log, and
   run `test-email` again.
4. For each person you add, run `invite` again and send them its link, or
   make one link for a whole group with `--uses`.

## Open sign-up

`signup-mode open` lets anyone who reaches the site sign up without an
invite. It needs SMTP settings, since an account is then made only from a
link emailed to its address. Set the limits in `.env`, then recreate the
containers with `docker compose -f docker-compose.server.yml up -d`:

| Setting | Value |
| --- | --- |
| `SIGNUPS_PER_IP_PER_DAY` | accounts open sign-up makes in a day from one client address, 1 to 1,000. 5 by default |
| `SIGNUPS_PER_DAY` | accounts open sign-up makes in a day across the server, 1 to 100,000. 50 by default |

Sign-ups from an invite never count against them, so strangers cannot
keep the people you invite out. Each invite instead sends at most 3
sign-up emails a day for each sign-up it was made for, so a link posted
where strangers can see it cannot mail them without end. Open sign-up also sends at most 200
sign-up links an hour across the server, and a stranger's requests for
sign-up and reset emails are limited to 20 an hour from one client
address and 3 emails an hour to one address. Behind a reverse proxy or
tunnel these count per visitor only with `TRUST_CF_CONNECTING_IP=1` (see
[Sign-in limits](#sign-in-limits)). Set up [Turnstile](#turnstile) before
opening sign-up, so each sign-up without an invite also needs a solved
check.

## Campaigns

Any account can start campaigns, within limits you can set in `.env`,
then recreate the containers with
`docker compose -f docker-compose.server.yml up -d`:

| Setting | Value |
| --- | --- |
| `CAMPAIGNS_PER_ACCOUNT` | how many campaigns an account may already be a DM of when it starts another, 1 to 1,000. 20 by default. A campaign it hands on to another DM no longer counts |
| `NEW_CAMPAIGNS_PER_DAY` | how many campaigns one account starts in a day, 1 to 1,000. 5 by default |
| `MEMBERS_PER_CAMPAIGN` | how many members one campaign holds, its DMs included, 2 to 500. 50 by default. Members who left or were removed in the last 30 days keep their seats unless a DM frees them. A join past it is refused, and nobody already in the campaign is removed when you lower it |

On a server with email, an account confirms its address before it starts
a campaign, makes an invite or joins one. Each campaign keeps at least one
DM, so `delete-account`, like the account's own **Delete account**,
refuses an account that is the only DM of a campaign, a campaign of one
included, until another member is a DM of it or the campaign is deleted.

A campaign's DMs invite people with a link,
`https://hoard.example.com/join#invite=...`, and for a Player or Viewer a
10-character code that works for 24 hours, typed at
`https://hoard.example.com/join`. The server keeps only a hash of each, so
neither shows again after it is made. These limits are fixed:

- A campaign holds 50 invites that still work, and one account makes 100
  invites and new codes a day.
- One client address gets 20 refused invites or codes in 10 minutes, then
  waits longer after each, up to 15 minutes, as with wrong passwords (see
  [Sign-in limits](#sign-in-limits)). One address joins campaigns 30 times
  an hour, and one campaign takes 60 joins an hour.
- After 1,000 refused codes in an hour across the server, each code needs
  a solved Turnstile check where the server has Turnstile keys, and is
  refused otherwise until the hour's count falls, while invite links keep
  working (see [Turnstile](#turnstile)). Without Turnstile, the log
  writes `rate limited` with `limit: "invite:site"` for each code it
  refuses then.

Someone without an account signs up from a campaign invite's link or code
in `invite` and `open` mode, and the account joins the campaign as it is
made, so an invite that ended or a full campaign makes no account. In
`closed` mode only existing accounts join (see
[The admin command](#the-admin-command)). On a server with SMTP settings,
the sign-up link arrives by email and works on any device. These limits on
those emails are fixed, and none of them touches the sign-up emails of
your own invites from `invite`:

- One campaign invite sends at most 3 sign-up emails a day for each person
  it is for, and the invites one DM made send at most 50 a day in all. A
  sign-up past either is told the invite has sent all it can today.
- Campaign invites send at most 100 sign-up emails an hour across the
  server. Past that the sign-up is answered as usual and no email goes,
  and the log writes `email skipped` with `limit: "mail:campaign-invited"`.
- While the relay is slow, the mail queue holds at most 50 emails caused
  by invites, and at most 25 of those from campaigns, sign-up emails from
  campaign invites and invites sent by email together, so your own
  invites keep the other 25 places and members' own links and security
  notices are never crowded out. One past either is dropped, and the log
  writes `email dropped` with `reason: "lane_full"`.

On a server with SMTP settings a DM can also send an invite by email from
**Members**: an invite for one person, of the role the DM picks, that
works for 7 days, with no code. The server makes it when the email's turn
comes in the mail queue, answers the DM the same whether or not the
address has an account, and keeps no record of the address. The email
names the DM and the campaign only when each name holds nothing but
letters, digits, spaces and a few punctuation marks, with fewer than 5
digits, and otherwise says "Someone" or "a campaign", so no name becomes
a link or a number to call. These limits are fixed:

- One DM sends at most 20 invites by email a day, one address gets at
  most 3 a day from every campaign on the server, and the server sends at
  most 100 an hour. Each is checked before the DM's answer, which then
  names the limit, and counted when the email is sent. One spent while an
  email waited stops it, and the log writes `email skipped` with `limit`
  set to `mail:inviter`, `mail:invitee` or `mail:campaign-invites`.
- An email whose DM is no longer a DM of the campaign when its turn
  comes, or whose campaign was archived or deleted or holds 50 invites
  that still work, makes no invite and goes nowhere, and the log writes
  `email dropped` with `reason: "nothing_to_send"`.
- The invite is made before the email goes to the relay, so an `email
  failed` line with `kind: "campaign_invite"`, a relay's refusal, leaves
  an invite that no email carries. It stays in the DM's list as "Sent by
  email" until it expires, and a DM can revoke it there.

The log writes `campaign invite made`, `campaign invite code made`,
`campaign invite revoked`, `campaign invite refused` with only whether it
was a link or a code, and `member joined`, each with IDs and an invite's
settings only, such as its role, uses and days, never a link, a code, an
address or a name. `campaign invite made` says `emailed: true` for an
invite sent by email, written once its email's turn has made it, and the
mail lines say `kind: "campaign_invite"` with the DM's account ID. A
sign-up from a campaign invite writes `account created` with
`campaignInviteId`, then `member joined`. Every hour the server deletes
invites that were revoked or expired more than 7 days ago, with the slow
limits' old rows, expired sessions and spent links.

A campaign's DMs change members' roles and remove members from
**Members**, and any member leaves from **Settings**, archived campaigns
included. A DM who stops being one, by a role change, a removal or
leaving, loses the invites they made, and a removal also ends the
campaign's invites for more than one person unless the DM unticks its
box. The log writes `member role changed` with `role`, `from` and `by`,
`member removed` with `by` and `sharedInvitesEnded`, the number of shared
invites it ended, and `member left`, with `handedTo` when the last DM
handed the campaign on, each with IDs only.

A Player who leaves, is removed or stops being a Player comes out of the
campaign's reader lists in the same request for the first 2,000 rows,
which in nearly every campaign is all of them, and in batches of 2,000
after it for the rest, each a moment under the campaign's lock. A
deleted account's lists all go in those batches. While one is still
running, a rejoin or a role change back to Player there answers "The
server is busy. Try again in a moment." A batch that fails writes
`reader cleanup batch failed` at warn with the campaign's and the
account's IDs and its SQLSTATE `code`, and one that finds the account a
Player there again writes `reader cleanup left open` at error. One whose
batches take nothing three times in a row while it stays open writes
`reader cleanup took nothing in three calls and waits for the sweep` at
warn with both IDs. The next start and every hour try the open ones
again. A cleanup open for more
than an hour is stuck, and the person cannot rejoin until it ends. Find
those as the owner with
`select campaign_id, account_id, since from reader_cleanups where since < now() - interval '1 hour';`
and read the warnings with their IDs.

A member who leaves or is removed keeps a seat for 30 days, as their
only-me pages stay that long, unless they rejoin or a DM frees it from
**Members**. A join counts held seats against `MEMBERS_PER_CAMPAIGN`,
and freed seats whose pages wait for the purge (see [Pages](#pages))
against twice it, so a purge that keeps failing never lets a campaign
take more. `member left` says `seatFreed: true` when the leaver ticked
"Delete my private pages here now", and each freed seat writes `seat
freed` with the DM's or the leaver's account ID, the freed account's ID
and the departure's ID.

When a request and some other
transaction wait on each other's locks, which no flow of the app should
do, Postgres ends one of the two transactions and the other goes on. The
other side may be another request, a job or the admin command. The
request whose transaction Postgres ends is answered "The server is busy.
Try again in a moment.", and the log writes `request deadlocked` at warn
with `code: "40P01"`. Report that line as a bug, with the request lines
around it.

When every database connection is in use and none comes free within 5
seconds, a request that has committed nothing yet is answered "The
server is busy. Try again in a moment.", and the log writes `no database
connection free` at warn. Now and then under a burst it means nothing.
Many in a row with `wait: "in_use"` mean the database is slow or the
server's 10 connections are too few for its load. With `wait: "login"`
a new connection's login took longer than 5 seconds, which points at
the database or the network to it, not at the load. A request whose
first transaction already committed is answered as a failure, with
`request failed`, rather than asked to try again, since trying again
would repeat what it did. Meanwhile `/healthz` answers `503` within 2
seconds, since a server with no free connection cannot serve.

## Pages

Every page belongs to those who write it: a DM's pages are changed by
every DM of the campaign, whoever else reads them, and a Player's only-me
pages by that Player alone. The DMs' pages and each member's own pages
have their own limits, so a refusal never depends on pages its asker
cannot read, and sharing a page with players moves nothing between them.
You can set them in `.env`, then recreate the containers with
`docker compose -f docker-compose.server.yml up -d`:

| Setting | Value |
| --- | --- |
| `PAGES_PER_CAMPAIGN` | how many DM pages one campaign holds, the trash included, 100 to 100,000. 5,000 by default. Setting or changing an alias rewrites every DM page that links the page in one transaction while the campaign's other writes wait. The wait follows the bytes those pages hold more than their number: about 3 seconds for 5,000 pages that fill the DMs' 256 MiB under docker-compose.server.yml's limits, so a higher `PAGE_BYTES_DMS` lengthens it in proportion. A Player's leave, removal or account deletion takes them out of the campaign's reader lists 2,000 rows at a time, so a higher cap makes it longer, not riskier, and secrets have a cap of their own, 50,000 a campaign, which no setting changes |
| `PAGES_PER_PLAYER` | how many only-me pages each member holds in one campaign, the trash included, 1 to 10,000. 100 by default |
| `NEW_PAGES_PER_DAY` | how many pages one account makes in a day, 1 to 10,000, counted apart for DM pages and for only-me pages. 500 by default |
| `PAGE_BYTES_DMS` | how many bytes of text a campaign's DM pages hold, the trash included, from 1 MiB (`1048576`) to 64 GiB (`68719476736`). 256 MiB (`268435456`) by default |
| `PAGE_BYTES_PER_PLAYER` | how many bytes of text each member's only-me pages hold in one campaign, the trash included, from 1 MiB to 1 GiB (`1073741824`). 2 MiB (`2097152`) by default |
| `DATABASE_DISK_DIR` | a folder on the disk that holds the database. Unset, the app's own folder, which is right while both share one disk. A folder the server cannot read stops the start |

A page's bytes are its text, its secrets, its fields and its links,
each link's sentence for **Linked from** at most 256 bytes, so about
128 KiB of sentences a page at most, counted as stored, the copy of its text the server keeps for live editing
to come on a page that holds or held a secret, close to the text's own
size again, 64 bytes for each pair of secrets whose order changed and for
each stamp a deleted secret or a removed value only some read leaves, one
for the DMs and one for each Player who read it by name, and 128 bytes for
each image it shows.
A change that makes a page larger is refused once its writers' pages are
past their limit, and one that makes it smaller always saves. A deletion's
own new stamps never count toward that, so a deletion that adds nothing
but its stamps always saves, under the free-disk floor too. Lowering a
limit deletes nothing. A campaign's page text is bounded by
`PAGE_BYTES_DMS` + 2 × `MEMBERS_PER_CAMPAIGN` × `PAGE_BYTES_PER_PLAYER`,
456 MiB at the defaults, which counts twice the members since members who
left keep their only-me pages for a time. Each campaign also keeps a
history of who could read each page, which counts at most 32 MiB more,
outside these limits and with no setting: each page keeps its newest 500
changes and each campaign 32 MiB of them, and older changes go as new
ones come. The 32 MiB is counted, not measured on disk: 256 bytes a
change and 16 for each reader it names, which takes about 1.2 times as
much on disk, about 39 MiB for a full history. So a campaign's text and
history count at most 488 MiB at the defaults. Raise a setting and this
sum rises with it. A campaign that was already past a limit when the
limit was lowered, or when an upgrade began counting more of each page,
keeps what it holds and refuses only changes that grow it, so it can sit
above this sum until its pages shrink.

That sum counts what the limits hold, not all a campaign can put on the
database's disk. Once players can edit pages and notes together, as a
later release adds, the copy each page and note keeps for live editing
can grow to about four times its text plus 16 KiB before the server
builds it again, and an edit whose only growth is that copy, such as a
deletion, always saves past a limit. As an estimate, a campaign that its
DMs and thousands of invited members fill on purpose comes to about 223
GiB of page text at the defaults, or about 311 GiB once a DM sets an
alias on a page linked everywhere, and DMs who rename the same pages
again and again, with edits between, can take it past that. One member
with no DM's help comes to about 97 MiB. Give the database's disk room
for the campaigns you expect, watch its free space, and rely on the
free-disk stop below, which holds every growth but a deletion's own
stamps. The stop is a safeguard, not a reservation: it reads the free
space once in 10 seconds, so writes in those seconds can pass it.

Every change that would grow page text reads first how much the
database's disk has free, once in 10 seconds, and under 2 GiB it is
refused with "The server is short of space", while changes that keep or
shrink a page still save. Free some space, or move the database to a
larger disk, and saves go on by themselves.

**Delete page** moves a page to the trash. Every hour, and one minute
after each start, the server deletes for good the pages that have been in
the trash for 30 days, archived campaigns included, the links a save
dropped 30 days ago, and the only-me pages of members who left or were
removed 30 days ago, or sooner once their seat was freed, by a DM's
**Delete now** in Members or by the box in **Leave campaign**, with the
images they added to their own pages. It never deletes the pages or
images of someone who is a member again. It works one
campaign at a time, at most 1,000 pages and 5,000 links in one
transaction, and goes on until nothing is due, so a server that was down
for a while catches up in one run. It writes `pages purged` with
`campaignId` and `count` for each campaign where pages went, and `page
purge failed` at warn with the campaign's ID when a campaign's purge
fails, which the next run tries again.

The page routes also take 120 page changes a minute from one device, in
memory, so a restart starts the count again. Each page made writes `page
created`, and each **Change type** `page type changed`, with IDs and the
page's type. **Duplicate** counts as a new page and a page change, and
writes `page duplicated` with `campaignId`, the copy's `pageId`, the page
it copied as `fromPageId`, and `accountId`. **Delete page**, **Restore** and **Delete now** write `page
trashed`, `page restored` and `page deleted`, with `campaignId`, `pageId`
and `accountId` only. Sharing a page or hiding it again counts as a page
change, and writes `audience changed` with those IDs, `item`, the
audiences before and after (`from`, `to`) and how many Players it is
shared with now (`readers`), never who they are. Sending the audience a
page already has writes nothing. Reading a page's history or **Who knows
what** writes no line, and costs a DM one request, as any read does. None
names a title, a name or a field. A refusal by a limit writes `rate limited` with the family
`pages:new` or `page:writes`.

## Images

A page's writers add images to it: JPEG, PNG, GIF and WebP, each read by
its own bytes, whatever its name or the type it was sent as. The server
decodes each one, turns it upright and writes it again as WebP, at most
2,048 px on its longer side, with a copy of 1,024 px for phones when it is
larger, and keeps nothing else of the file: no location, camera details,
comments or color profile, and of an animated GIF or WebP its first frame
alone. SVG, AVIF and HEIC are refused, and so is a WebP that is lossless
or whose transparency is compressed, as most are, and any other file.
Every image also has a small file for lists, at most 160 px on its
shorter side and 640 px on its longer, never enlarged, made from the
phone copy, or the full one when there is none, never from the file sent.

Images live in one folder, `IMAGE_DIR`, on the `hoard-images` volume at
`/data/images` in the container. The server makes `campaigns/`, `tmp/`
and `trash/` there and refuses to start when it cannot write the folder.
Every folder the server makes there, `IMAGE_DIR` itself included when it
makes it, is mode 700, readable by the server's own user alone.
Each image's files are named by a random ID under their campaign's
folder, never by a name anyone sent. `tmp/` holds uploads and decodes in
flight, and each start deletes what is older than 24 hours there. In
development the folder is `data/images` under the app's folder, which git
ignores. A backup holds the images with the database, and a restore puts
both back together (see [Backups](#backups)). Beside the folders, the
server keeps `deleted-accounts`, the ID of each account deleted, which a
restore reads, and a restore in progress leaves `restore-pending` there
until it is finished. A restore that finds image files at another length
than their copy lists them in `restore-other-length`, and `set-aside/`
keeps each file that setting aside moved (see [Backups](#backups)).

| Setting | Value |
| --- | --- |
| `IMAGE_DIR` | the folder images live in, which the server must be able to write. `/data/images` in the image, and `data/images` under the app's folder elsewhere |
| `IMAGE_BYTES_DMS` | how many bytes a campaign's DM pages' images hold, from 1 MiB (`1048576`) to 64 GiB (`68719476736`). 336 MiB (`352321536`) by default |
| `IMAGE_BYTES_PER_PLAYER` | how many bytes each member's only-me pages' images hold in one campaign, from 1 MiB to 1 GiB (`1073741824`). 2 MiB (`2097152`) by default |

An image counts its files, each rounded up to 4 KiB, the small one too,
and 1 KiB for its row, in the budget of whoever writes the page it was
added for: the DMs' for a DM page, a member's own for their only-me pages.
The small file adds one or a few 4 KiB blocks to each image's count and
to the disk, as many as its encoded bytes take, which vary with the
picture's size and detail. Measured on detailed test pictures made by
script, it added up to about 4% of a photo's count and 60 KiB, 10%, to a
panorama of 4:1. The same bytes
added again to the same budget make no new image and count nothing, even
past the limit. A new image past the limit is refused, and lowering a
limit deletes nothing and refuses only new images. At the defaults a
campaign's page text, images and history count at most 1 GiB:
256 + 336 + 100 × (2 + 2) + 32 MiB, with 50 members.

An image no page uses is deleted 48 hours after its last use went, or
after its upload when no page ever used it, so an undo, a page left open
or changes kept on a device can still bring it back meanwhile. A cover
is a use, so a removed cover's picture goes the same way unless another
page still shows it. Every hour, and one minute after each start, the
cleanup deletes such images after the page purge, at most 1,000 in one
transaction for each campaign, and writes `images swept` with
`campaignId`, `count` and their counted `bytes`. A departed member's
images go with the last of their only-me pages, with no 48 hours, and a
deleted account's own images and a deleted campaign's at once.

A deleted image's files are never removed at once. They move to the
image trash, `trash/<day>/` under `IMAGE_DIR`, by the UTC day they moved,
at the same path below the day as below `IMAGE_DIR`, so a backup that
listed a file before its deletion still finds it. A file moves only once
its deletion has committed: after **Delete account** or **Delete
campaign**, from the app or the admin command, and in each hourly cleanup,
for each campaign after its purge and sweep, even when one of them
failed. So the hourly cleanup moves the files of any deletion without a
mover of its own, as a freed seat's rejoin, and any a failure or a stop
left behind. Each campaign whose files moved writes `image files moved`
with `campaignId` and `count`. Each day of the trash is deleted once 48 hours have passed
since the day ended, so a file waits 48 to 72 hours, and the cleanup
writes `image trash emptied` with the number of `days` it deleted.

When `IMAGE_DIR`'s disk has under 2 GiB free, each hourly cleanup first
deletes every file that has waited in the trash for 2 hours, whatever its
day, and writes `image trash emptied early` at warn with the number of
`days` it took files from. Uploads stop under 2 GiB, so a run of
deletions stops them for 2 hours and one cleanup at most. A backup taken
then can miss a file deleted more than 2 hours before it, and then
counts as not good. When the disk cannot be read, the cleanup empties
nothing early and writes `image trash failed` at warn with its `code`.

Once a week, and an hour after each start, the server also moves to the
trash every file under `campaigns/` that no image names and that is more
than 24 hours old, as one whose upload's commit failed or whose image was
deleted while the server was stopped, and writes `image files cleaned`
with the `count`. It leaves younger files, which can belong to an upload
still finishing, and any name the server never writes. A failure writes a
line at warn with the campaign's ID where there is one, and for a file
an error `code` alone, never the file's name: `image sweep failed`,
`image move failed`, `image trash failed` or `image orphan sweep failed`.
A campaign's folder the server cannot read stops only that campaign. The
next run tries again. A stop of the server ends a cleanup run at its next
campaign or batch of 1,000, and the next run does the rest.

`IMAGE_DIR` belongs to one database. A server started on another
database, or an empty one, with a folder full of images would find every
file older than 24 hours named by no image of its own. So when
`campaigns/` holds folders and the database names none of them as a
campaign, this sweep moves nothing and writes `image orphan sweep
skipped` at warn with the number of `folders`. It cannot tell a database
that names some of the folder's campaigns, so never point two databases'
servers at one folder. If a server did run on the wrong database, its
sweep moved the files to the trash, where they wait until their day has
been over for 48 hours, or 2 hours under the disk floor. To put them
back, stop the server, list the trash's days, copy each day's
`campaigns/` back without replacing any file there, and start the server
again on the right database:

```sh
docker compose -f docker-compose.server.yml stop hoard
docker compose -f docker-compose.server.yml run --rm --no-deps hoard ls /data/images/trash
docker compose -f docker-compose.server.yml run --rm --no-deps hoard cp -a --update=none /data/images/trash/2026-12-12/campaigns/. /data/images/campaigns/
docker compose -f docker-compose.server.yml up -d
```

Run the copy once for each day the `ls` lists, in place of `2026-12-12`.
It keeps the files' owner and modes, and the trash's copies go with their
day. A copied file that no image of the right database names goes back
to the trash at a later sweep.

Plan `IMAGE_DIR`'s disk for three parts. The images themselves count at
most `IMAGE_BYTES_DMS` + 2 × `MEMBERS_PER_CAMPAIGN` ×
`IMAGE_BYTES_PER_PLAYER` in each campaign, 336 + 100 × 2 = 536 MiB at the
defaults, and take about what they count, since the count rounds each
file up to the disk's 4 KiB blocks. The trash holds what was deleted in
the last 2 to 3 days, which follows how fast people delete rather than
any budget. At worst, an account that leaves, frees its seat and rejoins
moves its 2 MiB of images there up to 30 times an hour, as many joins as
one address makes, about 60 MiB an hour, and one that starts its 5
campaigns a day, fills them and deletes them moves 5 × 336 MiB, about
1.6 GiB a day. Each waits 48 to 72 hours, so about 4.2 GiB and 4.9 GiB
at most for such an account, unless the floor empties the trash early.
And uploads need 2 GiB free besides, while `tmp/` holds only the uploads
in flight, 10 MiB each at most.

Each page can have one cover, one of the images of its own budget, which
its writers set, move, describe and remove. A cover counts 128 bytes and
its description's bytes, at most 1,200, toward its page's text, as each
image a page's text shows counts 128, and its picture counts once in its
budget however many pages use it. Only the page's readers receive its
cover, and its picture serves to them through it.

Each upload is at most 10 MiB, and its body must arrive within 60
seconds, at 32 KiB a second or more after its first 10 seconds, so a body
of 10 MiB needs about 171 KiB a second. The server takes 4 uploads at
once, 2 in a campaign and 1 from an account, and answers the rest "busy"
to try again in 2 seconds. An account adds 120 images an hour, and a
campaign's DM pages 240, in memory, so a restart starts the count again.
An upload whose body took more than 15 seconds, or whose decode took more
than 10, counts as 10. Uploads stop when `IMAGE_DIR`'s disk has less than
2 GiB free, read once in 10 seconds, and go on by themselves once there is
room.

The decoder is a child process of the server, started for each image and
ended once it answers, so what one decode leaves in memory never adds to
the next, with an empty environment and a lower priority than the
server. It decodes one image at a time, with 7 more
waiting, and a decode that takes more than 30 seconds is killed and
answered "busy". Each image is held to a limit read from its header before
any pixel is decoded: 100 million pixels for JPEG and PNG, 40 million for
GIF and 32 million for WebP, at most 10,240 px on the longer side for PNG
and GIF, 200 MiB for the whole copy a progressive JPEG or an interlaced
PNG needs, at most 4,096 frames, and at most 4,096 of each structure a
format lets a file repeat. A WebP that carries a lossless bitstream is
refused before it is decoded, since its tables can take the decoder past
900 MiB from a file of 9 MB, and so is an animated WebP whose frame holds
more than its picture, which could hide a second frame. Every input the
reviews tried that these rules pass peaked under 450 MiB in the decoder,
so the `hoard` container's memory limit is 1,024 MiB, and its
`memswap_limit` is the same, so a host with swap never pages the
container out near the limit. The decoder sets its own `oom_score_adj` to
1000, so if the container nears that limit anyway, the kernel ends the
decoder, not the server. The decode fails, the server logs `image decoder
ended` at warn with its exit code and signal, and the next image starts a
new decoder. A decoder that cannot start answers busy too, and writes
`image decoder not started` at warn with the system's error code, such as
`ENOMEM` or `EAGAIN`, so a cause that lasts shows. Each upload waits for
its decoder's exit, and a decoder still there 2 seconds after it
was ended writes `image decoder not gone` at warn with its process ID, and
every upload answers busy until it is gone, since the container still
counts its memory.

An image is served only to those who read a page that uses it and to the
writers of its budget, with `Cache-Control: private` for a year, since an
image's ID never names other bytes. A device keeps an image it already
read until it signs out, or until its next request with a session that
has ended answers `401` with `Clear-Site-Data: "cache"`. Image reads count
3,000 a minute for each session, apart from the 600 requests every other
route shares.

Each image added writes `image added` with `campaignId`, `pageId`,
`accountId`, `imageId`, its counted `bytes`, `fetched` and `reused`. An
upload the decoder refused, and a fetch by address that failed, writes
`image refused` with `campaignId`, `pageId`, `accountId` and its `code`,
and a row whose file is gone writes
`image file missing` at warn with `campaignId` and `imageId` when it is
read, which happens only when a file was removed by hand. A refusal by a
limit writes `rate limited` with `images:new`, `images:fetch` or
`images:read`. A cover
set, moved, described or removed writes `page cover changed` with
`campaignId`, `pageId`, `accountId` and `imageId`, null when removed,
and one that changed nothing writes no line. None names a file, a title,
an address, a cover's description or its point.

## Images by address

A page's writers can also add an image from its address, as one pasted
into **Add an image**, into a cover's sheet or with a picture copied
from another site. The server fetches it through the egress proxy's
public port and adds it as an upload, with every rule of
[Images](#images), so the picture never loads in anyone's browser from
the other site and the page never links to it. It is on by default.

The address must be `https:` on port 443, a DNS name with no name and
password, and at most 2,048 characters. For each hop, the first and up to
3 redirects, the server looks the name's IPv4 addresses up itself, by DNS
over HTTPS at `cloudflare-dns.com` through the proxy's strict port, and
refuses the name when any address it answers is private, loopback,
link-local, multicast or otherwise reserved, or when it answers none.
Then it asks the public port for a tunnel to one of the addresses it
checked, and checks the site's certificate for the name. The public port
takes an IPv4 address on 443 alone and never looks a name up, so no DNS
answer can change between the server's check and the connection, and it
refuses every reserved range itself too. The lookup tells Cloudflare's
resolver the name, as the proxy's own lookups do. A fetch takes at most
10 seconds and 10 MiB. An account fetches 30 images an hour, within its
120 new images, and the server runs 4 fetches at once, 1 for each
account, apart from the 4 upload slots.

| Setting | Value |
| --- | --- |
| `IMAGE_FETCH` | `1`, the default, adds images by address. `0` turns it off: the server answers each fetch `403 fetch_off`, the editor and the cover's sheet show no address field and drop pictures pasted from other sites with words, and the egress proxy closes its public port and stops allowing `cloudflare-dns.com` |

**Required: three host firewall rules.** The address the server checked
is public, and it may be this host's own, which a firewall in front of the
host hides from the internet but not from the egress proxy's bridge. A
fetch could then reach a service the host listens on, or a port Docker
publishes on this host's addresses, which Docker forwards to a container
rather than delivers to the host, so a rule on the host's own traffic
alone never sees it. These rules close both for the bridge,
`br-hoard-egress`:

- The `INPUT` rule stops anything on the bridge from reaching the host
  itself.
- The first `DOCKER-USER` rule drops the bridge's traffic to private
  addresses. A published port forwarded to a container's private address
  fails, and so does anything on the local network, behind the proxy's
  own lists.
- The second `DOCKER-USER` rule drops the bridge's traffic that Docker
  rewrote to reach a published port (`--ctstate DNAT`), which also catches
  one forwarded to a public address.

Ordinary traffic out to the internet passes all three. Add them before
the server first starts with images by address on, which is the default:

```bash
sudo iptables -I INPUT 1 -i br-hoard-egress -j DROP
sudo iptables -I DOCKER-USER -i br-hoard-egress -d 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16 -j DROP
sudo iptables -I DOCKER-USER -i br-hoard-egress -m conntrack --ctstate DNAT -j DROP
sudo netfilter-persistent save
```

`netfilter-persistent` comes with the `iptables-persistent` package and
keeps the rules across reboots. Run them once: running them again adds
duplicates. Each `-I` also puts its rule ahead of the older ones. So where
you accept [a provider on your network](#a-provider-on-your-network)
already, delete its two rules first, by the same lines with `-D` in place
of `-I` and no `1`, and add them again after these. To see the rules:

```bash
sudo iptables -S INPUT | grep br-hoard-egress
sudo iptables -S DOCKER-USER | grep br-hoard-egress
```

`INPUT` should show `-A INPUT -i br-hoard-egress -j DROP`, and
`DOCKER-USER` six rules: `-A DOCKER-USER -i br-hoard-egress -m conntrack
--ctstate DNAT -j DROP` and one for each of the five private ranges, since
iptables splits the list, such as `-A DOCKER-USER -d 10.0.0.0/8 -i
br-hoard-egress -j DROP`. Where you accept a provider on your network,
each shows its `ACCEPT` too, ahead of the drops, so `DOCKER-USER` has
seven. The bridge keeps its name when the network is recreated, so the
rules stay valid across deploys. The proxy resolves names through
Cloudflare's `1.1.1.1`, not through the host or the local network, so the
rules never cut off its DNS.

`DOCKER-USER` is the chain Docker keeps for the host's own rules under its
default iptables backend. Under the nftables backend, which a host opts
into in Docker's `daemon.json`, Docker makes no `DOCKER-USER` chain. Keep
the `INPUT` rule as above, and put the two others in a table of the host's
own, on the `forward` hook, where a drop holds whatever Docker's own
chains accept:

```bash
sudo nft add table inet hoard_egress
sudo nft add chain inet hoard_egress forward '{ type filter hook forward priority filter - 1; policy accept; }'
sudo nft add rule inet hoard_egress forward iifname "br-hoard-egress" ip daddr '{ 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 }' drop
sudo nft add rule inet hoard_egress forward iifname "br-hoard-egress" ct status dnat drop
```

`sudo nft list table inet hoard_egress` shows them. `netfilter-persistent`
does not save this table, so add it to the host's nftables configuration,
such as `/etc/nftables.conf` with the `nftables` service enabled, to keep
it across reboots.

To turn fetching off:

1. Set it in `.env`:

   ```bash
   IMAGE_FETCH=0
   ```

2. Recreate the containers, so the app and the egress proxy both read it:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

A fetch that failed writes `image refused` with its code alone, and the
server's log names no address. The egress proxy's own log names each
address an image was fetched from, as `CONNECT 93.184.215.14:443`, and
each lookup as a tunnel to `cloudflare-dns.com:443`:

```bash
docker compose -f docker-compose.server.yml logs egress
```

## Live connections and the front end

Each tab with a campaign open keeps one WebSocket to the server at
`/api/campaigns/<id>/live`, on the same address as the app. For now it
only checks that the tab still belongs to a member with a current
sign-in. Live editing arrives on it in a later release. The server
refuses an upgrade whose `Origin` is not exactly `PUBLIC_ORIGIN`, so the
front end must send the browser's own `Origin` through unchanged.

**The front end.** The reverse proxy or tunnel in front of the server
must pass WebSocket upgrades on the same address:

- cloudflared and Caddy pass them as they are.
- nginx needs `proxy_http_version 1.1`, `proxy_set_header Upgrade
  $http_upgrade` and `proxy_set_header Connection "upgrade"` in the
  `location` that proxies the app.
- Its idle timeout must be longer than 30 seconds. The server pings each
  socket every 30 seconds and each tab pings every 25. nginx's
  `proxy_read_timeout` defaults to 60 seconds, which is enough.
- A cloudflared tunnel keeps idle connections open to the app, up to its
  `keepAliveConnections`. The server takes at most 64 HTTP connections at
  once and closes the longest idle one to admit another, so set
  `keepAliveConnections: 48` under the tunnel's `originRequest`, which
  leaves 16 for upgrades and bursts:

  ```yaml
  originRequest:
    keepAliveConnections: 48
  ```

- A proxy may log each connection's address and how long it lasted. The
  server's own lines for sockets name no address.

**One server a database.** At startup the server takes two locks in the
database before it changes anything there, and holds one of them while it
runs. A second server started on the same database waits up to 35 seconds
for the first to stop, then refuses to start with "Another Raccoon Hoard
server is running on this database.", having changed nothing, so a
restart never leaves two servers running at once. If the server loses
its connection to that lock, it closes every socket and exits, and
Docker starts it again.

The locks live on the server's own connections to the database, so
`DATABASE_URL` must reach Postgres directly or through a pooler in
session mode, such as PgBouncer's `pool_mode = session`. A pooler in
transaction mode hands each transaction to any connection and cannot
hold them.

Postgres lets a lock go when it notices that the connection holding it
is gone. When a server's host vanishes without closing its connections,
that can take a long while, and a new server refuses to start until
then. This happens with a database on another host than the server.
If you know the old server is gone, end its connection yourself, as the
database's owner, here with psql in the compose file's `postgres`
service, or with psql against your own database:

```bash
docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -c "select pid, client_addr, backend_start from pg_stat_activity where pid in (select pid from pg_locks where locktype = 'advisory')"
docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -c "select pg_terminate_backend(<pid>)"
```

Replace `<pid>` with the first command's `pid` whose `client_addr` is the
old server's. Never end the connection of a server that is still
running: it then closes every socket and exits.

**Restarts.** Stopping the server closes each socket with code `1012`,
and each tab connects again on its own once the server is back. A tab
that loses its connection for more than 3 seconds shows a bar under the
header saying it is reconnecting.

**Page states at startup.** Before it takes a socket, each start counts
the size of every stored page state that has no count yet, reading one
state at a time. A state that cannot be read is left as it is and marked, its
page still opens from its saved text, and the server logs
`document state unreadable` at warn with the page's ID and the code
`undecodable`, once. The first start on a database from before these
counts counts every stored state: 100,000 pages took about 3 minutes on
the test machine, and `hoard` shows `(unhealthy)` in
`docker compose ps` until it ends. Later starts find nothing to count
and walk the pages in under a second.

**Going back to an older build.** A build before these counts refuses
to hide a name on a page whose state this build counted, answering
`500`, and saves a secret's text without its state, which this build
would later take over that text. So before the older build starts, with
the app stopped, this runs once: it drops every secret's state, every
page's history and counts, keeping the page's state, which the older
build rebuilds at its saves, and counts each page's bytes again, all in
one transaction. The saved text is the record and stays as it is.
Coming back to this build needs no step, since its next start counts
what the older build left. The older build counts no deleted secret's
ID, which a live edit's store keeps for each secret it deletes, so a page
it saved counts 64 bytes too few for each such ID, and so does its
campaign's total, until this build's next stored save of that page
counts the whole page again. Until then the missing bytes count as
growth, so a full disk or a full budget can refuse a save of that page
that leaves its text as it was, and the count stays short until a save
is stored. The build before this one, the first with these counts, needs
the same step: its start adds two checks that a page's or a secret's
history comes with its state, and this build leaves a history with no
state at each save that changes a document's text, so without the step
that build stops at its start with error `23514` naming
`pages_history_has_state` or `secrets_history_has_state`.

```bash
docker compose -f docker-compose.server.yml stop hoard
docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -v ON_ERROR_STOP=1 -1 -c 'update page_secrets set ydoc = null, ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null' -c 'update pages set ydoc_id = null, ydoc_structs = null, ydoc_build_structs = null, text_bytes = hoard_page_bytes(id)'
```

**Memory and connection limits.** The image sets the server's heap to
704 MiB of old space and 16 MiB a semi-space (`--max-old-space-size=704`
and `--max-semi-space-size=16` in its command), and
docker-compose.server.yml pins the app container's socket buffers at 64
KiB each way (`net.ipv4.tcp_wmem` and `net.ipv4.tcp_rmem` under
`sysctls`), which together keep the server inside a 1,024 MiB container
at every limit below. Keep both if you write your own compose file. The
server holds at most:

- 400 sockets, 8 for one session, 32 for one account and 16 from one
  address. Past any of them the next answers `429 too_many_sockets`, and
  the tab says either that Hoard is open in too many tabs or that too many
  people are connected.
- 64 HTTP connections. To admit another it closes, in this order, the
  longest idle one, one whose request's headers have not all arrived in 5
  seconds, or the oldest request of the address holding the most, and
  otherwise refuses the new one at once.
- 64 MiB of messages queued to sockets whose browsers stopped reading, 8
  MiB for one socket, 10 for one session and 12 for one address, closing
  the socket whose queue has not moved for longest inside a share that
  fills with `1013`, and 8
  MiB of answers waiting on slow HTTP readers, closing the connection
  holding the most.
- 22 connections to the database: the server's 10, the admin command's
  10, the one that holds the startup lock, and one the server opens the
  first time a write's commit goes unanswered, to read how it ended,
  which takes the place of the start's own connection once the server
  serves.
- 1,024 writes that change who reads what waiting their turn across the
  server, 16 MiB of them, and for one account 200 tasks and 2 MiB waiting
  in one campaign. Past them such a write answers `429 busy` with a
  retry. Writes that take access away have 512 of the places kept for
  them, and an account uses at most one kept place of each kind at a
  time, so no one account's burst fills them.
- Outbound, 8 connections to the egress proxy's strict port, 4 to its
  public port and 2 for email.

The 64 HTTP connections, the 8 MiB of answers and the 64 MiB of queued
messages write a warn line when they act, `server overload`, with `cap`
naming the limit: `http` (at most one line in 10 seconds), `answers` or
`queued`. A socket past one of the socket caps is refused with an info
line, `socket refused`, its `cap` naming it, and a share that fills
writes no line of its own: the closed socket's `socket closed` line says
`closedWith` `1013`.
A write whose commit went unanswered keeps its campaign's other work
waiting until the server has read how it ended, at most 10 seconds before
it ends that write's connection to the database, and writes a `commit
settled` info line with its `outcome`. When the outcome still can't be
read after 20 seconds, the line says `unknown`, and for a write to a whole
campaign, such as a removal or an archive, every socket of the campaign
closes, with a warn line, `sockets closed for a commit whose outcome is
unknown`. For a write to one page, only that page closes on every tab that
has it open, as busy, with a warn line, `pages closed for a commit whose
outcome is unknown`. The server goes on asking how that write ended, and
once a read finds it still running past those 10 seconds, it asks the
database to end the write's connection, if it could not ask before. The
database checks the connection still runs that write and then signals it,
two steps, and the server's next read tells how the write ended. It
follows a campaign's writes one at a time, so a second write whose outcome
is unknown waits for the first, and its page can stay busy longer. Until
it knows, the page answers busy to anyone who can read it. Once it knows it writes a second `commit settled`
line with `late` true and reads again what the write could have changed,
and the tabs connect again, or open the page again, and read what the
database holds. Several such lines mean the database is unreachable or
overloaded.
Each campaign with open tabs has its members read again once a minute,
each at a time of its own. A read that fails writes a warn
line, `membership check failed, reading again`, and tries once more 10
seconds later. When that fails too, or when the read after a change of
access fails, an error line, `membership recheck failed`, says that
campaign's tabs were closed so they connect again, or with a page named,
the tabs that had that page open. Several in a row mean
the database is overloaded or unreachable.
Image uploads also answer `503 busy` with a retry while the container's
memory the kernel cannot reclaim passes 574 MiB, so a decode never runs
the container out of memory.

## Backups

A backup holds the database and every image file its rows name, so the
two always restore together. Until the nightly backup service of the
backups milestone comes, it runs when you run it: before each update, and
as often as you want to be able to go back to. It can run while the site
is in use:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm backup
```

Its dump holds a share lock on every table until it ends, so a schema run
waits for it, and the site's requests wait behind that. Each start of
`hoard` and each admin command without `--no-schema` runs the schema when
the schema, its grants or the app's role changed since its last run, so
restart nothing and run no admin command while a backup runs.

Each run builds its image first, as below, and `--progress quiet` keeps
that build's progress out of what the run prints. With it the run prints
one line with the backup's name, such as
`backup hoard-2026-12-14-090000-abcd1234: good, 52431 byte dump, 3 image files copied`.
A run that fails says what failed in its last line, such as `partial: 1 of
24 listed image files are not in the copy`, and exits with 1. Run it again.
`A backup or a restore is running.` means another run holds the volume.
`The backups volume's lock can't be made or read.` means the volume, or
its `.lock`, is not the app user's, UID 1000.

A backup never copies a file over its copy, which every backup shares.
An image's files never change, so a file at another length than its
copy means one of the two is damaged. Each is a WebP file whose header
holds its own length, so a file cut short or grown no longer matches its
header. The run names the first 10 such files, at their place or in the
image trash, each with which side is damaged, such as `at another length
than its copy, the file damaged and the copy whole`, or which cannot be
read, and ends with
`failed: 2 listed image files are at another length than their copy`.
As with a missing file, no backup is good until each one is settled. Set
them aside, as the app's user, which finds every such file, past the 10
named:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint sh restore /backup/backup-images.sh set-aside
```

It holds the volume's lock, as a backup does, and can run while the
site is in use. Where the file is damaged and its copy whole, it moves
the file into a folder of its own under `set-aside/` on the image
volume, named for the time it ran, and puts the copy in its place. A
file in the trash goes aside alone, since nothing goes back into the
trash. It leaves every other pair as it is, named with which side is
damaged, such as `and its copy stay as they are: the copy damaged and
the file whole`, says how many stay and exits with 1. A pair at its
place keeps every backup from being good until it is settled. A pair in
the trash does not, since no new backup lists a deleted image. A side
it cannot read is named so, such as `the copy cannot be read`, never
damaged, and the pair counts as one that could not be set aside: make
each file the app user's, UID 1000, readable by it, then set aside
again. It deletes nothing. Then back up again.

A damaged copy of a whole file, as a failing disk can leave, is replaced
by deleting it while holding the volume's lock, then backing up again,
which copies the file from its place. Replace the path with the one
named, after `/backups/images/`:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint flock backup /backups/.lock rm /backups/images/campaigns/6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30/0d/0d4e8b21-5a7c-4f3e-9b16-2c8a7e5d1f04-full-v2.webp
```

Every backup shares the copy, so each older backup that lists the file
gets the new copy too. A file in the trash is in no new backup, so
deleting its copy would give up every older backup that lists it. Copy
the file in the trash over its damaged copy instead, while holding the
volume's lock. Replace the day and the path with the ones named, the
path after `/backups/images/` the same as after the day:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint flock backup /backups/.lock cp /data/images/trash/2026-12-14/campaigns/6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30/0d/0d4e8b21-5a7c-4f3e-9b16-2c8a7e5d1f04-full-v2.webp /backups/images/campaigns/6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30/0d/0d4e8b21-5a7c-4f3e-9b16-2c8a7e5d1f04-full-v2.webp
```

Then set aside again, which reads both and finds nothing to name. When
both sides are whole, nothing tells which is right, so replace the copy,
which keeps the picture the site shows. When both are damaged, the
picture is lost: replace the copy, so backups are good again, and add
the picture to its page again.

To put a file it set aside back, which makes every backup refuse it again
until its copy is replaced, move it while holding the volume's lock.
Replace the folder and the path with the ones it named:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint flock restore /backups/.lock mv /data/images/set-aside/2026-12-14-090000.abcd12/campaigns/6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30/0d/0d4e8b21-5a7c-4f3e-9b16-2c8a7e5d1f04-full-v2.webp /data/images/campaigns/6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30/0d/0d4e8b21-5a7c-4f3e-9b16-2c8a7e5d1f04-full-v2.webp
```

Once a backup is good and setting aside again says `No image file is at
another length than its copy.`, which reads the files themselves rather
than a browser's cached picture, delete what it set aside:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint rm restore -rf /data/images/set-aside
```

The `backup` service runs `docker/backup-images.sh` in the postgres image
the stack pins, with one folder added by `docker/backup.Dockerfile`. Each
run builds that image first, from Docker's cache when nothing changed, so
`pg_dump` matches the database exactly, even after an update moves the
pin. It reaches postgres and nothing else, with a read-only root and no
capabilities, reads the image volume through a read-only mount and never
receives `SECRET_KEY`. It runs as the app's user, UID 1000, since only
that user can read the images. Neither it nor `restore` starts with
`up`. Each run writes to the `hoard-backups` volume, every file readable
by that user alone:

- `<name>.dump`, the whole database, read back whole before it counts. It
  leaves out the rows of signed-in devices, email links and rate counts,
  which a restore must never bring back, and large objects, which the app
  never makes. A restore deletes any the database holds. It names no
  compression method, so it restores onto any Postgres 17, with or
  without lz4. The restore writes each long value with lz4 where the
  server has it, and on a server without lz4 a hide runs slower.
- `<name>.files`, the image files the dump's rows name: each image's full
  file, its phone file when it has one, and its small file.
- `images/`, a copy of each of those files, taken from its place or, for
  an image deleted after the dump, from the image trash, where its files
  wait 48 to 72 hours (see [Images](#images)). Backups share the copies,
  so each file is copied once.
- `<name>.deleted`, the ID of every account deleted so far, from the
  database, the image volume's `deleted-accounts` file and every list
  already on the volume. A restore deletes each of those accounts again.
  Each list is read whenever a backup or a restore runs, and one that is
  gone, unreadable, or shorter than its completion record counts stops
  both, with words that name it.
- `<name>.good`, the completion record, written last, only when every
  listed file was copied whole and the dump and both lists are on disk. A
  backup without one is no backup: the next run deletes its dump and file
  list, and folds its list of deleted accounts, if it has one, into its
  own.

While it runs, its working lists sit in a folder named `.work.` and a few
letters on the volume, which it deletes at its end, as the next run does
after a run that stopped. A file listed but found nowhere, as one the
trash emptied early under the disk floor, leaves the run partial, and the
next run takes the images as they are then. Backups stay until you delete
them: keeping the newest ones and deleting the rest comes with the nightly
service. To see them:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint ls backup -la /backups
```

To delete one, delete its completion record first, then its dump and file
list, all while holding the volume's lock, so no run reads them half gone.
Replace the name with the backup's:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint flock backup /backups/.lock rm /backups/hoard-2026-12-14-090000-abcd1234.good /backups/hoard-2026-12-14-090000-abcd1234.dump /backups/hoard-2026-12-14-090000-abcd1234.files
```

Leave its `.deleted` list: the next good backup folds it into its own and
then deletes it. Never delete a `.deleted` list while its `.good` is there,
which stops every backup and restore until it is back. Put it back from an
encrypted copy of the backups. Do not delete that backup's `.good` to get
past it while restoring onto a lost database or image volume: there the
list may be the only record of an account deleted after an older backup,
and a restore without it brings that account back. Only while the
server's own database and image volume are in place, which record every
deleted account themselves, may that `.good` go too, followed at once by
a backup, whose new list then holds every ID again. Never delete anything
under `images/`, which the backups share.

### Encrypt every copy that leaves the server

The backups live on the same disk as everything else, so a failing disk
takes them too. Copy them somewhere else now and then. The backups hold
every account's email address and password hash, every page and every
image, so encrypt the copy before it leaves the server, with a passphrase
kept apart from it:

```bash
docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm -T --entrypoint flock backup -s /backups/.lock tar -C /backups --exclude='*.part' --exclude=./.lock --exclude='./.work.*' -cf - . | gpg --symmetric --cipher-algo AES256 --output hoard-backups-$(date +%F).tar.gpg
```

The copy holds the volume's lock, so it waits for a backup or a restore
that is running, and none starts until it ends. Keep `--progress quiet`:
without it, compose writes the progress of the image build it runs first
into the archive, and the copy can't be read back. `gpg` asks for the
passphrase twice. Move the file off the server, for example with `scp`
from another machine, then delete it here. To put such a copy back onto
the backups volume, on this server or a new one, also while holding the
lock:

```bash
gpg --decrypt hoard-backups-2026-12-14.tar.gpg | docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm -T --entrypoint flock backup /backups/.lock tar -C /backups -xf -
```

## Restoring a backup

A restore puts the database back as a backup's dump holds it, with every
image file its rows name, and then deletes again each account deleted
since. On a new server, first deploy as usual and wait until `hoard`
shows `(healthy)`, which makes the image volume the app's, then put the
copy onto the backups volume as [the step above](#encrypt-every-copy-that-leaves-the-server)
shows. Then, in this order:

1. Stop the app, so nothing writes while the database is replaced:

   ```bash
   docker compose -f docker-compose.server.yml stop hoard
   ```

   Run no admin command from here until step 4 is done. A deletion made
   meanwhile could miss the records the restore reads.

2. List the good backups, oldest first:

   ```bash
   docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm restore
   ```

3. Restore one. Replace the name with the backup's:

   ```bash
   docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm restore hoard-2026-12-14-090000-abcd1234
   ```

   Before it changes anything it checks that the backup is good, that its
   file list matches its completion record and its dump, that every list
   of deleted accounts on the volume can be read whole and holds as many
   IDs as its record counts, that every image file it lists is on the
   backups volume, that `hoard` is stopped and nothing is connected to the
   database, and refuses with words otherwise. It takes `hoard` as running
   while that name gives an address on the database's network, so
   `The hoard service is still running.` means the service, not another
   machine of that name. It merges the deleted accounts' IDs in its own
   16 MiB `/tmp`, which holds about 450,000 accounts deleted, however many
   backups list them, and refuses when they don't fit. Then it marks the
   restore unfinished, with `restore-pending` on the image volume and a
   row in the database, so the server refuses to start from then until
   step 4 is done. It restores the database in one transaction, which
   replaces everything the database held, so a backup taken before an
   update restores onto the database the update set up, and step 4 brings
   it to the build that runs it. It puts each image file back where its
   row expects it, as the app's user, never in the trash and never over a
   file already there. Once every file is
   checked it writes into `restore-pending` that it reached its end, and
   ends with `Restored ...` and the command for step 4. If it stops before
   that, run it again: step 4 refuses a restore that did not reach its
   end, with words that say to run it again.

   When the database step fails, as `The database restore failed` says,
   the database is as it was, but for its large objects, which the app
   never makes and the restore deletes first. The only way on is to fix
   what the lines above it name, such as a full disk, and run the restore
   again. The server never starts on a database that was not restored. The
   restore deletes large objects a thousand at a time, until a round
   deletes fewer, in at most as many rounds as it counted thousands and
   two more. If something connected to the
   database keeps making them past that, it stops with `Something kept
   making large objects`, restores nothing else, and asks you to stop
   whatever is connected and run it again. When the
   image files fail, it names the first 10 that are not in place, each as
   missing or at another length than its copy. It never writes over a
   file already at its place, so it lists every one at another length in
   `restore-other-length` on the image volume. To read the list:

   ```bash
   docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint cat restore /data/images/restore-other-length
   ```

   Set them aside, which puts a whole copy in place of each damaged file,
   as [Backups](#backups) says, then run the restore again:

   ```bash
   docker compose --progress quiet -f docker-compose.server.yml --profile backup run --rm --entrypoint sh restore /backup/backup-images.sh set-aside
   ```

   If some files fail each time, step 4 with `--images-missing` finishes
   without them.

4. Finish the restore. It runs in a container of its own, at a terminal:

   ```bash
   docker compose -f docker-compose.server.yml run --rm hoard node server/admin.ts finish-restore
   ```

   While a server still runs on the database it refuses at once with "Another
   Raccoon Hoard server is running on this database.", changing nothing:
   stop `hoard` first. Until it is done, no server starts. If it loses the
   database connection that keeps a server from starting, it stops at once
   with "finish-restore lost the database connection that keeps a server
   from starting, so it stopped before it was done." Run it again: what it
   had not committed was undone, and the restore still waits for it.

   It applies the whole schema, even where a start would skip it, then in
   one transaction signs out every device, deletes every unused email link,
   revokes every campaign invite and sign-up invite, and deletes again each
   account deleted since the backup, read from the database's record and
   the image volume's `deleted-accounts` file. A campaign whose only DMs
   were such accounts and that has no other member goes with them. One that
   has other members is your choice: it prints the campaign and its
   members, and asks you to type `delete`, or the account ID of the member
   to make its DM. It never makes anyone a DM unasked, since a DM reads
   every DM page. Without a terminal it prints those campaigns, changes
   nothing and exits with 2, and you run it again with a choice for each:

   ```bash
   docker compose -f docker-compose.server.yml run --rm -T hoard node server/admin.ts finish-restore --hand 6f1c2a9e-0b7d-4c55-9a43-2e8d5b1f7c30=0d4e8b21-5a7c-4f3e-9b16-2c8a7e5d1f04 --delete 1b9e7c3d-2f4a-4e6b-8c5d-7a3f9e1b2c46
   ```

   A choice that changes nothing, such as a member's ID that is not one of
   the campaign's members, refuses the whole run with words. It prints the
   sign-up mode the backup brought back, which may be more open than the
   one you left: change it with `signup-mode`, as
   [Open sign-up](#open-sign-up) shows, if it should not be. It ends with
   `The restore is finished.` and writes `restore finished` to stderr with
   the counts and the campaigns it deleted or handed over.

   A restore whose database is back but whose image files failed each
   time can be finished without them. This does everything above, deletes
   every account deleted since the backup, and prints how many image files
   are still missing:

   ```bash
   docker compose -f docker-compose.server.yml run --rm hoard node server/admin.ts finish-restore --images-missing
   ```

   It refuses any restore whose database is not back, and one that put
   every file back, which needs no flag. Before you run it, set aside
   every file at another length than its copy, as step 3 shows: a backup
   refuses while one is left, since it never copies a file over its copy.

   The start of an ID in the image volume's `deleted-accounts` file, which
   a write cut short by a full disk leaves, is left out, with `deleted
   accounts file torn` at warn. The database's record took that account's
   ID when it was deleted.

5. Start the app:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

Until step 4 is done, the server stops at its start with `boot failed`
and the words "A restore is not finished, so the server will not start",
naming the command. A restore that stops partway leaves the database as
it was or as the dump holds it, never between, and the marks in place:
run the restore again, then finish it.

What a restore rolls back: members, roles, audiences, pages, images,
passwords, links to a sign-in provider, email addresses and the sign-up
mode return to the moment of the backup's dump. So a link removed since
then is there again, until its person unlinks it or you print them a
`reset-link`. Everyone signs in again, and anyone who changed a
password or an email address since the backup changes it again. Every
invite is revoked, so DMs make new ones. Ask each campaign's DMs to check
its members and shared pages before play. A campaign the restore deleted
is still in the backup. One gap stays: an account deleted after the
newest backup comes back when the database and the image volume are both
lost, since both of its records went with them. When the server's log
shows `deleted account not recorded`, a deletion missed the image volume's
file, so the database alone holds it: run a backup then, so a list on the
backups volume holds it too.

## Turnstile

With Cloudflare Turnstile keys, the server asks for Cloudflare's check
that a visitor is a person in three places: open sign-up without an
invite, each sign-in to an email address that 10 sign-ins have failed for
in the last hour, from any client address, and each campaign invite code
typed on **Join**, or used to sign up, once the server has refused 1,000
codes in the last hour (see [Campaigns](#campaigns)). An address with no account is
asked the same way, so the check tells nobody which addresses have
accounts, and it never locks an account: the right password and a solved
check always sign in. Devices already signed in never see it at sign-in,
but past that count a code typed on **Join** asks every device, signed in
or not. **Forgot password**, campaign invite links and sign-ups from an
invite's link never ask.

1. In Cloudflare's dashboard, add a Turnstile widget for the host of
   `PUBLIC_ORIGIN`, such as `hoard.example.com`. A production server counts
   a check only when Cloudflare reports it solved on that host.
2. Set both keys in `.env`:

   ```bash
   TURNSTILE_SITE_KEY=<the widget's site key>
   TURNSTILE_SECRET=<the widget's secret key>
   ```

   Set both or neither: the server refuses to start with one alone.
3. Recreate the containers, which also lets the egress proxy reach
   `challenges.cloudflare.com`:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

   With sign-up open, **Sign up** now shows the check under its email
   field.

The check fails closed. When the server cannot reach Cloudflare, a sign-up
or sign-in that needs it is refused with "The check that keeps out bots
isn't answering. Try again in a minute.", and the server's log writes
`turnstile unavailable` at warn. The log notes a refused sign-in check as
`sign-in failed` with `reason: "challenge_failed"`, and never the check's
token. `docker compose -f docker-compose.server.yml logs egress` lists
each call to `challenges.cloudflare.com`.

Each visitor shown the check loads Cloudflare's script and talks to
Cloudflare, so Cloudflare sees them. Visitors who are never asked load
nothing from Cloudflare. The server's own check sends Cloudflare the
visitor's address only with `TRUST_CF_CONNECTING_IP=1`. Without it the
server sees only its front end's address, so it sends none.

## Breached passwords

With `PWNED_PASSWORDS=1`, every new password, at sign-up, a reset or a
password change, is also checked against the Pwned Passwords range API,
and one that has appeared in a known data breach is refused with "That
password has turned up in a data breach. Pick another." Only the first 5
characters of the password's SHA-1 hash leave the server, and the API
pads its answer, so it never learns the password or which of its hashes
the server looked for. It is off by default.

1. Set it in `.env`:

   ```bash
   PWNED_PASSWORDS=1
   ```

2. Recreate the containers, which also lets the egress proxy reach
   `api.pwnedpasswords.com`:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

The check is an extra on top of the length, common-password and personal
rules. When the API does not answer within 5 seconds, or answers with
anything but its range rows, the password is taken and the server's log writes `breach check unavailable` at warn, so
an outage never stops sign-ups, resets or password changes. Neither the
password nor its hash reaches the log.

## Password resets

On a server with SMTP settings, **Forgot password** emails a link that
works for 30 minutes to an address with an account, and nothing to one
without. Completing a reset signs out every device and unlinks the sign-in
provider, if the account was linked, and the account's address gets an
email saying so.

Without SMTP settings, **Forgot password** says to ask you. Print a link
with `reset-link` (see [The admin command](#the-admin-command)) and give
it to the person:

```bash
docker compose -f docker-compose.server.yml exec hoard node server/admin.ts reset-link bree@example.com
```

It prints `A link that sets a new password for bree@example.com, for 24
hours. Every device is signed out when it is used:`, then the link. A server that gains SMTP settings later keeps its
accounts, and each one is asked to confirm its address with a banner
until it does.

When somebody else gets into an account, take it back for its person with
`recover`. First look at the address that `accounts` shows for it. When it
isn't the person's own any longer, give the command that address, then the
person's own:

```bash
docker compose -f docker-compose.server.yml exec hoard node server/admin.ts recover changed@example.net bree@example.com
```

When it still is the person's own, that address is enough:

```bash
docker compose -f docker-compose.server.yml exec hoard node server/admin.ts recover bree@example.com
```

Both end every way in that the account has, and print a link that sets a
new password. Send the link to the person at their own address or in
person. A `reset-link` isn't enough here, since whoever is in the account
can change it and so end that link before it is used.

A new address counts at once, and no mail goes to it or to the old one.
You vouch that it is the person's, so check it with them. On a server
that sends email, the person confirms it from the banner before they
start a campaign, make an invite or join a campaign. An address that
another account uses is refused, and nothing changes. When the person
made that account themselves meanwhile, delete it first with
`delete-account`, or keep it and delete the old one instead.

Without a new address, on a server that sends email and takes passwords,
whoever reads the mail at the account's address can still get in with
**Forgot password**, and the mail that says the link was used goes there
too. The command says so. For an account that nobody wants,
`delete-account` is the other way.

## Email changes

A person changes their account's address on the Account page, with
their current password, or with a fresh sign-in at the provider where the
account has none (see
[Changes that ask for a fresh sign-in](#changes-that-ask-for-a-fresh-sign-in)). On a server with SMTP settings, the new address
gets a link, and the account moves only when **Confirm** on that link is
tapped. The link works for 24 hours while the device that asked stays
signed in, and a newer request, a password change or a reset stops it.
Once the account moves, every device but the one that asked is signed
out, and the old address gets an email saying the address changed. An
address that already has an account gets an email saying it cannot be
used instead, and the page answers the same either way. Each account can
ask for 5 emails an hour of its own, confirmation links and email changes
together.

Without SMTP settings, the change is made at once, the new address is
unconfirmed, and every other device is signed out. Such a server cannot
hide whether an address already has an account, so the page says so,
only after the current password, and each such answer counts against the
address's sign-in limits as a wrong password does (see
[Sign-in limits](#sign-in-limits)).

With the admin command, only `recover` changes an address, for an account
that somebody else got into (see [Password resets](#password-resets)).
`accounts` shows the address an account uses now, and `reset-link`,
`sign-out`, `recover` and `delete-account` take it. The server's log notes `email change requested`
and `email changed` with the account's ID, never an address.

## Single sign-on

People can sign in with one OpenID Connect provider of yours, such as
Authelia, Pocket ID, authentik, Keycloak or Google, beside their password
or in place of it. It is off until `OIDC_ISSUER` is set. A person who has
an account links it once on the Account page, and an invite makes a new
account with the provider as it does with a password.

| Setting | Value |
| --- | --- |
| `OIDC_ISSUER` | the provider's issuer, exactly as the provider writes it, a `/` at its end included, such as `https://auth.example.com`. An `https://` address on port 443 with a certificate from a public authority |
| `OIDC_CLIENT_ID` | the client's ID at the provider |
| `OIDC_CLIENT_SECRET` | the client's secret. Leave it out for a public client, which proves itself with PKCE alone |
| `OIDC_CLIENT_SECRET_FILE` | in place of `OIDC_CLIENT_SECRET`, never beside it, the path inside the `hoard` container of a file that holds the secret, which you mount there yourself |
| `OIDC_PROVIDER_NAME` | what the buttons call the provider, 1 to 40 characters. The issuer's host by default |
| `OIDC_AUTO_CREATE` | `true` lets a person with no invite make an account with the provider, while `signup-mode` isn't `closed`. `false` by default |
| `OIDC_PASSWORD_LOGIN` | `false` leaves the provider as the only way in (see [Turning passwords off](#turning-passwords-off)). `true` by default |
| `OIDC_HOSTS` | up to 8 other hosts the provider's endpoints use, with commas between them. Google needs `oauth2.googleapis.com,www.googleapis.com,openidconnect.googleapis.com` |
| `OIDC_ADDRESS` | the issuer host's private IPv4 address, for a provider on your own network or on this host |

Without `OIDC_ISSUER` the others wait unread, but for
`OIDC_PASSWORD_LOGIN=false`, which stops the start, since nobody could
sign in.

**Whoever runs the provider can enter every linked account.** So can
anyone who gets into a person's account there. Before you turn it on,
check two things at the provider:

- **Each person's `sub` must stay theirs.** Hoard knows a person by the
  issuer and that ID alone, so whoever gets the same `sub` later gets the
  account. Use the provider's random ID, not a username or an email
  address, and don't delete the provider's database while accounts are
  linked to it.
- **An address it calls verified must be one.** A new account gets its
  address from the provider with no email of Hoard's own, so a provider
  that lets people type any address and marks it verified lets one of them
  make an account under somebody else's. An address that already has an
  account here is refused, and never opens that account.

### Turning it on

1. Make a client for Hoard at the provider, with the authorization code
   flow, PKCE with `S256`, the scopes `openid profile email`, and this
   redirect address, which is your `PUBLIC_ORIGIN` with the path added:

   ```
   https://hoard.example.com/api/sso/callback
   ```

   Limit the client to the people who may use Hoard, if the provider
   can, above all before you set `OIDC_AUTO_CREATE=true` with a provider
   anyone can join, such as Google.

2. Set the provider in `.env`:

   ```bash
   OIDC_ISSUER=https://auth.example.com
   OIDC_CLIENT_ID=hoard
   OIDC_CLIENT_SECRET=...
   OIDC_PROVIDER_NAME=Authelia
   ```

3. For a provider on your own network or on this host, also do the steps
   under [A provider on your network](#a-provider-on-your-network).

4. Recreate the containers, so the app and the egress proxy both read the
   settings:

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

   `hoard` and `egress` should show `(healthy)` in
   `docker compose -f docker-compose.server.yml ps` within about 30
   seconds, and Sign in should show **Sign in with Authelia** above the
   password form. When either keeps restarting,
   `docker compose -f docker-compose.server.yml logs hoard egress` names
   the setting it refused.

5. Sign in with your password, open **Account**, and link your own
   account under **Single sign-on**. Then sign out and sign in with the
   provider. When that fails, the server's log says why (see
   [When a sign-in fails](#when-a-sign-in-fails)).

### A provider on your network

The egress proxy refuses every private address, and its DNS is
Cloudflare's `1.1.1.1`, which knows no name of your network. `OIDC_ADDRESS`
is the one exception: it tells the proxy where the issuer's host is, and
lets it through to that host at that address on port 443, for the sign-in
provider alone. It takes an address in `10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16` or `100.64.0.0/10`. With a reverse proxy in front of the
provider, that is the reverse proxy's address, and its certificate must be
from a public authority.

```bash
OIDC_ISSUER=https://auth.example.com
OIDC_ADDRESS=192.168.1.20
```

The host's firewall rules under
[Images by address](#images-by-address) drop that traffic too, so accept
it ahead of them. Put your address in place of `192.168.1.20`:

```bash
sudo iptables -I INPUT 1 -i br-hoard-egress -p tcp -m conntrack --ctorigdst 192.168.1.20 --ctorigdstport 443 -j ACCEPT
sudo iptables -I DOCKER-USER 1 -i br-hoard-egress -p tcp -m conntrack --ctorigdst 192.168.1.20 --ctorigdstport 443 -j ACCEPT
sudo netfilter-persistent save
```

The first covers a provider or a reverse proxy that runs on this host
itself, and the second one on your network or in a container of this
host. They work only ahead of the rules that drop, so add them after
those. Both name the address and port the proxy asked for
(`--ctorigdst`), since Docker rewrites them on the way to a published
port. Under Docker's nftables backend, keep the `INPUT` line and put the
other at the start of the table's chain:

```bash
sudo nft insert rule inet hoard_egress forward iifname "br-hoard-egress" ct original ip daddr 192.168.1.20 ct original proto-dst 443 accept
```

`netfilter-persistent` doesn't save that table. So put the line's rule
into the host's own nftables configuration as well, ahead of the two that
drop, or the provider can't be reached after the next reboot.

Never accept a public address here. Images by address reach whatever a
public address you accept leads to, and a private one gives them nothing,
since the proxy's image port refuses private addresses by itself.

To check the way, ask the proxy for the provider from the app's
container. It should print `200`:

```bash
docker compose -f docker-compose.server.yml exec hoard node -e '
const { ProxyAgent, request } = require("undici");
request(process.env.OIDC_ISSUER.replace(/\/$/, "") + "/.well-known/openid-configuration", { dispatcher: new ProxyAgent(process.env.EGRESS_STRICT_PROXY) }).then((r) => r.statusCode, (e) => e.message).then((said) => { console.log(said); process.exit(); });'
```

`Proxy response (403)` means the egress proxy refused, so `OIDC_ADDRESS`
or `OIDC_HOSTS` is missing or didn't reach it: recreate the containers.
`Proxy response (503)` or no answer means the proxy asked and got nothing,
so look at the firewall rules and the address.

### Turning passwords off

`OIDC_PASSWORD_LOGIN=false` turns off Sign in, Sign up and **Forgot
password** with a password. Everyone signs in with the provider, and an
invite makes an account with it.

1. Ask everyone to link their account first. The `accounts` command shows
   who has a password and who is linked:

   ```bash
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts accounts
   ```

2. Set it in `.env`, and recreate the containers:

   ```bash
   OIDC_PASSWORD_LOGIN=false
   ```

   ```bash
   docker compose -f docker-compose.server.yml up -d
   ```

   When some accounts now have no way in, the start writes one warn line,
   `accounts with no way to sign in`, with how many.

3. Print a `reset-link` for each person who isn't linked, or who lost
   their account at the provider. In this mode it is the one way in with a
   password: whoever opens it sets a new password, is signed in, and links
   the provider from there. It also removes a link the account already
   had. Send it to the person only at their own address or in person.

Devices that are signed in stay signed in.

### Changes that ask for a fresh sign-in

An account made with the provider has no password. To change its password
or email address, or to delete it, the person signs in at the provider
again, and Hoard checks that the sign-in is at most a minute old. While
passwords are off, every linked account can do the same in place of typing
its password. That check needs the provider to send `auth_time`:

| Provider | Sends `auth_time` |
| --- | --- |
| Authelia, from 4.38 | always |
| Pocket ID, from 2.10 | always |
| authentik, from 2023.10 | always |
| Keycloak | by default, through its `basic` client scope from version 25. Keep that scope on the client |
| Google | only for a published, verified app with the claim turned on, and it is the time of the old sign-in, since Google doesn't ask again. A person signs out at Google first |

This table and the next come from each provider's public source or
documentation in December 2026. None was tried with Hoard yet.

Where the provider sends none, the page says "Authelia didn't show a new
sign-in.", and an account with no password sets one through **Forgot
password** or a `reset-link` first. With passwords off you delete such an
account with `delete-account`. Hoard never makes such a change without
`auth_time`, or somebody at an open browser, signed in to Hoard and to
the provider, could change the account with one tap.

**Use another Authelia account**, under the question a new person gets,
asks the provider to let the person choose, which some don't know:

| Provider | **Use another ... account** |
| --- | --- |
| Google, Pocket ID from 2.7 | shows a choice of accounts |
| Authelia from 4.38.16, authentik, Keycloak | may ask for a new sign-in, or go straight back as the same person, whom the page then tells to sign out at the provider first |
| Authelia before 4.38.16, Pocket ID 2.6 | refuses it, so that button alone ends in "Signing in with Authelia didn't work." |

### When a sign-in fails

The page says that signing in didn't work, and the server's log has a line
`sso failed` with the reason. It never holds a name, an address, a code or
a token.

| `reason` | What to do |
| --- | --- |
| `unreachable` | the provider didn't answer. `cause` says why: `proxy_refused_403` is the egress proxy's refusal, so see [A provider on your network](#a-provider-on-your-network), and recreate the containers when the settings changed. `proxy_refused_503`, `TimeoutError` or a certificate's error is the way to the provider or the provider itself |
| `wrong_discovery_issuer` | set `OIDC_ISSUER` to the `providerIssuer` in the line, exactly |
| `bad_discovery` | `OIDC_ISSUER` with `/.well-known/openid-configuration` added isn't a provider's document. Open it in a browser |
| `endpoint_refused` | add each of the line's `hosts` to `OIDC_HOSTS`, if it is the provider's |
| `code_refused` | the client's ID, secret or redirect address differs from the provider's, or the client may not use the authorization code flow with PKCE |
| `provider_error` | the provider refused the request. Its own log says why |
| `no_pkce`, `no_client_auth`, `bad_algorithm` | the provider or its client offers no PKCE with `S256`, no `client_secret_basic` or `client_secret_post`, or signs with a method Hoard refuses, such as `HS256` or `none`. Use `RS256` or `ES256` |
| `no_auth_time`, `stale_auth_time`, `future_auth_time` | a change that asks for a fresh sign-in got none. See the table above, and check both servers' clocks |
| `token_expired`, `token_in_future` | the clocks of the two servers are more than a minute apart |
| `wrong_person` | a person confirmed a change as somebody else at the provider than the one linked. It comes with the account's ID, and needs nothing from you |
| `cancelled` | the person said no at the provider |
| any other | the provider's answer broke a rule of OpenID Connect, so nobody was signed in. When it keeps coming back, check that nothing between the two servers changes the answers |

One address can begin 60 trips to the provider an hour and finish 60, 10
of them in 10 seconds, beside the 30 sign-ins an hour under
[Sign-in limits](#sign-in-limits).

### When somebody leaves, or the provider changes

- **Removing a person at the provider** stops their next sign-in with it,
  not the devices that are signed in to Hoard. Sign those out too:

  ```bash
  docker compose -f docker-compose.server.yml exec hoard node server/admin.ts sign-out bree@example.com
  ```

  While passwords are on, a password they have still works, as `accounts`
  shows, and **Forgot password** can set one. To keep somebody out for
  good, delete the account with `delete-account`.

- **Somebody made an account under another person's address**, which a
  provider that calls a typed address verified allows: give it to that
  person with `recover` (see [Password resets](#password-resets)), or
  delete it with `delete-account` if nobody wants it.

- **Turning single sign-on off** keeps the links for later. An account
  with no password then can't sign in until it sets one, with **Forgot
  password** where the server sends email or with a `reset-link`, and
  each start logs how many can't. Unset `OIDC_PASSWORD_LOGIN` with
  `OIDC_ISSUER`, since the server refuses to start with neither way in.
- **Another provider, or another `OIDC_ISSUER`**, knows nobody yet. When
  passwords are off, turn them on before you change it, with
  `OIDC_PASSWORD_LOGIN=true`, and off again once people have linked the new
  one. Otherwise each person needs a `reset-link`, and so do you. A person
  signs in with their password, or sets one with **Forgot password** or a
  `reset-link` where they have none, and links the new one, which replaces
  the link to the old. Links nobody replaced count again if you go back to
  the old issuer.
- **A provider whose people got new IDs**, as after it was rebuilt, needs
  every link removed, or an ID used again would open somebody else's
  account. Stop the app first, so that no sign-in under way at the old
  provider can end after this. Then end those sign-ins and remove every
  link, which can't be undone but by a restore:

  ```bash
  docker compose -f docker-compose.server.yml stop hoard
  docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -c 'delete from sso_flows' -c 'delete from sso_identities'
  ```

  Start the app again once the rebuilt provider is there:

  ```bash
  docker compose -f docker-compose.server.yml up -d
  ```

  The second command prints `DELETE` with a number for each. People then
  get in and link again as with another provider, so turn passwords on
  before you start the app here too. None of this signs anybody out, since
  the old provider let the right people in. To sign out every device of
  everybody as well:

  ```bash
  docker compose -f docker-compose.server.yml exec postgres psql -U hoard -d hoard -c 'delete from auth_sessions'
  ```

## Sign-in limits

The limits count per client address, with an IPv6 /64 counted as one
address, and they live in the database, so a restart resets nothing:

- After 20 wrong passwords in 10 minutes from one address, each new try
  from that address waits longer than the last, up to 15 minutes. The
  delay belongs to the address, not the account, so a stranger guessing
  from their own address never locks anyone else out.
- One address can try to sign in 100 times an hour and sign in 30 times an
  hour, and invites make at most 30 accounts an hour from one address.
  Signing in with the provider of [Single sign-on](#single-sign-on) counts
  among the 30.
- The server checks at most 2 passwords at once, with 8 more waiting, and
  answers the rest with "The server is busy".

Without Turnstile, these limits and that queue are the only bound on
someone guessing one account's password from many networks at once, about
80 guesses an hour from each. So a long password matters: every password
has at least 15 characters, and the suggested five words have about 51
bits of randomness. With Turnstile (see [Turnstile](#turnstile)), every
guess after an address's tenth failure in an hour also needs a solved
check.

**People who share an address share its limits.** Everyone behind one
address counts as one client: a household, an office, a phone network
that puts many customers behind one address, and, behind a reverse proxy
or tunnel with `TRUST_CF_CONNECTING_IP=0`, every visitor to the site, since
every request then reaches the app from the proxy's own address. For them,
20 wrong passwords from any one of them in 10 minutes slow sign-in for all
of them, and with it every password change, email change and **Delete
account**, which check the current password under the same count. Someone who keeps
guessing keeps them waiting, up to 15 minutes at a time. Their signed-out
page loads share 120 requests a minute too. Devices already signed in
stay signed in.

The same holds for live connections: every visitor's tabs count against
the 16 sockets and the 12 MiB of queued messages one address may hold, so
behind a proxy with the setting at `0` the whole site shares 16 sockets
and 12 MiB. The 17th tab says too many people are connected, and when the
12 MiB fill, the socket whose queue has not moved for longest closes and
reconnects, whichever visitor's tab it is. The first refusal by the 16 writes one
warn line naming `TRUST_CF_CONNECTING_IP`.

So set `TRUST_CF_CONNECTING_IP=1` in `.env` when the front end overwrites
`CF-Connecting-IP` with the visitor's address, as Cloudflare does, and
leave it at `0` otherwise, since a front end that passes the header on
lets anyone claim any address. At `0`, the first request that carries the
header writes one warn line to the server's log, `CF-Connecting-IP
ignored`, with `setting: "TRUST_CF_CONNECTING_IP"`. Behind Cloudflare
every request carries it, so that line means the setting should be `1`.
