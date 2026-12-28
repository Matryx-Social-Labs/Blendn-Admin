import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { closeDb as closeAppDb } from "@/lib/db"
import { resetProductEventCache } from "@/lib/product-events"
import { Pool } from "pg"

/**
 * Shared setup for integration tests.
 *
 * These execute real SQL. The unit suite mocks `@/lib/db`, so nothing else in
 * the repo would notice a Prisma upgrade changing query semantics — that is the
 * entire reason this directory exists.
 */
/**
 * The pool is created explicitly rather than letting the adapter own it,
 * because `prisma.$disconnect()` does NOT close a pool the adapter created —
 * jest then hangs after the run with open handles, which in CI is a job that
 * never finishes rather than a test that fails. `closeDb()` ends both.
 */
const pool = new Pool({ connectionString: process.env.DATABASE_URL })

/**
 * An open check-in a fixture writes is seen as it is written, as every door
 * stamps `last_seen_at` at arrival (lib/check-in-core.ts). "Here now" is a ping
 * in the last 30 minutes (D-065, SCRUM-1573), so a fixture row left with no
 * stamp would read "here earlier" at once, which no real check-in does. Only
 * when the fixture says nothing: one that sets `last_seen_at` (a date, or null)
 * keeps it, and ageing a row afterwards (`update`, `updateMany`) is untouched.
 */
type CheckInWrite = { status?: unknown; last_seen_at?: unknown }
const seenAsWritten = <T extends CheckInWrite>(data: T): T =>
  data.status === "checked_in" && data.last_seen_at === undefined ? { ...data, last_seen_at: new Date() } : data

export const db = new PrismaClient({ adapter: new PrismaPg(pool) }).$extends({
  query: {
    event_check_ins: {
      create: ({ args, query }) => query({ ...args, data: seenAsWritten(args.data as CheckInWrite) as typeof args.data }),
      createMany: ({ args, query }) =>
        query({
          ...args,
          data: (Array.isArray(args.data) ? args.data.map((d) => seenAsWritten(d)) : seenAsWritten(args.data)) as typeof args.data,
        }),
      upsert: ({ args, query }) =>
        query({
          ...args,
          create: seenAsWritten(args.create as CheckInWrite) as typeof args.create,
          update: seenAsWritten(args.update as CheckInWrite) as typeof args.update,
        }),
    },
  },
  // The same client to every caller (scripts take a PrismaClient): the extension only adds the stamp.
}) as unknown as PrismaClient

export async function closeDb() {
  /*
   * The product-event buffer and its timer go first. The timer writes 10 s after a signal, by when the worker runs the
   * next file and this one's environment is gone: 195 "require after teardown" errors a run (SCRUM-1598). What is left
   * belongs to this file's fixtures, deleted by now; a suite that reads the rows flushes them itself.
   */
  resetProductEventCache()
  // And the ends of Go Lives the file left open (`lib/live-timers.ts`): up to hours away, in a later file's run. Read off
  // the globalThis, because importing the module would load the checkout into every suite.
  const live = globalThis as typeof globalThis & { __blendnLiveTimers?: Map<string, NodeJS.Timeout> }
  live.__blendnLiveTimers?.forEach((timer) => clearTimeout(timer))
  await db.$disconnect()
  await pool.end()
  /*
   * And the APP's pool, which is a different one.
   *
   * Suites that drive a route go through `lib/db`, and its pool is created
   * inside the adapter — so `$disconnect()` does not close it, exactly as the
   * docblock above says for this one. Nothing closed it, so every such suite
   * leaked up to twenty connections for the length of the run and the 35th
   * suite met `sorry, too many clients already`, with real routes returning
   * 500 because the pool was gone.
   */
  await closeAppDb()
}

/**
 * The real database refuses one kind of write while `run` runs: a trigger,
 * dropped after. For "the database failed after Razorpay said yes" — a
 * failure a mock would only describe. `when` is a trigger WHEN condition over
 * NEW, built from fixture ids; the suites run one at a time (maxWorkers 1).
 */
