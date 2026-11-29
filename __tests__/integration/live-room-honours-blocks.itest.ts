import { NextRequest } from "next/server"

/*
 * A block reaches the live room: typing, and the roster's "just arrived"
 * (SCRUM-338).
 *
 * Driven on staging (SCRUM-269): A blocked B in a live room, B started and
 * stopped typing, and A's socket received both `chat:typing` events under B's
 * pseudonym — while B's *message* in the same run correctly never reached A.
 * The security review of the fix found the same gap one event over: B checking
 * in sent `event:room:checkin` with B's pseudonym to A, although the push for
 * that arrival and the REST roster both already leave B out.
 *
 * A real socket.io server, installed as the app's `io`, and real clients whose
 * server-side sockets sit in `user:<id>`, `chat:<room>` and `event:room:<id>` as
 * the connection handler and the join guards put them. Check-ins go through
 * the real route; real rows throughout.
 *
 * "Show online status" off reaches it too (SCRUM-620): the REST roster has
 * left such a person out since SCRUM-141, while every arrival still sent
 * `event:room:checkin` with their pseudonym, and the app printed "{name}
 * walked in". The count may move — `event:checkin` names nobody.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
import { createServer } from "http"
import type { AddressInfo } from "net"
import { Server } from "socket.io"
import { io as connect, type Socket as ClientSocket } from "socket.io-client"
import { signAccessToken } from "@/lib/mobile-auth"
import { emitChatTyping, type AuthenticatedSocket } from "@/lib/socket-server"
import { roomHandle, userIdFromRef } from "@/lib/room-handle"
import { cleanup, closeDb, db, makeUser, onboard, testId } from "./helpers"
// eslint-disable-next-line @typescript-eslint/no-require-imports
const checkin = require("@/app/api/mobile/events/[eventId]/checkin/route") as typeof import("@/app/api/mobile/events/[eventId]/checkin/route")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const checkout = require("@/app/api/mobile/events/[eventId]/checkout/route") as typeof import("@/app/api/mobile/events/[eventId]/checkout/route")

const LAT = 12.9716
const LNG = 77.5946
const users: string[] = []
const events: string[] = []
let eventId = ""
let roomId = ""

const httpServer = createServer()
const io = new Server(httpServer)
const serverSide = new Map<string, AuthenticatedSocket>()
const clients: ClientSocket[] = []

io.on("connection", (socket) => {
  const userId = String(socket.handshake.auth.userId)
  socket.data.userId = userId
  socket.join([`user:${userId}`, `chat:${roomId}`, `event:room:${eventId}`, `event:${eventId}`])
  serverSide.set(userId, socket as unknown as AuthenticatedSocket)
})

type Seen = {
  typing: { userId: string; isTyping: boolean }[]
  arrivals: { userId: string }[]
  counts: { userId: string; hereCount?: number }[]
  outs: { userId?: string; hereCount?: number }[]
}
async function listen(userId: string): Promise<Seen> {
  const { port } = httpServer.address() as AddressInfo
  const socket = connect(`http://localhost:${port}`, { auth: { userId }, transports: ["websocket"] })
  clients.push(socket)
  const seen: Seen = { typing: [], arrivals: [], counts: [], outs: [] }
  socket.on("chat:typing", (p) => seen.typing.push(p))
  socket.on("event:room:checkin", (p) => seen.arrivals.push(p))
  socket.on("event:checkin", (p) => seen.counts.push(p))
  socket.on("event:checkout", (p) => seen.outs.push(p))
  await new Promise<void>((resolve) => socket.on("connect", () => resolve()))
  return seen
}

async function person(label: string) {
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  return { id, token: signAccessToken(id, email) }
}

const checkIn = async (token: string) => {
  const res = await checkin.POST(
    new NextRequest(`http://localhost/api/mobile/events/${eventId}/checkin`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ latitude: LAT, longitude: LNG }),
    }),
    { params: Promise.resolve({ eventId }) }
  )
  expect(res.status).toBe(200)
}

const settle = () => new Promise((r) => setTimeout(r, 200))
/*
 * Who each payload names, resolved: everyone but the recipient arrives as their
 * handle in this event (SCRUM-371), so the block assertions compare people.
 */
const who = (xs: { userId: string }[]) => xs.map((x) => userIdFromRef(x.userId))

let A: { id: string; token: string }
let B: { id: string; token: string }
let C: { id: string; token: string }

beforeAll(async () => {
  await new Promise<void>((resolve) => httpServer.listen(0, resolve))
  ;(globalThis as { __blendnSocketIo?: unknown }).__blendnSocketIo = io

  const host = await makeUser(testId("lrb-host"), "organizer")
  users.push(host)
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("lrb"),
      title: "Live room fixture",
      description: "integration fixture",
      start_time: new Date(now - 30 * 60_000),
      end_time: new Date(now + 2 * 60 * 60_000),
      timezone: "UTC",
      status: "published",
      visibility: "public",
      organizer_id: host,
      latitude: LAT,
      longitude: LNG,
      geofence: { type: "circle", lat: LAT, lng: LNG, radius: 60, buffer: 20 },
    },
  })
  eventId = event.id
  events.push(eventId)
  await db.event_occurrences.create({
    data: { event_id: eventId, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })

  A = await person("lrb-a")
  B = await person("lrb-b")
  C = await person("lrb-c")
  // A and C arrive first; the first check-in creates the room.
  await checkIn(A.token)
  await checkIn(C.token)
  roomId = (await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId }, select: { id: true } })).id
})

