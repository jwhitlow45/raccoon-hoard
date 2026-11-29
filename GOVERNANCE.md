# Governance

Raccoon Hoard is a small project with one maintainer, run the same way as
[RaccoonVTT](https://github.com/jwhitlow45/raccoon-vtt/blob/main/GOVERNANCE.md).

## How decisions are made

The project uses a single-maintainer model: the maintainer makes the final
call on what the app does, what is merged and when a release goes out.
Anyone can help shape that call, and the discussion happens in public.

- Bug reports and ideas start as GitHub issues, where anyone can read along
  and join in.
- A larger feature gets a design note in `docs/design/` before it is built.
  The note records what was asked for, the rules the feature must follow
  and the cases it is tested against.
- Contributions arrive as pull requests, which the maintainer reviews. A
  change is accepted when it fits the project's direction, follows
  [CONTRIBUTING.md](CONTRIBUTING.md), comes with tests and passes every
  check.
- Every change to `main`, the maintainer's own included, has to pass the
  required **CI passed** check first, from the first commit that adds CI.
  The repository's rules allow no exceptions to this.
- When people disagree, the maintainer reads the arguments on the issue or
  pull request, decides, and explains the decision there.

The maintainer may change this page the same way as any other file, in a
commit.

## Roles

| Role | Who | Responsibilities |
| --- | --- | --- |
| Maintainer | The person behind the GitHub account that owns this repository | Sets the project's direction, reviews and merges pull requests, cuts releases, answers vulnerability reports and enforces the [code of conduct](CODE_OF_CONDUCT.md). |
| Contributor | Anyone who opens an issue or a pull request | Follows [CONTRIBUTING.md](CONTRIBUTING.md) and the code of conduct, adds tests for each change, and certifies the Developer Certificate of Origin for each pull request. |
| Security reporter | Anyone who finds a vulnerability | Reports it privately, as [SECURITY.md](SECURITY.md) explains, and keeps the details private until a fix is out. |

## Releases

The maintainer decides when a release is ready. Versions follow Semantic
Versioning, and each one is a `vX.Y.Z` tag on a commit of `main` that has
passed CI. GitHub Actions builds, signs and publishes each release, so no
release is ever built on a personal computer, and a changelog entry lists
what it changed. Only the latest release receives security fixes.

## Continuity

Everything the project needs to keep going lives in this repository and
its GitHub settings: the code, the documentation, the tests, and the
workflows that build, test, sign and publish each release. Releases are
signed with short-lived keys issued to the workflow run itself, so there is
no long-lived signing key to hand over. Whoever holds admin rights on the
repository can triage issues, merge changes and cut a release.
