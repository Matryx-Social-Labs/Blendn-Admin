import type { Config } from "jest"

/**
 * Integration tests — these run against a REAL Postgres.
 *
 * The unit suite mocks `@/lib/db` everywhere, which means it cannot detect a
 * Prisma upgrade that changes query behaviour: every test would stay green
 * while every query broke. These tests close that gap by executing real
 * queries against the `postgres:16` service CI already provisions and migrates.
 *
 * Locally: `DATABASE_URL=... npm run test:integration`
 */
// Quiet hours (lib/quiet-hours.ts) read the real clock: off for every suite, so one run at 01:00 IST rings like one at
// noon. The suites that test quiet hours turn them back on.
process.env.PUSH_QUIET_HOURS = "off"

const config: Config = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/__tests__/integration"],
  // Every file's time on its PASS line (jest prints it only past 5 s by default), so CI logs carry per-file timings.
  slowTestThreshold: 0,
  testMatch: ["**/*.itest.ts"],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/$1",
    // Next resolves `server-only` itself; plain Node has no such package.
    "^server-only$": "<rootDir>/__tests__/support/server-only.ts",
    /*
     * `jose` is ESM-only and `transform` covers TypeScript, not `node_modules`,
     * so any suite importing `lib/mobile-auth.ts` for real dies at parse time.
     * The unit runner never hits this because it mocks that module wholesale.
     * See the stub for why it throws rather than returning a fake verification.
     */
    "^jose$": "<rootDir>/__tests__/integration/jose-stub.ts",
  },
  transform: {
    "^.+\\.tsx?$": ["ts-jest", { tsconfig: "tsconfig.json" }],
    // expo-server-sdk is ESM-only from v6; see jest.config.ts. So is @auth/prisma-adapter, compiled the same way so
    // the Google sign-in suite runs NextAuth's callback over the real adapter (staff-google-sso.itest.ts).
    "/node_modules/(expo-server-sdk|@auth/prisma-adapter)/.+\\.js$": ["ts-jest", { tsconfig: "tsconfig.json" }],
  },
  transformIgnorePatterns: ["/node_modules/(?!expo-server-sdk/|@auth/prisma-adapter/)"],
  // Each worker has its own copy of the migrated database and runs its files one at a time against it
  // (worker-databases.ts), so a suite sees one writer, as it did when the whole run was serial (SCRUM-1591).
  globalSetup: "<rootDir>/__tests__/integration/worker-databases.ts",
  setupFiles: ["<rootDir>/__tests__/integration/worker-database-env.ts"],
  // Two fit a stock Postgres's 100 connections. CI passes more, beside the step that raises its limit (ci.yml).
  maxWorkers: 2,
  testTimeout: 30_000,
  // The pg pool closes gracefully in closeDb(), but not within the one second
  // jest waits before warning. Verified with --detectOpenHandles: it reports
  // NO leaked handles and exits cleanly, so this is jest being impatient about
  // a clean shutdown rather than a leak being papered over. Without it CI
  // prints a scary warning on every green run.
  forceExit: true,
}

export default config
