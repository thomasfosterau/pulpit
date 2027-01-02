import { defineConfig } from "vite-plus";
import { recommended } from "@effect/tsgo/oxlint-presets";
import effect from "@enfect/oxlint";

// Every package `release` may publish; list a new package here.
const releaseBuilds = [
  "@thomasfosterau/pulpit#build",
  "@thomasfosterau/pulpit-wordpress#build",
  "@thomasfosterau/pulpit-pg#build",
  "@thomasfosterau/pulpit-media#build",
];

export default defineConfig({
  // Lint without fixes, so no type-aware autofix lands unverified.
  staged: {
    "*.{js,ts,css,json,md}": [
      "vp check --fix --no-lint",
      "vp check --no-fmt --no-error-on-unmatched-pattern",
    ],
  },
  fmt: {
    ignorePatterns: ["**/dist/**", "packages/*/docs/**", "**/coverage/**"],
    overrides: [
      {
        files: ["**/*.md"],
        options: {
          proseWrap: "never",
        },
      },
    ],
  },
  lint: {
    ignorePatterns: ["**/dist/**", "packages/*/docs/**", "**/coverage/**", "**/node_modules/**"],
    extends: [recommended, effect.configs.recommended],
    // oxlint's default plugins plus `import`, `promise`, `vitest` and `jsdoc`.
    plugins: ["eslint", "typescript", "unicorn", "oxc", "import", "promise", "vitest", "jsdoc"],
    categories: {
      correctness: "error",
      suspicious: "error",
      perf: "error",
    },
    rules: {
      "eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "eslint/prefer-const": "error",
      // `_tag` is the discriminant of every Effect tagged value and error;
      // `_links` and `_embedded` are the WordPress REST API's own (HAL) wire
      // members, which pulpit-wordpress must emit under exactly those names.
      "eslint/no-underscore-dangle": ["error", { allow: ["_tag", "_links", "_embedded"] }],
      "unicorn/consistent-function-scoping": "error",
      "eslint/no-shadow": "error",
      // The suites assert through helpers named `expect…` (`expectAgreement`
      // in tests/subtype.test.ts) as well as `expect` itself.
      // `@effect/vitest`'s `it.effect` (and its `.prop`) registers a test like `it` does.
      "vitest/expect-expect": [
        "error",
        {
          assertFunctionNames: ["expect", "expect*"],
          additionalTestBlockFunctions: [
            "it.effect",
            "it.live",
            "it.prop",
            "it.effect.prop",
            "it.live.prop",
          ],
        },
      ],
      "vitest/no-standalone-expect": [
        "error",
        {
          additionalTestBlockFunctions: [
            "it.effect",
            "it.effect.each",
            "it.live",
            "it.live.each",
            "it.prop",
            "it.effect.prop",
            "it.live.prop",
          ],
        },
      ],
      // The `Buffer` global is typed `any` wherever a consumer loads
      // @cloudflare/workers-types next to @types/node (every application this
      // library serves), so every call on it is unchecked there. The library
      // never reaches for it: bytes are `Uint8Array`.
      "eslint/no-restricted-globals": [
        "error",
        {
          name: "Buffer",
          message:
            "The `Buffer` global is typed `any` wherever @cloudflare/workers-types is loaded. Use Uint8Array/DataView.",
        },
      ],
      // In no enabled category, so raised by name.
      "typescript/no-explicit-any": "error",
      "typescript/no-base-to-string": "error",
      "typescript/consistent-return": "error",
      "typescript/no-unsafe-type-assertion": "error",
      "oxc/no-map-spread": "error",
      "effect/no-unknown-parameters": "error",
      "effect/no-unknown-returns": "error",
      "effect/avoid-native-object-helpers": "error",
      "effect/use-clock-service": "error",
      "effect/casting-awareness": "error",
      "effect/no-object-parameters": "error",
      "effect/avoid-untagged-errors": "error",
      "typescript/no-empty-object-type": "error",
      "typescript/ban-ts-comment": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    overrides: [
      // The registry's member projections return a tuple computed by a
      // conditional type over the caller's entries (`PickResources<T, Flag>`,
      // `PickChildren<T, Parents>`, `Identifiers<Members>`). TypeScript cannot
      // relate any value to a conditional type over an unresolved type
      // parameter, and the tuple exists only at the type level, so there is
      // nothing to decode into: the array built from the same entries, in
      // the same order, is narrowed with a `// SAFETY:`-commented `as`
      // (audited by `effect/require-safety-comment-for-type-assertion`).
      {
        files: ["packages/pulpit/src/Registry.ts"],
        rules: {
          "effect/casting-awareness": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // A leaf's columns hold whatever a database column does, and a `float8`
      // one holds `NaN` and the infinities, so the non-finite numbers are meant.
      {
        files: ["packages/pulpit/src/Leaf.ts", "packages/pulpit/src/internal/column-leaf.ts"],
        rules: {
          "effecttsgo/schema-number": "off",
        },
      },
      // `./Stores`' one machine for every store seam: it calls a seam's
      // operations by name, so it holds a store as an `object` and its answers
      // as `unknown`, and asserts the seam's own types back at the end, each
      // under a `// SAFETY:` comment. The operation lists it takes are typed by
      // the seam, and nothing else in the kernel is erased this way.
      {
        files: ["packages/pulpit/src/internal/store-service.ts"],
        rules: {
          "effect/avoid-any": "off",
          "effect/casting-awareness": "off",
          "effect/no-chained-type-assertions": "off",
          "effect/no-object-parameters": "off",
          "effect/no-unknown-parameters": "off",
          "effect/no-unknown-returns": "off",
          "effecttsgo/any-unknown-in-error-context": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // The store services' layers are what these suites test, each built and
      // provided where its case needs it.
      {
        files: [
          "packages/pulpit/tests/stores.test.ts",
          "packages/pulpit-pg/tests/database/stores.test.ts",
        ],
        rules: {
          "effecttsgo/strict-effect-provide": "off",
        },
      },
      // pulpit-pg's stores are generic over the application's tree, so the
      // client they yield is the application's database client with its
      // database erased (`Client.DatabaseClient<any>`): effect-orm checks
      // every table a builder takes against the database's declared
      // objects, and a store's tables exist only in the application's
      // declaration. The one `any` is that erasure, in one type alias, and
      // `loose` the one `// SAFETY:`-commented assertion that reads its
      // selects without the scope checks (a row source's relations are
      // built at run time, so they have no names to check).
      {
        files: ["packages/pulpit-pg/src/internal/client.ts"],
        rules: {
          "typescript/no-explicit-any": "off",
          "effect/avoid-any": "off",
          "typescript/no-unsafe-type-assertion": "off",
          "effect/casting-awareness": "off",
          "effect/no-chained-type-assertions": "off",
        },
      },
      // pulpit-pg's `./Stores` is where every store is built and handed to its
      // service, so it imports their constructors. Which services its layer
      // provides follows from which tables it is given, by conditional types
      // over the unresolved configuration, so the record's and the layer's
      // types are `// SAFETY:`-commented assertions.
      {
        files: ["packages/pulpit-pg/src/Stores.ts", "packages/pulpit-pg/tests/stores.types.ts"],
        rules: {
          "effect/no-service-constructor-imports": "off",
          "effect/casting-awareness": "off",
          "typescript/no-unsafe-type-assertion": "off",
        },
      },
      // pulpit-pg's `makeVersionChains` is the type-erasure seam between
      // effect-orm-domain `VersionChain`'s per-leaf typed chains and the
      // kernel's untyped `VersionChain` port. Each leaf's chain is typed by
      // conditional types over the application's unresolved tree, and its
      // inputs are contravariant in them, so TypeScript can relate it to the
      // kernel's `ChainState` neither way, and the result record's keys
      // exist only at the type level. The `// SAFETY:`-commented assertions
      // are the whole crossing. Both rules name the same assertions.
      {
        files: ["packages/pulpit-pg/src/VersionChain.ts"],
        rules: {
          "typescript/no-unsafe-type-assertion": "off",
          "effect/casting-awareness": "off",
          "effect/no-chained-type-assertions": "off",
          "effect/avoid-any": "off",
        },
      },
      // The type-level test slot: an expected-error directive IS the assertion
      // there (each paired with its positive control), so the rule that bans
      // suppressions has nothing to protect in these files.
      {
        files: ["**/tests/**/*.types.ts"],
        rules: {
          "effect/avoid-ts-ignore": "off",
        },
      },
      // Two runtime boundaries `effect-run-in-body` asks for ("entrypoint/test
      // harness") that `@effect/vitest`'s `it.effect` can't stand in for:
      // vitest's global setup, which runs before any test; and the suites'
      // database fixture, which boots PGlite once per worker and hands
      // vitest's Promise hooks their runners.
      {
        files: [
          "packages/pulpit-pg/tests/integration/global-setup.ts",
          "packages/pulpit-pg/tests/fixtures/database.ts",
        ],
        rules: {
          "effect/effect-run-in-body": "off",
          "effecttsgo/strict-effect-provide": "off",
          "effecttsgo/any-unknown-in-error-context": "off",
        },
      },
      // pulpit-pg's integration global setup is vitest's own entry point,
      // before any Effect runtime exists: it reads the PG* variables and
      // hands the database it builds to the suites the only way vitest
      // offers, through `process.env`. The database fixture reads that
      // variable back synchronously, because `describe.runIf` takes a flag
      // when the file is collected, before any Effect runs.
      {
        files: [
          "packages/pulpit-pg/tests/integration/global-setup.ts",
          "packages/pulpit-pg/tests/fixtures/database.ts",
        ],
        rules: {
          "effect/avoid-process-env": "off",
          "effecttsgo/unstable-api-usage": "off",
        },
      },
      // `@effect/vitest` is how a test runs an Effect (`it.effect`,
      // `beforeAll`), and the pinned version marks it unstable as a whole; it
      // moves with `effect` in the catalog.
      {
        files: ["**/tests/**/*.ts"],
        rules: {
          "effecttsgo/unstable-api-usage": "off",
        },
      },
      // The adapter's HTTP surface is `effect/http`, which the pinned Effect
      // marks unstable as a whole; there is no stable module to serve a
      // request with. `@effect/tsgo`'s `unstable-api-usage` would report
      // every use of the module the file exists to wrap.
      {
        files: [
          "packages/pulpit-wordpress/src/Http.ts",
          "packages/pulpit-wordpress/tests/http.test.ts",
          "tests/dist-consumer/src/wordpress.ts",
        ],
        rules: {
          "effecttsgo/unstable-api-usage": "off",
        },
      },
      // The kernel's JSON:API handler adapter negotiates the request's locale
      // on `effect/http`, which the pinned Effect marks unstable as a whole;
      // there is no stable module to read a request or register a pre-response
      // handler with.
      {
        files: ["packages/pulpit/src/SubtypeHandlers.ts"],
        rules: {
          "effecttsgo/unstable-api-usage": "off",
        },
      },
      // The export writes YAML front matter and a zip with Effect's own
      // encoders, which the pinned Effect marks unstable and experimental.
      // Neither is in a public type, so a change to one stays in the file.
      {
        files: ["packages/pulpit/src/Export.ts"],
        rules: {
          "effecttsgo/unstable-api-usage": "off",
        },
      },
      // The typed leaf's database suite provides its ports to each operation
      // over the fixture's client, so each commits in a transaction of its own.
      {
        files: ["packages/pulpit-pg/tests/database/leaf.test.ts"],
        rules: {
          "effecttsgo/strict-effect-provide": "off",
        },
      },
      // Node ids come from `effect/crypto`'s `SecureRandom`, which the pinned
      // Effect marks unstable as a whole. Its Web Crypto layer is provided
      // where the id is minted, so that the source of an id's bytes never
      // reaches the `R` of the operations that mint one; it holds no resource
      // whose lifetime the inner provide could cut short.
      {
        files: ["packages/pulpit/src/internal/node-id.ts"],
        rules: {
          "effecttsgo/strict-effect-provide": "off",
          "effecttsgo/unstable-api-usage": "off",
        },
      },
      // The WordPress adapter's bindings are application callbacks whose
      // failures it cannot name: each binding's error channel is `unknown`
      // by contract (a published type), and `internal` turns every such
      // failure into a 500 `WpRestError` before it leaves the adapter, so
      // the `unknown` never reaches a caller.
      {
        files: [
          "packages/pulpit-wordpress/src/Api.ts",
          "packages/pulpit-wordpress/src/internal/*.ts",
        ],
        rules: {
          "effecttsgo/any-unknown-in-error-context": "off",
        },
      },
      // Build/test configs are evaluated by Vite and Vitest in bare Node,
      // before any Effect runtime exists — there is no `Config` provider to
      // read from and no `FileSystem` service to call, so `process.env` and
      // `node:*` are the only things that work there. The Effect preset's
      // service rules have no satisfiable fix in these files (nor in
      // `vite.package.ts`, the config the packages' `vite.config.ts` share).
      {
        files: ["**/vite.config.ts", "**/vitest.config.ts", "vite.package.ts"],
        rules: {
          "effect/avoid-process-env": "off",
        },
      },
    ],
    // Type-aware linting through tsrs (bundled with Vite+, patched by
    // `effect-tsgo patch --tsrs`): `typeAware` turns on the rules that need
    // type information. `typeCheck` stays off: the `check` tasks (native,
    // Effect-patched tsc) are the type gate, and fail on the Effect
    // diagnostics tsconfig.base.json sets to `error`. tsrs types a file with its
    // nearest `tsconfig.json`; each package's covers `src/` and `tests/`, and
    // the package names resolve through `exports` to `src/`, so no build is
    // needed first.
    options: {
      denyWarnings: true,
      typeAware: true,
      typeCheck: false,
    },
    jsPlugins: [
      {
        name: "vite-plus",
        specifier: "vite-plus/oxlint-plugin",
      },
    ],
  },
  run: {
    tasks: {
      // Everything CI runs, in order; the integration suite needs a PostgreSQL (`PG*` or `DATABASE_URL_TEST`).
      ci: {
        command: [
          "vp check",
          "vp run check",
          "vp run -r build",
          "vp run -r docgen",
          "pnpm audit --audit-level high",
          "vp run --filter './packages/*' test:coverage",
          "vp run --filter ./packages/pulpit-pg test:integration",
        ],
        cache: false,
      },
      // The `latest` CI leg: only what runs on Node, so the Node-independent
      // gates run once (create's docs/testing.md).
      "ci:node": {
        command:
          "vp run --filter './packages/*' test:coverage && vp run -r build && vp run --filter ./packages/pulpit-pg test:integration",
        cache: false,
      },
      // Every package's `check` and the dist-consumer declaration check; list a new package here.
      // Then the root configs (tsconfig.config.json), which no package covers.
      check: {
        command: "tsc -p tsconfig.config.json",
        dependsOn: [
          "@thomasfosterau/pulpit#check",
          "@thomasfosterau/pulpit-wordpress#check",
          "@thomasfosterau/pulpit-pg#check",
          "@thomasfosterau/pulpit-media#check",
          "@pulpit/dist-consumer#check",
        ],
        cache: false,
      },
      "changeset:version": {
        command: "changeset version && vp fmt && vp install --lockfile-only",
        cache: false,
      },
      // The change-set audit, run by the pre-commit hook; fallow reads the coverage map.
      "fallow:audit": {
        command: "vp exec fallow audit --base origin/trunk --quiet",
        dependsOn: ["test:coverage"],
        cache: false,
      },
      // alchemy.run.ts, the repository's GitHub settings. Owner-run: it needs
      // an admin GitHub token and the state store's Cloudflare credentials.
      "github:plan": { command: "alchemy plan alchemy.run.ts --stage github", cache: false },
      "github:deploy": { command: "alchemy deploy alchemy.run.ts --stage github", cache: false },
      fallow: {
        command: "vp exec fallow --summary",
        cache: false,
      },
      // The release job's publish script (.github/workflows/release.yml),
      // after every package's build: pnpm publishes each public package whose
      // version is not on npm yet, in dependency order, under OIDC trusted
      // publishing, rewriting `catalog:` / `workspace:` specifiers; then
      // `changeset git-tag` tags each version not tagged yet and reports the
      // tags to `changesets/action` through `CHANGESETS_OUTPUT`, which pushes
      // them and creates the GitHub releases. Uncached, so it sees the full
      // environment; a failed publish stops before tagging.
      release: {
        command: [
          "vp pm publish -r --access public --no-git-checks -- --ignore-scripts",
          "changeset git-tag",
        ],
        dependsOn: releaseBuilds,
        cache: false,
      },
      // What `release` would publish, without publishing or tagging.
      "release:dry-run": {
        command: "vp pm publish -r --access public --dry-run --no-git-checks -- --ignore-scripts",
        dependsOn: releaseBuilds,
        cache: false,
      },
      // One Istanbul map at coverage/coverage-final.json for fallow; thresholds are per package.
      "test:coverage": {
        command: "vp test run --coverage",
        cache: false,
      },
    },
  },
  test: {
    // One entry per package: each package's own vite.config.ts is a vitest
    // project, so the root run and the root coverage map cover them all.
    projects: ["packages/*/vite.config.ts"],
    coverage: {
      provider: "istanbul",
      reporter: ["text-summary", "json-summary", "json"],
      reportsDirectory: "./coverage",
      include: ["packages/*/src/**/*.ts"],
      exclude: ["**/*.d.ts"],
    },
  },
});
