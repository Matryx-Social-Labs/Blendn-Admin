import { NextRequest } from "next/server"

/*
 * A closed pair answers like a stranger on every route that takes a room
 * handle (SCRUM-1476). V and X matched in room A and one of them unmatched;
 * both are now in room B with a stranger S. Waves, likes and message requests
 * refused X's room-B handle (403 / 404) and served S's, so V could probe room
 * B's handles for the person from room A: the one refused was X. Room handles
 * exist to stop that link (SCRUM-371).
 *
 * Now V's call on X's handle equals V's call on S's: status, body, headers,
 * and the sender's stored rows and caps (the reason task 17 rejected a silent
 * drop: a refusal that stores no row is visible through the stored-row caps).
 * What X gets is what the pair already decided: no ping, no push, no
 * conversation reopened, no new request.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-closed-pair-stranger-secret-32-chars"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import * as socketServer from "@/lib/socket-server"
import * as push from "@/lib/push-notifications"
import * as roomMatch from "@/lib/room-match"
import { badgeCountsFor } from "@/lib/badge-count"
import { connectionCounts } from "@/lib/connection-metrics"
import { conversationPair, reportsBetween } from "@/lib/conversations"
import { signAccessToken } from "@/lib/mobile-auth"
import { peek, resetMemoryStore } from "@/lib/rate-limit-store"
import { roomHandle } from "@/lib/room-handle"
import { receivedWaves, waveCapFor } from "@/lib/waves"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, onboard, putInRoom, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const wavesRoute = require("@/app/api/mobile/events/[eventId]/waves/route") as typeof import("@/app/api/mobile/events/[eventId]/waves/route")
const likesRoute = require("@/app/api/mobile/events/[eventId]/matches/likes/route") as typeof import("@/app/api/mobile/events/[eventId]/matches/likes/route")
const requestsRoute = require("@/app/api/mobile/message-requests/route") as typeof import("@/app/api/mobile/message-requests/route")
const respondRoute = require("@/app/api/mobile/message-requests/[requestId]/respond/route") as typeof import("@/app/api/mobile/message-requests/[requestId]/respond/route")
const userRoute = require("@/app/api/mobile/users/[userId]/route") as typeof import("@/app/api/mobile/users/[userId]/route")
/* eslint-enable @typescript-eslint/no-require-imports */

type Handler = (req: NextRequest, ctx: { params: Promise<never> }) => Promise<Response>
interface Person {
  id: string
  token: string
}

const MONTH_AGO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
const users: string[] = []
const events: string[] = []
let roomA: string
let roomB: string
let occB: string
let groupB: string

async function person(label: string, opts: { fresh?: boolean } = {}): Promise<Person> {
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  // Past the new-account caps unless a case is about them (W5; message requests' 3 a day).
  if (!opts.fresh) await db.user.update({ where: { id }, data: { createdAt: MONTH_AGO } })
  await db.chat_group_members.create({ data: { chat_group_id: groupB, user_id: id, anonymous_name: testId(`Zq ${label}`) } })
  await putInRoom({ eventId: roomB, occurrenceId: occB, userId: id })
  return { id, token: signAccessToken(id, `${id}@itest.invalid`) }
}

/** What the caller sees: status, body, and every header. */
async function post(handler: unknown, path: string, as: Person, body: unknown, params: Record<string, string> = {}) {
  const res = await (handler as Handler)(
    new NextRequest(`http://localhost${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${as.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve(params) as Promise<never> }
  )
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: await res.json() }
}

async function get(handler: unknown, path: string, as: Person, params: Record<string, string> = {}) {
  const res = await (handler as Handler)(new NextRequest(`http://localhost${path}`, { headers: { authorization: `Bearer ${as.token}` } }), {
    params: Promise.resolve(params) as Promise<never>,
  })
  expect(res.status).toBe(200)
  return (await res.json()).data
}

const wave = (from: Person, to: Person) =>
  post(wavesRoute.POST, `/api/mobile/events/${roomB}/waves`, from, { toUserId: roomHandle(roomB, to.id) }, { eventId: roomB })
