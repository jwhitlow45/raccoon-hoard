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
- When people disagree, the maintainer reads the arguments on the issue or
  pull request, decides, and explains the decision there.

## Roles

| Role | Who | Responsibilities |
| --- | --- | --- |
| Maintainer | The person behind the GitHub account that owns this repository | Sets the project's direction, reviews and merges pull requests, cuts releases, answers vulnerability reports and enforces the [code of conduct](CODE_OF_CONDUCT.md). |
| Contributor | Anyone who opens an issue or a pull request | Follows [CONTRIBUTING.md](CONTRIBUTING.md) and the code of conduct, adds tests for each change, and certifies the Developer Certificate of Origin for each pull request. |
