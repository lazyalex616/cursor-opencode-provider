---
name: release
description: Release opencode-grokbuild-provider from the grokbuild-opencode-provider branch of lazyalex616/grokbuild-opencode-provider (version bump, changelog finalize, PDF readers, tag, GitHub Release, npm publish verification). Use whenever the user asks to release, ship, publish, bump the version, cut a v* tag, or push a release of this package — even if they only say "release" or "publish to npm". Release only with the maintainer's approval.
---

# Release opencode-grokbuild-provider

Release from the fork branch `grokbuild-opencode-provider` (remote `fork` = `lazyalex616/grokbuild-opencode-provider`) only, and only with the maintainer's approval. Never push to the upstream repository. Never print secrets. Never edit policy docs (`AGENTS.md`, `CONTRIBUTING.md`, `docs/review-rules.md`, `.greptile/`).

The release is two commits, in order. Do not fold them into one.

1. **Pre-release fixes.** Pricing and image mapping, the coverage fixture, the offline pricing snapshot, generated `src/pricing-data.ts` and `src/image-input-data.ts`, and any test or skill fix the gates require. User-facing changelog lines stay under `## [Unreleased]`. This commit does not change `package.json` `"version"` and does not rename `[Unreleased]`.
2. **Version bump.** `package.json` version and the changelog heading only. Commit message `release: vX.Y.Z`. Do not tag in this commit.

On any failed gate, stop and report. Do not fix product code in this skill except the pre-release mapping and fixture updates in commit 1.

## 1. Preconditions

1. Fetch `fork` and check out the latest `fork/grokbuild-opencode-provider` (fast-forward only, with a clean working tree).
2. Look up the CI workflow run for that commit (`gh run list --repo lazyalex616/grokbuild-opencode-provider --branch grokbuild-opencode-provider`). If a run is in progress, wait until it finishes. Stop and report if the finished run is not green.
3. Stop and report if `CHANGELOG.md` `[Unreleased]` is empty (no user-facing entries to ship).

## 2. Gated checks

Run all of these before commit 1. Stop and report on any failure.

```bash
bun install --frozen-lockfile
bun run generate:pricing && bun run check:pricing
bun run generate:images
bun run typecheck
bun test
bun run build
```

`generate:images` needs a Grok Build credential. It probes each model Grok Build lists once, when that model has no recorded result. It does not retest a recorded model unless `--model <id>` or `--all` is requested, and it does not drop ids the account does not list unless `--prune` is requested. A failed or unclear probe changes nothing: an untested model is tried again next time, and a retested one keeps its previous result. Rerun until exit 0.

Pricing: map any new display name in `scripts/generate-cursor-pricing.ts`, add the wire id to `test/fixtures/cursor-pricing-models.txt`, and update the offline snapshot under `test/fixtures/pricing-offline/` so the saved inputs regenerate `src/pricing-data.ts` byte for byte:

- pricing bullet in `pricing.md`
- context stub in `context.md`
- model page in `pages/<slug>.html`, where `<slug>` is the wire id with dots replaced by hyphens
- `notes.html` when a note changes a long-context threshold

Run the full test suite on both Windows and Linux. Report any test the environment cannot run (for example isolation tests that need unprivileged user namespaces) separately from failures.

Push commit 1 to `grokbuild-opencode-provider` (or merge it through a fork PR) and wait until CI on that commit is green before commit 2.

## 3. Decide the bump

From commits and `[Unreleased]` entries since the last `v*` tag:

| Kind | When |
|------|------|
| **minor** | Any new user-facing feature, option, env variable, model, or provider capability |
| **patch** | Only fixes, pricing/model-data updates, docs, tests, or internal changes |
| **major / breaking** | Never bump. Stop and report that a manual major release is needed |

## 4. Version-bump commit

1. Set `"version"` in `package.json` to `X.Y.Z`.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` (UTC date) and insert a fresh empty `## [Unreleased]` above it. `test/package-surface.mjs` requires the newest release heading to equal the package version.
3. Commit as `release: vX.Y.Z` and push to `grokbuild-opencode-provider`. Wait for CI on that commit to finish green.

## 5. PDF readers

The TypeScript build does not produce the native PDF readers. Before publishing, `dist/pdf-reader/` must hold both:

- `win32-x64/cursor-pdf-reader.exe`, built with `node scripts/build-pdf.mjs` on Windows
- `linux-x64/cursor-pdf-reader`, the static musl build made on ITSC-Ubuntu

plus `LICENSE-grok-build` and `THIRD_PARTY.md`. `prepublishOnly` runs `test/release-artifacts.mjs`, which refuses a package missing either reader. Confirm `npm pack --dry-run` lists both binaries.

## 6. Tag, GitHub Release and npm

1. Tag `vX.Y.Z` on the version commit and push the tag to `fork`.
2. Create the GitHub Release `vX.Y.Z` on `lazyalex616/grokbuild-opencode-provider` with English notes from the changelog section.
3. Run `npm publish` from the release checkout (there is no publish workflow).

## 7. Verify on npm

Confirm:

- `npm view opencode-grokbuild-provider version` equals `X.Y.Z`
- `npm view opencode-grokbuild-provider dist-tags.latest` equals `X.Y.Z`
- a clean `npm install opencode-grokbuild-provider@X.Y.Z` contains both PDF readers

## Report

Briefly report: version and why patch or minor, check results, both commit SHAs, tag, GitHub Release URL, and npm verification.
