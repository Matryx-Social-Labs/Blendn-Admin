process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET ?? "itest-nextauth-secret-0123456789abcdefghij"

jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
const mockNotifyWave = jest.fn(async (..._a: unknown[]): Promise<void> => undefined)
jest.mock("@/lib/wave-push", () => ({
  ...jest.requireActual<typeof import("@/lib/wave-push")>("@/lib/wave-push"),
  notifyWave: (...a: unknown[]) => mockNotifyWave(...a),
}))

import { hereNow, hereNowFor } from "@/lib/attendee-counts"
import { hereNowWhere } from "@/lib/event-kind"
import { roomHandle } from "@/lib/room-handle"
import { presentMembersAt, occurrenceHereNow } from "@/lib/crews/presence"
import { quietHolds } from "@/lib/quiet-hours"
import { cancelEventCheckIns } from "@/lib/event-cancellation"
import { refuseBigRoomWhileDown } from "@/lib/moderation/degraded-room"
import { BREAKER_FAILURES_TO_OPEN, recordTextFailure, recordTextSuccess } from "@/lib/moderation/text-breaker"
import { canJoinEventRoom } from "@/lib/socket-auth"
import { CONFIRMED_WINDOW_MINUTES } from "@/lib/presence"

import { db, makeEvent, makeUser, occurrenceOf, putInRoom, testId } from "./helpers"
import { befriend, call, cleanupCrewWorld, crewOf, liveEvent, person, socketHarness, until, world, type Person } from "./crew-world"
import * as gl from "./go-live-world"
import { recordStatements } from "./statements"

/**
 * D-065 (SCRUM-1573): "here now" is an open check-in with a ping in the last
 * `CONFIRMED_WINDOW_MINUTES` (at a venue day, an open Go Live window). A guest
 * silent for longer is "here earlier": still checked in, still reachable, never
 * counted or listed as here. Real routes against a db:migrate database.
 *
 * The world: three who pinged (V, P1, P2), two silent for 31 minutes (S1, S2),
 * one who checked out (O, the viewer: they attended, so the roster, the deck
 * and the people list open to them, and they are in none of the numbers), and
 * a host on the room's moderator row.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const r = {
  groups: require("@/app/api/mobile/chat/groups/route"),
  participants: require("@/app/api/mobile/chat/groups/[chatGroupId]/participants/route"),
  messages: require("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route"),
  preview: require("@/app/api/mobile/events/[eventId]/room-preview/route"),
  detail: require("@/app/api/mobile/events/[eventId]/route"),
  list: require("@/app/api/mobile/events/route"),
  roster: require("@/app/api/mobile/events/[eventId]/checkins/route"),
  people: require("@/app/api/mobile/events/[eventId]/people/route"),
  matches: require("@/app/api/mobile/events/[eventId]/matches/route"),
  waves: require("@/app/api/mobile/events/[eventId]/waves/route"),
  friendsHere: require("@/app/api/mobile/events/[eventId]/friends-here/route"),
  active: require("@/app/api/mobile/checkins/active/route"),
  checkout: require("@/app/api/mobile/events/[eventId]/checkout/route"),
}
/* eslint-enable @typescript-eslint/no-require-imports */

const sockets = socketHarness()
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000)
const SILENT = CONFIRMED_WINDOW_MINUTES + 1

beforeAll(() => sockets.start())
afterAll(async () => {
  await sockets.stop()
  await db.event_waves.deleteMany({ where: { event_id: { in: world.events } } })
  await db.user_interests.deleteMany({ where: { user_id: { in: world.users } } })
  await db.categories.deleteMany({ where: { slug: { startsWith: "itest-silent-" } } })
  await gl.cleanupWorld()
  await cleanupCrewWorld()
}, 120_000)

/** Age a check-in's last ping, as a phone that stopped pinging would leave it. */
const age = (eventId: string, userId: string, minutes: number) =>
  db.event_check_ins.updateMany({ where: { event_id: eventId, user_id: userId }, data: { last_seen_at: minutesAgo(minutes) } })