const like = (from: Person, to: Person) =>
  post(likesRoute.POST, `/api/mobile/events/${roomB}/matches/likes`, from, { userId: roomHandle(roomB, to.id) }, { eventId: roomB })
/** A like from an installed build, as its row: the app waves now, and a wave answers it (approval 11). */
const oldLike = (from: Person, to: Person) => db.event_likes.create({ data: { event_id: roomB, liker_id: from.id, liked_id: to.id } })
const ask = (from: Person, ref: string) => post(requestsRoute.POST, "/api/mobile/message-requests", from, { recipientId: ref, message: "coffee?" })

/** V and X had a conversation in room A, and it closed: an unmatch. */
async function closePair(a: Person, b: Person) {
  const [user1_id, user2_id] = conversationPair(a.id, b.id)
  await db.private_conversations.create({
    data: { user1_id, user2_id, origin_event_id: roomA, closed_at: new Date(), closed_by: a.id, closed_reason: "unmatch" },
  })
}

const pairRows = (a: Person, b: Person) => {
  const [user1_id, user2_id] = conversationPair(a.id, b.id)
  return db.private_conversations.findMany({ where: { user1_id, user2_id }, select: { closed_at: true } })
}

beforeAll(async () => {
  const host = await makeUser(testId("cps-host"), "organizer")
  users.push(host)
  roomA = await makeEvent(host)
  roomB = await makeEvent(host)
  events.push(roomA, roomB)
  occB = await occurrenceOf(roomB)
  groupB = (await db.chat_groups.create({ data: { event_id: roomB, name: "room" }, select: { id: true } })).id
}, 30_000)

beforeEach(() => {
  resetMemoryStore()
  jest.restoreAllMocks()
})

afterAll(async () => {
  await db.event_waves.deleteMany({ where: { OR: [{ from_id: { in: users } }, { to_id: { in: users } }] } })
  await db.event_likes.deleteMany({ where: { OR: [{ liker_id: { in: users } }, { liked_id: { in: users } }] } })
  await db.message_requests.deleteMany({ where: { OR: [{ sender_id: { in: users } }, { recipient_id: { in: users } }] } })
  await db.user_reports.deleteMany({ where: { reporter_id: { in: users } } })
  await db.private_conversations.deleteMany({ where: { OR: [{ user1_id: { in: users } }, { user2_id: { in: users } }] } })
  await db.notifications.deleteMany({ where: { user_id: { in: users } } })
  await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await closeDb()
})

