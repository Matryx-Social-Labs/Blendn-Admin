// `performCheckout` emits a socket event, which pulls in socket-server ->
// mobile-auth -> jose. `jose` is pure ESM with no CommonJS build and Jest
// cannot load it. Free in production, where server.ts loads socket-server
// anyway; stubbed here so the sweeper can be tested at all.
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { NextRequest } from "next/server"

import { sweepPresence, MASS_CHECKOUT_THRESHOLD, MASS_CHECKOUT_FLOOR, SWEEP_INTERVAL_MS } from "@/lib/presence-sweeper"
import { getOccupancy } from "@/lib/occupancy"
import { DEPARTURE_GRACE_MINUTES, DEPARTURE_ALLOWANCE_MINUTES } from "@/lib/presence"
import { seatAtTheDoor } from "@/lib/check-in-core"
import { db as appDb } from "@/lib/db"
import { signAccessToken } from "@/lib/mobile-auth"

import { db, closeDb, makeUser, testId } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const presenceRoute = require("@/app/api/mobile/events/[eventId]/presence/route") as typeof import("@/app/api/mobile/events/[eventId]/presence/route")

/**
 * The sweeper, against real rows.
 *
 * `lib/presence.ts` decides and is unit-tested; this checks the applying —
 * idempotency, the mass-checkout guard, and the fact that silence never empties
 * a room mid-event.
 */

const users: string[] = []
const events: string[] = []

const LAT = 12.9784
const LNG = 77.6408
const FENCE = { type: "circle", lat: LAT, lng: LNG, radius: 40, buffer: 20 }

afterAll(async () => {
  if (events.length) {
    // What the door writes besides the check-in (the re-check-in test).
    await db.chat_group_members.deleteMany({ where: { chat_group: { event_id: { in: events } } } })
    await db.chat_groups.deleteMany({ where: { event_id: { in: events } } })
    await db.event_match_preferences.deleteMany({ where: { event_id: { in: events } } })
    await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
    await db.event_check_ins.deleteMany({ where: { event_id: { in: events } } })
    await db.event_occurrences.deleteMany({ where: { event_id: { in: events } } })
    await db.events.deleteMany({ where: { id: { in: events } } })
  }
  if (users.length) await db.user.deleteMany({ where: { id: { in: users } } })
  await closeDb()
})

const ago = (mins: number) => new Date(Date.now() - mins * 60_000)

async function liveEvent() {
  const owner = await makeUser(testId("sw_own"), "organizer")
  users.push(owner)
  const event = await db.events.create({
    data: {
      slug: testId("sw"),
      title: "Sweeper fixture",
      description: "integration fixture",
      start_time: ago(60),
      end_time: new Date(Date.now() + 3 * 60 * 60_000),
      timezone: "UTC",
      status: "published",
      visibility: "public",
      organizer_id: owner,
      latitude: LAT,
      longitude: LNG,
      geofence: FENCE,
    },
  })
  events.push(event.id)
  const occ = await db.event_occurrences.create({
    data: {
      event_id: event.id,
      occurs_on: new Date(event.start_time.toISOString().slice(0, 10)),
      start_time: event.start_time,
      end_time: event.end_time,
    },
  })
  return { eventId: event.id, occurrenceId: occ.id }
}

async function present(
  eventId: string,
  occurrenceId: string,
  label: string,
  over: Partial<{
    kind: "attendee" | "staff"
    left_area_at: Date | null
    departure_prompted_at: Date | null
    last_seen_at: Date | null
  }> = {}
) {
  const userId = await makeUser(testId(label))
  users.push(userId)
  const kind = over.kind ?? "attendee"
  const lastSeen = over.last_seen_at ?? ago(5)

  const row = await db.event_check_ins.create({
    data: {
      event_id: eventId,
      occurrence_id: occurrenceId,
      user_id: userId,
      status: "checked_in",
      check_in_time: ago(60),
      kind,
      left_area_at: over.left_area_at ?? null,
      departure_prompted_at: over.departure_prompted_at ?? null,
      last_seen_at: lastSeen,
    },
  })

  /*
   * And the session, because production opens one at check-in and
   * `performCheckout` closes both. This fixture wrote the check-in alone, which
   * was invisible while occupancy read that table and became eight failures the
   * moment it read sessions — every one of them "expected 3, received 0",
   * describing a room the product cannot actually produce.
   */
  await db.presence_sessions.create({
    data: {
      event_id: eventId,
      occurrence_id: occurrenceId,
      user_id: userId,
      kind,
      arrived_at: ago(60),
      last_seen_at: lastSeen,
    },
  })

  return row
}

