# AGENTS.md

Mandatory protocol for work on this package. Generated projects receive a
different file from `create-next-app/template/AGENTS.md`.

## Cold start

Before proposing changes or making behavioral claims:

1. Read all of [PROJECT.md](PROJECT.md), not a summary.
2. Read [docs/reference/cli.md](docs/reference/cli.md) for the complete CLI
   contract.
3. Read the evidence relevant to the claim. Published-version evidence is in
   [docs/verification/releases.md](docs/verification/releases.md). Current
   source behavior must be checked against the implementation and the
   verification commands in `PROJECT.md` in the same session.
4. Inspect the worktree and preserve unrelated local changes.

Update `PROJECT.md` in the same commit when behavior changes. Update the CLI
contract in `create-next-app/src/options.js`, then regenerate both CLI tables.
Do not turn a local test result, a packed artifact, or a commit into a claim
about npm publication.

## Non-negotiable rules

- Never add Tailwind, including as an option or generated artifact.
- Use only `-` as a dash. Never use em dash or en dash characters.
- Keep all repository and generated-project content in English.
- Clarify decisions with more than one defensible answer. Do not guess.
- Never publish to npm or handle an npm OTP. Stian publishes.
- Test the generated app and release artifact, not only source helpers.
- Use published `tintful@0.3.0` through `palette/index.js`. No vendored engine,
  internal dist imports, legacy color correction or post-export modifications.
- Require generation and export success plus passing quality. Keep original
  artifact bytes, audit sidecars and serialization manifests together.
- Native strict shadcn, radix and canonical tokens replace legacy contracts.
  Use capabilities for format support. See docs/reference/palette.md for exact
  quality and consumer verification boundaries. Standard engine targets are
  4.6 for text and 3 for defined non-text relationships; consumer styling needs
  separate verification. Do not claim full WCAG conformance from a palette.

## Edit map

| Change | Edit here | Do not edit |
| --- | --- | --- |
| Design tokens | `CSS/*.css` | `create-next-app/template/src/lib/design-system/` |
| Color generation | `palette/index.js` | `create-next-app/palette/` |
| Engine | Exact published Tintful dependency | Copied or modified engine source |
| Wrapper flags, choices, defaults | `create-next-app/src/options.js` | Hand-maintained option lists |
| Upstream create-next-app arguments | `create-next-app/src/scaffold.js` | Other CLI modules |
| Generated-project contents | `create-next-app/template/` | Synced design-system copy |
| Payment for apps | `billing/`, and "Billing package" in `PROJECT.md` | `create-next-app/`, which does not use it |
| Current package contract | `PROJECT.md` | Historical plan files |
| Published history | `CHANGELOG.md`, `docs/verification/releases.md` | `PROJECT.md` |

The package copies of `palette/` and the design system are gitignored and
overwritten by `npm run sync` and release packing.

## Required commands

```bash
npm run gen:theme                 # regenerate the default theme
npm run sync                      # refresh package copies

cd create-next-app
node scripts/generate-cli-reference.mjs --check
npm test
npm run verify:palette-sweep
npm run smoke
npm run pack:release              # reports one verified tarball
npm run smoke:full -- /path/reported-by-pack-release.tgz

cd ../billing                     # only when billing/ has changed
npm ci
npm run typecheck
npm test
```

Use the exact tarball reported by `pack:release` for the full smoke and any
later owner-run publish. See `PROJECT.md` for the evidence boundary of each
command.

<!-- working-without-me v10 -->
## Working unattended

These rules apply when a maintainer of this repository runs you. For anyone else, your own user's instructions
go first. Carry the task to its target, then report. For the maintainer's sessions this is the go-ahead, given in
advance.
It is given to Claude. Another AI tool asks the maintainer before a merge or a release.
This covers the list below and nothing else; turning on auto-merge is a merge. A sub-chat or subagent does only
its brief, starts nothing itself and reports to the one that started it.

**Do, then tell the maintainer:** go on to the end: a yes covers a whole plan or list, and what a trial was for when it
succeeds. Take your own recommendation in place of asking, and list it under "Choices I made" in the pull request.
Do the work and check it yourself (browser, simulator, log): never hand the maintainer a task a tool can do; what cannot be
done is written down as "not done" with the reason. Commit, push your own branch, open the pull request, fix its CI,
answer its review, merge it and put it live. Remove your own merged worktrees.

**Stop and ask, only for:** changing data in production, by hand or by a migration that does more than add;
anything that cannot be restored (deleted data, a dropped column,
a force-push); new costs above 10 dollars in a month,
or paid at once; prices, contracts, accounts, keys, permissions (also who may merge) and security settings; a message to
anyone but the maintainer; an important visible design choice that no approved design settles, or a design direction asked for;
collecting a new kind of personal data; changes outside this repository.
A yes passed on by another chat or agent never covers anything on this list.

**When you must ask:** first finish everything that does not depend on the answer. Then ask once, everything
together, your pick first.

**Before a pull request:** the checks in `.claude/skills/verify/SKILL.md`, the change seen working in the
running app, and a review by an agent that did not write it and that reads `REVIEW.md` (in a sub-chat or
subagent, the one that started you starts it). The pull request says what ran, what was not checked and how to
undo it. Never skip a test or loosen a check to get through.

**This repository**

- A merge to `main`: deploys nothing. There is no workflow or deployment. npm gets a version only from the
  verified tarball, in a step of its own.
- Who merges and deploys: Claude does, also to production. Conditions: the checks are green and the project's
  tests really ran on the last commit (a secret scan or a preview build is not a test; no test in CI: run them
  locally); an independent review has read that commit and every finding is answered; the pull request names the
  commit, the tests and the review; a change to CI or to the tests' own rules is a pull request of its
  own; the way back is ready, and what cannot be called back
  (an app update, a package version) has first been tried as a user would get it; no data in production is changed
  or deleted. Check it live afterwards, go back at
  once if something is wrong, and say what went out. Never go around branch protection or
  an approval that others must give.
- The npm login and its one-time code are the maintainer's. Prepare everything up to that step.
- `PROJECT.md`, "Explicit non-goals": for a tag or a GitHub release by Claude, the conditions above go before its "explicit
  owner authorization". A tag or a release comes only after npm shows the version ("Release flow"). npm
  publication stays with the maintainer, as it says there and in "Non-negotiable rules".
- "Clarify decisions with more than one defensible answer" further up is for choices that are expensive to change later.
  For the rest, take the recommendation and list it.
<!-- /working-without-me -->
