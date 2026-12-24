/*
 * A private chat, start to end, by the doors the app has (SCRUM-663): each of
 * the three things that open one (a friend's card, a wave returned, a message
 * request accepted), then both people's list, the thread, a message, and the
 * way out, which closes it for both. Real routes, real rows; the row it leaves
 * is printed.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-redesign-secret-of-32-characters-x"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { conversationPair } from "@/lib/conversations"
import { roomHandle } from "@/lib/room-handle"
import { db, makeUser, testId } from "./helpers"
import { api, arrive, befriend, call, cleanupCrewWorld, liveEvent, person, world, type Person } from "./crew-world"

/* eslint-disable @typescript-eslint/no-require-imports */
const friendDm = require("@/app/api/mobile/friends/[userId]/conversation/route") as typeof import("@/app/api/mobile/friends/[userId]/conversation/route")
const requests = require("@/app/api/mobile/message-requests/route") as typeof import("@/app/api/mobile/message-requests/route")
const respond = require("@/app/api/mobile/message-requests/[requestId]/respond/route") as typeof import("@/app/api/mobile/message-requests/[requestId]/respond/route")
const inbox = require("@/app/api/mobile/conversations/route") as typeof import("@/app/api/mobile/conversations/route")
const thread = require("@/app/api/mobile/conversations/[conversationId]/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/route")
const messages = require("@/app/api/mobile/conversations/[conversationId]/messages/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/messages/route")
const leave = require("@/app/api/mobile/conversations/[conversationId]/leave/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/leave/route")
/* eslint-enable @typescript-eslint/no-require-imports */

afterAll(async () => {
  await db.message_requests.deleteMany({ where: { sender_id: { in: world.users } } })
  await db.private_conversations.deleteMany({ where: { OR: [{ user1_id: { in: world.users } }, { user2_id: { in: world.users } }] } })
  await cleanupCrewWorld()
})

/** Both in one live room, checked in. */
async function inOneRoom(a: Person, b: Person) {
  const host = await makeUser(testId("pcj-host"), "organizer")
  world.users.push(host)
  const { eventId, occurrenceId } = await liveEvent(host)
  for (const p of [a, b]) await arrive(eventId, occurrenceId, p)
  return eventId
}

const OPENED_BY: Record<string, (a: Person, b: Person) => Promise<string>> = {
  "a friend's card": async (a, b) => {
    await befriend(a, b)
    const opened = await call(friendDm.POST, `/api/mobile/friends/${b.id}/conversation`, a, { method: "POST", params: { userId: b.id } })
    expect(opened.status).toBe(200)
    return opened.body.data.conversationId
  },
  "a wave returned": async (a, b) => {
    const eventId = await inOneRoom(a, b)
    expect((await api.wave(b, eventId, roomHandle(eventId, a.id))).body.data).toMatchObject({ sent: true, mutual: false })
    const back = await api.wave(a, eventId, roomHandle(eventId, b.id))
    expect(back.body.data).toMatchObject({ sent: true, mutual: true })
    return back.body.data.conversationId
  },
  "a message request accepted": async (a, b) => {
    const eventId = await inOneRoom(a, b)
    const asked = await call(requests.POST, "/api/mobile/message-requests", b, {
      method: "POST",
      body: { recipientId: roomHandle(eventId, a.id), message: "hello there" },
    })
    expect(asked.status).toBe(201)
    const { id: requestId } = await db.message_requests.findFirstOrThrow({ where: { sender_id: b.id, recipient_id: a.id }, select: { id: true } })
    const answered = await call(respond.POST, `/api/mobile/message-requests/${requestId}/respond`, a, {
      method: "POST",
      body: { action: "accept" },
      params: { requestId },
    })
    expect(answered.status).toBe(200)
    return answered.body.data.conversationId
  },
}

it.each(Object.keys(OPENED_BY))("opened by %s: listed and read by both, then left by one and gone for both", async (how) => {
  const [ana, ben] = [await person("pcj-a", "Ana Rao"), await person("pcj-b", "Ben Iyer")]
  const id = await OPENED_BY[how](ana, ben)
  const at = `/api/mobile/conversations/${id}`
  const params = { conversationId: id }
  const listed = async (p: Person) =>
    ((await call(inbox.GET, "/api/mobile/conversations", p)).body.data.conversations as { id: string; lastMessage: { text: string } | null }[]).filter((c) => c.id === id)

  expect((await call(messages.POST, `${at}/messages`, ana, { method: "POST", body: { text: "see you by the door" }, params })).status).toBeLessThan(300)
  for (const p of [ana, ben]) {
    expect(await listed(p)).toEqual([expect.objectContaining({ lastMessage: expect.objectContaining({ text: "see you by the door" }) })])
    const opened = await call(thread.GET, at, p, { params })
    expect([opened.status, opened.body.data.id]).toEqual([200, id])
    const read = await call(messages.GET, `${at}/messages`, p, { params })
    expect(read.body.data.messages.map((m: { text: string }) => m.text)).toContain("see you by the door")
  }

  expect((await call(leave.POST, `${at}/leave`, ana, { method: "POST", body: {}, params })).status).toBe(200)

  for (const p of [ana, ben]) {
    expect(await listed(p)).toEqual([])
    expect((await call(thread.GET, at, p, { params })).status).toBe(404)
  }
  const [user1_id, user2_id] = conversationPair(ana.id, ben.id)
  const rows = await db.private_conversations.findMany({ where: { user1_id, user2_id }, select: { id: true, closed_at: true, closed_by: true, closed_reason: true } })
  expect(rows).toEqual([{ id, closed_at: expect.any(Date), closed_by: ana.id, closed_reason: "unmatch" }])
  console.log(`SCRUM-663 read back: private chat opened by ${how}: private_conversations rows ${rows.length}, closed_at ${rows[0].closed_at?.toISOString()}, closed_reason ${rows[0].closed_reason}, closed by the one who left`)
})
