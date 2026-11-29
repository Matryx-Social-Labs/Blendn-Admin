import { NextRequest } from "next/server"
import { Client } from "pg"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET ?? "itest-nextauth-secret-0123456789abcdefghij"

import { hereNow, hereNowFor } from "@/lib/attendee-counts"
import { headcount } from "@/lib/presence-sessions"
import { hereNowWhere } from "@/lib/event-kind"
import { signAccessToken } from "@/lib/mobile-auth"
import { CONFIRMED_WINDOW_MINUTES } from "@/lib/presence"

import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, onboard, putInRoom, testId } from "./helpers"

/**
 * "Here" is a ping within `CONFIRMED_WINDOW_MINUTES` (SCRUM-1232, then D-065 /
 * SCRUM-1573): `hereCount` is the people seen within the window, `earlierCount`
 * the rest still checked in, from one read; `hereConfirmed` is deprecated and
 * equals `hereCount`. Every door stamps `last_seen_at` at arrival, so a fresh
 * check-in is here with no ping. The host's live tab keeps its own column
 * (`unconfirmed`, presence sessions) on the same 30 minutes.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
type Ctx = { params: Promise<Record<string, string>> }
type Handler = (req: NextRequest, ctx: Ctx) => Promise<Response>
const groups = require("@/app/api/mobile/chat/groups/route") as { GET: (req: NextRequest) => Promise<Response> }
const eventsList = require("@/app/api/mobile/events/route") as { GET: (req: NextRequest) => Promise<Response> }
const preview = require("@/app/api/mobile/events/[eventId]/room-preview/route") as { GET: Handler }
const detail = require("@/app/api/mobile/events/[eventId]/route") as { GET: Handler }
/* eslint-enable @typescript-eslint/no-require-imports */

const users: string[] = []
const events: string[] = []

afterAll(async () => {
  await db.blocked_users.deleteMany({ where: { blocker_id: { in: users } } })
  await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await closeDb()
})

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000)
const auth = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })

/** Every statement sent to Postgres while `run` runs (as bell-cost.itest.ts counts them). */
async function statementsDuring<T>(run: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
  const statements: string[] = []
  const original = Client.prototype.query
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string }
    statements.push(typeof first === "string" ? first : first.text ?? "")
    return (original as (...a: unknown[]) => unknown).apply(this, args)
  } as typeof Client.prototype.query
  try {
    return { result: await run(), statements }
  } finally {
    Client.prototype.query = original
  }
}

async function person(label: string) {
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  return id
}

async function room(label: string) {
  const host = await makeUser(testId(`${label}_host`), "organizer")
  users.push(host)
  const eventId = await makeEvent(host)
  events.push(eventId)
  // A city of its own, so the events list (one city at a time) shows this card.
  const city = `Qahc${testId("c").replace(/[^a-z0-9]/gi, "").slice(-8)}`
  await db.events.update({ where: { id: eventId }, data: { city, curated_at: new Date() } })
  const occurrenceId = await occurrenceOf(eventId)
  const chat = await db.chat_groups.create({ data: { event_id: eventId, name: "room", status: "active" } })
  /** In the room and the chat; `at` is the check-in, `lastSeen` the last ping that was written. */
  const seat = async (who: string, at: Date, lastSeen: Date, kind: "attendee" | "staff" = "attendee") => {
    await putInRoom({ eventId, occurrenceId, userId: who, at, lastSeen, kind })
    await db.chat_group_members.create({ data: { chat_group_id: chat.id, user_id: who, anonymous_name: testId("Otter"), status: "active" } })
  }
  return { eventId, roomId: chat.id, city, seat }
}