describe("waves: a closed pair's handle answers as a stranger's (SCRUM-1476)", () => {
  it("same status, body and headers; both stored; only the stranger is pinged", async () => {
    const [v, x, s] = [await person("cpw-v"), await person("cpw-x"), await person("cpw-s")]
    await closePair(x, v)
    const pings = jest.spyOn(socketServer, "emitRoomWave")
    const metBefore = (await connectionCounts(roomB)).connections

    const toX = await wave(v, x)
    const toS = await wave(v, s)

    expect(toX).toEqual(toS)
    expect(toS.status).toBe(200)
    expect(toS.body).toEqual({ success: true, data: { sent: true, mutual: false } })
    // Stored like any wave, so the sender's caps count it.
    const rows = await db.event_waves.findMany({ where: { from_id: v.id }, select: { event_id: true, to_id: true } })
    expect(rows.map((r) => r.to_id).sort()).toEqual([x.id, s.id].sort())
    // The ping goes to whoever's list shows the sender: S, never X.
    expect(pings.mock.calls.map(([to]) => to)).toEqual([s.id])
    // X waving back reopens nothing: still the one closed conversation, no new ping, no room:match.
    const matched = jest.spyOn(roomMatch, "announceRoomMatch")
    expect((await wave(x, v)).body).toEqual({ success: true, data: { sent: true, mutual: false } })
    expect(matched).not.toHaveBeenCalled()
    expect(await pairRows(v, x)).toEqual([{ closed_at: expect.any(Date) }])
    expect(pings.mock.calls.map(([to]) => to)).toEqual([s.id])
    // And the host's counts do not call an unmatched pair met here.
    expect((await connectionCounts(roomB)).connections).toBe(metBefore)
  })

  it("control for the host's counts: a pair that met here and closed afterwards still counts as met here", async () => {
    const [a, b] = [await person("cpk-a"), await person("cpk-b")]
    const before = (await connectionCounts(roomB)).connections
    await wave(a, b)
    const back = await wave(b, a)
    expect(back.body.data.mutual).toBe(true)
    const [user1_id, user2_id] = conversationPair(a.id, b.id)
    await db.private_conversations.update({ where: { user1_id_user2_id: { user1_id, user2_id } }, data: { closed_at: new Date() } })
    expect((await connectionCounts(roomB)).connections).toBe(before + 1)
  })

  it("the cap counts a wave at a closed pair exactly as one at a stranger: the next one is refused alike", async () => {
    // A new account: 5 a room an hour (W5).
    const v = await person("cpc-v", { fresh: true })
    const x = await person("cpc-x")
    const others = [await person("cpc-1"), await person("cpc-2"), await person("cpc-3"), await person("cpc-4"), await person("cpc-5")]
    await closePair(v, x)

    expect((await wave(v, x)).status).toBe(200)
    for (const o of others.slice(0, 4)) expect((await wave(v, o)).status).toBe(200)

    // Five stored, one of them at X: the sixth is the cap's 429, as after five strangers.
    expect(await waveCapFor(v.id, roomB)).toMatchObject({ cap: "room_hour" })
    const sixth = await wave(v, others[4])
    expect(sixth.status).toBe(429)
    expect(sixth.body.errorCode).toBe("RATE_LIMITED")
    // SELECT event_id, from_id, to_id FROM event_waves WHERE from_id = <V>
    const read = await db.$queryRaw<{ event_id: string; from_id: string; to_id: string }[]>`
      SELECT event_id::text, from_id, to_id FROM event_waves WHERE from_id = ${v.id}`
    expect(read).toHaveLength(5)
    expect(read.every((r) => r.event_id === roomB)).toBe(true)
    expect(read.map((r) => r.to_id)).toContain(x.id)
    console.log(`[read-back] waves from V: ${read.length} rows in room B, one to X: ${read.some((r) => r.to_id === x.id)}`)
  })

  it("someone who reported the sender is not pinged either; the sender's answer is a stranger's", async () => {
    const [v, c, s] = [await person("cpr-v"), await person("cpr-c"), await person("cpr-s")]
    await db.user_reports.create({ data: { reporter_id: c.id, reported_id: v.id, reason: "harassment" } })
    const pings = jest.spyOn(socketServer, "emitRoomWave")
    expect(await wave(v, c)).toEqual(await wave(v, s))
    expect(pings.mock.calls.map(([to]) => to)).toEqual([s.id])
  })
})

describe("likes: a closed pair's handle answers as a stranger's", () => {
  it("same answer, both stored; a like back opens nothing and pushes nothing", async () => {
    const [v, x, s] = [await person("cpl-v"), await person("cpl-x"), await person("cpl-s")]
    await closePair(v, x)
    const matches = jest.spyOn(push, "sendPushNotification")

    const toX = await like(v, x)
    const toS = await like(v, s)
    expect(toX).toEqual(toS)
    expect(toS).toMatchObject({ status: 200, body: { success: true, data: { mutual: false } } })
    const liked = await db.event_likes.findMany({ where: { liker_id: v.id }, select: { liked_id: true } })
    expect(liked.map((r) => r.liked_id).sort()).toEqual([x.id, s.id].sort())

    // X likes back: the reciprocal like is there, and the closed pair stays closed (`openIfMutual`: linked).
    const matched = jest.spyOn(roomMatch, "announceRoomMatch")
    expect((await like(x, v)).body).toEqual({ success: true, data: { mutual: false } })
    expect(matched).not.toHaveBeenCalled()
    expect(await pairRows(v, x)).toEqual([{ closed_at: expect.any(Date) }])
    expect(matches).not.toHaveBeenCalled()
  })
})

