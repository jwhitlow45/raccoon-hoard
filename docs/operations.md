# Operations

Running a Raccoon Hoard server day to day: the admin command, the
owner's first account and the sign-in limits. The commands here are written for a server that
builds its own image, with `-f docker-compose.server.yml`.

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
| `signup-mode closed` | only a sign-up invite from this command makes an account. Campaign invites, which arrive with campaigns, will take existing accounts only, so until then `closed` works as `invite` does |
| `signup-mode open` | anyone who reaches the site can make an account. It needs email, so a server without SMTP settings refuses it |
| `accounts` | every account, one per line: its ID, email address, display name, when it was made, when its address was confirmed, its signed-in devices and its last use |
| `sign-out <email>` | signs out every device of the account that uses that address |
| `delete-account <email>` | deletes the account that uses that address, with its signed-in devices, once you type the address again. It can't be undone, and it needs no password, so it is how you remove a spam or abandoned account |

A display name or note that holds control characters prints them as
escapes such as `\u{1b}`, so text someone typed cannot change your
terminal.

Each command that changes something also writes one line to stderr, with
IDs only and never a link, an address or a name, for example
`{"level":30,"time":...,"msg":"invite made","inviteId":"...","uses":1,"days":7}`.
The command runs in a process of its own, so these lines reach your
terminal and not the server's log. Keep them if you want a record.

`--no-schema` before the command leaves the database schema as it is,
which the running server has already applied. A mistake in the command,
such as a bad flag or an address no account uses, exits with 2 and says
what was wrong. Any other failure exits with 1.

## The owner's first account

Sign-up is invite only on a new server, so the first account comes from an
invite you make yourself.

1. Make the invite:

   ```bash
   docker compose -f docker-compose.server.yml exec hoard node server/admin.ts invite --note "my account"
   ```

   It prints the invite's ID, then its link.
2. Open the link in your browser and sign up with your email address, a
   display name and a password. Signing up signs you in.
3. For each person you add, run `invite` again and send them its link, or
   make one link for a whole group with `--uses`.

## Sign-in limits

The limits count per client address, with an IPv6 /64 counted as one
address, and they live in the database, so a restart resets nothing:

- After 20 wrong passwords in 10 minutes from one address, each new try
  waits longer than the last, up to 15 minutes. Wrong passwords never lock
  an account, so nobody can keep its owner out by guessing.
- One address can try to sign in 100 times an hour and sign in 30 times an
  hour, and invites make at most 30 accounts an hour from one address.
- The server checks at most 2 passwords at once, with 8 more waiting, and
  answers the rest with "The server is busy".

These limits and that queue are the only bound on someone guessing one
account's password from many networks at once, about 80 guesses an hour
from each. So a long password matters: every password has at least 15
characters, and the suggested five words have about 51 bits of
randomness.

Behind a reverse proxy or tunnel, every request reaches the app from the
proxy's own address, so all of your users would share one set of limits.
Set `TRUST_CF_CONNECTING_IP=1` in `.env` when the front end overwrites
`CF-Connecting-IP` with the visitor's address, as Cloudflare does, and
leave it at `0` otherwise, since a front end that passes the header on
lets anyone claim any address.
