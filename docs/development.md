# Development

The checks a change must pass, the tests each change brings, the coding
standards, and the continuous integration policy. They apply from the
first commit of code, and most come from
[RaccoonVTT's](https://github.com/jwhitlow45/raccoon-vtt/blob/main/docs/development.md).

## Local development

You need Node 24.7 or later, Docker, and pnpm through corepack
(`corepack enable` once). `package.json` pins the pnpm version.

```bash
pnpm install
pnpm db:up                  # postgres in docker, on 127.0.0.1:5436
cp .env.example .env.local
pnpm dev                    # http://localhost:5180
```

`pnpm dev` runs the API server with `--watch` and Vite in one terminal. Vite
proxies `/api` and `/healthz` to the server, a campaign's live socket's
upgrade included, so the browser sees one origin, as it does in production. Each start runs the schema as the database's
owner when anything it sets up changed since its last whole run, then logs
in as the app's own role (`DATABASE_APP_ROLE`, by default
`<database>_app`), so there is no migration step. See
[operations.md](operations.md#the-databases-logins) for the role.

Images live in `data/images` under the app's folder unless `IMAGE_DIR` says
otherwise, and that folder belongs to one database. The server's orphan
sweep, an hour after each start and then weekly, moves to the image trash
the files there that no row of its own database names, and the hourly
cleanup empties the trash, so a server pointed at another database, such as
a branch's or a test's, needs an `IMAGE_DIR` of its own. The sweep skips
its run, with a warn line, when the database names none of the folder's
campaigns, but it takes a database that names some of them at its word.
The browser tests, the boot test and the randomized saves test give each
server a fresh folder.

The ports differ from RaccoonVTT's, so both apps can run on one machine.
Postgres listens on 5436, not the usual 5432 or RaccoonVTT's 5434, and
`HOARD_DB_PORT` overrides it. The API server listens on 3010 and Vite on
5180. `PORT` in `.env.local` moves the API server, and Vite's proxy follows
it.

| Command | What it does |
| --- | --- |
| `pnpm dev` | API server and Vite, with reload |
| `pnpm typecheck` | `tsc --noEmit` for the server and the client |
| `pnpm test` | unit tests (`*.test.ts`), core's included |
| `pnpm test:int` | integration tests against the database in `DATABASE_URL` (`*.itest.ts`). Run `pnpm db:up` first |
| `pnpm test:e2e` | builds the client, then runs the browser tests (`e2e/*.e2e.ts`) one file at a time against a server on the port in `E2E_PORT` and the database in `DATABASE_URL`. Needs Google Chrome installed, or a Chrome for Testing build named in `E2E_CHROME_PATH`. `E2E_WEBKIT_PATH`, the `pw_run.sh` of a build of Playwright's WebKit, runs `e2e/look.e2e.ts` and `e2e/composing.e2e.ts` in that engine instead, as CI's webkit job does. Screenshots go to `test-results/e2e-screenshots` (gitignored), or to the folder in `E2E_SCREENSHOT_DIR`, and `E2E_SCREENSHOT_DIR=0` takes none. `E2E_CPU_THROTTLE=20` runs every page's CPU 20 times slower, to look for the races a slow runner meets. A test that fails prints, under its result, the lines its servers logged at error while it ran, `request failed` among them |
| `pnpm build` | the client into `dist/` |
| `pnpm start` | the server alone, serving `dist/`, as the image runs it |
| `pnpm db:up` | start the dev postgres and wait until it answers |
| `pnpm db:psql` | a psql shell in the dev postgres |
| `pnpm db:down` | stop the dev postgres, keeping its data |
| `pnpm db:reset` | drop the dev database volume and start fresh |
| `pnpm core:sync <clone> <tag>` | replace `core/` with raccoon-core's `core/` folder at a release tag, from a local clone of raccoon-core. See [Shared code](#shared-code) |

The integration and browser tests take their database only from `DATABASE_URL`, and the browser tests their port only from `E2E_PORT`, and stop when either is not set: give them a database only tests use, such as `hoard_test` (`docker compose exec postgres createdb -U hoard hoard_test`), never `hoard`, and a free port, such as 3200.

`docker compose up --build hoard` builds the production image from this
checkout and runs it against the dev postgres, on http://127.0.0.1:9190.
Open exactly that address, not `localhost`, because the CSRF check compares
the browser's Origin with it exactly. It is how to try a build before it
goes to a server.

### Shared code

`core/` is a pinned copy of raccoon-core's `core/` folder, the code Raccoon
Hoard shares with RaccoonVTT, imported as `#core/*`. `core/VERSION` names
its tag, its commit and a hash of its files, and `core/integrity.test.ts`
fails when any file in `core/` differs from that hash. So a change to shared
code goes to raccoon-core first and arrives here with a new tag, through
`pnpm core:sync`.

## Checks

Before opening a pull request, a change must pass:

```sh
pnpm typecheck
pnpm test
pnpm build
DATABASE_URL=postgres://hoard:hoard@localhost:5436/hoard_test pnpm test:int
DATABASE_URL=postgres://hoard:hoard@localhost:5436/hoard_test E2E_PORT=3200 pnpm test:e2e
```

These are the typecheck (`tsc --noEmit` with TypeScript 7, for the server
and the client), the unit tests (`*.test.ts`, property tests included), the
client build, the integration tests against the tests' own database
(`*.itest.ts`) and the browser tests (`e2e/*.e2e.ts`), under the same names
RaccoonVTT gives them. CI runs all of them on every change, the
integration tests in two shards on two runners, and builds the production
image from the Dockerfile without pushing it. It also runs the full-load
memory run in that image, `scripts/liveMemory/`, which a laptop must not
run: its server takes a 1,024 MiB container. The
integration tests of the egress proxy and of the backup and restore,
`server/egress.itest.ts` and `server/backup.itest.ts`, run their containers
in Docker, each with names, networks and volumes of its own that they
remove when they end, so `pnpm test:int` needs Docker running. The
check of the nightly backup service, `pnpm test:backup`, arrives with that
service in milestone 10, and from then on a change to the containers or
the backups also runs it.

## Tests

Every new feature and every bug fix must add tests to the automated suite:
at least one that fails without the change, in the unit, integration or
browser suite that suits it. A pull request without them is not merged. A
security fix comes with a test that fails without it, as
[SECURITY.md](../SECURITY.md) says.

### Property tests

Property tests, written with [fast-check](https://fast-check.dev/) in files
named `*.prop.test.ts`, state a rule that must hold for every input and
check it against thousands of generated ones. When a case breaks the rule,
fast-check shrinks it to a small counterexample and prints it with its
seed. `pnpm test` runs them on a fixed seed, so a failure in CI fails the
same way on a laptop, and `FC_SEED` and `FC_RUNS` widen the search, as in
RaccoonVTT.

These must have property tests from the first commit that builds them:

- **The visibility projection.** Random campaigns with members of every
  role, pages, secrets, alias names, DM-only field values, notes with every
  audience, reveals and their reversals, links, tags, pins and images. No
  viewer's projection may carry anything outside that viewer's audience,
  and neither may any path built on it: search, backlinks, mention
  suggestions, counts, timestamps, notifications, history, exports, share
  link views and View as. View as must equal the player's own projection
  minus that player's "only me" notes and journal, and no projection but
  the author's ever carries an "only me" note.
- **The editor schema.** Random documents, co-editing updates and pasted
  HTML and Markdown never yield a node, mark, attribute or link outside the
  schema, and never make the check throw.
- **Permissions.** Random sequences of membership, role and audience
  changes never leave a removed member, or a member whose role or audience
  narrowed, with a subscription, a token or a row they may no longer reach.
- **The protocol and the parsers.** Messages past every bound, and the stat
  block parser on any text.

### Security tests

Integration tests must cover:

- every route and WebSocket message under each role (DM, Player and
  Viewer), as a member of another campaign, signed out, with a share link
  and with an API token, and that a row the caller cannot read answers
  exactly as a missing one
- sign-in, sign-up, reset and email invites giving the same answer for an
  address with an account and one without
- each token's single use, expiry and revocation, and every other session
  ending on a password change
- the CSRF, Origin and Content Security Policy checks
- canary passwords, tokens, email addresses and note text never appearing
  in the captured logs

### Coverage

RaccoonVTT's `pnpm coverage`, which reports the share of lines the tests
run in the shipped code with no new dependency, comes in a later milestone.
The scaffold does not have it yet.

## Coding standards

The code will be TypeScript throughout: the server, the shared rules, the
scripts and the React client. Contributions follow these standards, and
most of them are checked for you.

These will be checked on every change, by `pnpm typecheck`, by the tests and
by CodeQL, so a change that breaks one fails CI:

- **Strict TypeScript.** `strict`, `noUncheckedIndexedAccess` and
  `noFallthroughCasesInSwitch` are on, and any type error fails the build.
- **Erasable syntax only.** Node runs the server's `.ts` files directly by
  stripping their types, so the code uses no enums, no namespaces that hold
  code, no parameter properties and no decorators. `erasableSyntaxOnly`
  turns each of these into a type error.
- **Explicit imports.** A relative import names its file with its
  extension, or uses the `#shared/`, `#server/` and `#core/` paths from
  `package.json`. A type-only import is written `import type`
  (`verbatimModuleSyntax`).
- **Parameterized SQL.** Queries take their values as parameters (`$1`,
  `$2`), never as text pasted into the SQL. CodeQL's injection queries look
  for the second kind.
- **No HTML from strings.** The shipped code uses no
  `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`
  or `document.write`, checked by a test.
- **Straight apostrophes** in the app's words, checked by a test.
- **Layout** follows `.editorconfig`: UTF-8, LF line endings, a final
  newline, space indents and no trailing spaces outside Markdown, checked
  for every file in the repository by a test.

These are conventions that review looks for:

- **Validate at the edge.** Anything that comes from outside the server (a
  request, a message, a co-editing update, an import, a setting or an
  outside service's answer) is checked by a zod schema with explicit bounds
  before it is used.
- **Authorize through the actor.** Every route and message gets its actor
  from the membership read, `requireMember()`, or `readMembership()` where
  a route reads the campaign with the role in one statement, and every
  query on campaign data takes its campaign ID from that actor
  ([assurance case](assurance-case.md#authorization-on-every-row)).
- **Read through the projection.** Every path that sends campaign content
  to a device, an email or a file goes through the one projection function.
  A new field stays DM only until the projection allows it on purpose.
- **No secret in a URL's path or query.** Tokens and passwords travel in
  fragments, request bodies or headers, so they stay out of logs and
  `Referer`.
- **Random IDs.** Anything a player can see has a UUID version 4, never a
  sequential or time-ordered ID.
- **Copied code names its source.** A module copied from RaccoonVTT says in
  a comment which raccoon-vtt commit it came from.
- **Comments say why.** Name things so the code says what it does, and keep
  comments for the reasons, the limits and the surprises.
- **Client styling** is inline, from the tokens in the client's theme file.
- **Words** in comments, docs and the app are plain American English, with
  no em dashes and no semicolons in prose. Contractions are fine. The rest
  of the rules for docs are in [Writing the docs](writing.md).

## Continuous integration

GitHub Actions runs the CI workflow on every push to `main` or to a
branch under `ci/`, on pull requests to `main`, and by hand. It needs no
secrets and deploys nothing.

- **CI passed** runs after every other job, however they ended, and fails
  unless each one passed, so a skipped or cancelled job fails it too. Every
  change to `main`, the maintainer's own included, must pass it first. When
  the repository goes public, a ruleset on `main` starts to require it, with
  no exceptions and no one who may bypass it. GitHub refuses rulesets on a
  private repository on the Free plan, so until then nothing enforces the
  check.
- **CodeQL** scans the code on pushes to `main`, on pull requests and
  weekly, with the tests and the browser suite left out of the analysis.
  **OpenSSF Scorecard** checks the repository's practices on `main` and
  weekly. [policies.md](design/policies.md) says which checks wait until
  the repository is public.
- **Dependabot** proposes updates weekly for npm packages, GitHub Actions
  and Docker Compose images, grouped into minor and patch updates and major
  ones, after a 14-day cooldown, with at most 2 open pull requests for
  each. `@types/node` follows the Node major the app runs on. A security fix
  that needs a pnpm override names its advisory IDs in a comment, with when
  to drop it.
- **pnpm installs no version younger than 14 days**, as Dependabot's
  cooldown waits: `minimumReleaseAge: 20160` (minutes) in
  `pnpm-workspace.yaml`, so a compromised release has time to be found
  before it reaches the lockfile. An urgent security fix that cannot wait
  goes in `minimumReleaseAgeExclude`, naming the exact version, as
  `package@1.2.3`, never a range, with its advisory ID in a comment. The
  entry comes out once that version is 14 days old.
- **Workflows** follow these rules, which a test checks:
  - Every action is pinned by its full commit SHA, with its version in a
    comment.
  - Every workflow starts with `permissions: {}` or read-only `contents`,
    and each job asks only for what it needs.
  - Checkout runs with `persist-credentials: false`.
  - Every job has a `timeout-minutes`.
  - No workflow runs on `pull_request_target`, and a value from a pull
    request (a branch name or a title) reaches a script only through an
    environment variable, never written into the script.
  - A tool a workflow downloads, such as a browser or Cosign, is checked
    against a SHA-256 written in the workflow.
- **The toolchain is pinned:** the Node version in `.node-version`,
  `engines` and CI, pnpm by `packageManager`, installs with
  `--frozen-lockfile`, and container images by digest.
- **The browser tests** run one exact Chrome for Testing build, checked by
  its checksum, so a runner image update cannot turn a run red overnight.
  Each test file runs once, and any failure fails the job. They run in two
  shards on two runners, as the integration tests do, split by the seconds
  each file took in a CI run (`scripts/e2eShards.ts`) so that the halves
  take about as long. A test checks that every file lands in exactly one
  shard, a new file the table does not know included, and that each matrix
  lists every shard.
- **Releases** are built, signed and published only by workflows, from a
  signed `vX.Y.Z` tag on a commit of `main` that passed CI, never on a
  personal computer. The publishing secrets live in a GitHub environment
  that admits only those tags and needs a reviewer's approval. The release
  workflows arrive before the first tag.
