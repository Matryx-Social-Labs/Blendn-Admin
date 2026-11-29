import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET =
  process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"

jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"

import { signAccessToken } from "@/lib/mobile-auth"
import { venueDayFor } from "@/lib/venue-day"

import { attended, db, closeDb, makeUser, testId } from "./helpers"

/**
 * The repeatable benchmark — E15's deliverable.
 *
 * ## Why it counts queries and not milliseconds
 *
 * A wall-clock benchmark on a shared CI runner measures the runner. It is noisy
 * enough to need a wide threshold, and a threshold wide enough not to flake is
 * wide enough to miss the regressions worth catching — so it gets an
 * `--ignore` and then gets deleted. The register already warns that its own
 * performance numbers are static analysis "except where marked", and a flaky
 * timing gate would be worse than that: an authoritative-looking number nobody
 * trusts.
 *
 * Round trips are deterministic. The same code against the same fixture issues
 * the same number of queries on any machine, at any load, every time. And they
 * are what the findings in this epic are actually about — ten round trips per
 * ops tick, an N+1 on unread counts, a roster read whole to render one page.
 * None of those is a slow *query*; each is too *many* queries.
 *
 * ## The assertion that matters
 *
 * Not the absolute count — that is a ratchet, and useful, but it moves for
 * legitimate reasons. The one that catches real regressions is **the count must
 * not grow with the data**. A route that costs the same for a room of three and
 * a room of fifteen has no N+1 in it; a route whose cost tracks room size has
 * one, whatever its absolute number happens to be that week.
 *
 * That property is also what the fix in `374326e` established, and nothing
 * pinned it until now: both room reads loaded every `chat_group_members` row to
 * render one page, so their cost grew with the room while the need did not.
 *
 * ## How the counting works
 *
 * `lib/db.ts` exports a Proxy that resolves `globalThis.prisma` on **every
 * access**, lazily. So an instrumented client assigned to that global is picked
 * up by already-imported route modules, with no mocking and no change to
 * production code — the routes run against real Postgres exactly as they would
 * in CI, and every operation they issue is recorded on the way through.
 */

interface Recorded {
  calls: string[]
  /** Rows returned per operation, same order as `calls`. */
  rows: number[]
  reset(): void
}

let base: PrismaClient
let recorder: Recorded
let previousGlobal: PrismaClient | undefined

beforeAll(() => {
  previousGlobal = globalThis.prisma
  base = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  })

  const calls: string[] = []
  const rows: number[] = []
  const counting = base.$extends({
    query: {
      async $allOperations({
        model,
        operation,
        args,
        query,
      }: {
        model?: string
        operation: string
        args: unknown
        query: (a: unknown) => Promise<unknown>
      }) {
        // The slot is taken before the await: operations that overlap (a route
        // that reads in parallel) finish in any order, and pairing rows to calls
        // by push order would credit one operation's rows to another.
        const slot = calls.push(`${model ?? "raw"}.${operation}`) - 1
        rows[slot] = 0
        const result = await query(args)
        /*
         * Rows as well as round trips, and a recorded control is why.
         *
         * Counting calls alone catches an N+1 and is blind to the opposite
         * mistake: one query that reads far too much. Reverting the roster
         * lookup to `where: { chat_group_id }` — the exact regression this
         * benchmark was written alongside — left every call-count assertion
         * green, because reading three members and reading three hundred are
         * both one query.
         *
         * That is the cheaper failure to make and the harder one to see: it
         * never shows up as a slow query in a log, only as a route that gets
         * gradually heavier as rooms fill.
         */
        rows[slot] = Array.isArray(result) ? result.length : 0
        return result
      },
    },
  })

  globalThis.prisma = counting as unknown as PrismaClient
  recorder = {
    calls,
    rows,
    reset: () => {
      calls.length = 0
      rows.length = 0
    },
  }
})

// eslint-disable-next-line @typescript-eslint/no-require-imports
const groupMessagesRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route") as
  typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventsRoute = require("@/app/api/mobile/events/route") as
  typeof import("@/app/api/mobile/events/route")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const venuesRoute = require("@/app/api/mobile/venues/route") as
  typeof import("@/app/api/mobile/venues/route")

const users: string[] = []
const events: string[] = []
const venues: string[] = []
const HOUR = 60 * 60 * 1000