/** What the presence route writes on a ping it persists. */
const ping = (eventId: string, userId: string) => age(eventId, userId, 0)

async function room() {
  const host = await person("sg_host")
  const { eventId, occurrenceId } = await liveEvent(host.id)
  // A city of its own, so the events list (one city at a time) shows this card.
  const city = `Qasg${testId("c").replace(/[^a-z0-9]/gi, "").slice(-8)}`
  await db.events.update({ where: { id: eventId }, data: { city, curated_at: new Date() } })
  const chat = await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId }, select: { id: true } })
  await db.chat_group_members.create({ data: { chat_group_id: chat.id, user_id: host.id, anonymous_name: testId("Heron"), role: "moderator" } })
  const seat = async (label: string) => {
    const p = await person(label)
    await putInRoom({ eventId, occurrenceId, userId: p.id })
    await db.chat_group_members.create({ data: { chat_group_id: chat.id, user_id: p.id, anonymous_name: testId("Otter") } })
    return p
  }
  return { eventId, occurrenceId, roomId: chat.id, city, host, seat }
}

async function world6() {
  const w = await room()
  const [V, P1, P2, S1, S2, O] = [await w.seat("sg_v"), await w.seat("sg_p1"), await w.seat("sg_p2"), await w.seat("sg_s1"), await w.seat("sg_s2"), await w.seat("sg_o")]
  await age(w.eventId, S1.id, SILENT)
  await age(w.eventId, S2.id, SILENT)
  const out = await call(r.checkout.POST, `/api/mobile/events/${w.eventId}/checkout`, O, { method: "POST", body: {}, params: { eventId: w.eventId } })
  expect(out.status).toBe(200)
  return { ...w, V, P1, P2, S1, S2, O }
}

type W = Awaited<ReturnType<typeof world6>>

/** Every number and list a phone reads, as the viewer `as` sees them. */
async function everything(w: W, as: Person) {
  const e = { eventId: w.eventId }
  const groups = await call(r.groups.GET, "/api/mobile/chat/groups", as)
  const row = (groups.body.data.groups as { id: string; hereCount: number; earlierCount: number; hereConfirmed: number }[]).find((g) => g.id === w.roomId)
  const preview = (await call(r.preview.GET, `/api/mobile/events/${w.eventId}/room-preview`, as, { params: e })).body.data
  const stats = (await call(r.detail.GET, `/api/mobile/events/${w.eventId}`, as, { params: e })).body.data.stats
  const cards = (await call(r.list.GET, `/api/mobile/events?limit=11&city=${encodeURIComponent(w.city)}`, as)).body.data.events as { id: string; hereCount: number; earlierCount: number; hereConfirmed: number }[]
  const card = cards.find((c) => c.id === w.eventId)
  const roster = (await call(r.roster.GET, `/api/mobile/events/${w.eventId}/checkins?limit=100`, as, { params: e })).body.data
  const participants = (await call(r.participants.GET, `/api/mobile/chat/groups/${w.roomId}/participants?limit=100`, as, { params: { chatGroupId: w.roomId } })).body.data
  const people = (await call(r.people.GET, `/api/mobile/events/${w.eventId}/people?limit=50`, as, { params: e })).body.data
  const deck = (await call(r.matches.GET, `/api/mobile/events/${w.eventId}/matches?limit=50`, as, { params: e })).body.data
  const nums = (x: { hereCount?: number; earlierCount?: number; hereConfirmed?: number } | undefined) => ({
    here: x?.hereCount,
    earlier: x?.earlierCount,
    confirmed: x?.hereConfirmed,
  })
  return {
    helper: nums(await hereNowFor(w.eventId)),
    row: nums(row),
    preview: nums(preview),
    detail: nums(stats),
    card: nums(card),
    prisma: await db.event_check_ins.count({ where: { event_id: w.eventId, kind: "attendee", user: { suspended_at: null }, ...hereNowWhere() } }),
    roster: { rows: roster.attendees.length, total: roster.pagination.totalCount },
    participants: participants.totalCount,
    peopleInside: (people.people as { insideNow: boolean }[]).filter((p) => p.insideNow).length,
    peopleListed: people.people.length,
    deckInside: (deck.matches as { insideNow: boolean }[]).filter((m) => m.insideNow).length,
    deckListed: deck.matches.length,
  }
}

