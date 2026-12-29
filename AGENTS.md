# AGENTS.md

Read [README.md](README.md) and [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) first; they apply to agents too. This file holds only what is agent-specific. Each package's `AGENTS.md` states its boundary and invariants: read it before changing that package.

## Process

- You may open PRs in this repository and keep the body current. Never merge, version or publish.
- Out-of-scope work you spot: file an issue here and move on.
- Use the GitHub MCP tools or `gh` (with `-R thomasfosterau/pulpit` when the cwd may be another checkout). Write only to this repository.
- The issue is the spec; re-verify its claims against current `trunk` before editing.

## Pitfalls

- Use Effect idioms and Effect's own modules over hand-rolled code; the exceptions are in docs/CONTRIBUTING.md.
- The website and gardeneria applications' copies are the behavioural spec and test corpus, not code to transplant: port the tests, target the idiomatic Effect shape.
- An invariant ID in a comment (`VERSION-CHAIN-006`, `CACHE-AUTH-005`) is defined in [docs/SECURITY.md](docs/SECURITY.md#invariant-ids); grep for it to find every site that honours it, and add a row when you cite a new one.
- `vp run -r docgen` executes every `@example`; a missing `@since` fails it.
- There is no root `CLAUDE.md`; `.claude/CLAUDE.md` imports this file.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default triage roles, each label equal to its name (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

No `CONTEXT.md` or `docs/adr/`: the module guides in `docs/`, SECURITY.md's invariant IDs and each export's TSDoc are the domain docs. See `docs/agents/domain.md`.

## Git hooks

- **`VP_GIT_HOOKS=0` is the recommended way to skip Git hooks.** Use it only when a hook fails for a reason unrelated to the changes being made or committed, such as a sandbox or tooling failure. If a hook fails because of those changes, fix the changes and rerun the hook instead of skipping it.

## Tests

Follow the shared [testing policy](https://github.com/thomasfosterau/create/blob/trunk/docs/testing.md): lints and type checks first; unit tests only for what they can't check, and never trivial; integration tests with mocked collaborators before end-to-end tests. Say in the PR which level a new test belongs to.

## Pull requests

- **Write the PR body with the `pr` skill** from Matt Pocock's skills (`mattpocock-skills:pr`), filling in the repository's pull request template where there is one.
- **Size PRs by judgment, not rules.** Fewer PRs are better: each one costs a CI run and can conflict with others, so don't slice a change into many small PRs. But don't hold back work that's ready to merge while a small remaining piece is finished: open it, and follow up. Keep each PR reviewable. An issue or a thread can take one PR or several, and one PR can cover several issues; do what makes sense.
- **Resolve merge conflicts before you hand a PR over.** Rebase onto `origin/trunk` and push; a PR that conflicts with `trunk` isn't finished.
- **Mark the PR ready for review before CI runs.** As soon as the initial implementation is pushed, undraft the PR — do not wait for CI to finish, for reviews, or for the owner to do it.
- **Watch the PR through to merge.** Monitor CI runs and review activity without being prompted. Fix CI failures, resolve merge conflicts, and address review findings yourself. The task is not done until the PR is merged or explicitly closed; do not stop at "opened a draft and waited."
- **Identify yourself as an agent.** End every PR body and issue you open with a footer line: `— Opened by <agent name> (AI agent)`.

## Fallow

The pre-commit hook runs `vp run fallow:audit` and blocks on findings your change introduces; fix them rather than skipping the hook.

`vp install` links the `fallow` skill into `.claude/skills/fallow` and `.agents/skills/fallow` from the installed package (approved under `permissions` in `pnpm-workspace.yaml`).
