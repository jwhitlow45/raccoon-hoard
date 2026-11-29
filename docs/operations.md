# Operations

Running a Raccoon Hoard server day to day: the admin command and the
owner's first account. The commands here are written for a server that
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