describe("the sweeper acts on time passing", () => {
  it("leaves someone alone while the allowance is still running", async () => {
    /*
     * This used to assert a prompt. The prompt wrote a timestamp and notified
     * nobody, so the sweeper recorded `no_response` to a question never asked;
     * it is gone, and the twenty-minute total tolerance is unchanged.
     */
    const { eventId, occurrenceId } = await liveEvent()
    // Four inside; only one has been out long enough. One in four is exactly at
    // the guard threshold, not over it.
    const out = await present(eventId, occurrenceId, "p1", {
      left_area_at: ago(DEPARTURE_GRACE_MINUTES + 5),
    })
    await present(eventId, occurrenceId, "p2")
    await present(eventId, occurrenceId, "p3")
    await present(eventId, occurrenceId, "p4")

    await sweepPresence()

    const row = await db.event_check_ins.findUniqueOrThrow({ where: { id: out.id } })
    // Past the grace, inside the allowance: still counted.
    expect(row.status).toBe("checked_in")
  })

  it("checks out someone who never answered the prompt", async () => {
    const { eventId, occurrenceId } = await liveEvent()
    const gone = await present(eventId, occurrenceId, "g1", {
      left_area_at: ago(120),
    })
    for (const l of ["g2", "g3", "g4", "g5"]) await present(eventId, occurrenceId, l)

    await sweepPresence()
    const row = await db.event_check_ins.findUniqueOrThrow({ where: { id: gone.id } })
    expect(row.status).toBe("checked_out")
    expect(row.check_out_time).not.toBeNull()
    expect((await getOccupancy(eventId)).inside).toBe(4)
    // Out and stayed out: inferred, so the sweeper's (SCRUM-484).
    const session = await db.presence_sessions.findFirstOrThrow({
      where: { event_id: eventId, user_id: gone.user_id },
      select: { departed_source: true },
    })
    expect(session.departed_source).toBe("sweeper")
  })

  it("is idempotent — a second pass changes nothing", async () => {
    // The sweeper runs every five minutes and must not care what the last pass
    // did.
    const { eventId, occurrenceId } = await liveEvent()
    await present(eventId, occurrenceId, "i1", {
      left_area_at: ago(120),
    })
    for (const l of ["i2", "i3", "i4", "i5"]) await present(eventId, occurrenceId, l)

    const first = await sweepPresence()
    const second = await sweepPresence()
    expect(first.checkedOut).toBe(1)
    expect(second.checkedOut).toBe(0)
    expect((await getOccupancy(eventId)).inside).toBe(4)
  })

  it("leaves alone anyone still inside", async () => {
    const { eventId, occurrenceId } = await liveEvent()
    await present(eventId, occurrenceId, "in1")
    await present(eventId, occurrenceId, "in2")
    const result = await sweepPresence()
    expect(result.checkedOut).toBe(0)
    expect((await getOccupancy(eventId)).inside).toBe(2)
  })
})

