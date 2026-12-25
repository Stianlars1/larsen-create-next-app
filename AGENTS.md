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

## This repository

A session without the maintainer's own instructions stops at a reviewed pull request. Another AI tool asks the maintainer before a merge, a deploy or a release.

- A merge to `main`: deploys nothing. There is no workflow and no deployment.
- The checks that count before a merge: `npm run sync`, then in `create-next-app/` `node scripts/generate-cli-reference.mjs --check`, `npm test` and `npm run smoke`. No CI: they run only here.
- Check it live, after a release: `npm view @larsen-utvikling/create-next-app version`. The way back: revert the merge. A published version is only followed by a new one.
- Under "Stop and ask" here: npm publication, its login and one-time code, a tag, a GitHub release (`PROJECT.md`, "Explicit non-goals").
- Never here: edit the synced copies of `CSS/` and `palette/`. `npm run sync` overwrites them.