/*
 * A report between two people is a link (`pairIsLinked`, SCRUM-1501): a gesture returned across one is answered as a
 * gesture nobody returned, whichever of the two filed it.
 */
describe("a gesture returned across a report opens nothing (SCRUM-1501)", () => {
  /** The first gesture. What answers it is always a wave. */
  const GESTURES = { wave, "old like": oldLike }
  /** What reaches a person: their bell rows, written before any push. Settled first, as pushes are not awaited. */
  const bell = async (p: Person) => {
    await new Promise((r) => setTimeout(r, 300))
    return (await db.notifications.findMany({ where: { user_id: p.id }, select: { kind: true } })).map((n) => n.kind)
  }
  const matchSignals = () => [jest.spyOn(socketServer, "emitRoomMatch"), jest.spyOn(push, "notifyMatch")]

  it.each([
    ["wave", "first"],
    ["wave", "second"],
    ["old like", "first"],
    ["old like", "second"],
  ] as const)("a wave back at a %s, the report filed by the %s to act", async (kind, reporter) => {
    const [first, second, s] = [await person("cpq-1"), await person("cpq-2"), await person("cpq-s")]
    const metBefore = (await connectionCounts(roomB)).connections
    await GESTURES[kind](first, second)
    const [by, about] = reporter === "first" ? [first, second] : [second, first]
    // Whatever became of it: a resolved report counts as a pending one does.
    const status = reporter === "first" ? "pending" : "resolved"
    await db.user_reports.create({ data: { reporter_id: by.id, reported_id: about.id, reason: "harassment", status } })
    const signals = matchSignals()
    const pings = jest.spyOn(socketServer, "emitRoomWave")

    // Status, headers and body: the answer of a wave nobody returned.
    const back = await wave(second, first)
    expect(back).toEqual(await wave(second, s))
    expect(back.body.data.mutual).toBe(false)
    expect(await pairRows(first, second)).toEqual([])
    // No `room:match`, no match push, no bell row but the one an unreturned wave leaves.
    for (const signal of signals) expect(signal).not.toHaveBeenCalled()
    expect(await bell(first)).toEqual(reporter === "first" ? [] : await bell(s))
    // Whoever filed the report is not pinged about the person in it.
    if (reporter === "first") expect(pings.mock.calls.map(([to]) => to)).not.toContain(first.id)
    // No match opened, so the host's counts do not say they met.
    expect((await connectionCounts(roomB)).connections).toBe(metBefore)
  })

  it("a wave already on the list stays there when its sender reports the person it was for", async () => {
    // A wave that vanished while its sender stayed on the roster would be a sign only a report makes.
    const [sender, reported] = [await person("cpw-1"), await person("cpw-2")]
    await wave(sender, reported)
    const before = await receivedWaves(reported.id, roomB)
    expect(before).toMatchObject({ total: 1, waves: [{ userId: roomHandle(roomB, sender.id), wavedBack: false }] })
    await db.user_reports.create({ data: { reporter_id: sender.id, reported_id: reported.id, reason: "harassment" } })
    expect(await receivedWaves(reported.id, roomB)).toEqual(before)
  })

  it("reportsBetween keys a pair both ways, for lists, whichever side reported", async () => {
    const [a1, a2, b1, b2] = [await person("cpk-a1"), await person("cpk-a2"), await person("cpk-b1"), await person("cpk-b2")]
    await db.user_reports.createMany({
      data: [[a1, b1], [b2, a2], [a1, a2]].map(([by, about]) => ({ reporter_id: by.id, reported_id: about.id, reason: "spam" })),
    })
    // Not the report inside side A: the question is about the pairs across.
    expect([...(await reportsBetween([a1.id, a2.id], [b1.id, b2.id]))].sort()).toEqual(
      [`${a1.id}|${b1.id}`, `${b1.id}|${a1.id}`, `${a2.id}|${b2.id}`, `${b2.id}|${a2.id}`].sort()
    )
    expect(await reportsBetween([a1.id], [b2.id])).toEqual(new Set())
  })

  it.each(["wave", "old like"] as const)("control: with no report between them a wave back at a %s opens the match, and a later report leaves it counted", async (kind) => {
    const [a, b, c] = [await person("cpo-a"), await person("cpo-b"), await person("cpo-c")]
    // Both have reported and been reported by somebody else: that keeps neither from the other.
    await db.user_reports.createMany({
      data: [[a, c], [b, c], [c, a], [c, b]].map(([by, about]) => ({ reporter_id: by.id, reported_id: about.id, reason: "spam" })),
    })
    const before = (await connectionCounts(roomB)).connections
    const signals = matchSignals()
    await GESTURES[kind](a, b)
    expect((await wave(b, a)).body.data.mutual).toBe(true)
    for (const signal of signals) expect(signal).toHaveBeenCalledTimes(1)
    expect(await bell(a)).toContain("match")
    expect(await pairRows(a, b)).toEqual([{ closed_at: null }])
    await db.user_reports.create({ data: { reporter_id: a.id, reported_id: b.id, reason: "harassment" } })
    expect((await connectionCounts(roomB)).connections).toBe(before + 1)
  })
})