/** Both numbers on every surface a phone reads them from, and the Prisma predicate `hereCount` always was. */
async function everyCount(eventId: string, roomId: string, viewer: string, city: string) {
  const token = signAccessToken(viewer, `${viewer}@itest.invalid`)
  const params = { params: Promise.resolve({ eventId }) }
  const list = await (await groups.GET(new NextRequest("http://localhost/api/mobile/chat/groups", auth(token)))).json()
  const row = (list.data.groups as { id: string; hereCount: number; hereConfirmed: number; earlierCount: number }[]).find((g) => g.id === roomId)
  const p = (await (await preview.GET(new NextRequest(`http://localhost/api/mobile/events/${eventId}/room-preview`, auth(token)), params)).json()).data
  const d = (await (await detail.GET(new NextRequest(`http://localhost/api/mobile/events/${eventId}`, auth(token)), params)).json()).data.stats
  const cards = (await (await eventsList.GET(new NextRequest(`http://localhost/api/mobile/events?limit=11&city=${encodeURIComponent(city)}`, auth(token)))).json()).data
    .events as { id: string; hereCount: number; hereConfirmed: number; earlierCount: number }[]
  const card = cards.find((e) => e.id === eventId)
  return {
    prismaHereCount: await db.event_check_ins.count({ where: { event_id: eventId, kind: "attendee", user: { suspended_at: null }, ...hereNowWhere() } }),
    helper: await hereNowFor(eventId),
    batched: (await hereNow([eventId])).get(eventId),
    row: { hereCount: row?.hereCount, hereConfirmed: row?.hereConfirmed, earlierCount: row?.earlierCount },
    preview: { hereCount: p.hereCount, hereConfirmed: p.hereConfirmed, earlierCount: p.earlierCount },
    detail: { hereCount: d.hereCount, hereConfirmed: d.hereConfirmed, earlierCount: d.earlierCount },
    card: { hereCount: card?.hereCount, hereConfirmed: card?.hereConfirmed, earlierCount: card?.earlierCount },
  }
}

const both = (hereCount: number, earlierCount: number) => {
  const n = { hereCount, hereConfirmed: hereCount, earlierCount }
  return { prismaHereCount: hereCount, helper: n, batched: n, row: n, preview: n, detail: n, card: n }
}

describe("hereCount is the people seen within the window; earlierCount the rest still checked in", () => {
  let w: Awaited<ReturnType<typeof room>>
  let viewer: string, c: string

  beforeAll(async () => {
    w = await room("hc")
    // A: checked in 5 min ago. B: in for an hour, seen 10 min ago.
    // C: in for an hour, seen 45 min ago. D: as C, and suspended.
    const a = await person("hc_a")
    const b = await person("hc_b")
    c = await person("hc_c")
    const d = await person("hc_d")
    await w.seat(a, minutesAgo(5), minutesAgo(5))
    await w.seat(b, minutesAgo(60), minutesAgo(10))
    await w.seat(c, minutesAgo(60), minutesAgo(45))
    await w.seat(d, minutesAgo(60), minutesAgo(45))
    await db.user.update({ where: { id: d }, data: { suspended_at: new Date() } })
    // A has sent no ping yet: here by the arrival stamp (the fixture writes what every door writes;
    // the door's own stamp is pinned in presence-weak-or-lone-fix.itest.ts).
    viewer = a
  }, 60_000)

  it("the window is 30 minutes", () => {
    expect(CONFIRMED_WINDOW_MINUTES).toBe(30)
  })

  it("A and B here; C here earlier; D (suspended) in neither", async () => {
    expect(await everyCount(w.eventId, w.roomId, viewer, w.city)).toEqual(both(2, 1))
  })

  it("is one statement, the read that already counted hereCount", async () => {
    const { result, statements } = await statementsDuring(() => hereNowFor(w.eventId))
    expect(result).toEqual({ hereCount: 2, hereConfirmed: 2, earlierCount: 1 })
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/FILTER/)
  })

  it("the host's unconfirmed figure is on the same 30 minutes: C and D, not B seen 10 minutes ago", async () => {
    // The live tab reads presence sessions (no suspension rule there): four inside, two not seen within the window.
    expect(await headcount({ eventId: w.eventId })).toMatchObject({ insideGuests: 4, unconfirmed: 2 })
  })

  it("C pings: here again, and nobody is here earlier", async () => {
    // What the presence route writes on a ping it persists (lib/presence.ts shouldPersistPing).
    await db.event_check_ins.updateMany({ where: { event_id: w.eventId, user_id: c }, data: { last_seen_at: new Date() } })
    expect(await everyCount(w.eventId, w.roomId, viewer, w.city)).toEqual(both(3, 0))
  })
})

