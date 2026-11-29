import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET =
  process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"

const notifyRoomReply = jest.fn(async (_input: { recipientId: string }): Promise<void> => undefined)
jest.mock("@/lib/push-notifications", () => ({
  ...jest.requireActual<typeof import("@/lib/push-notifications")>("@/lib/push-notifications"),
  notifyRoomReply: (input: { recipientId: string }) => notifyRoomReply(input),
}))

import { Prisma } from "@prisma/client"
import { signAccessToken } from "@/lib/mobile-auth"
import { idForViewer } from "@/lib/room-handle"
import { roomAudience } from "@/lib/room-audience"
import { hereNowFor } from "@/lib/attendee-counts"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, onboard, testId } from "./helpers"
import { socketHarness, until } from "./crew-world"
import { sqlCounter } from "./sql-count"

/* eslint-disable @typescript-eslint/no-require-imports */
const eventChat = require("@/app/api/mobile/events/[eventId]/chat/route") as typeof import("@/app/api/mobile/events/[eventId]/chat/route")
const eventDetail = require("@/app/api/mobile/events/[eventId]/route") as typeof import("@/app/api/mobile/events/[eventId]/route")
const checkinRoute = require("@/app/api/mobile/events/[eventId]/checkin/route") as typeof import("@/app/api/mobile/events/[eventId]/checkin/route")
const checkoutRoute = require("@/app/api/mobile/events/[eventId]/checkout/route") as typeof import("@/app/api/mobile/events/[eventId]/checkout/route")
const peopleRoute = require("@/app/api/mobile/events/[eventId]/people/route") as typeof import("@/app/api/mobile/events/[eventId]/people/route")
const wavesRoute = require("@/app/api/mobile/events/[eventId]/waves/route") as typeof import("@/app/api/mobile/events/[eventId]/waves/route")
const messagesRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route") as typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route")
const participantsRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/participants/route") as typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/participants/route")
const reactionsRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/messages/[messageId]/reactions/route") as typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/messages/[messageId]/reactions/route")
const leaveRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/leave/route") as typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/leave/route")
const listRoute = require("@/app/api/mobile/chat/groups/route") as typeof import("@/app/api/mobile/chat/groups/route")
const decide = require("@/app/api/mobile/board/requests/[requestId]/route") as typeof import("@/app/api/mobile/board/requests/[requestId]/route")
const pollRoute = require("@/app/api/mobile/events/[eventId]/polls/[pollId]/route") as typeof import("@/app/api/mobile/events/[eventId]/polls/[pollId]/route")
const voteRoute = require("@/app/api/mobile/events/[eventId]/polls/[pollId]/vote/route") as typeof import("@/app/api/mobile/events/[eventId]/polls/[pollId]/vote/route")
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * An event's room needs a check-in at that event (D-064, SCRUM-1545).
 *
 * At the pilot a guest who had tapped Going opened the room and wrote in it
 * three hours before reaching the venue. Every door is driven here against
 * Postgres built by `db:migrate`, because the claims are about rows: the member
 * row an RSVP must no longer write, and the old RSVP-only row that must no
 * longer open anything.
 */

const users: string[] = []
const events: string[] = []
const orgs: string[] = []
const sockets = socketHarness()

/** The venue in Bengaluru. */
const VENUE = { lat: 12.9784, lng: 77.6408 }
const CUPERTINO = { lat: 37.3349, lng: -122.009 }
const REFUSAL = {
  success: false,
  error: "Check in at the venue to open the room.",
  errorCode: "FORBIDDEN",
  reasonCode: "CHECK_IN_REQUIRED",
}
/** The refusal names its event, so a room opened by its link alone can offer the event (SCRUM-1560). */
const refusal = (eventId: string) => ({ ...REFUSAL, eventId })
const socketRefusal = (eventId: string) => ({ message: REFUSAL.error, code: "FORBIDDEN", reasonCode: "CHECK_IN_REQUIRED", eventId })

type Person = { id: string; token: string }
type Json = { status: number; json: Record<string, unknown> & { data?: Record<string, unknown> } }
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

beforeAll(() => sockets.start())

afterAll(async () => {
  await sockets.stop()
  await db.event_waves.deleteMany({ where: { event_id: { in: events } } })
  await db.chat_poll_votes.deleteMany({ where: { poll: { message: { chat_group: { event_id: { in: events } } } } } })
  await db.chat_polls.deleteMany({ where: { message: { chat_group: { event_id: { in: events } } } } })
  await db.message_reactions.deleteMany({ where: { message: { chat_group: { event_id: { in: events } } } } })
  await db.board_requests.deleteMany({ where: { event_id: { in: events } } })
  await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await db.event_favorites.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgs } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

async function person(label: string, role: "attendee" | "organizer" = "attendee"): Promise<Person> {
  const id = await makeUser(testId(label), role)
  users.push(id)
  await onboard(id)
  return { id, token: signAccessToken(id, `${id}@itest.invalid`) }
}

async function call(handler: unknown, url: string, as: Person, params: Record<string, string>, method = "GET", body?: unknown): Promise<Json> {
  const res = await (handler as Handler)(
    new NextRequest(`http://localhost/api/mobile/${url}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${as.token}` },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(params) }
  )
  return { status: res.status, json: await res.json() }
}

