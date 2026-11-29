# Contributing

Raccoon Hoard is a self-hosted campaign notebook for D&D groups, starting
with the 2024 rules. It is a sibling of [RaccoonVTT](https://github.com/jwhitlow45/raccoon-vtt)
and follows the same rules for licensing, art, game content and security.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
[GOVERNANCE.md](GOVERNANCE.md) explains how decisions are made, and
[docs/design/policies.md](docs/design/policies.md) lists every project
policy and where it comes from.

Every new feature and every bug fix must add tests to the automated suite:
at least one that fails without the change. A pull request without them is
not merged. Every change must pass the required **CI passed** check.

Code follows the [coding standards](docs/development.md#coding-standards), and docs follow
[Writing the docs](docs/writing.md). Update the docs in the same change
that adds, changes or removes what they describe. Security reports go
through [SECURITY.md](SECURITY.md), never a public issue.

Use Conventional Commits: one line, lowercase after the colon, with an
optional lowercase scope. For example, `fix(notes): keep a secret hidden
after a move`. Every change is reviewed before it merges. Describe what
changed, why, and how you checked it. Include screenshots for visible
changes.

## License

Contributions are licensed under AGPL-3.0-only, like the project's code.
By opening a pull request you certify the
[Developer Certificate of Origin 1.1](https://developercertificate.org/)
for it: that you wrote the change, or otherwise have the right to submit it
under that license. The pull request template asks you to confirm this, so
commits need no `Signed-off-by` line.

## Art

Do not contribute AI-generated art. Art is never generated for the project
unless the maintainer explicitly asks.

Every image, icon, texture and font the app ships must be existing work
published under one of these licenses, stated by its rights holder:

- CC0, or a public domain dedication or mark from the rights holder or the
  institution that holds the work
- CC BY 3.0 or 4.0
- CC BY-SA 3.0 or 4.0
- the SIL Open Font License, for fonts
- the ISC or MIT License, for interface icon path data such as Lucide's

Never NC, ND, custom terms, personal-use terms or a paid pack. A work whose
page and license file disagree is out. Reject a pack with an explicit AI
label or visible signs of generation (warped grids or text, melted details,
malformed hands, lighting or style that disagrees within a pack).

List every shipped file in [CREDITS.md](CREDITS.md) with its source URL,
author and license, in the same change that adds it. CC BY works are also
credited on the app's About page.

## Game content

The app ships only material from the System Reference Document 5.2.1, under
CC BY 4.0, with its notice. Monsters, spells and other text from the
official sourcebooks are not openly licensed, so the app never ships them
and never copies them from D&D Beyond or anywhere else. Groups enter content
from books they own in their own campaigns.