describe("earlierCount treats people exactly as hereCount does", () => {
  it("hidden and blocked-by-the-viewer people count; staff and the checked-out in neither number", async () => {
    const w = await room("hx")
    const viewer = await person("hx_viewer")
    const hidden = await person("hx_hidden")
    const blocked = await person("hx_blocked")
    const staff = await person("hx_staff")
    const left = await person("hx_left")
    const silent = await person("hx_silent")
    await w.seat(viewer, minutesAgo(5), minutesAgo(5))
    await w.seat(hidden, minutesAgo(5), minutesAgo(5))
    await w.seat(blocked, minutesAgo(5), minutesAgo(5))
    await w.seat(staff, minutesAgo(5), minutesAgo(5), "staff")
    await w.seat(left, minutesAgo(5), minutesAgo(5))
    await w.seat(silent, minutesAgo(120), minutesAgo(90))
    await db.profiles.update({ where: { id: hidden }, data: { show_online: false } })
    await db.blocked_users.create({ data: { blocker_id: viewer, blocked_id: blocked } })
    await db.event_check_ins.updateMany({
      where: { event_id: w.eventId, user_id: left },
      data: { status: "checked_out", check_out_time: new Date() },
    })

    // viewer, hidden, blocked here and recent; silent checked in, here earlier.
    expect(await everyCount(w.eventId, w.roomId, viewer, w.city)).toEqual(both(3, 1))
  })

  it("the window is strict at 30 minutes and reads the ping only: seen 29 minutes ago is here, 31 is not", async () => {
    const w = await room("hb")
    await w.seat(await person("hb_29"), minutesAgo(120), minutesAgo(29))
    await w.seat(await person("hb_31"), minutesAgo(120), minutesAgo(31))
    await w.seat(await person("hb_in29"), minutesAgo(29), minutesAgo(90))
    await w.seat(await person("hb_in31"), minutesAgo(31), minutesAgo(90))
    // A check-in 29 minutes ago with an older ping is earlier: the door stamps the ping, so the two cannot differ in life.
    expect(await hereNowFor(w.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 3 })
  })

  it("a page of events is one read, each event its own numbers, an empty room absent", async () => {
    const [one, two, none] = [await room("hp1"), await room("hp2"), await room("hp0")]
    await one.seat(await person("hp1_a"), minutesAgo(5), minutesAgo(5))
    await one.seat(await person("hp1_b"), minutesAgo(90), minutesAgo(60))
    for (const label of ["hp2_a", "hp2_b", "hp2_c"]) await two.seat(await person(label), minutesAgo(5), minutesAgo(5))
    const { result, statements } = await statementsDuring(() => hereNow([one.eventId, two.eventId, none.eventId]))
    expect(statements).toHaveLength(1)
    expect(result.get(one.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 1 })
    expect(result.get(two.eventId)).toEqual({ hereCount: 3, hereConfirmed: 3, earlierCount: 0 })
    expect(result.has(none.eventId)).toBe(false)
    expect(await hereNowFor(none.eventId)).toEqual({ hereCount: 0, hereConfirmed: 0, earlierCount: 0 })
  })

  it("a room nobody is in is 0 and 0, and an empty list is an empty map", async () => {
    const w = await room("hz")
    expect(await hereNowFor(w.eventId)).toEqual({ hereCount: 0, hereConfirmed: 0, earlierCount: 0 })
    expect((await hereNow([])).size).toBe(0)
  })
})
