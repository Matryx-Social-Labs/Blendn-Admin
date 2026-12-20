import { test, expect } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { readFileSync } from "node:fs"

import { SWEEPER_PROBE_PATH } from "./global-setup"

/**
 * The running server's sentiment sweeper labels a room line (SCRUM-1589). Global setup wrote one unlabelled line before
 * the first spec (`writeSweeperProbe`); the server's sweeper, started with its background jobs (`lib/background.ts`), passes
 * once a minute. Named `zz-` so it runs last (files run in name order, one worker): by then the suite has run for many
 * passes and the wait is normally nothing. The timeout is one interval and a little, for a run of few specs.
 *
 * Only that a row came, not its label: which label each line gets is
 * `__tests__/integration/mood-small-night.itest.ts`.
 */

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
/** `SWEEP_INTERVAL_MS` (60 s) and ten seconds. */
const ONE_PASS_AND_A_LITTLE = 70_000

test.afterAll(async () => {
  await db.$disconnect()
})

test("the running server's sweeper labels the line global setup wrote", async () => {
  test.setTimeout(ONE_PASS_AND_A_LITTLE + 15_000)
  const probe = JSON.parse(readFileSync(SWEEPER_PROBE_PATH, "utf8")) as { messageId: string; eventId: string }
  await expect
    .poll(() => db.event_feedback.count({ where: { message_id: probe.messageId } }), { timeout: ONE_PASS_AND_A_LITTLE, intervals: [2_000] })
    .toBe(1)
  // Only once it passed, so a retry still has its line. The event takes its room, the line and the row (ON DELETE CASCADE).
  // shortcut: a run that stops before this line (a filtered or killed run) leaves the deleted probe on a long-lived local database; CI's is new each run.
  await db.events.deleteMany({ where: { id: probe.eventId } })
})
