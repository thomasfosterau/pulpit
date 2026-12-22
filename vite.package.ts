/**
 * @copyright Thomas Foster
 *
 * The Vite+ config every published package under `packages/` shares: its
 * `check` / `build` / `test:unit` / `docgen` / `test:coverage` tasks and its
 * vitest settings. Each package's `vite.config.ts` is one call,
 * `packageConfig("packages/<dir>")`, so a fix to the task graph or its cache
 * inputs reaches every package at once.
 */

import { defineConfig } from "vite-plus";

/**
 * Input fingerprint for a package's cached tasks: auto tracking minus
 * node_modules bookkeeping churn (pnpm rewrites `.modules.yaml` on every
 * install), with the lockfile back explicitly so a dependency upgrade still
 * invalidates a type-check or a test run.
 *
 * The bare `packages/<dir>` exclusion drops one auto-tracked entry: the
 * listing of the package's directory, which `tsc` reads to expand the
 * tsconfig `include`. Without it, a gitignored directory
 * appearing beside `src/` (vitest's `node_modules/.vite`, docgen's `docs/`)
 * misses `check` and `build` once, and in CI misses `build` at both steps,
 * since `test:unit` runs between them. A `!x/**` glob never matches the entry
 * `x` itself, so it takes this exact path. The listings of `src/` and
 * `tests/` are their own entries and stay tracked; a new file at the top
 * level is outside `include`. The files vitest and vite look up by path at
 * the top level (`vitest.config.ts`, `.env*`) stay tracked too, as
 * specific-path lookups.
 *
 * The dropped listing was also the only signal that `packages/<dir>/
 * node_modules` appeared when the cache was recorded without it, as it is
 * under the hoisted install. A real install that nests a package there
 * changes `pnpm-lock.yaml`, which is tracked; a hand-made nested directory
 * is not caught, which is accepted.
 */
const cacheInputs = (dir: string) => [
  { auto: true },
  "!node_modules/**",
  { pattern: `!${dir}`, base: "workspace" as const },
  { pattern: "!node_modules/**", base: "workspace" as const },
  { pattern: "pnpm-lock.yaml", base: "workspace" as const },
];

/**
 * `VITEST_MAX_WORKERS` caps the fork count when set (CI sets it to 2); the
 * property is added only when present so vitest keeps its own default
 * otherwise — an explicit `undefined` would not.
 */
interface WorkerCap {
  maxWorkers?: number;
}
const maxWorkers: WorkerCap = {};
// Vite evaluates this file in bare Node, with no Effect runtime to read `Config` from.
// @effect-diagnostics processEnv:off
if (process.env.VITEST_MAX_WORKERS !== undefined) {
  maxWorkers.maxWorkers = Number(process.env.VITEST_MAX_WORKERS);
}

/** What a package's config adds to the shared one. */
interface PackageOptions {
  /**
   * The package has an integration suite (`vitest.integration.config.ts`,
   * against a real database): add its `test:integration` task. Never one of
   * the gates (docs/CONTRIBUTING.md → Before pushing), and never cached: its input is the
   * database it provisions.
   */
  readonly integration?: true;
}

/**
 * The config of the package at `dir` (workspace-relative, e.g.
 * `"packages/pulpit"`), for its `vite.config.ts` to export as its default.
 */
export const packageConfig = (dir: string, options: PackageOptions = {}) => {
  const inputs = cacheInputs(dir);
  const integration: { readonly [task: string]: { command: string; cache: false } } =
    options.integration === true
      ? {
          // The suite's files share one database, so they run one at a time
          // (`fileParallelism: false`). vitest applies `VITEST_MAX_WORKERS`
          // after the config, overriding that, so the command pins it to 1:
          // CI sets it to 2 for the unit suites, and `vp run ci` runs this
          // suite in the same environment.
          "test:integration": {
            command: "VITEST_MAX_WORKERS=1 vp test run --config vitest.integration.config.ts",
            cache: false as const,
          },
        }
      : {};
  return defineConfig({
    run: {
      tasks: {
        ...integration,
        // Type-checks `src/` AND `tests/` — the `*.types.ts` files under
        // `tests/` are the type-level test slot, whose expected-error
        // directives are the assertions.
        check: {
          command: "tsc -p tsconfig.json",
          cache: { input: inputs, output: [] },
        },
        // Emits `dist/` (JavaScript + declarations) with the native, Effect-
        // patched `tsc`. `rm -rf` first so a renamed module leaves no stale
        // file.
        //
        // The parentheses keep the clean and the emit ONE cached task.
        // Vite+ splits a top-level `&&` into sub-tasks cached
        // separately, and then each saw the other's change to `dist/` as an
        // input change, so the build never hit; excluding `dist/**` from a
        // split pair would instead let the `rm` hit and be skipped while
        // `tsc` re-emitted over the old tree, leaving a renamed module's
        // files behind. As one task, every miss cleans, and a hit restores
        // `dist/**` from the cache, so a deleted `dist/` comes back. A
        // restore writes the cached files (adding missing ones, overwriting
        // edited ones) but never prunes, so a stray file in `dist/` survives
        // a hit: one written by hand or by a bare `tsc`, or left by a
        // different task config on another branch. `tsconfig.build.json`
        // sets `noEmitOnError`, so a failed build writes nothing for the next
        // hit to keep. `vp run -r --no-cache build` clears a stray.
        build: {
          command: "(rm -rf dist && tsc -p tsconfig.build.json)",
          cache: { input: [...inputs, "!dist/**"], output: ["dist/**"] },
        },
        "test:unit": {
          command: "vp test run tests",
          cache: { env: ["VITEST_MAX_WORKERS", "NODE_OPTIONS"], input: inputs, output: [] },
        },
        // Type-checks AND executes every JSDoc `@example` (docgen.json), and
        // generates the API docs under docs/ (gitignored). Not part of
        // `check`: it is a CI step of its own, so a broken example fails
        // visibly on its own line. Behind `build`, so one `vp run -r docgen` also
        // proves the package still emits; an example's import of the
        // package by name still resolves to `src/`, never `dist/`: docgen
        // rewrites no imports, and the name resolves through the package's
        // own `exports`, which point at `src/`. docgen spawns `tsx` to run
        // the examples; `scripts/tsx` on the PATH hands them to `vpx`.
        docgen: {
          command: `PATH="${import.meta.dirname}/scripts:$PATH" docgen`,
          dependsOn: ["build"],
          cache: false,
        },
        "test:coverage": {
          command: "vp test run tests --coverage",
          cache: {
            env: ["VITEST_MAX_WORKERS", "NODE_OPTIONS"],
            input: inputs,
            output: ["coverage/**"],
          },
        },
      },
    },
    test: {
      include: ["tests/**/*.test.ts"],
      // A package's integration suite (`test:integration`, against a real
      // database) is never a unit test: it has its own config.
      exclude: ["tests/integration/**"],
      testTimeout: 30_000,
      ...maxWorkers,
      coverage: {
        provider: "istanbul",
        // `json` writes coverage-final.json, the per-package Istanbul map;
        // the root `test:coverage` writes the merged one `fallow audit` reads.
        reporter: ["text-summary", "json-summary", "json"],
        reportsDirectory: "./coverage",
        include: ["src/**/*.ts"],
        exclude: ["**/*.d.ts"],
        thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
      },
    },
  });
};
