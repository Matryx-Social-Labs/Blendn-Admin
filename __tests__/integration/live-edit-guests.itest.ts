/*
 * Editing an event people are checked in to (SCRUM-1329).
 *
 * The sweeper closes everybody an hour after their day's end, and a day's end
 * is written by `syncOccurrences` from the event's span. So a save that put
 * tonight's end before now, or stretched the night into a second day at a
 * clock time already past, or moved the night to another date, checked out a
 * room full of people. Driven through the real PATCH handler on a db:migrate
 * database, as the host's organisation sends it.
 */
let session: { user: { id: string; role: "organizer" } } | null = null
jest.mock("@/lib/auth", () => ({ getAuth: async () => session }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { Prisma } from "@prisma/client"

import { syncOccurrences } from "@/lib/occurrences"
import { attended, cleanup, closeDb, db, makeUser, putInRoom, testId } from "./helpers"
// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventRoute = require("@/app/api/events/[id]/route") as typeof import("@/app/api/events/[id]/route")

const END_LATER = "People are checked in right now. Set an end time later than now."
const DAY_STAYS = "People are checked in right now. The day they are at has to stay in the schedule."

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** `ms` from now, on a whole minute, as the editor's fields are. One clock for the file, so two calls never straddle a minute. */
const NOW = Math.floor(Date.now() / MINUTE) * MINUTE
const at = (ms: number) => new Date(NOW + ms)
const AREA = { type: "circle", lat: 12.9784, lng: 77.6408, radius: 40, buffer: 20 }

const users: string[] = []
const events: string[] = []
let host = ""
let orgId = ""

beforeAll(async () => {
  host = await makeUser(testId("le_host"), "organizer")
  users.push(host)
  orgId = (await db.organisations.create({ data: { kind: "company", display_name: testId("le-org"), status: "verified" } })).id
  await db.organisation_members.create({ data: { org_id: orgId, user_id: host, role: "owner", is_primary_contact: true } })
  session = { user: { id: host, role: "organizer" } }
})

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await cleanup([], events)
  await db.organisations.deleteMany({ where: { id: orgId } })
  await cleanup(users, [])
  await closeDb()
})

/** An event on now unless told otherwise, its day written by the code that writes every event's days. */
async function night(start = at(-2 * HOUR), end = at(2 * HOUR), timezone = "UTC") {
  const event = await db.events.create({
    data: {
      slug: testId("le"),
      title: "Live edit fixture",
      description: "integration fixture",
      start_time: start,
      end_time: end,
      timezone,
      status: "published",
      visibility: "public",
      organizer_id: host,
      organizer_org_id: orgId,
      latitude: AREA.lat,
      longitude: AREA.lng,
      check_in_radius: 60,
      geofence: AREA,
    },
  })
  events.push(event.id)
  await syncOccurrences(event.id, start, end, timezone)
  return event.id
}

/** A guest checked in to the event's first day; with `out`, one the phone has read outside and the guard is holding. */
async function guest(eventId: string, out = false) {
  const userId = await makeUser(testId("le_guest"))
  users.push(userId)
  const day = await db.event_occurrences.findFirstOrThrow({ where: { event_id: eventId }, orderBy: { start_time: "asc" } })
  await putInRoom({ eventId, occurrenceId: day.id, userId, at: at(-1 * HOUR) })
  if (out) {
    await db.event_check_ins.updateMany({
      where: { user_id: userId, event_id: eventId },
      data: { left_area_at: at(-25 * MINUTE), departure_prompted_at: at(-5 * MINUTE) },
    })
  }
  return userId
}

/** A save as the editor sends it: the times always, then the change. */
async function save(eventId: string, change: Record<string, unknown>) {
  const e = await db.events.findUniqueOrThrow({ where: { id: eventId } })
  const body = { title: e.title, description: e.description, start_time: e.start_time, end_time: e.end_time, timezone: e.timezone, ...change }
  const res = await eventRoute.PATCH(
    new Request(`http://localhost/api/events/${eventId}`, { method: "PATCH", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: eventId }) }
  )
  return { status: res.status, error: ((await res.json()) as { error?: string }).error }
}

const checkIn = (eventId: string, userId: string) =>
  db.event_check_ins.findFirstOrThrow({
    where: { event_id: eventId, user_id: userId },
    select: { status: true, left_area_at: true, departure_prompted_at: true },
  })
const days = (eventId: string) =>
  db.event_occurrences.findMany({
    where: { event_id: eventId },
    orderBy: { start_time: "asc" },
    select: { start_time: true, end_time: true, cancelled_at: true },
  })
const stored = (eventId: string) =>
  db.events.findUniqueOrThrow({ where: { id: eventId }, select: { title: true, start_time: true, end_time: true, geofence: true } })