afterAll(async () => {
  /*
   * One hook, and the order inside it is the point. Two `afterAll`s — one
   * disconnecting the instrumented client, one deleting fixtures through the
   * helper client — raced to "Cannot use a pool after calling end on the pool":
   * the disconnect ran first and the cleanup then queried a closed pool.
   */
  if (events.length) {
    const groups = await db.chat_groups.findMany({
      where: { event_id: { in: events } },
      select: { id: true },
    })
    const ids = groups.map((g) => g.id)
    if (ids.length) {
      await db.chat_messages.deleteMany({ where: { chat_group_id: { in: ids } } })
      await db.chat_group_members.deleteMany({ where: { chat_group_id: { in: ids } } })
      await db.chat_groups.deleteMany({ where: { id: { in: ids } } })
    }
    await db.events.deleteMany({ where: { id: { in: events } } })
  }
  if (venues.length) {
    // Their venue days, whose check-ins go with them.
    await db.events.deleteMany({ where: { venue_id: { in: venues } } })
    await db.venues.deleteMany({ where: { id: { in: venues } } })
  }
  if (users.length) await db.user.deleteMany({ where: { id: { in: users } } })

  globalThis.prisma = previousGlobal
  await base.$disconnect()
  await closeDb()
})

/**
 * A live room with `members` people, of whom `speakers` have said something.
 *
 * The split is the whole point, and the first version did not have it: every
 * member spoke, so a fifteen-person room genuinely had fifteen distinct senders
 * on the page and the roster lookup read fifteen rows *correctly*. That fixture
 * cannot tell "reads the whole room" apart from "reads the page", because in it
 * they are the same set.
 *
 * With most members silent the two come apart, and the assertion becomes the
 * one worth making: cost tracks the page, not the room.
 */
async function room(members: number, speakers = members) {
  const owner = await makeUser(testId("qb_own"), "organizer")
  users.push(owner)
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("qb"),
      title: `Budget ${testId("t")}`,
      description: "integration fixture",
      start_time: new Date(now - HOUR),
      end_time: new Date(now + 3 * HOUR),
      timezone: "UTC",
      status: "published",
      organizer_id: owner,
    },
  })
  events.push(event.id)
  await db.event_occurrences.create({
    data: { event_id: event.id, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })
  const group = await db.chat_groups.create({
    data: { event_id: event.id, name: "room", status: "active" },
  })

  const people = []
  for (let i = 0; i < members; i++) {
    const id = await makeUser(testId(`qb_${i}`))
    users.push(id)
    const u = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
    await db.chat_group_members.create({
      data: { chat_group_id: group.id, user_id: id, anonymous_name: `Pseudo ${i}` },
    })
    if (i < speakers) {
      await db.chat_messages.create({
        data: { chat_group_id: group.id, user_id: id, content: `hello ${i}` },
      })
    }
    people.push({ id, token: signAccessToken(id, u.email) })
  }
  // Somebody who was there (D-064): an event's room admits a check-in, not a member row.
  await attended(event.id, ...people.map((p) => p.id))
  return { groupId: group.id, people }
}

interface Measured {
  calls: string[]
  /** Total rows the request pulled out of Postgres. */
  rows: number
  /** Rows read by operations against one model. */
  rowsFrom(prefix: string): number
}

/** Run a request with a clean counter and return what it cost. */
async function measure(run: () => Promise<Response>): Promise<Measured> {
  recorder.reset()
  const res = await run()
  expect(res.status).toBe(200)
  const calls = [...recorder.calls]
  const rows = [...recorder.rows]
  return {
    calls,
    rows: rows.reduce((a, b) => a + b, 0),
    rowsFrom: (prefix) =>
      calls.reduce((total, call, i) => (call.startsWith(prefix) ? total + rows[i] : total), 0),
  }
}

const readRoom = (groupId: string, token: string) =>
  groupMessagesRoute.GET(
    new NextRequest(`http://localhost/api/mobile/chat/groups/${groupId}/messages`, {
      headers: { authorization: `Bearer ${token}` },
    }),
    { params: Promise.resolve({ chatGroupId: groupId }) }
  ) as unknown as Promise<Response>

describe("the query counter itself", () => {
  it("records the operations a route issues", async () => {
    /*
     * The control, and it is the whole file's foundation: every assertion below
     * is a *comparison* of counts, and two equal numbers are also what a
     * recorder that has stopped recording produces. Zero equals zero.
     */
    const small = await room(2)
    const { calls, rows } = await measure(() => readRoom(small.groupId, small.people[0].token))

    expect(calls.length).toBeGreaterThan(0)
    expect(calls.some((c) => c.startsWith("chat_messages."))).toBe(true)
    // Rows too, or every row assertion below compares zero against zero.
    expect(rows).toBeGreaterThan(0)
  })
})