/** A night on now, at a fenced venue, run by an organisation with an owner and a staff member. */
async function night() {
  // The host on a phone: an attendee account (the app refuses any other role) that owns the org (SCRUM-1246).
  const owner = await person("rc-owner")
  const staff = await person("rc-staff")
  const org = await db.organisations.create({ data: { kind: "company", display_name: testId("rc-org"), status: "verified" } })
  orgs.push(org.id)
  await db.organisation_members.createMany({
    data: [
      { org_id: org.id, user_id: owner.id, role: "owner" },
      { org_id: org.id, user_id: staff.id, role: "staff" },
    ],
  })
  const eventId = await makeEvent(owner.id)
  events.push(eventId)
  await db.events.update({
    where: { id: eventId },
    data: {
      organizer_org_id: org.id,
      latitude: VENUE.lat,
      longitude: VENUE.lng,
      geofence: { type: "circle", lat: VENUE.lat, lng: VENUE.lng, radius: 80, buffer: 20 },
    },
  })
  const room = await db.chat_groups.create({ data: { event_id: eventId, name: "itest room", status: "active" }, select: { id: true } })
  return { owner, staff, eventId, roomId: room.id, occurrenceId: await occurrenceOf(eventId) }
}

const going = (eventId: string, p: Person) => db.event_rsvps.create({ data: { event_id: eventId, user_id: p.id, status: "going" } })
/** The old shape: a row the auto-join wrote for an RSVP, with no check-in behind it. */
const legacyRow = (roomId: string, p: Person, name: string) =>
  db.chat_group_members.create({ data: { chat_group_id: roomId, user_id: p.id, status: "active", role: "member", anonymous_name: name } })
const rowOf = (roomId: string, p: Person) =>
  db.chat_group_members.findUnique({ where: { chat_group_id_user_id: { chat_group_id: roomId, user_id: p.id } } })

const roomGet = (eventId: string, p: Person) => call(eventChat.GET, `events/${eventId}/chat`, p, { eventId })
const roomPost = (eventId: string, p: Person, content = "hello room") =>
  call(eventChat.POST, `events/${eventId}/chat`, p, { eventId }, "POST", { content })
const historyGet = (roomId: string, p: Person) => call(messagesRoute.GET, `chat/groups/${roomId}/messages`, p, { chatGroupId: roomId })
const groupPost = (roomId: string, p: Person, body: Record<string, unknown> = { content: "hello group" }) =>
  call(messagesRoute.POST, `chat/groups/${roomId}/messages`, p, { chatGroupId: roomId }, "POST", body)
const participants = (roomId: string, p: Person) => call(participantsRoute.GET, `chat/groups/${roomId}/participants`, p, { chatGroupId: roomId })
const react = (roomId: string, messageId: string, p: Person) =>
  call(reactionsRoute.POST, `chat/groups/${roomId}/messages/${messageId}/reactions`, p, { chatGroupId: roomId, messageId }, "POST", { emoji: "🔥" })
const rejoin = (roomId: string, p: Person) => call(leaveRoute.DELETE, `chat/groups/${roomId}/leave`, p, { chatGroupId: roomId }, "DELETE")
const listed = async (p: Person) => {
  const res = await call(listRoute.GET, "chat/groups", p, {})
  return ((res.json.data?.groups ?? []) as { id: string; unreadCount?: number }[])
}
const detail = (eventId: string, p: Person) => call(eventDetail.GET, `events/${eventId}`, p, { eventId })
const checkIn = (eventId: string, p: Person, at = VENUE) =>
  call(checkinRoute.POST, `events/${eventId}/checkin`, p, { eventId }, "POST", { latitude: at.lat, longitude: at.lng, deviceInfo: { gpsAccuracy: 10 } })
