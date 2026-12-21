# Publishing

Releases use [Changesets](https://github.com/changesets/changesets) and npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC); there is no `NPM_TOKEN`. Public packages version together (the `fixed` group in `.changeset/config.json`). `@thomasfosterau/pulpit-wordpress` and `@thomasfosterau/pulpit-media` stay `"private": true` (never versioned or published) until their bootstrap below; `tests/dist-consumer` is ignored.

## Flow

1. Add a changeset with your change (`vp exec changeset`).
2. On `trunk`, [release.yml](../.github/workflows/release.yml) opens or updates the `chore: version packages` PR (`vp run changeset:version`: `changeset version`, `vp fmt`, `vp install --lockfile-only`).
3. Merging it starts the `publish` job in the protected `release` environment. It runs `vp run release`, a `vite.config.ts` task (there is no publish script): every package's build, then `vp pm publish -r --access public --no-git-checks -- --ignore-scripts` (each public package whose version isn't on npm yet, in dependency order), then `changeset git-tag`, which tags each new version and reports the tags to the Changesets action; the action pushes them and creates one GitHub release per tag. A failed publish stops before tagging, and a re-run publishes only what is missing.

`vp run release:dry-run` builds and lists what would be published, without publishing or tagging.

Publish only through `vp pm publish` (pnpm), never `npm publish`: only pnpm rewrites `catalog:` / `workspace:` specifiers and applies `publishConfig.exports`. Never pass `--provenance`: pnpm attaches provenance itself for a public repository, and the registry rejects it from a private one. Nothing in the release path calls the npm CLI.

An adapter peers on the kernel as `workspace:^`, published as `^<kernel version>`. Before 1.0 a kernel minor leaves that range, and Changesets gives the adapter a patch with the new range.

## One-time setup (owner)

Repository settings, once:

1. **Settings → Actions → General**: allow GitHub Actions to create and approve pull requests.
2. **Settings → Environments → `release`**: deployments from `trunk` only; no required reviewers (merging the version PR is the approval).
3. Protect `trunk`: pull requests and passing CI required.

Per package (npm binds trusted publishers per package, and only to an existing one):

1. Release the kernel first. For an adapter, remove `"private": true` in a PR with a changeset for its first release (it joins at the group's next version), and update its README status.
2. Publish the first version by hand: before merging the version PR that releases it, check out that PR's head commit, `vp install --frozen-lockfile`, `vp run release:dry-run`, then `vp run release`, then `git push origin --tags`. Then merge it: the release job skips that version and its tag.
3. Before the package's **next** version PR merges, add the trusted publisher on npmjs.com (package → Settings → Trusted Publisher): GitHub Actions, `thomasfosterau` / `pulpit`, workflow `release.yml`, environment `release`, allowed action **`npm publish`**. A new binding expires unless used within 2 days, so merge that version PR promptly, then revoke any one-time token.
