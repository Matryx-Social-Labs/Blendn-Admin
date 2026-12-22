import { existsSync, readFileSync } from "node:fs"

/**
 * A spec that could not get the shared database connection fails the run, whatever its retry did (SCRUM-1594).
 *
 * The retry runs in a new worker, where nothing holds the connection, so it passed and the job went green with
 * "1 flaky" (control run 50681007407). The leaking test is the defect, and only this says so.
 */
export default function globalTeardown() {
  const marker = process.env.E2E_POOL_TIMEOUT_FILE
  if (marker && existsSync(marker)) {
    throw new Error(`${readFileSync(marker, "utf8")}This fails the run even when the retry passed.`)
  }
}