describe("the mass-checkout guard", () => {
  it("acts on NOBODY when too much of a real crowd would go at once", async () => {
    // A venue whose wifi dies produces a burst of out-of-fence readings that
    // look exactly like everyone leaving. Emptying the room on the organiser's
    // screen would read as an evacuation.
    const { eventId, occurrenceId } = await liveEvent()
    // Six of eight — over the share, and enough people for the share to mean
    // something. This case used to be three of four; see the test below for why
    // that is no longer guarded.
    for (const l of ["m1", "m2", "m3", "m4", "m5", "m6"]) {
      await present(eventId, occurrenceId, l, { left_area_at: ago(120) })
    }
    for (const l of ["m7", "m8"]) await present(eventId, occurrenceId, l)

    const result = await sweepPresence()
    expect(result.guarded).toContain(eventId)
    expect(result.checkedOut).toBe(0)
    // Everyone still counted.
    expect((await getOccupancy(eventId)).inside).toBe(8)
  })

  it("does NOT guard a small room, however large the share", async () => {
    /*
     * The fix, and the reason the test above had to change.
     *
     * The share alone made auto-checkout unreachable in a small room. One
     * person leaving a room of two is 100%; three of four is 75%; both used to
     * trip a 25% threshold. So at a book club nobody was ever closed out and
     * occupancy only climbed — and at the end of EVERY event, when everyone
     * leaves at once, the guard tripped by construction and the room never
     * emptied.
     *
     * The guard is about a venue-wide signal failure, which is a phenomenon of
     * crowds. Three people leaving a room of four is three people leaving.
     */
    const { eventId, occurrenceId } = await liveEvent()
    for (const l of ["s1", "s2", "s3"]) {
      await present(eventId, occurrenceId, l, { left_area_at: ago(120) })
    }
    await present(eventId, occurrenceId, "s4")

    const result = await sweepPresence()
    expect(result.guarded).not.toContain(eventId)
    expect(result.checkedOut).toBe(3)
    expect((await getOccupancy(eventId)).inside).toBe(1)
  })

  it("does not trip below the threshold", async () => {
    const { eventId, occurrenceId } = await liveEvent()
    await present(eventId, occurrenceId, "t1", {
      left_area_at: ago(120),
    })
    for (const l of ["t2", "t3", "t4", "t5", "t6"]) await present(eventId, occurrenceId, l)

    // 1 of 6 is under 25%.
    const result = await sweepPresence()
    expect(result.guarded).not.toContain(eventId)
    expect(result.checkedOut).toBe(1)
  })

  it("measures the share against the whole room, not the few rows the sweep reads", async () => {
    // The sweep reads only rows it can act on (out of the fence, or past the day's end);
    // five leavers among forty are 12.5% of the room -- not five of five.
    const { eventId, occurrenceId } = await liveEvent()
    for (let i = 0; i < MASS_CHECKOUT_FLOOR; i++) await present(eventId, occurrenceId, `w${i}`, { left_area_at: ago(120) })
    for (let i = 0; i < 35; i++) await present(eventId, occurrenceId, `x${i}`)

    const result = await sweepPresence()
    expect(result.guarded).not.toContain(eventId)
    expect(result.checkedOut).toBe(MASS_CHECKOUT_FLOOR)
    expect((await getOccupancy(eventId)).inside).toBe(35)
    expect(result.examined).toBeGreaterThanOrEqual(40)
  })

  it("has a threshold that is a share AND a floor that is a count", () => {
    /*
     * Both, because either alone is wrong. A share with no floor cannot tell a
     * small room from a failing venue; a count with no share would trip on five
     * people leaving a festival.
     */
    expect(MASS_CHECKOUT_THRESHOLD).toBeGreaterThan(0)
    expect(MASS_CHECKOUT_THRESHOLD).toBeLessThan(1)
    expect(MASS_CHECKOUT_FLOOR).toBeGreaterThan(1)
    expect(Number.isInteger(MASS_CHECKOUT_FLOOR)).toBe(true)
  })
})