describe("cost does not grow with the room", () => {
  it("reads a page of messages in the same number of queries at 3 and at 15", async () => {
    /*
     * The N+1 guard, and the property `374326e` established.
     *
     * Both room reads used to load every `chat_group_members` row before the
     * messages were even fetched, so the *rows* grew with the room. This asserts
     * the stronger and more durable version: the number of round trips does not
     * move at all. A future change that fetched a pseudonym per sender — the
     * obvious way to write this if you did not know better — would pass every
     * correctness test in `room-pseudonyms.itest.ts` and fail here.
     */
    // Three speakers in both. The rooms differ only in how many silent people
    // are sitting in them, which is exactly what must not cost anything.
    const small = await room(3, 3)
    const large = await room(15, 3)

    const small3 = await measure(() => readRoom(small.groupId, small.people[0].token))
    const large15 = await measure(() => readRoom(large.groupId, large.people[0].token))

    // The control for the comparison: both rooms must actually have returned
    // their messages, or this compares two identically broken requests.
    expect(small3.calls.length).toBeGreaterThan(0)
    expect(large15.calls.length).toBeGreaterThan(0)

    expect({
      atThree: small3.calls.length,
      atFifteen: large15.calls.length,
      hint:
        small3.calls.length === large15.calls.length
          ? ""
          : `Queries grew with room size: ${JSON.stringify(large15.calls)} vs ${JSON.stringify(small3.calls)}`,
    }).toEqual({ atThree: small3.calls.length, atFifteen: small3.calls.length, hint: "" })

    /*
     * And the rows, which is the half a call count cannot see. The page is the
     * same size in both rooms, so the members read for it must be too.
     */
    expect({
      membersAtThree: small3.rowsFrom("chat_group_members."),
      membersAtFifteen: large15.rowsFrom("chat_group_members."),
      hint: "",
    }).toEqual({
      membersAtThree: small3.rowsFrom("chat_group_members."),
      membersAtFifteen: small3.rowsFrom("chat_group_members."),
      hint: "",
    })
  })

  it("issues exactly one member lookup, whatever the room size", async () => {
    /*
     * Sharper than the count comparison, and it survives the absolute budget
     * changing for unrelated reasons. One page, one roster read.
     */
    const large = await room(12, 2)
    const { calls } = await measure(() => readRoom(large.groupId, large.people[0].token))

    const memberReads = calls.filter((c) => c.startsWith("chat_group_members.") && c !== "chat_group_members.updateMany")
    expect({ memberReads, hint: "" }).toEqual({
      memberReads: ["chat_group_members.findMany"],
      hint: "",
    })
    // And one write: the reader's own read marker, which the newest page sets
    // (step 9) — one row, whatever the room size, and none when it has not moved (SCRUM-1225).
    expect(calls.filter((c) => c === "chat_group_members.updateMany")).toEqual(["chat_group_members.updateMany"])
  })
})

describe("the feed's cost does not grow with the catalogue", () => {
  it("costs the same for 2 events and for 10", async () => {
    /*
     * `GET /events` fans out per page: favourites, check-ins, and the events
     * themselves. Those are three fixed round trips whatever the page holds —
     * the shape that must not become one lookup per card.
     */
    const viewerId = await makeUser(testId("qb_feed"))
    users.push(viewerId)
    const viewer = await db.user.findUniqueOrThrow({
      where: { id: viewerId },
      select: { email: true },
    })
    const token = signAccessToken(viewerId, viewer.email)

    const feed = (search: string) =>
      eventsRoute.GET(
        new NextRequest(`http://localhost/api/mobile/events?limit=50&search=${search}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ) as unknown as Promise<Response>

    const now = Date.now()
    const make = async (tag: string) => {
      const e = await db.events.create({
        data: {
          slug: testId("qbf"),
          title: `${tag} gathering`,
          description: `${tag} gathering`,
          start_time: new Date(now + HOUR),
          end_time: new Date(now + 3 * HOUR),
          timezone: "UTC",
          status: "published",
          visibility: "public",
          organizer_id: viewerId,
        },
      })
      events.push(e.id)
    }

    /*
     * Two independent terms, and this is not tidiness — it is the difference
     * between measuring the route and measuring a cache.
     *
     * The first draft grew one set of events and asked twice with the same
     * term. `GET /events` memoises on the filter inputs, so the second request
     * was answered from that cache and issued *fewer* queries than the first:
     * the assertion failed reporting that cost had "grown" when the second call
     * had barely reached the database at all. A cached comparison cannot detect
     * an N+1; it hides one.
     */
    const smallTag = `qbfa${Date.now().toString(36).replace(/\d/g, "")}z`
    const largeTag = `qbfb${Date.now().toString(36).replace(/\d/g, "")}z`

    for (let i = 0; i < 2; i++) await make(smallTag)
    for (let i = 0; i < 10; i++) await make(largeTag)

    /*
     * Warm first, then measure twice.
     *
     * `product_events` records an app-open and a feed-browse **once per person
     * per day**, so the first request of the day pays two writes the second
     * does not — and without this the two measurements differed by exactly
     * that, reporting cost as having "grown" when it had fallen. The question
     * this test asks is whether cost grows with the number of events; a
     * constant paid once a day is not that, and warming excludes it honestly
     * rather than by pretending it is not there.
     *
     * Warmed with a THIRD term, never one of the two being measured. `GET
     * /events` memoises on its filter inputs, so warming with `smallTag` would
     * put that term in the route's own cache and the measured call would barely
     * reach the database — which is precisely the trap the two-term design
     * above exists to avoid, and which this warm-up walked straight into on the
     * first attempt.
     */
    await feed(`qbwarm${Date.now().toString(36).replace(/\d/g, "")}z`)

    const two = await measure(() => feed(smallTag))
    const ten = await measure(() => feed(largeTag))

    expect(two.calls.length).toBeGreaterThan(0)
    expect({
      atTwo: two.calls.length,
      atTen: ten.calls.length,
      hint:
        two.calls.length === ten.calls.length
          ? ""
          : `The feed's round trips grew with the number of events: ${JSON.stringify(ten.calls)}`,
    }).toEqual({ atTwo: two.calls.length, atTen: two.calls.length, hint: "" })
  })
})

