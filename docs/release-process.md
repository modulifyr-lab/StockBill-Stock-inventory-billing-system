# StockBill Release Pipeline

This document outlines the continuous integration, semantic versioning, binary hardening, and multi-platform packaging pipeline for StockBill.

## Pipeline Flowchart

The following Mermaid diagram traces the path of code changes from pull request to a published release:

```mermaid
flowchart TD
    PR[Pull Request opened or updated] --> CI_Verify[CI Workflow: Verify on Ubuntu & Windows]
    CI_Verify -->|npm ci & npm run verify| CI_Pass{Tests, Lint & Types Pass?}
    CI_Pass -->|No| CI_Fail[PR Blocked]
    CI_Pass -->|Yes| Merge[Merge PR to main branch]

    Merge --> Rel_Trigger[Release Workflow Triggered]
    Rel_Trigger --> Rel_Verify[Release Job: Verify on Ubuntu]
    Rel_Verify -->|npm run verify| Rel_Version[Version Job: Compute Tag]

    Rel_Version -->|Analyze Conventional Commits| Rel_Tag{New Tag Generated?}
    Rel_Tag -->|No changes requiring bump| Skip[Finish without release]
    Rel_Tag -->|Creates vX.Y.Z tag| Rel_Matrix[Build Matrix: Windows, Linux, macOS]

    subgraph Build Matrix
        Win[Windows: npm run dist -> .exe NSIS]
        Lin[Linux: npm run dist -> .AppImage]
        Mac[macOS: npm run dist -> .dmg]
    end

    Rel_Matrix --> Win
    Rel_Matrix --> Lin
    Rel_Matrix --> Mac

    Win --> Upload_Win[Upload Windows Artifact]
    Lin --> Upload_Lin[Upload Linux Artifact]
    Mac --> Upload_Mac[Upload macOS Artifact]

    Upload_Win --> Rel_Publish[Publish GitHub Release / Generic Static Host]
    Upload_Lin --> Rel_Publish
    Upload_Mac --> Rel_Publish

    Rel_Publish --> Release_Done[Installers & latest*.yml published without source code]
```

## Private Source & Separate Releases-Only Update Host

When selling StockBill commercially, keep the source code repository **private** and publish compiled installers to a **separate releases-only static host** (such as Cloudflare R2, S3, or any HTTPS static bucket) using `electron-updater`'s `generic` provider.

What to upload to the releases bucket (and nothing else):
- `StockBill-<version>-win-x64.exe` and `StockBill-<version>-win-x64.exe.blockmap`
- `StockBill-<version>-linux-x86_64.AppImage`
- `StockBill-<version>-mac-arm64.dmg` and `StockBill-<version>-mac-arm64.zip` and `.blockmap`
- `latest.yml`, `latest-linux.yml`, `latest-mac.yml` (contains SHA-512 checksums that `electron-updater` verifies on download)

Never upload source code, `.map` files, or credentials to the public host.

### Build-Time Configuration (Public Values Only)

Set these as GitHub Repository **Variables** (no secrets are embedded in the app):
- `STOCKBILL_LICENSE_SERVER_URL`: HTTPS base URL of the license server.
- `STOCKBILL_LICENSE_KEYRING_JSON`: JSON array of Ed25519 public keys: `[{"key_id":"k1","public_key":"<base64>"}]`.
- `STOCKBILL_UPDATE_FEED_URL`: HTTPS base URL of the releases-only static host.

For uploading from CI to an S3-compatible bucket, set these as GitHub Repository **Secrets** (never bundled into the app):
- `RELEASES_S3_BUCKET`
- `RELEASES_S3_ENDPOINT`
- `RELEASES_S3_ACCESS_KEY_ID`
- `RELEASES_S3_SECRET_ACCESS_KEY`

### Binary Hardening (Electron Fuses)

During packaging, `scripts/apply-fuses.cjs` flips Electron fuses to raise the effort of casual tampering:
- `RunAsNode`: disabled
- `EnableNodeOptionsEnvironmentVariable`: disabled
- `EnableNodeCliInspectArguments`: disabled
- `OnlyLoadAppFromAsar`: enabled
- `EnableEmbeddedAsarIntegrityValidation`: enabled
- `EnableCookieEncryption`: enabled

Release builds also emit no source maps (`sourcemap: false` in `electron.vite.config.ts`).

## Commit Types and Semantic Version Bumping

StockBill strictly follows the [Conventional Commits](https://www.conventionalcommits.org/) specification. The `release.yml` workflow utilizes `mathieudutour/github-tag-action` to parse commit messages since the last git tag and determine the next semantic version number:

| Commit Type / Marker | Description | Version Bump |
|---|---|---|
| `feat:` / `feat(...)` | A new user-facing feature or functional addition | **Minor** (`X.Y.Z` -> `X.Y+1.0`) |
| `fix:` / `fix(...)` | A bug fix or defect correction | **Patch** (`X.Y.Z` -> `X.Y.Z+1`) |
| `test:` / `test(...)` | Adding or correcting tests without production logic change | **Patch** (`X.Y.Z` -> `X.Y.Z+1`) |
| `docs:` / `docs(...)` | Documentation changes only | **Patch** (`X.Y.Z` -> `X.Y.Z+1`) |
| `refactor:` | Code changes that neither fix a bug nor add a feature | **Patch** (`X.Y.Z` -> `X.Y.Z+1`) |
| `ci:` / `build:` / `chore:` | Pipeline, build scripts, or repository tooling updates | **Patch** (`X.Y.Z` -> `X.Y.Z+1`) |
| `BREAKING CHANGE:` or `feat!:` / `fix!:` | Any change introducing incompatible API or behavioral breaks | **Major** (`X.Y.Z` -> `X+1.0.0`) |

*(Note: Pushes to `main` that exclusively modify documentation paths like `docs/**`, `design/**`, or `**/*.md` are ignored by `release.yml` triggers.)*

## Why Version Bumps Are Never Committed

In StockBill, `package.json` contains `"version": "0.0.0"` permanently within the repository.

1. **Single Source of Truth**: The release pipeline computes version numbers dynamically and deterministically from git commit history and tags.
2. **Prevent Merge Conflicts**: In multi-branch and multi-contributor workflows, committing version bumps causes frequent git conflicts on `package.json` and `package-lock.json`.
3. **Build-Time Stamping**: When `release.yml` runs, it checks out the tagged commit and executes:
   ```bash
   npm version "${{ needs.version.outputs.new_version }}" --no-git-tag-version --allow-same-version
   ```
   This injects the dynamic semantic version directly into `package.json` exclusively inside the build runner environment. `electron-builder` then packages this stamped version into the installer artifacts (`StockBill-<version>-<os>-<arch>.<ext>`) and Electron's runtime `app.getVersion()`. The git tree itself remains clean and devoid of synthetic version-bump commits.