describe("an edit that would end the day people are at", () => {
  it("refuses an end before now while somebody is checked in, and writes nothing", async () => {
    const id = await night()
    const inside = await guest(id)
    const before = [await stored(id), await days(id)]

    expect(await save(id, { title: "Renamed", end_time: at(-30 * MINUTE) })).toEqual({ status: 400, error: END_LATER })

    expect([await stored(id), await days(id)]).toEqual(before)
    expect((await checkIn(id, inside)).status).toBe("checked_in")
  })

  it("saves the same edit when everybody has left", async () => {
    const id = await night()
    const gone = await makeUser(testId("le_gone"))
    users.push(gone)
    await attended(id, gone)
    const end = at(-30 * MINUTE)

    expect((await save(id, { end_time: end })).status).toBe(200)
    expect((await stored(id)).end_time).toEqual(end)
  })

  it("refuses a stretch into a second day whose clock time puts tonight's end before now", async () => {
    const id = await night()
    await guest(id)
    const before = [await stored(id), await days(id)]

    // Tomorrow, an hour earlier on the clock than now: every day of the run ends at that clock time.
    expect(await save(id, { end_time: at(23 * HOUR) })).toEqual({ status: 400, error: END_LATER })
    expect([await stored(id), await days(id)]).toEqual(before)
  })

  it("lets a host add a second day during the first when tonight still ends later than now", async () => {
    const id = await night()
    const inside = await guest(id)
    const [tonight] = await days(id)

    expect((await save(id, { end_time: at(26 * HOUR) })).status).toBe(200)

    const after = await days(id)
    expect(after).toHaveLength(2)
    expect(after[0]).toEqual(tonight)
    expect((await checkIn(id, inside)).status).toBe("checked_in")
  })

  it("lets a host end the night earlier than planned, at a time later than now", async () => {
    const id = await night()
    await guest(id)
    const end = at(HOUR)

    expect((await save(id, { end_time: end })).status).toBe(200)
    expect((await days(id)).map((d) => d.end_time)).toEqual([end])
  })

  it("saves a new title after the end, while people are still counted", async () => {
    // Stored with seconds, as an import or a seed writes it; the editor sends the minute.
    const end = new Date(at(-20 * MINUTE).getTime() + 30_000)
    const id = await night(at(-3 * HOUR), end)
    await guest(id)
    const minute = new Date(end.getTime() - 30_000)

    expect((await save(id, { title: "Thank you all", end_time: minute })).status).toBe(200)
    expect((await stored(id)).title).toBe("Thank you all")
    // Moving that end a minute earlier is an edit of the end, and the end is past.
    expect(await save(id, { end_time: at(-21 * MINUTE) })).toEqual({ status: 400, error: END_LATER })
  })

  it("does not refuse a cancel, which ends the check-ins itself", async () => {
    const id = await night()
    const inside = await guest(id)

    expect((await save(id, { status: "cancelled", end_time: at(-30 * MINUTE) })).status).toBe(200)
    expect((await checkIn(id, inside)).status).toBe("cancelled")
  })
})

describe("an edit that would take the day away", () => {
  it("refuses to move the event to another date while somebody is checked in", async () => {
    const id = await night()
    const inside = await guest(id)
    const before = [await stored(id), await days(id)]

    expect(await save(id, { start_time: at(48 * HOUR), end_time: at(50 * HOUR) })).toEqual({ status: 400, error: DAY_STAYS })

    expect([await stored(id), await days(id)]).toEqual(before)
    expect((await checkIn(id, inside)).status).toBe("checked_in")
  })

  it("refuses a time zone that puts the same hours on another date", async () => {
    // 25 hours apart, so the date differs at any hour this runs.
    const id = await night(undefined, undefined, "Pacific/Kiritimati")
    await guest(id)
    const before = await days(id)

    expect(await save(id, { timezone: "Pacific/Pago_Pago" })).toEqual({ status: 400, error: DAY_STAYS })
    expect(await days(id)).toEqual(before)
  })

  it("moves it when nobody is checked in", async () => {
    const id = await night()
    const start = at(48 * HOUR)

    expect((await save(id, { start_time: start, end_time: at(50 * HOUR) })).status).toBe(200)
    expect((await days(id)).map((d) => d.start_time)).toEqual([start])
  })
})

describe("an edit that changes the check-in area", () => {
  it("forgets that people had left the old one, and nothing of another event's", async () => {
    const id = await night()
    const out = await guest(id, true)
    const elsewhere = await night()
    const theirs = await guest(elsewhere, true)
    const untouched = await checkIn(elsewhere, theirs)

    expect((await save(id, { geofence: { ...AREA, radius: 90 } })).status).toBe(200)
    expect(await checkIn(id, out)).toEqual({ status: "checked_in", left_area_at: null, departure_prompted_at: null })
    expect(await checkIn(elsewhere, theirs)).toEqual(untouched)
  })

  it("forgets it for an event with a pin and a radius and no drawn area", async () => {
    const id = await night()
    await db.events.update({ where: { id }, data: { geofence: Prisma.DbNull } })
    const out = await guest(id, true)

    expect((await save(id, { check_in_radius: 90 })).status).toBe(200)
    expect(await checkIn(id, out)).toEqual({ status: "checked_in", left_area_at: null, departure_prompted_at: null })
  })

  it("keeps it when the same area is sent again", async () => {
    const id = await night()
    const out = await guest(id, true)
    const before = await checkIn(id, out)
    expect(before.left_area_at).not.toBeNull()

    expect((await save(id, { title: "Same place", geofence: AREA })).status).toBe(200)
    expect(await checkIn(id, out)).toEqual(before)
  })

  it("forgets nothing when the save is refused", async () => {
    const id = await night()
    const out = await guest(id, true)
    const before = [await stored(id), await checkIn(id, out)]

    expect((await save(id, { geofence: { ...AREA, radius: 90 }, end_time: at(-30 * MINUTE) })).status).toBe(400)
    expect([await stored(id), await checkIn(id, out)]).toEqual(before)
  })
})
