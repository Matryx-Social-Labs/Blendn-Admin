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
 *
 * Fixed dates, so every window below crosses Toronto's DST change of 2026-11-01 whatever day this runs.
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

/**
 * An organisation whose first free event ended at `end` (ISO; microseconds kept, as SQL can write them),
 * with a window `spanDays` after that end as the app writes it: from the end read back as a JS Date.
 */
async function windowOrg(label: string, end: string, spanDays: number) {
  const host = await makeUser(label, "organizer")
  users.push(host)
  const eventId = await endedEvent(host, 1)
  events.push(eventId)
  await db.$executeRaw`UPDATE events SET end_time = ${end}::timestamptz, start_time = ${end}::timestamptz - interval '3 hours' WHERE id = ${eventId}::uuid`
  const { end_time } = await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { end_time: true } })
  const org = await db.organisations.create({
    data: { display_name: testId(label), first_free_event_id: eventId, analytics_free_until: new Date(end_time.getTime() + spanDays * DAY) },
  })
  orgs.push(org.id)
  return { id: org.id, end: end_time }
}

async function bareOrg(label: string, data: { first_free_event_id?: string; analytics_free_until?: Date }) {
  const org = await db.organisations.create({ data: { display_name: testId(label), ...data } })
  orgs.push(org.id)
  return org
}

const untilOf = async (id: string) =>
  (await db.organisations.findUniqueOrThrow({ where: { id }, select: { analytics_free_until: true } })).analytics_free_until

describe(MIGRATION, () => {
  it("moves every window not at 90 days by exactly 60 days and nothing else; a second run moves only a row still off 90", async () => {
    const thirty = await windowOrg("thirty", "2026-09-20T17:00:00Z", 30)
    // Staging's Nightshift row: the event's end moved after the window was written.
    const moved = await windowOrg("moved", "2026-11-11T15:30:00Z", -19)
    // An end moved earlier: past 90 days, still owed (`<>`, not `<`).
    const long = await windowOrg("long", "2026-08-01T17:00:00Z", 130)
    const ninety = await windowOrg("ninety", "2026-10-02T17:00:00Z", 90)
    // The app wrote it from the end read back in milliseconds; the column keeps microseconds.
    const micro = await windowOrg("micro", "2026-10-05T17:00:00.123456Z", 90)
    const none = await bareOrg("none", {})
    const noEvent = await bareOrg("no-event", { analytics_free_until: new Date("2026-10-20T17:00:00Z") })
    const gone = await bareOrg("gone", { first_free_event_id: crypto.randomUUID(), analytics_free_until: new Date("2026-10-20T17:00:00Z") })

    await migrate()

    expect(await untilOf(thirty.id)).toEqual(new Date(thirty.end.getTime() + 90 * DAY))
    expect(await untilOf(moved.id)).toEqual(new Date(moved.end.getTime() + 41 * DAY))
    expect(await untilOf(long.id)).toEqual(new Date(long.end.getTime() + 190 * DAY))
    expect(await untilOf(ninety.id)).toEqual(new Date(ninety.end.getTime() + 90 * DAY))
    expect(await untilOf(micro.id)).toEqual(new Date(micro.end.getTime() + 90 * DAY))
    expect(await untilOf(none.id)).toBeNull()
    // No event to compare with: left as written.
    expect(await untilOf(noEvent.id)).toEqual(noEvent.analytics_free_until)
    expect(await untilOf(gone.id)).toEqual(gone.analytics_free_until)

    // Prisma runs a migration once (_prisma_migrations). Run again by hand, the 30-day row is now a
    // 90-day one and stays; a row whose event's end moved is still off 90 days and moves again.
    await migrate()

    expect(await untilOf(thirty.id)).toEqual(new Date(thirty.end.getTime() + 90 * DAY))
    expect(await untilOf(moved.id)).toEqual(new Date(moved.end.getTime() + 101 * DAY))
    expect(await untilOf(ninety.id)).toEqual(new Date(ninety.end.getTime() + 90 * DAY))
  })
})
