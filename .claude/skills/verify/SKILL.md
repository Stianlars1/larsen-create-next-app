---
name: verify
description: Prove that a change to this generator works before a commit, before a pull request and before calling it done. Holds the commands for install, source tests, palette sweep, smoke and release packing, how to generate a demo project from the working copy and look at it, and the failures that are false.
---

# Verify a change to create-next-app

Commands were run on a clean worktree on 2026-12-25 with Node 24 (the package needs `>=22.20.0`). What each command
proves, and what it does not, is in `PROJECT.md`, "Verification boundaries". There is no CI: run them here and put the
result in the pull request.

## 1. Install

```bash
npm ci
(cd create-next-app && npm ci)
npm run sync
```

`npm run sync` comes first in a clean checkout: the package copies of `palette/` and the design system are ignored by
Git, and tests and the CLI read them.

## 2. Checks

Run from `create-next-app/`.

| When | Command | Seen |
| --- | --- | --- |
| Any change | `node scripts/generate-cli-reference.mjs --check` | current |
| Any change | `npm test` | 74 of 74, 2 min on a busy machine |
| `palette/`, `CSS/` or Tintful | `npm run verify:palette-sweep` | 762 seeds, 2286 exports, 0 failures, 9 min on a busy machine |
| Template, overlay, CLI, dependencies | `npm run smoke` | all checks passed, 1 min |
| `billing/` | `(cd ../billing && npm ci && npm run typecheck && npm test)` | not run here: the package came to `main` later |
| Before a release | `npm run pack:release`, then `npm run smoke:full -- <the tarball it reports>` | both passed. The full smoke took 16 min on a busy machine: npm with `next build`, pnpm and yarn. bun was not installed, so only that warning |

- Changed a flag, choice or default: edit `src/options.js`, run `node scripts/generate-cli-reference.mjs`, then the check.
- Changed `CSS/` or `palette/`: run `npm run gen:theme` and `npm run sync` in the root. Never edit the copies.
- `pack:release` refuses when a tracked or new file is uncommitted, so commit first. Afterwards:
  `npm run release:cleanup -- <the tarball>`.
- Never run `npm publish`.

## 3. See the result

Generate a project from the working copy, outside the repository, and open it:

```bash
REPO=$(git rev-parse --show-toplevel)
cd "$(mktemp -d)"
node "$REPO/create-next-app/bin/cli.js" demo-app --defaults --no-git
cd demo-app
npm run dev -- --port 3247
```

- Expected: exit 0 after about 2 minutes, `/` answers 200, and the start page shows the spacing scale and color tokens.
- `--defaults` answers every prompt. Without a terminal, a missing answer stops the CLI and names the flag to add.
- Look at 1440 and 390 px, light and dark: the theme follows the system, or set `data-theme` on `<html>`.
- For palette changes, generate one more project with `--hex "#0A0A0A"` and one with a light seed. Extreme seeds are
  where contrast has failed before.
- Read `AGENTS.md`, `CLAUDE.md`, `DESIGN.md` and `README.md` in the result: no `{{...}}` left, and only skills that exist.
- For a CLI message or prompt, run the command itself with a valid and an invalid value and read the exit code.
- Remove the demo folder, and stop only the server you started.

## 4. False results

- The scaffold needs the network: it fetches `create-next-app@latest`. A failure there can come from upstream. Try
  `--cna-version <an exact version>` before you blame the change.
- The sweep and the palette tests are heavy. On a loaded machine they are slow, not stuck.
- A green `npm test` is not a working project: it never runs the real scaffold. A green `smoke` never runs `next build`.