const checkOut = (eventId: string, p: Person) => call(checkoutRoute.POST, `events/${eventId}/checkout`, p, { eventId }, "POST", {})
/** An open poll in the room, by its host: its id and its first option. */
async function pollIn(roomId: string, host: Person) {
  const pollMessage = await db.chat_messages.create({
    data: { chat_group_id: roomId, user_id: host.id, type: "poll", content: "Filter or espresso?", metadata: { poll: true } },
    select: { id: true },
  })
  const poll = await db.chat_polls.create({
    data: {
      message_id: pollMessage.id,
      question: "Filter or espresso?",
      closes_at: new Date(Date.now() + 1800_000),
      results_visible: true,
      options: { create: [{ label: "Filter", position: 0 }, { label: "Espresso", position: 1 }] },
    },
    select: { id: true, options: { select: { id: true }, orderBy: { position: "asc" } } },
  })
  return { pollId: poll.id, optionId: poll.options[0].id }
}

describe("a Going guest with no check-in", () => {
  let n: Awaited<ReturnType<typeof night>>
  let guest: Person
  let saver: Person

  beforeAll(async () => {
    n = await night()
    guest = await person("rc-going")
    saver = await person("rc-saver")
    await going(n.eventId, guest)
    await db.event_favorites.create({ data: { event_id: n.eventId, user_id: saver.id } })
  })

  it.each([
    ["Going", () => guest],
    ["saved", () => saver],
  ])("is refused the room's read and send when %s, and no member row is written", async (_label, who) => {
    const p = who()
    expect(await roomGet(n.eventId, p)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await roomPost(n.eventId, p)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await rowOf(n.roomId, p)).toBeNull()
  })

  it("is not offered a room the next call refuses: the event page says it needs a check-in", async () => {
    const res = await detail(n.eventId, guest)
    expect(res.status).toBe(200)
    expect(res.json.data?.chatGroup).toMatchObject({ id: n.roomId, checkInRequired: true })
  })

  it("makes no room for an event that has none, and confirms nothing about it: not found, as before", async () => {
    const bare = await makeEvent(n.owner.id)
    events.push(bare)
    await going(bare, guest)
    expect((await roomGet(bare, guest)).status).toBe(404)
    expect((await roomPost(bare, guest)).status).toBe(404)
    expect(await db.chat_groups.count({ where: { event_id: bare } })).toBe(0)
  })

  it("is refused the socket join, and typing from outside the room reaches nobody", async () => {
    const c = await sockets.online(guest)
    // No member row, and the event is theirs to open: told to check in, with the event (SCRUM-1560).
    expect(await sockets.joins(c, n.roomId)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(socketRefusal(n.eventId))
    const here = await person("rc-typing-witness")
    expect((await checkIn(n.eventId, here)).status).toBe(200)
    const witness = await sockets.online(here)
    expect(await sockets.joins(witness, n.roomId)).toBe(true)
    c.socket.emit("chat:startTyping", n.roomId)
    await new Promise((r) => setTimeout(r, 300))
    expect(witness.heard.typing).toEqual([])
  })

  it("checks in for real and is in the room at once, through every door", async () => {
    expect((await checkIn(n.eventId, guest)).status).toBe(200)
    expect(await rowOf(n.roomId, guest)).toMatchObject({ status: "active" })

    expect((await roomGet(n.eventId, guest)).status).toBe(200)
    expect((await roomPost(n.eventId, guest)).status).toBe(201)
    expect((await historyGet(n.roomId, guest)).status).toBe(200)
    expect((await groupPost(n.roomId, guest)).status).toBe(201)
    expect((await detail(n.eventId, guest)).json.data?.chatGroup).toMatchObject({ checkInRequired: false })
    expect((await listed(guest)).map((r) => r.id)).toContain(n.roomId)
    const c = await sockets.online(guest)
    expect(await sockets.joins(c, n.roomId)).toBe(true)
  })

  it("keeps the room after checking out", async () => {
    expect((await checkOut(n.eventId, guest)).status).toBe(200)
    expect(await db.event_check_ins.count({ where: { event_id: n.eventId, user_id: guest.id, status: "checked_out" } })).toBe(1)
    expect((await historyGet(n.roomId, guest)).status).toBe(200)
    expect((await groupPost(n.roomId, guest)).status).toBe(201)
    expect((await listed(guest)).map((r) => r.id)).toContain(n.roomId)
  })

  it("keeps the room once the check-in's point is forgotten", async () => {
    await db.event_check_ins.updateMany({ where: { event_id: n.eventId, user_id: guest.id }, data: { latitude: null, longitude: null, device_info: Prisma.DbNull } })
    expect((await historyGet(n.roomId, guest)).status).toBe(200)
    expect((await groupPost(n.roomId, guest)).status).toBe(201)
  })
})

describe("an RSVP-only member row from before", () => {
  let n: Awaited<ReturnType<typeof night>>
  let old: Person
  let here: Person
  let messageId: string
  let pollId: string
  let optionId: string

  beforeAll(async () => {
    n = await night()
    old = await person("rc-legacy")
    here = await person("rc-here")
    await going(n.eventId, old)
    await legacyRow(n.roomId, old, "Legacy Otter 1")
    expect((await checkIn(n.eventId, here)).status).toBe(200)
    const sent = await groupPost(n.roomId, here, { content: "from someone here" })
    messageId = (sent.json.data as { id: string }).id
    ;({ pollId, optionId } = await pollIn(n.roomId, n.owner))
  })

  it("opens nothing: read, send, history, group send, participants, reactions, polls, rejoin", async () => {
    expect(await roomGet(n.eventId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await roomPost(n.eventId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await historyGet(n.roomId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await groupPost(n.roomId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await participants(n.roomId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await react(n.roomId, messageId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await call(pollRoute.GET, `events/${n.eventId}/polls/${pollId}`, old, { eventId: n.eventId, pollId })).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await call(voteRoute.POST, `events/${n.eventId}/polls/${pollId}/vote`, old, { eventId: n.eventId, pollId }, "POST", { optionId })).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await db.chat_poll_votes.count({ where: { poll_id: pollId, user_id: old.id } })).toBe(0)
    expect((await detail(n.eventId, old)).json.data?.chatGroup).toMatchObject({ checkInRequired: true })
    await db.chat_group_members.update({ where: { chat_group_id_user_id: { chat_group_id: n.roomId, user_id: old.id } }, data: { status: "left", left_at: new Date() } })
    expect(await rejoin(n.roomId, old)).toEqual({ status: 403, json: refusal(n.eventId) })
    expect(await rowOf(n.roomId, old)).toMatchObject({ status: "left" })
    await db.chat_group_members.update({ where: { chat_group_id_user_id: { chat_group_id: n.roomId, user_id: old.id } }, data: { status: "active", left_at: null } })
  })

  it("is not in the rooms list, so it has no unread count", async () => {
    expect((await listed(old)).map((r) => r.id)).not.toContain(n.roomId)
  })

  it("is not written again by an RSVP, and the old row is not touched", async () => {
    const before = await rowOf(n.roomId, old)
    await roomGet(n.eventId, old)
    await roomPost(n.eventId, old)
    expect(await rowOf(n.roomId, old)).toEqual(before)
    expect(await db.chat_messages.count({ where: { chat_group_id: n.roomId, user_id: old.id } })).toBe(0)
  })

  it("gets no socket delivery: refused the join, and a message reaches none of its sockets", async () => {
    const theirs = await sockets.online(old)
    const sender = await sockets.online(here)
    expect(await sockets.joins(theirs, n.roomId)).toBe(false)
    // A member row with no check-in behind it is told why (D-064).
    expect(theirs.heard.refused.at(-1)).toEqual(socketRefusal(n.eventId))
    expect(await sockets.joins(sender, n.roomId)).toBe(true)
    expect((await groupPost(n.roomId, here, { content: "only for the people here" })).status).toBe(201)
    expect(await until(() => sender.heard.message.length > 0 || theirs.heard.message.length > 0)).toBe(true)
    await new Promise((r) => setTimeout(r, 200))
    expect(theirs.heard.message).toEqual([])
  })

  it("gets no reply push, while somebody who was here does", async () => {
    const oldLine = await db.chat_messages.create({
      data: { chat_group_id: n.roomId, user_id: old.id, type: "text", content: "an old line" },
      select: { id: true },
    })
    notifyRoomReply.mockClear()
    expect((await groupPost(n.roomId, here, { content: "reply to the old line", parentId: oldLine.id })).status).toBe(201)
    await new Promise((r) => setTimeout(r, 300))
    expect(notifyRoomReply.mock.calls.map(([input]) => input.recipientId)).not.toContain(old.id)

    const guest = await person("rc-replier")
    expect((await checkIn(n.eventId, guest)).status).toBe(200)
    notifyRoomReply.mockClear()
    expect((await groupPost(n.roomId, guest, { content: "reply to someone here", parentId: messageId })).status).toBe(201)
    expect(await until(() => notifyRoomReply.mock.calls.some(([input]) => input.recipientId === here.id))).toBe(true)
  })

  it("is not in the announcement's reach", async () => {
    // In the room by check-in: `here` and the replier. Not the old row, which is still `active`.
    expect(await rowOf(n.roomId, old)).toMatchObject({ status: "active" })
    const reach = await roomAudience(n.roomId)
    expect(reach.members).toBe(2)
  })

  it("is let in once its person checks in", async () => {
    expect((await checkIn(n.eventId, old)).status).toBe(200)
    expect((await historyGet(n.roomId, old)).status).toBe(200)
    expect((await groupPost(n.roomId, old)).status).toBe(201)
    expect((await listed(old)).map((r) => r.id)).toContain(n.roomId)
  })
})

describe("a room opened by its link, by somebody with no member row (SCRUM-1560)", () => {
  let n: Awaited<ReturnType<typeof night>>
  let here: Person
  let messageId: string
  let pollId: string
  let optionId: string

  beforeAll(async () => {
    n = await night()
    here = await person("rl-here")
    expect((await checkIn(n.eventId, here)).status).toBe(200)
    const sent = await groupPost(n.roomId, here, { content: "from someone here" })
    messageId = (sent.json.data as { id: string }).id
    ;({ pollId, optionId } = await pollIn(n.roomId, n.owner))
  })

  /** Every door a room link reaches, as one person, in order. */
  async function doors(p: Person, eventId = n.eventId, roomId = n.roomId) {
    return {
      history: await historyGet(roomId, p),
      send: await groupPost(roomId, p),
      participants: await participants(roomId, p),
      react: await react(roomId, messageId, p),
      poll: await call(pollRoute.GET, `events/${eventId}/polls/${pollId}`, p, { eventId, pollId }),
      vote: await call(voteRoute.POST, `events/${eventId}/polls/${pollId}/vote`, p, { eventId, pollId }, "POST", { optionId }),
      rejoin: await rejoin(roomId, p),
    }
  }

  /** What every door answered a caller with no row before SCRUM-1560, byte for byte. */
  const NOT_A_MEMBER = { status: 403, json: { success: false, error: "You are not a member of this chat group", errorCode: "FORBIDDEN" } }
  const TODAY = {
    history: NOT_A_MEMBER,
    send: NOT_A_MEMBER,
    participants: NOT_A_MEMBER,
    react: NOT_A_MEMBER,
    poll: { status: 403, json: { success: false, error: "You are not in this chatroom", errorCode: "FORBIDDEN" } },
    vote: { status: 409, json: { success: false, error: "You are not in this chatroom", errorCode: "CONFLICT", reasonCode: "NOT_IN_ROOM" } },
    rejoin: { status: 404, json: { success: false, error: "Chat group not found", errorCode: "NOT_FOUND" } },
  }
  const GENERIC_SOCKET = { message: "Not authorized to join this chat", code: "FORBIDDEN" }

  async function nothingWritten(roomId: string, p: Person) {
    expect(await rowOf(roomId, p)).toBeNull()
    expect(await db.chat_messages.count({ where: { chat_group_id: roomId, user_id: p.id } })).toBe(0)
    expect(await db.message_reactions.count({ where: { user_id: p.id } })).toBe(0)
    expect(await db.chat_poll_votes.count({ where: { user_id: p.id } })).toBe(0)
  }

  it("a Going guest is told to check in, with the event, at every door and the socket, and nothing is written", async () => {
    const guest = await person("rl-going")
    await going(n.eventId, guest)
    const answer = { status: 403, json: refusal(n.eventId) }
    expect(await doors(guest)).toEqual({ history: answer, send: answer, participants: answer, react: answer, poll: answer, vote: answer, rejoin: answer })
    const c = await sockets.online(guest)
    expect(await sockets.joins(c, n.roomId)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(socketRefusal(n.eventId))
    await nothingWritten(n.roomId, guest)
    // And the event it names is one their own page opens, with the room behind a check-in.
    expect((await detail(n.eventId, guest)).json.data?.chatGroup).toMatchObject({ id: n.roomId, checkInRequired: true })
  })

  it("so is somebody with no RSVP at a public event: the event page opens for them too", async () => {
    const passerby = await person("rl-passerby")
    expect((await historyGet(n.roomId, passerby))).toEqual({ status: 403, json: refusal(n.eventId) })
  })

  const yearsAgo = (years: number) => new Date(Date.now() - years * 365.25 * 86_400_000)
  it.each([
    ["a private event they are not part of", async (eventId: string) => db.events.update({ where: { id: eventId }, data: { visibility: "private" } })],
    ["an event in a preview city they do not preview", async (eventId: string) => db.events.update({ where: { id: eventId }, data: { city: "Toronto" } })],
    [
      "an event they are too young for",
      async (eventId: string, strangerId: string) => {
        await db.events.update({ where: { id: eventId }, data: { min_age: 21 } })
        await db.profiles.update({ where: { id: strangerId }, data: { date_of_birth: yearsAgo(19) } })
      },
    ],
  ])("keeps today's answer at every door, with no reason and no event, at %s", async (label, hide) => {
    const m = await night()
    const witness = await person("rl-witness")
    expect((await checkIn(m.eventId, witness)).status).toBe(200)
    const line = await groupPost(m.roomId, witness, { content: "a line" })
    const ids = { messageId: (line.json.data as { id: string }).id, ...(await pollIn(m.roomId, m.owner)) }
    const stranger = await person("rl-stranger")
    await hide(m.eventId, stranger.id)
    // The event page refuses them (an under-age viewer is told why, a 403): that is the bound on what the room may say.
    expect((await detail(m.eventId, stranger)).status).toBe(label.includes("too young") ? 403 : 404)
    const at = { history: await historyGet(m.roomId, stranger), send: await groupPost(m.roomId, stranger), participants: await participants(m.roomId, stranger),
      react: await react(m.roomId, ids.messageId, stranger),
      poll: await call(pollRoute.GET, `events/${m.eventId}/polls/${ids.pollId}`, stranger, { eventId: m.eventId, pollId: ids.pollId }),
      vote: await call(voteRoute.POST, `events/${m.eventId}/polls/${ids.pollId}/vote`, stranger, { eventId: m.eventId, pollId: ids.pollId }, "POST", { optionId: ids.optionId }),
      rejoin: await rejoin(m.roomId, stranger) }
    expect(at).toEqual(TODAY)
    expect(JSON.stringify(at)).not.toContain(m.eventId)
    const c = await sockets.online(stranger)
    expect(await sockets.joins(c, m.roomId)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(GENERIC_SOCKET)
    await nothingWritten(m.roomId, stranger)
  })

  it("keeps today's answers for a deleted event: a 404 where the room is hidden, the generic 403 where it was not, never the event", async () => {
    const m = await night()
    await db.events.update({ where: { id: m.eventId }, data: { deleted_at: new Date() } })
    const stranger = await person("rl-deleted")
    expect(await historyGet(m.roomId, stranger)).toEqual({ status: 404, json: { success: false, error: "Chat group not found", errorCode: "NOT_FOUND" } })
    expect(await groupPost(m.roomId, stranger)).toEqual(NOT_A_MEMBER)
    expect(await participants(m.roomId, stranger)).toEqual({ status: 404, json: { success: false, error: "Chat group not found", errorCode: "NOT_FOUND" } })
    expect(await react(m.roomId, messageId, stranger)).toEqual(NOT_A_MEMBER)
    expect(await rejoin(m.roomId, stranger)).toEqual(TODAY.rejoin)
    const c = await sockets.online(stranger)
    expect(await sockets.joins(c, m.roomId)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(GENERIC_SOCKET)
  })

  it("a closed room never says check in: a 404 on the read, the generic 403 on a send", async () => {
    const m = await night()
    const day = 86_400_000
    await db.events.update({ where: { id: m.eventId }, data: { start_time: new Date(Date.now() - 3 * day), end_time: new Date(Date.now() - 2 * day) } })
    const guest = await person("rl-closed")
    await going(m.eventId, guest)
    expect(await historyGet(m.roomId, guest)).toEqual({ status: 404, json: { success: false, error: "Chat group not found", errorCode: "NOT_FOUND" } })
    expect(await groupPost(m.roomId, guest)).toEqual(NOT_A_MEMBER)
  })

  it("a room id that does not exist is still a 404 everywhere, and the socket still says nothing", async () => {
    const nowhere = "00000000-0000-4000-8000-000000000000"
    const guest = await person("rl-nowhere")
    const missing = { status: 404, json: { success: false, error: "Chat group not found", errorCode: "NOT_FOUND" } }
    expect(await historyGet(nowhere, guest)).toEqual(missing)
    expect(await groupPost(nowhere, guest)).toEqual(missing)
    expect(await participants(nowhere, guest)).toEqual(missing)
    expect(await react(nowhere, messageId, guest)).toEqual(missing)
    expect(await rejoin(nowhere, guest)).toEqual(missing)
    const c = await sockets.online(guest)
    expect(await sockets.joins(c, nowhere)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(GENERIC_SOCKET)
  })

  it("a banned member keeps their own answer", async () => {
    const banned = await person("rl-banned")
    await db.chat_group_members.create({ data: { chat_group_id: n.roomId, user_id: banned.id, status: "banned", role: "member", anonymous_name: "Banned Heron 1", banned_by: n.owner.id } })
    expect(await historyGet(n.roomId, banned)).toEqual({ status: 403, json: { success: false, error: "The host has removed you from this room.", errorCode: "USER_BANNED" } })
    const c = await sockets.online(banned)
    expect(await sockets.joins(c, n.roomId)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(GENERIC_SOCKET)
  })

  it("somebody who left keeps their own answers, and the socket's plain refusal", async () => {
    const leaver = await person("rl-left")
    expect((await checkIn(n.eventId, leaver)).status).toBe(200)
    await db.chat_group_members.update({ where: { chat_group_id_user_id: { chat_group_id: n.roomId, user_id: leaver.id } }, data: { status: "left", left_at: new Date() } })
    expect(await historyGet(n.roomId, leaver)).toEqual(NOT_A_MEMBER)
    const c = await sockets.online(leaver)
    expect(await sockets.joins(c, n.roomId)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(GENERIC_SOCKET)
  })

  it("a host with no row yet is sent to the event too, whose room door seats them", async () => {
    // The decision as written: any caller with no row whom the event page opens for. The event's own door admits a host.
    const m = await night()
    expect(await historyGet(m.roomId, m.staff)).toEqual({ status: 403, json: refusal(m.eventId) })
    expect(await rowOf(m.roomId, m.staff)).toBeNull()
    expect((await roomGet(m.eventId, m.staff)).status).toBe(200)
    expect((await historyGet(m.roomId, m.staff)).status).toBe(200)
  })

  it("a Lobby post's room keeps its own answer for somebody with no row", async () => {
    const author = await person("rl-author")
    await going(n.eventId, author)
    const post = await db.board_posts.create({
      data: { event_id: n.eventId, author_id: author.id, kind: "offer", body: `Car from Koramangala ${testId("p")}`, spaces_left: 3 },
      select: { id: true },
    })
    // A post's room is made with its second accepted ask.
    for (const label of ["rl-asker-1", "rl-asker-2"]) {
      const asker = await person(label)
      await going(n.eventId, asker)
      const r = await db.board_requests.create({ data: { event_id: n.eventId, post_id: post.id, from_user_id: asker.id, to_user_id: author.id, status: "pending" }, select: { id: true } })
      expect((await call(decide.PATCH, `board/requests/${r.id}`, author, { requestId: r.id }, "PATCH", { action: "accept" })).status).toBe(200)
    }
    const room = await db.chat_groups.findUniqueOrThrow({ where: { board_post_id: post.id }, select: { id: true } })
    const outsider = await person("rl-outsider")
    await going(n.eventId, outsider)
    expect(await historyGet(room.id, outsider)).toEqual(NOT_A_MEMBER)
    expect(await groupPost(room.id, outsider)).toEqual(NOT_A_MEMBER)
    const c = await sockets.online(outsider)
    expect(await sockets.joins(c, room.id)).toBe(false)
    expect(c.heard.refused.at(-1)).toEqual(GENERIC_SOCKET)
  })
})

describe("the people running the night, with no check-in", () => {
  let n: Awaited<ReturnType<typeof night>>
  let guest: Person

  beforeAll(async () => {
    n = await night()
    guest = await person("rc-host-guest")
    expect((await checkIn(n.eventId, guest)).status).toBe(200)
  })

  it.each([
    ["the organizing org's owner", () => n.owner],
    ["its staff", () => n.staff],
  ])("admits %s at the read, send and socket doors", async (_label, who) => {
    const p = who()
    expect((await roomGet(n.eventId, p)).status).toBe(200)
    expect((await roomPost(n.eventId, p)).status).toBe(201)
    expect((await historyGet(n.roomId, p)).status).toBe(200)
    expect((await groupPost(n.roomId, p)).status).toBe(201)
    expect((await participants(n.roomId, p)).status).toBe(200)
    expect((await detail(n.eventId, p)).json.data?.chatGroup).toMatchObject({ checkInRequired: false })
    const c = await sockets.online(p)
    expect(await sockets.joins(c, n.roomId)).toBe(true)
  })

  it("seats them as a guest is seated: a member with a room pseudonym, never their name", async () => {
    const row = await rowOf(n.roomId, n.owner)
    const guestRow = await rowOf(n.roomId, guest)
    expect(row).toMatchObject({ role: guestRow!.role, status: "active" })
    expect(row!.role).toBe("member")
    expect(row!.anonymous_name).toEqual(expect.any(String))
    expect(row!.anonymous_name).not.toContain("Test")
    // What a guest is shown of the host's line: their handle and their pseudonym, never their id or name.
    const history = await historyGet(n.roomId, guest)
    const ownerHandle = idForViewer(guest.id, n.eventId, n.owner.id)
    const lines = ((history.json.data as { messages: { user: { name: string; id: string } }[] }).messages ?? []).map((m) => m.user)
    expect(lines).toContainEqual(expect.objectContaining({ id: ownerHandle, name: row!.anonymous_name }))
    expect(JSON.stringify(history.json)).not.toContain(n.owner.id)
  })

  it("never counts or lists them as here, and they are no wave target", async () => {
    expect((await hereNowFor(n.eventId)).hereCount).toBe(1)
    const ownerHandle = idForViewer(guest.id, n.eventId, n.owner.id)
    const ownerName = (await rowOf(n.roomId, n.owner))!.anonymous_name!
    const people = await call(peopleRoute.GET, `events/${n.eventId}/people`, guest, { eventId: n.eventId })
    expect(people.status).toBe(200)
    const listed = JSON.stringify(people.json)
    expect(listed).not.toContain(ownerHandle)
    expect(listed).not.toContain(ownerName)
    await call(wavesRoute.POST, `events/${n.eventId}/waves`, guest, { eventId: n.eventId }, "POST", { toUserId: ownerHandle })
    expect(await db.event_waves.count({ where: { event_id: n.eventId, to_id: { in: [n.owner.id, n.staff.id] } } })).toBe(0)
  })

  it("admits nobody from another organisation", async () => {
    const stranger = await person("rc-other-org", "organizer")
    expect(await roomGet(n.eventId, stranger)).toEqual({ status: 403, json: refusal(n.eventId) })
  })
})

describe("the review bypass cannot widen", () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it("a refused check-in by an account that is not the reviewer, or on an event not marked for review, leaves the room shut", async () => {
    const n = await night()
    const reviewer = await person("rc-reviewer")
    const other = await person("rc-not-reviewer")
    await db.events.update({ where: { id: n.eventId }, data: { review_demo: true } })
    process.env.REVIEW_ACCOUNT_IDS = reviewer.id

    expect((await checkIn(n.eventId, other, CUPERTINO)).status).toBe(400)
    expect(await roomGet(n.eventId, other)).toEqual({ status: 403, json: refusal(n.eventId) })

    const unmarked = await night()
    expect((await checkIn(unmarked.eventId, reviewer, CUPERTINO)).status).toBe(400)
    expect(await roomGet(unmarked.eventId, reviewer)).toEqual({ status: 403, json: refusal(unmarked.eventId) })

    // The bypass itself, unchanged: the reviewer at the demo event, from anywhere.
    expect((await checkIn(n.eventId, reviewer, CUPERTINO)).status).toBe(200)
    expect((await roomGet(n.eventId, reviewer)).status).toBe(200)
  })
})

describe("rooms that are not an event's are unchanged", () => {
  it("a Going guest with no check-in reads and writes a Lobby post's room", async () => {
    const n = await night()
    const author = await person("rc-author")
    const [a1, a2] = [await person("rc-a1"), await person("rc-a2")]
    for (const p of [author, a1, a2]) await going(n.eventId, p)
    const post = await db.board_posts.create({
      data: { event_id: n.eventId, author_id: author.id, kind: "offer", body: `Car from Indiranagar ${testId("p")}`, spaces_left: 4 },
      select: { id: true },
    })
    for (const asker of [a1, a2]) {
      const r = await db.board_requests.create({
        data: { event_id: n.eventId, post_id: post.id, from_user_id: asker.id, to_user_id: author.id, status: "pending" },
        select: { id: true },
      })
      expect((await call(decide.PATCH, `board/requests/${r.id}`, author, { requestId: r.id }, "PATCH", { action: "accept" })).status).toBe(200)
    }
    const room = await db.chat_groups.findUniqueOrThrow({ where: { board_post_id: post.id }, select: { id: true } })
    expect((await historyGet(room.id, a1)).status).toBe(200)
    expect((await groupPost(room.id, a1, { content: "see you at the gate" })).status).toBe(201)
  })
})

describe("what the doors cost", () => {
  it("a checked-in guest's send reads the check-in inside a statement the door already runs, and never asks who runs the night", async () => {
    const n = await night()
    const guest = await person("rc-cost")
    expect((await checkIn(n.eventId, guest)).status).toBe(200)
    expect((await groupPost(n.roomId, guest)).status).toBe(201)

    const sql = sqlCounter()
    try {
      const { sql: statements } = await sql.during(() => groupPost(n.roomId, guest, { content: "counted" }))
      // The `_count` rides on the event's own SELECT: no statement reads this person's check-ins on its own.
      const ownCheckInReads = statements.filter((s) => /"event_check_ins"\."user_id"/.test(s) && !/FROM "public"\."events"/.test(s))
      expect(ownCheckInReads).toEqual([])
      // And the check-in IS read: inside the events statement, as the `_count`.
      expect(statements.some((s) => /FROM "public"\."events"/.test(s) && /"event_check_ins"/.test(s))).toBe(true)
      expect(statements.filter((s) => /"organisation_members"/.test(s))).toEqual([])
      // Nor the event page's gate (SCRUM-1560): it is the only reader of `pre_suspension_status` on this path.
      expect(statements.filter((s) => /"pre_suspension_status"/.test(s))).toEqual([])
      console.info(`group send by a checked-in guest: ${statements.length} statements`)
      const { sql: reads } = await sql.during(() => historyGet(n.roomId, guest))
      expect(reads.filter((s) => /"pre_suspension_status"|"organisation_members"/.test(s))).toEqual([])
      console.info(`history read by a checked-in guest: ${reads.length} statements`)
    } finally {
      await sql.stop()
    }
  })
})
