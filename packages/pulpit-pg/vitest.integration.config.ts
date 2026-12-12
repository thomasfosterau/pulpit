import { defineConfig } from "vite-plus";

// The integration suite (`vp run test:integration`): the database suites
// (`tests/database/`, which `test:unit` runs on PGlite) against a real
// PostgreSQL that the global setup provisions, where the cases that take two
// connections at once run too. One file at a time: the suites share one
// database, and each case truncates it.
export default defineConfig({
  test: {
    include: ["tests/database/**/*.test.ts"],
    globalSetup: ["tests/integration/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
