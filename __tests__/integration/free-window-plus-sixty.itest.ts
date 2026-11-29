import { readFileSync } from "fs"
import { Client } from "pg"
import { join } from "path"

/*
 * A window written under the 30-day rule gets the 60 days it is owed (SCRUM-1269, register D-015).
 *
 * #1059 made a new window 90 days from its first free event's end and wrote it once. Windows written
 * before that kept 30 days. The migration adds 60 days to every window that is not already 90 days from
 * its event's end, and is not a re-derivation: an event's end can move after its window is written
 * (staging's Nightshift row spans -19 days), and that row still gets exactly +60.
 */
import { cleanup, closeDb, db, endedEvent, makeUser, testId } from "./helpers"

const MIGRATION = "20261129170000_free_window_plus_sixty_days"
const DAY = 86_400_000

const users: string[] = []
const events: string[] = []
const orgs: string[] = []
afterAll(async () => {
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await cleanup(users, events)
  await closeDb()
})

/** As Prisma applies it: the whole file in one round trip, in a session whose time zone has a DST change. */
async function migrate() {
  const sql = readFileSync(join(__dirname, `../../prisma/migrations/${MIGRATION}/migration.sql`), "utf8")
  const client = new Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try {
    // `+ interval 'N days'` counts calendar days in the session zone; the app counts N × 24 h (DAY_MS).
    await client.query("SET TIME ZONE 'America/Toronto'")
    await client.query(sql)
  } finally {
    await client.end()
  }
}

/** An organisation whose first free event ended `endedDaysAgo` days ago, with a window `spanDays` after that end. */
async function windowOrg(label: string, endedDaysAgo: number, spanDays: number) {
  const host = await makeUser(label, "organizer")
  users.push(host)
  const eventId = await endedEvent(host, endedDaysAgo)
  events.push(eventId)
  const { end_time } = await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { end_time: true } })
  const org = await db.organisations.create({
    data: {
      display_name: testId(label),
      first_free_event_id: eventId,
      analytics_free_until: new Date(end_time.getTime() + spanDays * DAY),
    },
  })
  orgs.push(org.id)
  return { id: org.id, end: end_time }
}

const untilOf = async (id: string) =>
  (await db.organisations.findUniqueOrThrow({ where: { id }, select: { analytics_free_until: true } })).analytics_free_until

describe(MIGRATION, () => {
  it("moves an old-rule window by exactly 60 days, a moved event's too, and nothing else; a second run moves only the moved event's", async () => {
    const thirty = await windowOrg("thirty", 70, 30)
    const moved = await windowOrg("moved", 10, -19)
    // Ended 58 days ago: its 90 days run across a DST change in Toronto.
    const ninety = await windowOrg("ninety", 58, 90)
    const none = await db.organisations.create({ data: { display_name: testId("none") } })
    orgs.push(none.id)
    const gone = await db.organisations.create({
      data: { display_name: testId("gone"), first_free_event_id: crypto.randomUUID(), analytics_free_until: new Date(Date.now() - 5 * DAY) },
    })
    orgs.push(gone.id)
    const goneBefore = gone.analytics_free_until

    await migrate()

    expect(await untilOf(thirty.id)).toEqual(new Date(thirty.end.getTime() + 90 * DAY))
    expect(await untilOf(moved.id)).toEqual(new Date(moved.end.getTime() + 41 * DAY))
    expect(await untilOf(ninety.id)).toEqual(new Date(ninety.end.getTime() + 90 * DAY))
    expect(await untilOf(none.id)).toBeNull()
    // Its first free event is gone: the join has nothing to compare with, so it is left as written.
    expect(await untilOf(gone.id)).toEqual(goneBefore)

    // Prisma runs a migration once (_prisma_migrations). Run again by hand, the 30-day row is now a
    // 90-day one and stays; the moved event's row is still not 90 days from its end and moves again.
    await migrate()

    expect(await untilOf(thirty.id)).toEqual(new Date(thirty.end.getTime() + 90 * DAY))
    expect(await untilOf(moved.id)).toEqual(new Date(moved.end.getTime() + 101 * DAY))
    expect(await untilOf(ninety.id)).toEqual(new Date(ninety.end.getTime() + 90 * DAY))
  })
})
