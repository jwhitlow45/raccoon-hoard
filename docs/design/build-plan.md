# Build plan

Status: started November 2026, after J's go-ahead. The feature list is in
[mvp.md](mvp.md), the plan and decisions in [exploration.md](exploration.md),
the security target in [the assurance case](../assurance-case.md) and the
UX rules in [ux-pass.md](ux-pass.md).

## How the work runs

- Each milestone is one branch and one pull request. A milestone that adds
  a larger feature starts with its design note in `docs/design/`, as
  GOVERNANCE.md asks. Milestones 5, 6 and 8 are the exceptions: each has
  one design note and two pull requests, each its own reviewed stack, 5a
  and 5b ([D-261222-101](m5-coediting.md#15-decisions)), 6a and 6b
  ([D-261222-201](m6-players.md#15-decisions)), and 8a and 8b
  ([D-261222-416](m8-search.md#15-decisions)).
- A pull request opens as a draft. It leaves draft or merges only after J's
  review routine reaches agreement on every commit it carries, or J skips
  review. Since 2026-11-29 a review starts without asking J first, and
  owner questions are decided and recorded with a decision ID in the
  milestone's design note, in its Decisions section, and in the owner's
  own log.
- Every change adds tests that fail without it. CI must pass, from the first
  milestone that adds CI.
- Shared code comes from raccoon-core's `core/` folder at a pinned tag, never
  edited in place. The image pipeline is the one exception until after
  milestone 10: milestone 4b copies its modules into Hoard, each with a
  header naming RaccoonVTT's commit
  ([D-261208-102](m4b-images.md#15-decisions)).

## Milestones to the first release

| # | Milestone | What it delivers |
| --- | --- | --- |
| 0 | Scaffold | The repository's tooling, the Fastify server with its config check, security headers, health check and self-applying schema, the React client's shell in the chosen look, the test suites, CI, Docker and compose with the egress proxy, and core vendored at its first tag |
| 1 | Accounts | Sign-up (invite only by default, open or closed by setting), sign-in, sessions, the password rules, email when SMTP is set, confirmation and resets, the admin command, rate limits and optional Turnstile, account deletion |
| 1b | Single sign-on | One OpenID Connect provider the owner sets, beside the password form or in place of it, linking in account settings, and accounts with no password, built beside milestone 5 ([sso.md](sso.md)) |
| 2 | Campaigns | Campaigns, invites with a role, joining, roles, leaving and removal, handing a campaign to another DM, row-level security |
| 3 | Pages | Page types and fields, the editor for one person at a time, `@` and `[[` links with stub pages, Linked from, the sidebar index, autosave and the trash |
| 4 | Who sees what | Audiences on pages, the per-viewer projection, sharing and hiding again with each page's history, Preview as, Who knows what, Duplicate, and the property tests |
| 4b | Images | Upload, paste and fetch by address through the egress proxy, re-encoding, storage, quotas, cover images for every page type, the cleanup of images no page uses, a backup and restore of the database with its image files, and serving each image only to readers of a page that uses it, and from milestone 4c of a secret that uses it |
| 4c | Secrets and true values | Secrets stored apart from the body, alias names with an alias's own cover image, DM-only field values, their reveals and history, and the property tests grown to them |
| 5 | Live co-editing | Yjs documents for page bodies and secrets, sync over the WebSocket with a permission check on every message, presence, and storage, in two pull requests: 5a the WebSocket, live documents, their storage and device copies, and 5b presence and the reveal notice ([m5-coediting.md](m5-coediting.md)) |
| 6 | Players | Player notes and their audiences, the journal, party pages, Pin and Favorite, the DM's and players' homes, and the interface size and easy-read font settings, in two pull requests: 6a what players write (players' audiences, notes, Journal entries, party pages and players' Character pages, a DM's take-down of a player's page or note, and live editing by writers who do not read every part of a page) and 6b Pin, Favorite, the homes and the look ([m6-players.md](m6-players.md)) |
| 7 | Sessions | The session lane, plan with its scenes in order, a main encounter and Where we stop, live log with its audience switch, reveals that roll forward, the recap drafted from the log, Start session and End session, and Open beside |
| 7b | Maps | Map pages with an image up to 8,192 px under its own pipeline limits, and pan and zoom, pins that link a page or another map with a label, an icon and a color, pin audiences that follow the linked page, Place on a map, players' own pins, and paths with distance and travel time |
| 8 | Search | Full text search of pages and pins per audience, the `⌘K` jump box, and Mentioned without a link. 8a: the index, ranking, the jump box, full results and find in the open document. 8b: Mentioned without a link ([design](m8-search.md)) |
| 9 | Bestiary | The SRD 5.2.1 monsters with their notice, stat blocks, and the paste parser, from core |
| 10 | First release | Export and import, the demo campaign, backups, the self-hosting guide, and release signing |

v1 starts after the first release has run real sessions. Demo mode is in
v1 ([exploration.md section 14](exploration.md#14-demo-servers)).