describe("the guard's hold (SCRUM-1331)", () => {
  /*
   * A tripped guard counted the same people again every pass, tripped again,
   * and closed nobody until the day was over. Now it holds them for three
   * passes: a phone that answers from inside stays, the rest go.
   */
  const HOLD = 3 * SWEEP_INTERVAL_MS
  const LONG_OUT = { left_area_at: ago(120) }

  /** Eighteen in the room, `out` of them read outside for two hours. */
  async function roomOf18(label: string, out: number) {
    const { eventId, occurrenceId } = await liveEvent()
    const rows = []
    for (let i = 0; i < 18; i++) rows.push(await present(eventId, occurrenceId, `${label}${i}`, i < out ? LONG_OUT : {}))
    return { eventId, rows, stillIn: async () => (await getOccupancy(eventId)).inside }
  }
  const leave = (rows: { id: string }[]) =>
    db.event_check_ins.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: LONG_OUT })

  it("holds a burst of 5 of 18 once; the one who pings from inside stays, the other four go when the hold has run out and not before", async () => {
    const { eventId, rows, stillIn } = await roomOf18("ho", 5)
    const [back] = rows
    const tripped = new Date()

    expect((await sweepPresence(tripped)).guarded).toContain(eventId)
    expect(await stillIn()).toBe(18)

    const ping = await presenceRoute.POST(
      new NextRequest(`http://localhost/api/mobile/events/${eventId}/presence`, {
        method: "POST",
        headers: { authorization: `Bearer ${signAccessToken(back.user_id, `${back.user_id}@itest.invalid`)}`, "content-type": "application/json" },
        body: JSON.stringify({ latitude: LAT, longitude: LNG, accuracy: 10 }),
      }),
      { params: Promise.resolve({ eventId }) }
    )
    expect(((await ping.json()) as { data: { status: string } }).data.status).toBe("inside")

    // A pass a millisecond short of the hold: nobody goes, and it does not trip again.
    expect((await sweepPresence(new Date(tripped.getTime() + HOLD - 1))).guarded).not.toContain(eventId)
    expect(await stillIn()).toBe(18)

    // A pass at the hold exactly.
    expect((await sweepPresence(new Date(tripped.getTime() + HOLD))).guarded).not.toContain(eventId)
    expect(await stillIn()).toBe(14)
    const stayed = await db.event_check_ins.findUniqueOrThrow({ where: { id: back.id } })
    expect(stayed).toMatchObject({ status: "checked_in", left_area_at: null, departure_prompted_at: null })
  })

  it("does not count the held toward a few more who leave: those go at once", async () => {
    const { eventId, rows, stillIn } = await roomOf18("fe", 5)
    const tripped = new Date()
    await sweepPresence(tripped)

    await leave(rows.slice(5, 8))
    const next = await sweepPresence(new Date(tripped.getTime() + SWEEP_INTERVAL_MS))
    expect(next.guarded).not.toContain(eventId)
    expect(await stillIn()).toBe(15)
  })

  it("holds each later burst on its own clock", async () => {
    const { eventId, rows, stillIn } = await roomOf18("se", 5)
    const first = new Date()
    await sweepPresence(first)

    await leave(rows.slice(5, 10))
    const second = new Date(first.getTime() + SWEEP_INTERVAL_MS)
    expect((await sweepPresence(second)).guarded).toContain(eventId)
    expect(await stillIn()).toBe(18)

    // A third trips the very pass at which the first one's hold runs out: the first five still go.
    await leave(rows.slice(10, 15))
    const third = new Date(first.getTime() + HOLD)
    expect((await sweepPresence(third)).guarded).toContain(eventId)
    expect(await stillIn()).toBe(13)

    await sweepPresence(new Date(second.getTime() + HOLD))
    expect(await stillIn()).toBe(8)
    await sweepPresence(new Date(third.getTime() + HOLD))
    expect(await stillIn()).toBe(3)
  })

  /** One pass, with this person's phone answering from inside right after the pass has read the rooms. */
  async function sweepWhileAnswering(id: string) {
    const read = appDb.event_check_ins.findMany.bind(appDb.event_check_ins)
    const spy = jest.spyOn(appDb.event_check_ins, "findMany").mockImplementationOnce((async (args: never) => {
      const open = await read(args)
      await db.event_check_ins.update({ where: { id }, data: { left_area_at: null } })
      return open
    }) as never)
    try {
      return await sweepPresence()
    } finally {
      spy.mockRestore()
    }
  }

  it("puts no mark on somebody whose phone answers between the pass's read and its mark", async () => {
    const { eventId, rows } = await roomOf18("ra", 5)

    expect((await sweepWhileAnswering(rows[0].id)).guarded).toContain(eventId)
    const row = await db.event_check_ins.findUniqueOrThrow({ where: { id: rows[0].id } })
    expect(row).toMatchObject({ status: "checked_in", left_area_at: null, departure_prompted_at: null })
  })

  it("checks out nobody whose phone answers between the pass's read and its check-outs", async () => {
    const { rows } = await roomOf18("an", 1)

    await sweepWhileAnswering(rows[0].id)
    const row = await db.event_check_ins.findUniqueOrThrow({ where: { id: rows[0].id } })
    expect(row).toMatchObject({ status: "checked_in", left_area_at: null })
  })

  it("still closes somebody whose day is over on the very pass that holds a burst", async () => {
    const { eventId, rows, stillIn } = await roomOf18("en", 5)
    const yesterday = await db.event_occurrences.create({
      data: { event_id: eventId, occurs_on: new Date(ago(26 * 60).toISOString().slice(0, 10)), start_time: ago(26 * 60), end_time: ago(22 * 60) },
    })
    const late = await present(eventId, yesterday.id, "late")

    expect((await sweepPresence()).guarded).toContain(eventId)
    const statusOf = async (id: string) => (await db.event_check_ins.findUniqueOrThrow({ where: { id } })).status
    expect(await statusOf(late.id)).toBe("checked_out")
    expect(await statusOf(rows[0].id)).toBe("checked_in")
    expect(await stillIn()).toBe(18)
  })

  it("holds them and still sweeps the other rooms when the hold cannot be written, and trips again", async () => {
    const { eventId, rows, stillIn } = await roomOf18("fa", 5)
    const other = await roomOf18("ot", 1)
    void appDb.$executeRaw // lib/db makes its client on first touch; the spy goes on that client
    const client = globalThis.prisma!
    const write = client.$executeRaw
    const spy = jest.spyOn(client, "$executeRaw").mockImplementation(function (this: unknown, ...args: unknown[]) {
      return args.flat().includes(rows[0].id) ? Promise.reject(new Error("statement timeout")) : Reflect.apply(write, this, args)
    } as never)
    try {
      await expect(sweepPresence()).resolves.toMatchObject({ guarded: expect.arrayContaining([eventId]) })
    } finally {
      spy.mockRestore()
    }
    expect(await stillIn()).toBe(18)
    expect(await other.stillIn()).toBe(17)

    expect((await sweepPresence()).guarded).toContain(eventId)
    expect(await stillIn()).toBe(18)
  })

  it("is on the row, so a restart between two passes changes nothing", async () => {
    const { eventId, stillIn } = await roomOf18("re", 5)
    const tripped = new Date()
    expect((await sweepPresence(tripped)).guarded).toContain(eventId)

    // The process that comes back has its own copy of the module and none of the first one's memory. Prisma alone is
    // shared: the client on `globalThis` takes a second copy's `Prisma.empty` for a value and the SQL does not parse.
    const prisma = jest.requireActual("@prisma/client")
    let restarted!: typeof import("@/lib/presence-sweeper")
    jest.isolateModules(() => {
      jest.doMock("@prisma/client", () => prisma)
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      restarted = require("@/lib/presence-sweeper")
    })
    expect(restarted.sweepPresence).not.toBe(sweepPresence)

    expect((await restarted.sweepPresence(new Date(tripped.getTime() + HOLD - 1))).guarded).not.toContain(eventId)
    expect(await stillIn()).toBe(18)
    await restarted.sweepPresence(new Date(tripped.getTime() + HOLD))
    expect(await stillIn()).toBe(13)
  })
})

