# Publishing

Releases use [Changesets](https://github.com/changesets/changesets) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); there is no `NPM_TOKEN`. Public packages version together (the `fixed` group in `.changeset/config.json`). `@thomasfosterau/pulpit-wordpress` stays `"private": true` (never versioned or published) until its first-publish setup below; `tests/dist-consumer` is ignored.

## Flow

1. Add a changeset with your change (`vp exec changeset`).
2. On `trunk`, [release.yml](../.github/workflows/release.yml) opens or updates the `chore: version packages` PR (`vp run changeset:version`: `changeset version`, `vp fmt`, `vp install --lockfile-only`).
3. Merging it starts the `publish` job in the protected `release` environment. It runs `vp run release`, a `vite.config.ts` task (there is no publish script): every package's build, then `vp pm publish -r --access public --no-git-checks -- --ignore-scripts` (each public package whose version isn't on npm yet, in dependency order), then `changeset git-tag`, which tags each new version and reports the tags to the Changesets action; the action pushes them and creates one GitHub release per tag. A failed publish stops before tagging, and a re-run publishes only what is missing.

`vp run release:dry-run` builds and lists what would be published, without publishing or tagging.

The release workflow publishes only through `vp pm publish` (pnpm): only pnpm rewrites `catalog:` / `workspace:` specifiers and applies `publishConfig.exports`. The exceptional first-publish procedure below packs with pnpm before using `npm publish` on the resulting tarball. Never pass `--provenance`: pnpm attaches provenance itself for a public repository, and the registry rejects it from a private one. Nothing in the automated release path calls the npm CLI.

An adapter peers on the kernel as `workspace:^`, published as `^<kernel version>`. Before 1.0 a kernel minor leaves that range, and Changesets gives the adapter a patch with the new range.

## One-time setup (owner)

Repository settings, once:

1. **Settings → Actions → General**: allow GitHub Actions to create and approve pull requests.
2. Deploy [`alchemy.run.ts`](../alchemy.run.ts) for the `release` environment, the rulesets and the security settings (below).

Per package (npm binds trusted publishers per package, and only to an existing one):

1. Release the kernel first. For an adapter, remove `"private": true` in a PR with a changeset for its first release (it joins at the group's next version), and update its README status.
2. Publish only the unpublished package's first version by hand as described in **First publish / new package** below. Then merge the Version Packages PR: the release job skips versions already on npm and tags them.
3. After the first publish, add the trusted publisher on npmjs.com as described below, including **Allowed actions** and the 2-day deadline, then revoke any one-time token.

[`alchemy.run.ts`](../alchemy.run.ts) declares the `release` environment (deployments from `trunk` only, no required reviewers, since merging the version PR is the approval), the `trunk` and release-tag rulesets, immutable releases, Dependabot alerts, private vulnerability reporting and secret scanning with push protection. The owner runs it, never CI or an agent:

```sh
vp run github:plan     # what differs from the live settings
vp run github:deploy   # applies it
```

Both need a `GITHUB_TOKEN` with admin access to this repository, and `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the state store, from the environment or an untracked `.env`. A later plan shows any setting changed by hand.

## First publish / new package

npm can attach a Trusted Publisher only to a package that already exists. Check out the Version Packages PR head and confirm which package versions are absent from npm. Use the repository-pinned pnpm through `vp` for installation, building and packing; use the npm CLI only for login, tarball publication and logout. Publish **only the unpublished package(s)**. Do not use the release task for this manual step: it can publish other unpublished packages and create local tags.

```sh
vp install --frozen-lockfile
vp run -r build
PACK_DIR="$PWD/.first-publish"
mkdir -p "$PACK_DIR"
(cd <package-directory> && vp pm pack --pack-destination "$PACK_DIR")
npm login
npm publish "$PACK_DIR/<tarball>" --access public
npm logout
```

Run from the repository root. Replace `<package-directory>` with only the unpublished package's directory (`.` for a root package) and `<tarball>` with the filename printed by `vp pm pack`. Repeat only the pack, login, publish and logout steps for each additional unpublished package; never republish a version already on npm.

Do not push local tags, including with `git push origin --tags`. After the Version Packages PR merges, the release workflow skips versions already on npm and creates the tags and GitHub releases.

After the first publish creates the npm package, configure its Trusted Publisher on npmjs.com for GitHub Actions: repository `thomasfosterau/pulpit`, workflow `release.yml`, environment `release`. Under **Allowed actions**, enable **Allow `npm publish` / Direct publishing**. npm defaults new Trusted Publishers to staged publishing only; without this setting, the release workflow fails with `403 OIDC permission denied for this action`. Configure the Trusted Publisher within 2 days of running the release workflow so it does not expire; a new unused binding expires after 2 days.