describe("message requests: a closed pair's handle answers as a stranger's", () => {
  it("the same 201 shape; the stranger's is stored and pushed, X's holds a slot and reaches nobody", async () => {
    const [v, x, s] = [await person("cpm-v"), await person("cpm-x"), await person("cpm-s")]
    await closePair(x, v)
    const pushes = jest.spyOn(push, "sendPushNotification")

    const toX = await ask(v, roomHandle(roomB, x.id))
    const toS = await ask(v, roomHandle(roomB, s.id))
    const shape = (r: typeof toX) => ({
      status: r.status,
      headers: r.headers,
      keys: Object.keys(r.body.data?.request ?? {}).sort(),
      status_: r.body.data?.request?.status,
      message: r.body.data?.request?.message,
    })
    expect(shape(toX)).toEqual(shape(toS))
    expect(toX.status).toBe(201)
    // The ref echoed, never the id behind it, and a fresh id either way.
    expect(toX.body.data.request.recipientId).toBe(roomHandle(roomB, x.id))
    expect(toX.body.data.request.id).not.toBe(toS.body.data.request.id)

    expect(await db.message_requests.count({ where: { sender_id: v.id, recipient_id: s.id } })).toBe(1)
    expect(await db.message_requests.count({ where: { sender_id: v.id, recipient_id: x.id } })).toBe(0)
    // The silent answer holds a slot in the unanswered cap, as a real request does (`countSilentRequest`).
    expect(await peek(`mr:silent:${v.id}`)).toBe(1)
    expect(pushes.mock.calls.map(([p]) => p.userId)).toEqual([s.id])
  })

  it("a raw id for a closed pair is the silent 201 too (decided: the raw id names nobody new to the sender)", async () => {
    const [v, x] = [await person("cpi-v"), await person("cpi-x")]
    await closePair(v, x)
    const r = await ask(v, x.id)
    expect(r.status).toBe(201)
    expect(await db.message_requests.count({ where: { sender_id: v.id, recipient_id: x.id } })).toBe(0)
  })

  it("somebody who can see who this is still hears 404, as before, never the 409", async () => {
    const [v, x] = [await person("cpn-v"), await person("cpn-x")]
    await closePair(v, x)
    // A friend asked by real id is identified (`identityForRef`): the closed pair is no secret to V.
    const [user1_id, user2_id] = conversationPair(v.id, x.id)
    await db.friendships.create({ data: { user1_id, user2_id } })
    const r = await ask(v, x.id)
    expect(r.status).toBe(404)
    expect(r.body.error).toBe("User not found")
    // Even by X's room handle a closed pair is nobody V can see in the room: the stranger's 201 (`identityFor` hides it).
    expect((await ask(v, roomHandle(roomB, x.id))).status).toBe(201)
  })
})