describe("silence never empties a room mid-event", () => {
  it("leaves everyone alone when nobody has pinged for hours", async () => {
    // The failure this whole design guards against. No ping means a backgrounded
    // app, a basement, a dead battery — not an empty room.
    const { eventId, occurrenceId } = await liveEvent()
    for (const l of ["s1", "s2", "s3"]) {
      await present(eventId, occurrenceId, l, { last_seen_at: ago(240) })
    }

    const result = await sweepPresence()
    expect(result.checkedOut).toBe(0)
    expect((await getOccupancy(eventId)).inside).toBe(3)
  })
})

describe("staff", () => {
  it("are not swept out mid-event, however long they have been outside", async () => {
    const { eventId, occurrenceId } = await liveEvent()
    const crew = await present(eventId, occurrenceId, "crew", {
      kind: "staff",
      left_area_at: ago(180),
      departure_prompted_at: ago(120),
    })
    for (const l of ["c2", "c3", "c4"]) await present(eventId, occurrenceId, l)

    await sweepPresence()
    const row = await db.event_check_ins.findUniqueOrThrow({ where: { id: crew.id } })
    expect(row.status).toBe("checked_in")
  })
})

describe("coming back", () => {
  it("a re-check-in starts a new visit: the sweeper does not check them out on the old departure", async () => {
    /*
     * Staging, Room A: out at 21:21 (left_area_at), checked out, back through
     * the door at 21:29 — and the row kept 21:21, so the sweeper read the new
     * visit as twenty minutes outside and checked them out at 21:43 from inside.
     */
    const { eventId, occurrenceId } = await liveEvent()
    const back = await present(eventId, occurrenceId, "back", {
      left_area_at: ago(DEPARTURE_ALLOWANCE_MINUTES + 30),
      departure_prompted_at: ago(DEPARTURE_ALLOWANCE_MINUTES + 25),
    })
    await db.event_check_ins.update({ where: { id: back.id }, data: { status: "checked_out", check_out_time: ago(10) } })
    for (const l of ["b2", "b3", "b4", "b5"]) await present(eventId, occurrenceId, l)

    const event = await db.events.findUniqueOrThrow({
      where: { id: eventId },
      include: { venue: { select: { owner_org_id: true } } },
    })
    await seatAtTheDoor({
      event,
      occurrenceId,
      userId: back.user_id,
      profile: null,
      point: { lat: LAT, lng: LNG },
      deviceInfo: undefined,
      now: new Date(),
    })

    await sweepPresence()
    const row = await db.event_check_ins.findUniqueOrThrow({ where: { id: back.id } })
    expect(row.status).toBe("checked_in")
    expect(row.left_area_at).toBeNull()
    expect(row.departure_prompted_at).toBeNull()
  })
})