export async function refusingWrites(
  table: "billing_checkouts" | "audit_logs" | "entitlements" | "profiles" | "mobile_refresh_tokens",
  op: "INSERT" | "UPDATE",
  when: string,
  run: () => Promise<unknown>
): Promise<void> {
  await db.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION itest_refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'itest: write refused'; END $$`
  )
  // A run that died inside `run` left its trigger behind: drop it first, or every later write here fails.
  await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS itest_refuse ON ${table}`)
  await db.$executeRawUnsafe(`CREATE TRIGGER itest_refuse BEFORE ${op} ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION itest_refuse_write()`)
  try {
    await run()
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS itest_refuse ON ${table}`)
  }
}

/**
 * A pin inside the catalogue city a label names (the migration's boxes), as a real listing has: a city's market is
 * read from label and pin together (SCRUM-1447, `marketOf`). A label it does not know gets no pin.
 */
const CITY_PINS: Record<string, { latitude: number; longitude: number }> = {
  bengaluru: { latitude: 12.9716, longitude: 77.5946 },
  bangalore: { latitude: 12.9716, longitude: 77.5946 },
  toronto: { latitude: 43.6431, longitude: -79.4246 },
  mississauga: { latitude: 43.6, longitude: -79.6 },
}
export const pinOf = (city: string | null) => CITY_PINS[city?.toLowerCase() ?? ""] ?? { latitude: null, longitude: null }

/** Namespace every fixture so a failed run can never collide with the next. */
export const testId = (label: string) =>
  `itest_${label}_${Math.random().toString(36).slice(2, 10)}`

/**
 * Delete in FK-dependency order, children first. Truncating the whole schema
 * would race the other suites, since jest shares one database here.
 */
export async function cleanup(userIds: string[], eventIds: string[]) {
  // A board post's room first: `board_post_id` is ON DELETE RESTRICT, so the
  // post (cascaded from its event or its author below) cannot go while it has one.
  if (eventIds.length || userIds.length) {
    await db.chat_groups.deleteMany({
      where: { board_post: { OR: [{ event_id: { in: eventIds } }, { author_id: { in: userIds } }] } },
    })
  }
  if (eventIds.length) {
    await db.chat_messages.deleteMany({ where: { chat_group: { event_id: { in: eventIds } } } })
    await db.chat_group_members.deleteMany({ where: { chat_group: { event_id: { in: eventIds } } } })
    await db.chat_groups.deleteMany({ where: { event_id: { in: eventIds } } })
    await db.event_check_ins.deleteMany({ where: { event_id: { in: eventIds } } })
    await db.event_match_preferences.deleteMany({ where: { event_id: { in: eventIds } } })
    await db.event_rsvps.deleteMany({ where: { event_id: { in: eventIds } } })
    await db.events.deleteMany({ where: { id: { in: eventIds } } })
  }
  if (userIds.length) {
    await db.private_messages.deleteMany({ where: { sender_id: { in: userIds } } })
    await db.private_conversations.deleteMany({
      where: { OR: [{ user1_id: { in: userIds } }, { user2_id: { in: userIds } }] },
    })
    await db.mobile_refresh_tokens.deleteMany({ where: { user_id: { in: userIds } } })
    await db.profiles.deleteMany({ where: { id: { in: userIds } } })
    await db.user.deleteMany({ where: { id: { in: userIds } } })
  }
}

export async function makeUser(label: string, role: "attendee" | "organizer" | "app_admin" = "attendee") {
  const id = testId(label)
  await db.user.create({
    data: { id, email: `${id}@itest.invalid`, name: `Test ${label}`, role },
  })
  return id
}

/**
 * A person who finished onboarding, as every real app user taking part has.
 * Since SCRUM-331 the participation routes refuse a profile that is neither
 * onboarded nor of a known adult age, and a user with no profile at all — a
 * shape sign-up and OAuth never produce. Upserted, so a fixture that already
 * wrote a profile keeps its fields.
 */
export async function onboard(...userIds: string[]) {
  for (const id of userIds) {
    await db.profiles.upsert({ where: { id }, create: { id, name: "Test", onboarded: true }, update: { onboarded: true } })
  }
}

/**
 * Accounts past their first day. A user made here is minutes old, and an
 * account under 24 h sends 3 message requests a day (SCRUM-1050); a suite that
 * asks more than that of one person is about something else.
 */
export async function establish(...userIds: string[]) {
  await db.user.updateMany({ where: { id: { in: userIds } }, data: { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } })
}

export async function makeEvent(
  organizerId: string,
  overrides: Partial<{ visibility: "public" | "private" | "unlisted"; deleted_at: Date | null }> = {}
) {
  const slug = testId("evt")
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug,
      title: `Test ${slug}`,
      description: "integration fixture",
      start_time: new Date(now - 60 * 60 * 1000),
      end_time: new Date(now + 60 * 60 * 1000),
      timezone: "UTC",
      status: "published",
      organizer_id: organizerId,
      visibility: overrides.visibility ?? "public",
      deleted_at: overrides.deleted_at ?? null,
    },
  })

  // Every event has at least one occurrence — the API guarantees it, and
  // check-ins are NOT NULL on it. A fixture without one would be a shape that
  // cannot exist in production.
  await db.event_occurrences.create({
    data: {
      event_id: event.id,
      occurs_on: utcDay(event.start_time),
      start_time: event.start_time,
      end_time: event.end_time,
    },
  })
  return event.id
}

/** The UTC date of `at`, as an `occurs_on` (`@db.Date`) column keeps it. */
const utcDay = (at: Date) => new Date(at.toISOString().slice(0, 10))

/** A three-hour night that ended `daysAgo` days ago, dated on the UTC day it started. */
function pastNight(daysAgo: number) {
  const end_time = new Date(Date.now() - daysAgo * 86_400_000)
  const start_time = new Date(end_time.getTime() - 3 * 3_600_000)
  return { occurs_on: utcDay(start_time), start_time, end_time }
}

/**
 * An event whose only occurrence ended `daysAgo` days ago. Its `occurs_on` moves with its times: left on
 * makeEvent's day (now − 1 h), it shared a UTC date with a night added for yesterday from 00:00 to 01:00 UTC,
 * and (event_id, occurs_on) is unique (SCRUM-1382).
 */
export async function endedEvent(organizerId: string, daysAgo: number) {
  const id = await makeEvent(organizerId)
  const { occurs_on, start_time, end_time } = pastNight(daysAgo)
  await db.events.update({ where: { id }, data: { start_time, end_time } })
  await db.event_occurrences.updateMany({ where: { event_id: id }, data: { occurs_on, start_time, end_time } })
  return id
}

/** Another night of `eventId`, which ended `daysAgo` days ago. */
export async function addPastNight(eventId: string, daysAgo: number) {
  await db.event_occurrences.create({ data: { event_id: eventId, ...pastNight(daysAgo) } })
}

/** The (single) occurrence a fixture event was created with. */
export async function occurrenceOf(eventId: string): Promise<string> {
  const o = await db.event_occurrences.findFirst({
    where: { event_id: eventId },
    select: { id: true },
  })
  if (!o) throw new Error(`fixture event ${eventId} has no occurrence`)
  return o.id
}

/**
 * One open check-in per person (SCRUM-705): a fixture that seats somebody in
 * a room moves them out of any other first, as the door does — never
 * departing before they arrived.
 */
export async function leaveOtherRooms(userId: string, occurrenceId: string, at: Date = new Date()) {
  await db.$executeRaw`
    UPDATE event_check_ins
       SET status = 'checked_out', check_out_time = GREATEST(check_in_time, ${at}::timestamptz)
     WHERE user_id = ${userId} AND status = 'checked_in' AND occurrence_id <> ${occurrenceId}::uuid`
  await db.$executeRaw`
    UPDATE presence_sessions
       SET departed_at = GREATEST(arrived_at, ${at}::timestamptz), departed_source = 'switch'
     WHERE user_id = ${userId} AND departed_at IS NULL AND occurrence_id <> ${occurrenceId}::uuid`
}

/**
 * Somebody who was at the event: a check-in that happened and has ended
 * (`checked_out`, `check_in_time` set). An event's room admits a check-in, not
 * a member row (D-064, SCRUM-1545), so a fixture that seats a member writes
 * this too. Checked out on purpose: nobody it writes is "here now", so the
 * headcounts a suite asserts are unchanged.
 */
export async function attended(eventId: string, ...userIds: string[]) {
  const occurrenceId = await occurrenceOf(eventId)
  const at = new Date(Date.now() - 30 * 60_000)
  await db.event_check_ins.createMany({
    data: userIds.map((user_id) => ({
      event_id: eventId,
      occurrence_id: occurrenceId,
      user_id,
      status: "checked_out" as const,
      check_in_time: at,
      check_out_time: at,
    })),
    skipDuplicates: true,
  })
}

/**
 * Put somebody in the room, through both writers.
 *
 * Production writes both while `event_check_ins` and `presence_sessions`
 * coexist: the check-in route creates the row and opens the session, and
 * `performCheckout` closes both. A fixture that writes only one is modelling a
 * state the product cannot produce, and after the occupancy cutover it reads as
 * an empty room.
 *
 * `lastSeen` defaults to now rather than to `at`. It no longer decides who is
 * inside — that is `departed_at IS NULL`, because silence means a backgrounded
 * app and not an empty room — but it does decide who counts as *stale*, which
 * is how a screen says which part of its number is inference.
 */
export async function putInRoom(opts: {
  eventId: string
  occurrenceId: string
  userId: string
  kind?: "attendee" | "staff"
  at?: Date
  lastSeen?: Date
}) {
  const at = opts.at ?? new Date()
  const lastSeen = opts.lastSeen ?? new Date()
  const kind = opts.kind ?? "attendee"

  await leaveOtherRooms(opts.userId, opts.occurrenceId, at)

  await db.event_check_ins.create({
    data: {
      event_id: opts.eventId,
      occurrence_id: opts.occurrenceId,
      user_id: opts.userId,
      kind,
      status: "checked_in",
      check_in_time: at,
      last_seen_at: lastSeen,
    },
  })
  await db.presence_sessions.create({
    data: {
      event_id: opts.eventId,
      occurrence_id: opts.occurrenceId,
      user_id: opts.userId,
      kind,
      arrived_at: at,
      last_seen_at: lastSeen,
    },
  })
}