describe("the Places list's cost does not grow with the page", () => {
  it("costs the same for 2 venues and for 10, each with people live and half taken over (HM-I05)", async () => {
    /*
     * Every row carries `liveNow` and passes the hiding rule, and both are the
     * shape that drifts into one lookup per venue: a count per venue day, an
     * `eventTakingOver` per venue. Each venue here has somebody live and every
     * other one an event taking it over, so a per-venue read would show.
     */
    const viewerId = await makeUser(testId("qb_places"))
    users.push(viewerId)
    // An onboarded adult: `liveNow` is read only for somebody the venue page would answer.
    await db.profiles.upsert({
      where: { id: viewerId },
      create: { id: viewerId, name: "Test", onboarded: true, date_of_birth: new Date(Date.now() - 30 * 365.25 * 86_400_000) },
      update: { onboarded: true, date_of_birth: new Date(Date.now() - 30 * 365.25 * 86_400_000) },
    })
    const viewer = await db.user.findUniqueOrThrow({ where: { id: viewerId }, select: { email: true } })
    const token = signAccessToken(viewerId, viewer.email)
    const list = (tag: string) =>
      venuesRoute.GET(
        new NextRequest(`http://localhost/api/mobile/venues?limit=50&search=${tag}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ) as unknown as Promise<Response>

    const make = async (tag: string, i: number) => {
      const venue = await db.venues.create({
        data: {
          name: `${tag} place ${i}`,
          latitude: 12.97,
          longitude: 77.64,
          geofence: { type: "circle", lat: 12.97, lng: 77.64, radius: 60, buffer: 20 },
          timezone: "UTC",
          day_reset_hour: (new Date().getUTCHours() + 12) % 24,
        },
      })
      venues.push(venue.id)
      const day = await venueDayFor(venue.id)
      const guest = await makeUser(testId("qb_live"))
      users.push(guest)
      await db.event_check_ins.create({
        data: {
          event_id: day!.id,
          occurrence_id: day!.occurrenceId,
          user_id: guest,
          status: "checked_in",
          check_in_time: new Date(),
          expires_at: new Date(Date.now() + HOUR),
        },
      })
      if (i % 2 === 1) return
      const start = new Date(Date.now() + HOUR / 2)
      const end = new Date(start.getTime() + 3 * HOUR)
      const event = await db.events.create({
        data: {
          slug: testId("qbp"),
          title: `${tag} night`,
          description: "integration fixture",
          start_time: start,
          end_time: end,
          timezone: "UTC",
          status: "published",
          visibility: "public",
          organizer_id: viewerId,
          venue_id: venue.id,
          venue_link_status: "confirmed",
          occurrences: { create: { occurs_on: new Date(start.toISOString().slice(0, 10)), start_time: start, end_time: end } },
        },
      })
      events.push(event.id)
    }

    const smallTag = `qbpa${Date.now().toString(36).replace(/\d/g, "")}z`
    const largeTag = `qbpb${Date.now().toString(36).replace(/\d/g, "")}z`
    for (let i = 0; i < 2; i++) await make(smallTag, i)
    for (let i = 0; i < 10; i++) await make(largeTag, i)

    await list(`qbpwarm${Date.now().toString(36).replace(/\d/g, "")}z`)
    const two = await measure(() => list(smallTag))
    const ten = await measure(() => list(largeTag))

    expect(two.calls.length).toBeGreaterThan(0)
    expect({
      atTwo: two.calls.length,
      atTen: ten.calls.length,
      hint:
        two.calls.length === ten.calls.length
          ? ""
          : `The Places list's round trips grew with the page: ${JSON.stringify(ten.calls)}`,
    }).toEqual({ atTwo: two.calls.length, atTen: two.calls.length, hint: "" })
  })
})
