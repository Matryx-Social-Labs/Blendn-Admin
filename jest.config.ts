import type { Config } from "jest"

/*
 * Every run is in UTC, so a date assertion means the same thing everywhere.
 *
 * Nothing pinned this: tests ran in whatever timezone the machine had, so a
 * suite could be green on a laptop in Europe/Berlin and red in CI purely
 * because a local date rolled over. That is not hypothetical here — a
 * `date_of_birth` was once read as off by one for exactly this reason, and the
 * answer was the driver rendering a `date` column in Berlin.
 *
 * UTC rather than the product's Asia/Kolkata: CI already runs in UTC, so this
 * makes local runs match CI rather than introducing a third timezone.
 */
process.env.TZ = "UTC"

// Quiet hours (lib/quiet-hours.ts) read the real clock: off for every suite, so one run at 01:00 IST rings like one at
// noon. The suites that test quiet hours turn them back on.
process.env.PUSH_QUIET_HOURS = "off"

const config: Config = {
  preset: "ts-jest",
  testEnvironment: "node",
  roots: ["<rootDir>/__tests__"],
  // Every file's time on its PASS line (jest prints it only past 5 s by default), so CI logs carry per-file timings.
  slowTestThreshold: 0,
  // Integration tests need a live Postgres, so they are not part of the default
  // run. `npm run test:integration` uses jest.integration.config.ts instead.
  // `__tests__/support/` holds helpers shared between suites. Jest's default
  // testMatch treats every file under `__tests__` as a spec, so without this a
  // helper module fails the run with "must contain at least one test".
  testPathIgnorePatterns: ["<rootDir>/__tests__/integration/", "<rootDir>/__tests__/support/"],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/$1",
    // Next resolves `server-only` itself; plain Node has no such package.
    "^server-only$": "<rootDir>/__tests__/support/server-only.ts",
  },
  transform: {
    "^.+\\.tsx?$": ["ts-jest", { tsconfig: "tsconfig.json" }],
    // expo-server-sdk is ESM-only from v6. Jest's CommonJS runtime cannot
    // require() it, so ts-jest compiles just that package (allowJs is on in
    // tsconfig.json) and the real client stays under test rather than a stub.
    "/node_modules/expo-server-sdk/.+\\.js$": ["ts-jest", { tsconfig: "tsconfig.json" }],
  },
  transformIgnorePatterns: ["/node_modules/(?!expo-server-sdk/)"],
}

export default config