afterAll(async () => {
  for (const c of clients) c.close()
  await new Promise<void>((resolve) => io.close(() => resolve()))
  ;(globalThis as { __blendnSocketIo?: unknown }).__blendnSocketIo = null
  await db.blocked_users.deleteMany({ where: { OR: [{ blocker_id: { in: users } }, { blocked_id: { in: users } }] } })
  await db.chat_group_members.deleteMany({ where: { user_id: { in: users } } })
  await db.event_check_ins.deleteMany({ where: { event_id: { in: events } } })
  await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await closeDb()
})

describe("while A has B blocked", () => {
  let a: Seen, b: Seen, c: Seen
  beforeAll(async () => {
    ;[a, b, c] = [await listen(A.id), await listen(B.id), await listen(C.id)]
    await db.blocked_users.create({ data: { blocker_id: A.id, blocked_id: B.id } })
    await checkIn(B.token)
    await settle()
  })

  it("B's arrival reaches C's roster and not A's", () => {
    expect(who(c.arrivals)).toContain(B.id)
    expect(who(a.arrivals)).not.toContain(B.id)
  })

  it("C reads B's arrival under B's handle; B reads their own under their own id", () => {
    expect(c.arrivals.map((x) => x.userId)).toContain(roomHandle(eventId, B.id))
    expect(JSON.stringify(c.arrivals)).not.toContain(B.id)
    expect(b.arrivals.map((x) => x.userId)).toContain(B.id)
  })

  it("neither sees the other type, whoever filed the block; C sees both", async () => {
    await emitChatTyping(serverSide.get(B.id)!, roomId, true)
    await emitChatTyping(serverSide.get(A.id)!, roomId, true)
    await settle()
    expect(who(a.typing)).not.toContain(B.id)
    expect(who(b.typing)).not.toContain(A.id)
    expect(who(c.typing).sort()).toEqual([A.id, B.id].sort())
    // Per recipient: C hears both typists by handle, never by real id.
    expect(c.typing.map((x) => x.userId).sort()).toEqual([roomHandle(eventId, A.id), roomHandle(eventId, B.id)].sort())
  })
})

describe("once the block is lifted", () => {
  it("A hears B type again, and hears the next arrival", async () => {
    await db.blocked_users.deleteMany({ where: { blocker_id: A.id, blocked_id: B.id } })
    const a = await listen(A.id)
    await listen(B.id)
    await emitChatTyping(serverSide.get(B.id)!, roomId, true)
    await emitChatTyping(serverSide.get(B.id)!, roomId, false)
    const D = await person("lrb-d")
    await checkIn(D.token)
    await settle()
    expect(a.typing).toEqual([true, false].map((isTyping) => expect.objectContaining({ userId: roomHandle(eventId, B.id), isTyping })))
    expect(who(a.arrivals)).toContain(D.id)
  })
})

describe("with \"Show online status\" off (SCRUM-620)", () => {
  it("the room is not told who arrived, by name or by pseudonym; the count still moves", async () => {
    const E = await person("lrb-e")
    await db.profiles.update({ where: { id: E.id }, data: { show_online: false } })
    const a = await listen(A.id)
    // Waits for what must arrive, not a guessed sleep: a loaded host made the fixed settle() too short.
    const until = async (check: () => boolean) => {
      for (const end = Date.now() + 5_000; !check() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25))
    }
    await checkIn(E.token)
    await until(() => a.counts.length > 0)
    await settle()

    // Nobody's roster heard E; the counter room heard somebody, with the real number inside.
    const inside = new Set(
      (await db.event_check_ins.findMany({ where: { event_id: eventId, status: "checked_in" }, select: { user_id: true } })).map(
        (r) => r.user_id
      )
    )
    expect(inside).toContain(E.id)
    expect(a.arrivals).toEqual([])
    expect(a.counts).toEqual([expect.objectContaining({ hereCount: inside.size })])
    // SCRUM-905: bare count — no handle, real id or pseudonym on the copy of the arrival the roster hides.
    expect(Object.keys(a.counts[0]).sort()).toEqual(["checkInTime", "earlierCount", "eventId", "hereConfirmed", "hereCount"])
    expect(JSON.stringify(a.counts)).not.toContain(E.id)
    expect(JSON.stringify(a.counts)).not.toContain(roomHandle(eventId, E.id))

    // Positive control on the same socket: a listed arrival is still announced.
    const F = await person("lrb-f")
    await checkIn(F.token)
    await until(() => a.arrivals.length > 0)
    const { anonymous_name } = await db.chat_group_members.findUniqueOrThrow({
      where: { chat_group_id_user_id: { chat_group_id: roomId, user_id: E.id } },
      select: { anonymous_name: true },
    })
    expect(anonymous_name).toBeTruthy()
    expect(who(a.arrivals)).toEqual([F.id])
    expect(JSON.stringify(a.arrivals)).not.toContain(anonymous_name!)

    // The same on the way out: the hidden person's departure moves the count and names nobody.
    a.outs.length = 0
    const out = await checkout.POST(
      new NextRequest(`http://localhost/api/mobile/events/${eventId}/checkout`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${E.token}` } }),
      { params: Promise.resolve({ eventId }) }
    )
    expect(out.status).toBe(200)
    await until(() => a.outs.length > 0)
    expect(a.outs).toHaveLength(1)
    expect(Object.keys(a.outs[0]).sort()).toEqual(["checkOutTime", "earlierCount", "eventId", "hereConfirmed", "hereCount"])
    expect(JSON.stringify(a.outs)).not.toContain(roomHandle(eventId, E.id))
  })
})