const expected = (here: number, earlier: number, listed: number) => {
  const n = { here, earlier, confirmed: here }
  return {
    helper: n,
    row: n,
    preview: n,
    detail: n,
    card: n,
    prisma: here,
    roster: { rows: here, total: here },
    // The host on the moderator row is listed whether or not they are here.
    participants: here + 1,
    peopleInside: here,
    peopleListed: listed,
    deckInside: here,
    deckListed: listed,
  }
}

describe("count equals list: 3 pinged, 2 silent for 31 minutes, 1 checked out", () => {
  let w: W
  beforeAll(async () => {
    w = await world6()
  }, 120_000)
  // Every test starts from the world's 3 and 2, whatever the one before it moved.
  beforeEach(async () => {
    for (const p of [w.V, w.P1, w.P2]) await ping(w.eventId, p.id)
    for (const p of [w.S1, w.S2]) await age(w.eventId, p.id, SILENT)
  })

  it("hereCount 3 and earlierCount 2 everywhere; the roster, participants, the deck's and the people list's insideNow say the same 3", async () => {
    // People and the deck keep everyone who attended (5 besides the viewer); only 3 of them are inside now.
    expect(await everything(w, w.O)).toEqual(expected(3, 2, 5))
  })

  it("ageing one more ping past 30 minutes moves every number by one", async () => {
    await age(w.eventId, w.P2.id, SILENT)
    expect(await everything(w, w.O)).toEqual(expected(2, 3, 5))
  })

  it("one ping returns a silent guest to every surface", async () => {
    await ping(w.eventId, w.P2.id)
    await ping(w.eventId, w.S1.id)
    try {
      expect(await everything(w, w.O)).toEqual(expected(4, 1, 5))
    } finally {
      // Back to the world's 3 and 2 for the tests below, pass or fail.
      await age(w.eventId, w.S1.id, SILENT)
    }
  })

  it("a check-in never seen (last_seen_at NULL, from before every door stamped it) is false on the people list, never null", async () => {
    await db.event_check_ins.updateMany({ where: { event_id: w.eventId, user_id: w.S2.id }, data: { last_seen_at: null } })
    try {
      const people = (await call(r.people.GET, `/api/mobile/events/${w.eventId}/people?limit=50`, w.O, { params: { eventId: w.eventId } })).body.data
        .people as { insideNow: unknown }[]
      expect(people.map((p) => typeof p.insideNow)).toEqual(Array(5).fill("boolean"))
      expect(people.filter((p) => p.insideNow === true)).toHaveLength(3)
    } finally {
      await age(w.eventId, w.S2.id, SILENT)
    }
  })

  it("a suspended guest who pinged is in neither number nor in participants", async () => {
    await db.user.update({ where: { id: w.P1.id }, data: { suspended_at: new Date() } })
    try {
      const seen = await everything(w, w.O)
      expect(seen.helper).toEqual({ here: 2, earlier: 2, confirmed: 2 })
      expect(seen.prisma).toBe(2)
      expect(seen.participants).toBe(2 + 1)
      // The roster has never had a suspension rule (dev 023e8bd5): a follow-up, not D-065's.
    } finally {
      await db.user.update({ where: { id: w.P1.id }, data: { suspended_at: null } })
    }
  })

  it("the batch is still one statement for every event, with earlierCount from the same read", async () => {
    const other = await room()
    await other.seat("sg_other")
    const { result, statements } = await recordStatements(() => hereNow([w.eventId, other.eventId]))
    expect(statements).toHaveLength(1)
    expect(result.get(w.eventId)).toEqual({ hereCount: 3, hereConfirmed: 3, earlierCount: 2 })
    expect(result.get(other.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
  })

  it("the socket count payloads carry hereCount 3 and earlierCount 2", async () => {
    const listener = await sockets.online(w.V)
    const outs: Record<string, unknown>[] = []
    listener.socket.on("event:checkout", (p) => outs.push(p))
    listener.socket.emit("join:event", w.eventId)
    await new Promise((res) => setTimeout(res, 300))
    // A seventh guest arrives and leaves: the departure's payload is the room's numbers after it.
    const x = await w.seat("sg_x")
    await new Promise((res) => setTimeout(res, 200))
    expect((await call(r.checkout.POST, `/api/mobile/events/${w.eventId}/checkout`, x, { method: "POST", body: {}, params: { eventId: w.eventId } })).status).toBe(200)
    expect(await until(() => outs.length > 0)).toBe(true)
    expect(outs[0]).toMatchObject({ eventId: w.eventId, hereCount: 3, hereConfirmed: 3, earlierCount: 2 })
  })
})

describe("a silent guest keeps everything of their own (no deadlock)", () => {
  let w: W
  beforeAll(async () => {
    w = await world6()
  }, 120_000)

  it("isCheckedIn on their room row, and /checkins/active lists the check-in", async () => {
    const row = ((await call(r.groups.GET, "/api/mobile/chat/groups", w.S1)).body.data.groups as { id: string; isCheckedIn: boolean }[]).find((g) => g.id === w.roomId)
    expect(row?.isCheckedIn).toBe(true)
    const active = (await call(r.active.GET, "/api/mobile/checkins/active", w.S1)).body.data.checkIns as { eventId: string }[]
    expect(active.map((c) => c.eventId)).toEqual([w.eventId])
    // Control: the checked-out guest has neither.
    const theirs = ((await call(r.groups.GET, "/api/mobile/chat/groups", w.O)).body.data.groups as { id: string; isCheckedIn: boolean }[]).find((g) => g.id === w.roomId)
    expect(theirs?.isCheckedIn).toBe(false)
    expect((await call(r.active.GET, "/api/mobile/checkins/active", w.O)).body.data.checkIns).toEqual([])
  })

  it("their own event page still says checked in, and their own room's lists open to them", async () => {
    const e = { eventId: w.eventId }
    const detail = (await call(r.detail.GET, `/api/mobile/events/${w.eventId}`, w.S1, { params: e })).body.data
    expect(detail.userStatus).toMatchObject({ isCheckedIn: true, checkInStatus: "checked_in" })
    for (const [handler, path, params] of [
      [r.roster.GET, `/api/mobile/events/${w.eventId}/checkins`, e],
      [r.people.GET, `/api/mobile/events/${w.eventId}/people`, e],
      [r.matches.GET, `/api/mobile/events/${w.eventId}/matches`, e],
      [r.friendsHere.GET, `/api/mobile/events/${w.eventId}/friends-here`, e],
      [r.participants.GET, `/api/mobile/chat/groups/${w.roomId}/participants`, { chatGroupId: w.roomId }],
    ] as const)
      expect([path, (await call(handler, path, w.S1, { params })).status]).toEqual([path, 200])
  })

  it("sends a line (201) and may join the room's socket", async () => {
    const sent = await call(r.messages.POST, `/api/mobile/chat/groups/${w.roomId}/messages`, w.S1, {
      method: "POST",
      body: { content: "still around" },
      params: { chatGroupId: w.roomId },
    })
    expect(sent.status).toBe(201)
    expect(await canJoinEventRoom(w.S1.id, w.eventId)).toBe(true)
    const client = await sockets.online(w.S1)
    expect(await sockets.joins(client, w.roomId)).toBe(true)
  })

  it("control: somebody who never checked in is refused both", async () => {
    const goer = await person("sg_goer")
    await db.chat_group_members.create({ data: { chat_group_id: w.roomId, user_id: goer.id, anonymous_name: testId("Wren") } })
    const sent = await call(r.messages.POST, `/api/mobile/chat/groups/${w.roomId}/messages`, goer, {
      method: "POST",
      body: { content: "from my sofa" },
      params: { chatGroupId: w.roomId },
    })
    expect(sent.status).toBe(403)
    expect(await canJoinEventRoom(goer.id, w.eventId)).toBe(false)
  })
})

describe("reach survives silence: waves, the wave push, crews and Blends, quiet hours, the cancellation push", () => {
  let w: W
  beforeAll(async () => {
    w = await world6()
  }, 120_000)

  const wave = (from: Person, to: Person) =>
    call(r.waves.POST, `/api/mobile/events/${w.eventId}/waves`, from, {
      method: "POST",
      body: { toUserId: roomHandle(w.eventId, to.id) },
      params: { eventId: w.eventId },
    })

  it("a wave at a silent guest is 200, stored, and pushed", async () => {
    mockNotifyWave.mockClear()
    expect((await wave(w.V, w.S1)).status).toBe(200)
    expect(await db.event_waves.count({ where: { event_id: w.eventId, from_id: w.V.id, to_id: w.S1.id } })).toBe(1)
    expect(mockNotifyWave).toHaveBeenCalledWith(w.eventId, w.S1.id)
  })

  it("a silent guest may wave too", async () => {
    expect((await wave(w.S2, w.P1)).status).toBe(200)
  })

  it("control: a checked-out recipient is RECIPIENT_NOT_HERE", async () => {
    const res = await wave(w.V, w.O)
    expect(res.status).toBe(403)
    expect(res.body.errorCode).toBe("RECIPIENT_NOT_HERE")
  })

  it("a silent crew member is still here for the crew card, the Blend and We're here", async () => {
    await befriend(w.P1, w.S1)
    const { crewId } = await crewOf(w.P1, [w.S1])
    expect((await presentMembersAt(w.occurrenceId, [crewId])).get(crewId)?.sort()).toEqual([w.P1.id, w.S1.id].sort())
    expect(await occurrenceHereNow(w.eventId, w.S1.id)).toBe(w.occurrenceId)
    // Control: the checked-out guest is no crew member here.
    expect(await occurrenceHereNow(w.eventId, w.O.id)).toBeNull()
  })

  it("quiet hours: a silent guest is out tonight, so a 2 am push still rings", async () => {
    const previous = process.env.PUSH_QUIET_HOURS
    process.env.PUSH_QUIET_HOURS = "on"
    try {
      const twoAmIst = new Date("2026-11-30T20:30:00Z")
      const nobody = await person("sg_home")
      const held = await quietHolds([w.S1.id, nobody.id], { type: "wave" } as never, twoAmIst)
      expect(held.has(w.S1.id)).toBe(false)
      // Control: somebody at home is held till morning.
      expect(held.has(nobody.id)).toBe(true)
    } finally {
      process.env.PUSH_QUIET_HOURS = previous
    }
  })

  it("the cancellation push reaches a silent guest as one of the people inside", async () => {
    const { inside } = await cancelEventCheckIns(w.eventId)
    expect(inside).toEqual(expect.arrayContaining([w.S1.id, w.S2.id, w.V.id]))
    expect(inside).not.toContain(w.O.id)
  })
})

describe("friends here lists friends here now", () => {
  it("a silent friend drops off; one ping brings them back", async () => {
    const w = await room()
    const me = await w.seat("sg_fme")
    const near = await w.seat("sg_fnear")
    const quiet = await w.seat("sg_fquiet")
    await befriend(me, near, quiet)
    await db.profiles.updateMany({ where: { id: { in: [near.id, quiet.id] } }, data: { friends_see_me_in_rooms: true, show_online: true } })
    await age(w.eventId, quiet.id, SILENT)
    const list = async () => (await call(r.friendsHere.GET, `/api/mobile/events/${w.eventId}/friends-here`, me, { params: { eventId: w.eventId } })).body.data
    const silent = await list()
    expect(silent.total).toBe(1)
    expect(silent.friends).toHaveLength(1)
    await ping(w.eventId, quiet.id)
    expect((await list()).total).toBe(2)
  })
})

describe("the taste-match pool is drawn from the people here now", () => {
  it("silent sharers are out of the bucket; their pings bring it back", async () => {
    const w = await room()
    const slug = `itest-silent-${testId("t").replace(/[^a-z0-9]/gi, "").slice(-10).toLowerCase()}`
    const category = await db.categories.create({ data: { name: "Letterpress", slug } })
    const viewer = await w.seat("sg_tv")
    const sharers = [await w.seat("sg_t1"), await w.seat("sg_t2"), await w.seat("sg_t3")]
    await w.seat("sg_t4")
    await db.user_interests.createMany({ data: [viewer, ...sharers].map((p) => ({ user_id: p.id, category_id: category.id })) })
    const bucket = async () => (await call(r.preview.GET, `/api/mobile/events/${w.eventId}/room-preview`, viewer, { params: { eventId: w.eventId } })).body.data
    expect((await bucket()).tasteMatchCount).toBe(3)
    for (const s of sharers.slice(0, 2)) await age(w.eventId, s.id, SILENT)
    // 3 here (viewer, t3, t4): a figure is allowed, and one sharer is under the bucket's floor.
    expect(await bucket()).toMatchObject({ hereCount: 3, earlierCount: 2, tasteMatchCount: null })
    for (const s of sharers.slice(0, 2)) await ping(w.eventId, s.id)
    expect((await bucket()).tasteMatchCount).toBe(3)
  })
})

describe("the big-room rule counts everyone checked in: a pocketed phone still receives the line", () => {
  async function crowd(n: number, pinged: number) {
    const host = await makeUser(testId("sg_big_host"), "organizer")
    world.users.push(host)
    const eventId = await makeEvent(host)
    world.events.push(eventId)
    const occurrenceId = await occurrenceOf(eventId)
    const ids = Array.from({ length: n }, (_, i) => testId(`sgbig${i}`))
    await db.user.createMany({ data: ids.map((id) => ({ id, email: `${id}@itest.invalid` })) })
    world.users.push(...ids)
    await db.event_check_ins.createMany({
      data: ids.map((user_id, i) => ({
        event_id: eventId,
        occurrence_id: occurrenceId,
        user_id,
        status: "checked_in" as const,
        check_in_time: minutesAgo(90),
        last_seen_at: i < pinged ? new Date() : minutesAgo(90),
      })),
    })
    return eventId
  }
  afterEach(() => recordTextSuccess())

  it("201 checked in with 10 pinged and the breaker open is refused", async () => {
    const eventId = await crowd(201, 10)
    expect(await hereNowFor(eventId)).toEqual({ hereCount: 10, hereConfirmed: 10, earlierCount: 191 })
    for (let i = 0; i < BREAKER_FAILURES_TO_OPEN; i++) recordTextFailure()
    expect((await refuseBigRoomWhileDown(eventId))?.status).toBe(503)
  })

  it("control: 200 checked in proceeds", async () => {
    const eventId = await crowd(200, 10)
    for (let i = 0; i < BREAKER_FAILURES_TO_OPEN; i++) recordTextFailure()
    expect(await refuseBigRoomWhileDown(eventId)).toBeNull()
  })
})

describe("venue days are unchanged: the Go Live window is the claim", () => {
  it("an open window with a two-hour-old ping is counted and listed; an ended window with a fresh ping is not", async () => {
    const v = await gl.venue()
    const [a, b, c] = [await gl.person("sg_vd"), await gl.person("sg_vd"), await gl.person("sg_vd")]
    const { venueDayId: dayId, chatGroupId } = (await gl.goLive(a.token, v)).json.data as { venueDayId: string; chatGroupId: string }
    await gl.goLive(b.token, v)
    await gl.goLive(c.token, v)
    await age(dayId, b.id, 120)
    await db.event_check_ins.updateMany({ where: { event_id: dayId, user_id: c.id }, data: { last_seen_at: new Date(), expires_at: minutesAgo(1) } })
    expect(await hereNowFor(dayId)).toEqual({ hereCount: 2, hereConfirmed: 2, earlierCount: 0 })
    expect(await db.event_check_ins.count({ where: { event_id: dayId, ...hereNowWhere() } })).toBe(2)
    const listed = (await call(r.participants.GET, `/api/mobile/chat/groups/${chatGroupId}/participants?limit=100`, a, { params: { chatGroupId } })).body.data
    expect(listed.totalCount).toBe(2)
  })
})
