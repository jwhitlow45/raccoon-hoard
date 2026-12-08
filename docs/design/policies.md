# Policies from RaccoonVTT

Status: November 2026. Every high-level policy RaccoonVTT follows, where it
states it, and how Raccoon Hoard takes it up. Paths in the second column are
in the [raccoon-vtt repository](https://github.com/jwhitlow45/raccoon-vtt).
In the third, **Now** means a file in this repository already holds the
policy, **At scaffold** means it arrives with the first code (package.json,
the workflows and the tests), **Milestone N** names the later milestone of
[build-plan.md](build-plan.md) that brings it, and **Differs** gives what
changes and why.

## Project, licensing and content

| Policy | Where RaccoonVTT states it | How Hoard adopts it |
| --- | --- | --- |
| Project scope: self-hosted software for D&D groups on the 2024 rules, made for phones first | `ROADMAP.md`, `README.md`, `CONTRIBUTING.md` | **Now**, in CONTRIBUTING.md and [exploration.md](exploration.md). **Differs**: Hoard is a campaign notebook, and maps with tokens, initiative and combat stay RaccoonVTT's. D&D 2024 comes first, with 2014 and other RPGs planned. The maintainer runs an ordinary invite-only server for friends, with a demo campaign (exploration.md section 14). |
| What the project will not do: voice and video, a character sheet builder, macros and plugins, native apps, non-SRD content, AI art | `ROADMAP.md`, `docs/design/mvp.md` section 19 | **Now**, in exploration.md section 5 (Skipped): the character sheet builder, plugins and scripting, closed game content and AI art carry over, with D&D Beyond sync by account cookie added. Voice and video, and native apps, do not apply, since Hoard is an installable web app. [build-plan.md](build-plan.md) serves as the roadmap until there is a ROADMAP.md. |
| AGPL-3.0-only for the code | `LICENSE`, `CONTRIBUTING.md`, `README.md` | **Now**: LICENSE with the same text, and CONTRIBUTING.md. **At scaffold**: the README's License section and `"license": "AGPL-3.0-only"` in package.json. |
| Third-party works keep their own licenses and are listed in CREDITS.md | `CREDITS.md`, `README.md`, `shared/credits.test.ts` | **Now**: CREDITS.md. **By milestone 9**: the credits test, which fails when a shipped file is missing from CREDITS.md. It arrives with the first shipped art beyond the fonts, or with the SRD bestiary at the latest. |
| A weak-copyleft library ships so users can swap in a changed copy | `docs/development.md` (Rebuilding with a changed MP3 encoder) | **Differs**: Hoard plans no LGPL library. One added later ships in a chunk of its own with its license texts and rebuild steps, as there. |
| Developer Certificate of Origin 1.1 for each pull request, with no `Signed-off-by` line | `CONTRIBUTING.md`, `.github/pull_request_template.md`, `GOVERNANCE.md` | **Now**: CONTRIBUTING.md, GOVERNANCE.md and the pull request template. |
| Art is existing, openly licensed and credited work | `CONTRIBUTING.md`, `CREDITS.md`, `docs/design/mvp.md` section 17 | **Now**: CONTRIBUTING.md (with the accepted licenses) and CREDITS.md. **By milestone 9**: the About page, which credits each CC BY work. It arrives with the first such work, and the SRD 5.2.1 bestiary (CC BY 4.0) is one. |
| No AI-generated art | `CONTRIBUTING.md`, `ROADMAP.md`, `README.md` | **Now**: CONTRIBUTING.md and exploration.md. **Differs**: Hoard also rules out image generation of any kind, and AI text features such as a recap written from the log (exploration.md section 12). |
| Only openly licensed game content ships, with its notice | `ROADMAP.md`, `docs/design/mvp.md` section 19, `shared/srd/NOTICE.md`, `shared/srd/notice.test.ts` | **Now**: CONTRIBUTING.md. **Milestone 9**: the SRD 5.2.1 notice and its test, with the bestiary. **Differs**: other systems ship content only under CC0, CC BY or CC BY-SA, or ORC after a review, each with its own notice (exploration.md, Other editions and game systems). Pasted text stays off public share links. |
| D&D Beyond: public characters only, no account cookie, best effort, and a switch for the operator | `docs/design/mvp.md` section 19 | **Now**, as the plan in exploration.md section 8. Built in v1. |

## Security and privacy

| Policy | Where RaccoonVTT states it | How Hoard adopts it |
| --- | --- | --- |
| Security policy: private reporting, a reply in 7 days, a fix or plan in 90, coordinated disclosure, advisories with a CVE, only the latest release fixed | `SECURITY.md`, `GOVERNANCE.md` | **Now**: [SECURITY.md](../../SECURITY.md), with the same promises. **Differs while private**: GitHub's private vulnerability reporting works only on public repositories, so it is turned on when the repository goes public. |
| A security assurance case | `docs/assurance-case.md` | **Now**: [assurance-case.md](../assurance-case.md), a draft that says "must" until each part is built. |
| Hidden content never leaves the server: one projection per viewer, built from an allowlist, checked by property tests | `docs/assurance-case.md`, `docs/design/mvp.md` section 1, `shared/project.ts` | **Now**, as design in exploration.md section 4 and the assurance case. **Milestone 4**: the projection and its property tests, before any feature that holds hidden content. **Differs**: an "only me" note is for its author alone, never the DM. |
| Web hardening: strict CSP, CSRF by `Sec-Fetch-Site` and Origin, `__Host-` cookies with hashed tokens, argon2id behind a bounded queue, the common-password list, slow limits kept in Postgres, Turnstile failing closed | `docs/assurance-case.md`, `docs/design/design.md` sections 10.1 to 10.7 | **Now**, as design in the assurance case. **At scaffold**: the CSP and the CSRF check. **Milestone 1**: the cookies, argon2id, the common-password list, the limits and Turnstile. Each module copied from RaccoonVTT names the commit it came from. **Differs**: accounts add enumeration, reset, invite, session revocation and Discord and passkey rules. |
| The app's only way out is an egress proxy with a strict allowlist, and images by URL refuse private addresses | `docs/assurance-case.md`, `docs/design/design.md` section 10.6 | **Now**, as design. **At scaffold**: the squid setup. **Differs**: the strict port names the SMTP relay. |
| Uploads are hostile: magic bytes, a short list of loaders, re-encoding with sharp, names from hashes, SVG refused | `docs/assurance-case.md`, `docs/design/design.md` section 11.1 | **Now**, as design. **With the first upload**: the asset pipeline, in milestone 4b ([m4b-images.md](m4b-images.md)). **Differs**: files are named by each image's random ID, and the same bytes are kept once within a budget by their hash ([D-261208-128](m4b-images.md#15-decisions)). Each image is decoded in a child process under limits set by its encoding. |
| Secrets stay out of logs, URLs and `Referer`: fragments, bodies and headers only | `docs/assurance-case.md` (A09), `docs/design/design.md` section 10.2 | **Now**, in the assurance case's Logs section. **Differs**: Hoard also keeps email addresses, note text and Postgres error details out of logs, with a canary test. |
| Privacy: collect as little as possible | `docs/design/design.md` section 10.2, `docs/assurance-case.md` | **Differs**: Hoard holds personal data (email addresses), so it adds export, deletion and the backup rules in the assurance case. |
| Backups: nightly, read back before they count, 7 daily and 4 weekly, a 2 GiB floor, never holding the app's key | `docs/design/mvp.md` section 18, `docs/design/design.md` section 15.7 | **Milestone 4b**: the backup and restore of the database with its image files, contained as the assurance case says, with deletions recorded by account ID ([m4b-images.md](m4b-images.md), [D-261208-137](m4b-images.md#15-decisions)). **Milestone 10**: the nightly service, its retention and its floor. **Differs**: the dumps hold personal data, so copies that leave the server are encrypted, and a restore deletes again the accounts deleted since its dump. |
| Containers drop all capabilities, run read-only and unprivileged, on internal networks with no published ports | `docs/assurance-case.md` (Trust boundaries, Least privilege), `docs/design/mvp.md` section 18 | **At scaffold**: the Dockerfile and compose files. |
| Settings validated at boot, and a production server refuses development cookies or missing settings | `docs/assurance-case.md` (Fail-safe defaults) | **At scaffold**. |
| The admin page is off until its password hash is set, has its own limits and never shows a room's contents | `docs/operations.md`, `docs/design/design.md` section 15.8 | **Milestone 1** for the admin command, later for the page. **Differs**: for support, such as a DM who lost access, Hoard's admin page may open a private campaign, only with a reason typed in, and records each opening. It never shows "only me" notes. |
| Repositories start private until J decides to go public | J's instruction, not in RaccoonVTT's files | **Now**: the repository is private. Before it goes public: scan the whole history for secrets, check the docs for private links, then turn on private vulnerability reporting, secret scanning with push protection, CodeQL, Scorecard and the ruleset on `main` that requires **CI passed**. |
| Tokens and secrets never appear in commits, logs, issues or docs | J's instruction, and in RaccoonVTT `SECURITY.md`, `.github/ISSUE_TEMPLATE/bug_report.yml`, `docs/assurance-case.md` (A09), `.env.example` | **Now**: SECURITY.md, the issue templates, the pull request template and the assurance case. **At scaffold**: a `.env.example` with placeholders only, `.env` files ignored by git, and the log canary test. **With the first API token**: a fixed prefix on API tokens for secret scanners. |

## Testing, CI and dependencies

| Policy | Where RaccoonVTT states it | How Hoard adopts it |
| --- | --- | --- |
| Every feature and every fix adds a test that fails without it | `CONTRIBUTING.md`, `SECURITY.md`, `docs/development.md` | **Now**: CONTRIBUTING.md and [development.md](../development.md). |
| Property tests with fast-check on a fixed seed | `docs/development.md` (Property tests) | **Now**: development.md, which requires them for the projection, the editor schema and permissions. **At scaffold**: fast-check. |
| Coverage report with no new dependency | `docs/development.md` (Coverage) | **A later milestone**, not chosen yet ([development.md](../development.md#coverage)). |
| One required **CI passed** check on `main`, with no exceptions, the maintainer's own changes included | `GOVERNANCE.md`, `docs/development.md`, `.github/workflows/ci.yml` | **Now**: development.md, GOVERNANCE.md and ci.yml. **Differs while private**: GitHub refuses a ruleset on this private repository on the Free plan, so the ruleset starts when the repository goes public. Until then nothing enforces the check. |
| CodeQL on `main`, pull requests and weekly, and OpenSSF Scorecard on `main` and weekly | `docs/development.md`, `.github/workflows/codeql.yml`, `.github/workflows/scorecard.yml` | **Differs while private**: code scanning on a private repository needs a GitHub Code Security license, and Scorecard publishes results only for public repositories, so both start, with their workflows, when the repository goes public. |
| Secret scanning with push protection, and Dependabot alerts | `docs/assurance-case.md` (How this is checked) | **At scaffold** for Dependabot alerts, which work on private repositories. **Differs while private**: GitHub does not offer secret scanning on a private repository owned by a personal account, so it starts when the repository goes public. Until then CI's secret-scan job runs a pinned gitleaks over the whole history on every run. |
| Workflow hardening: actions pinned by commit SHA, `permissions: {}` with per-job grants, `persist-credentials: false`, a timeout on every job, no secrets in CI | `.github/workflows/*.yml`, `docs/development.md` | **Now**: development.md. **At scaffold**: the workflows and a test that checks them. **Differs**: Hoard also forbids `pull_request_target` and writing pull request values into scripts. |
| A pinned toolchain: Node by version, pnpm by `packageManager` and lockfile, frozen installs, images by digest, downloaded tools by checksum, one Chrome for Testing build | `package.json`, `.node-version`, `.github/pnpm/`, `Dockerfile`, `.github/workflows/ci.yml` | **Now**: development.md. **At scaffold**. |
| Dependabot weekly, grouped, after a 14-day cooldown, at most 2 open pull requests, and overrides that name their advisories | `.github/dependabot.yml`, `pnpm-workspace.yaml`, `docs/development.md` | **Now**: development.md. **At scaffold**: dependabot.yml, which needs a package.json to point at. |
| Few dependencies and no ORM | `docs/assurance-case.md` (Economy of mechanism) | **Now**: the assurance case. **Differs**: Hoard adds TipTap and Yjs (MIT) and nodemailer (MIT-0), per exploration.md section 7. |

## Releases

| Policy | Where RaccoonVTT states it | How Hoard adopts it |
| --- | --- | --- |
| Semantic Versioning, a signed `vX.Y.Z` tag on a commit of `main` that passed CI, built only in GitHub Actions | `GOVERNANCE.md`, `docs/releasing.md` | **Milestone 10**: the release workflows, before the first tag. |
| Signed releases: the image signed with keyless Cosign, the source archive and SBOM signed with build provenance, an approval before an image is published, tags that only move forward, a published version never rebuilt, builds anyone can repeat | `docs/releasing.md`, `.github/workflows/image.yml`, `.github/workflows/release-assets.yml`, `docs/assurance-case.md` | **Milestone 10**, before the first release. |
| The changelog is generated from commit subjects and never edited by hand | `docs/writing.md` rule 27, `docs/releasing.md`, `cliff.toml` | **Now**: [writing.md](../writing.md). **Milestone 10**: `cliff.toml`, with the release workflows. |
| Only the latest release receives security fixes | `SECURITY.md`, `GOVERNANCE.md`, `ROADMAP.md` | **Now**: SECURITY.md. Until the first release, that means `main`. |

## Docs, accessibility and governance

| Policy | Where RaccoonVTT states it | How Hoard adopts it |
| --- | --- | --- |
| The docs keep pace: FEATURES.md and the guide change in the same change as the feature | `CONTRIBUTING.md`, `ROADMAP.md` | **Milestone 1**, with the first feature. This repository's CONTRIBUTING.md does not state it yet. |
| Writing rules: plain American English, no em dashes, no semicolons in prose, no hype | `docs/writing.md`, `docs/development.md` (Words) | **Now**: [writing.md](../writing.md) and development.md. |
| Coding standards | `docs/development.md` (Coding standards) | **Now**: development.md, every one that applies, and a few for accounts and the projection. |
| A design note before a larger feature, recording what was asked, the rules and the tests, and the owner's decisions | `GOVERNANCE.md`, `docs/design/README.md` | **Now**: GOVERNANCE.md and exploration.md. |
| Conventional Commits, one line, and review before merge with what, why and how it was checked | `CONTRIBUTING.md`, `.github/pull_request_template.md` | **Now**: CONTRIBUTING.md and the pull request template. |
| Issue templates for bugs and features, no blank issues, and a link to the security policy | `.github/ISSUE_TEMPLATE/` | **Now**: `.github/ISSUE_TEMPLATE/`. |
| Code of conduct: Contributor Covenant 2.1 | `CODE_OF_CONDUCT.md` | **Now**: CODE_OF_CONDUCT.md. |
| Accessibility: 4.5:1 text contrast, icons and color together, reduced motion, keyboard use, screen reader announcements, larger interface sizes, 44 px targets and 16 px inputs | `ROADMAP.md`, `docs/design/mvp.md` section 17 | **Now**, as design in exploration.md sections 5 and 6. **At scaffold**: the checks come with the client. |
| Single maintainer, decisions made in public, continuity through the repository and short-lived signing keys | `GOVERNANCE.md` | **Now**: GOVERNANCE.md, with the same Releases and Continuity sections. The release workflows that carry them out come in milestone 10. |
| Work toward the OpenSSF Best Practices silver badge, and welcome a second maintainer | `ROADMAP.md` | **Differs**: the badge needs a public repository, so the work starts when the repository goes public. |