describe("message requests across a report (SCRUM-1630)", () => {
  const report = (by: Person, about: Person, standing: "pending" | "resolved" = "pending") =>
    db.user_reports.create({ data: { reporter_id: by.id, reported_id: about.id, reason: "harassment", status: standing } })
  const stored = (from: Person, to: Person) =>
    db.message_requests.findUnique({
      where: { sender_id_recipient_id: { sender_id: from.id, recipient_id: to.id } },
      select: { id: true, status: true, message: true },
    })
  /** An answer as the sender reads it, but for what differs between any two requests: the ref given, the id and the time. */
  const answer = ({ status, headers, body }: Awaited<ReturnType<typeof ask>>, ref: string) => ({
    status,
    headers,
    body: JSON.parse(JSON.stringify(body, (key, value) => (value === ref ? "the ref" : key === "id" || key === "createdAt" ? typeof value : value))),
  })
  const card = (as: Person, of: Person) => get(userRoute.GET, `/api/mobile/users/${of.id}`, as, { userId: of.id })
  const waiting = async (p: Person) => ({
    list: (await get(requestsRoute.GET, "/api/mobile/message-requests", p)).totalCount,
    badge: (await badgeCountsFor([p.id])).get(p.id) ?? 0,
  })

  it.each([
    { how: "by room handle", ref: (p: Person) => roomHandle(roomB, p.id), named: false, standing: "pending" as const },
    { how: "by raw id, the report decided", ref: (p: Person) => p.id, named: false, standing: "resolved" as const },
    { how: "by raw id, to somebody they may see", ref: (p: Person) => p.id, named: true, standing: "pending" as const },
  ])("somebody the recipient reported reads what they would from a recipient who declines, $how, and it reaches nobody", async ({ ref, named, standing }) => {
    const [v, x, d] = [await person("cpr-v"), await person("cpr-x"), await person("cpr-d")]
    if (named) await db.event_match_preferences.createMany({ data: [v, x, d].map((p) => ({ event_id: roomB, user_id: p.id, revealed: true })) })
    await report(x, v, standing)
    const vToX = await card(x, v)
    const pushes = jest.spyOn(push, "sendPushNotification")
    const profiles = async () => [(await card(v, x)).connection?.request, (await card(v, d)).connection?.request]
    const alike = named ? ["sent", "sent"] : [undefined, undefined]

    const [toX, toD] = [await ask(v, ref(x)), await ask(v, ref(d))]
    expect(toD.status).toBe(201)
    expect(answer(toX, ref(x))).toEqual(answer(toD, ref(d)))
    expect(await profiles()).toEqual(alike)

    // X hears nothing: no push, no bell, not in the list or the badge, and V's profile as it was. D is the control.
    expect(pushes.mock.calls.map(([p]) => p.userId)).toEqual([d.id])
    expect(await db.notifications.count({ where: { user_id: x.id } })).toBe(0)
    expect([await waiting(x), await waiting(d)]).toEqual([{ list: 0, badge: 0 }, { list: 1, badge: 1 }])
    expect(await card(x, v)).toEqual(vToX)
    // Kept as any declined request is, its words as sent.
    expect(await stored(v, x)).toMatchObject({ status: "declined", message: "coffee?" })

    const { id } = (await stored(v, d))!
    expect((await post(respondRoute.POST, `/api/mobile/message-requests/${id}/respond`, d, { action: "decline" }, { requestId: id })).status).toBe(200)
    expect(await profiles()).toEqual(alike)
    const [againX, againD] = [await ask(v, ref(x)), await ask(v, ref(d))]
    expect(againD.status).toBe(named ? 409 : 201)
    expect(answer(againX, ref(x))).toEqual(answer(againD, ref(d)))
    expect(pushes).toHaveBeenCalledTimes(1)
  })

  it("the one who reported still asks as before", async () => {
    const [x, v] = [await person("cps-x"), await person("cps-v")]
    await report(x, v)
    const pushes = jest.spyOn(push, "sendPushNotification")
    expect((await ask(x, roomHandle(roomB, v.id))).status).toBe(201)
    expect(await stored(x, v)).toMatchObject({ status: "pending", message: "coffee?" })
    expect(pushes.mock.calls.map(([p]) => p.userId)).toEqual([v.id])
  })
})
