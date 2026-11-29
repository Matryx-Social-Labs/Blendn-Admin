/*
 * An account stamped as known to be under 18 (SCRUM-1479, D-026) is listed and
 * answered as a deleted one is. Every list below shows a person through
 * `REACHABLE` (lib/room-people.ts): before the stamp the account is there, after
 * it the list is what it is for an account erased through `eraseAccount`, with
 * an ordinary adult still listed (the control). A send into a conversation that
 * already exists with the stamped account, and an answer to its request, get
 * byte for byte the answer an erased peer gets, and write nothing.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
// Storage answers here as it does when configured: the erasure under test is the database's.
jest.mock("@/lib/tigris", () => ({
  ...jest.requireActual("@/lib/tigris"),
  deleteFile: jest.fn(async () => undefined),
  deletePrefix: jest.fn(async () => 0),
  withdrawFromPublic: jest.fn(async () => undefined),
}))
import { randomUUID } from "crypto"
import { NextRequest } from "next/server"

import { eraseAccount } from "@/lib/account-erasure"
import { conversationPair } from "@/lib/conversations"
import { acceptableInviteCrewIds } from "@/lib/crews/views"
import { friendOffersFor } from "@/lib/friend-offer"
import { inviteTokenFor } from "@/lib/friends"
import { livePostsWhere } from "@/lib/lobby"
import { lobbyNewCounts } from "@/lib/lobby-news"
import { decorateNotifications } from "@/lib/notification-display"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { ratablePeers } from "@/lib/trust"
import { receivedWaves } from "@/lib/waves"

import { arrive, befriend, call, cleanupCrewWorld, crewOf, api, liveEvent, person, world, type Person } from "./crew-world"
import { db, endedEvent, makeUser, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const friendsRoute = require("@/app/api/mobile/friends/route") as typeof import("@/app/api/mobile/friends/route")
const friendRequestsRoute = require("@/app/api/mobile/friends/requests/route") as typeof import("@/app/api/mobile/friends/requests/route")
const friendCardRoute = require("@/app/api/mobile/friends/[userId]/route") as typeof import("@/app/api/mobile/friends/[userId]/route")
const invitePreviewRoute = require("@/app/api/mobile/friends/invite/[token]/preview/route") as typeof import("@/app/api/mobile/friends/invite/[token]/preview/route")
const userCardRoute = require("@/app/api/mobile/users/[userId]/route") as typeof import("@/app/api/mobile/users/[userId]/route")
const messageRequestsRoute = require("@/app/api/mobile/message-requests/route") as typeof import("@/app/api/mobile/message-requests/route")
const respondRoute = require("@/app/api/mobile/message-requests/[requestId]/respond/route") as typeof import("@/app/api/mobile/message-requests/[requestId]/respond/route")
const conversationsRoute = require("@/app/api/mobile/conversations/route") as typeof import("@/app/api/mobile/conversations/route")
const messagesRoute = require("@/app/api/mobile/conversations/[conversationId]/messages/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/messages/route")
const boardRequestsRoute = require("@/app/api/mobile/board/requests/route") as typeof import("@/app/api/mobile/board/requests/route")
const decideRoute = require("@/app/api/mobile/board/requests/[requestId]/route") as typeof import("@/app/api/mobile/board/requests/[requestId]/route")
/* eslint-enable @typescript-eslint/no-require-imports */

afterAll(async () => {
  const users = world.users
  await db.board_requests.deleteMany({ where: { event_id: { in: world.events } } })
  await db.board_posts.deleteMany({ where: { event_id: { in: world.events } } })
  await db.event_waves.deleteMany({ where: { OR: [{ from_id: { in: users } }, { to_id: { in: users } }] } })
  await db.message_requests.deleteMany({ where: { OR: [{ sender_id: { in: users } }, { recipient_id: { in: users } }] } })
  await db.friend_requests.deleteMany({ where: { OR: [{ sender_id: { in: users } }, { recipient_id: { in: users } }] } })
  await db.friend_invites.deleteMany({ where: { user_id: { in: users } } })
  const conversations = { OR: [{ user1_id: { in: users } }, { user2_id: { in: users } }] }
  await db.private_messages.deleteMany({ where: { conversation: conversations } })
  await db.private_conversations.deleteMany({ where: conversations })
  await db.audit_logs.deleteMany({ where: { OR: [{ resource_id: { in: users } }, { user_id: { in: users } }] } })
  await cleanupCrewWorld()
})

beforeEach(() => resetMemoryStore())

/** Stamped as known to be under 18, as scripts/under-18-accounts.ts --apply writes it: only the row changes. */
const stamp = (p: Person) => db.profiles.update({ where: { id: p.id }, data: { under_18_since: new Date() } })

/** Erased as DELETE /api/mobile/account erases: the deleted peer every answer is compared with. */
async function erase(p: Person) {
  const later: (() => Promise<void>)[] = []
  await eraseAccount(p.id, { ipAddress: "10.0.0.1", defer: (task) => later.push(task) })
  for (const task of later) await task()
}

/** Who looks, an ordinary adult (the control), one about to be stamped and one about to be erased. */
async function cast(label: string) {
  return {
    viewer: await person(`${label}-v`),
    adult: await person(`${label}-a`),
    minor: await person(`${label}-m`),
    gone: await person(`${label}-d`),
  }
}
type Cast = Awaited<ReturnType<typeof cast>>
const lockAndErase = async (c: Cast) => {
  await stamp(c.minor)
  await erase(c.gone)
}

const mentions = (body: unknown, id: string) => JSON.stringify(body).includes(id)

async function conversationOf(a: Person, b: Person, extra: Record<string, unknown> = {}) {
  const [user1_id, user2_id] = conversationPair(a.id, b.id)
  return (await db.private_conversations.create({ data: { user1_id, user2_id, ...extra }, select: { id: true } })).id
}

describe("lists show a stamped account as they show an erased one", () => {
  it("GET /friends, by newest and by name", async () => {
    const c = await cast("ll-fr")
    await befriend(c.viewer, c.adult, c.minor, c.gone)
    const list = async (order: string) => (await call(friendsRoute.GET, `/api/mobile/friends?order=${order}`, c.viewer)).body
    expect(mentions(await list("newest"), c.minor.id)).toBe(true)
    await lockAndErase(c)

    for (const order of ["newest", "name"]) {
      const body = await list(order)
      expect(mentions(body, c.adult.id)).toBe(true)
      expect(mentions(body, c.minor.id)).toBe(false)
      expect(mentions(body, c.gone.id)).toBe(false)
    }
    expect((await list("newest")).data.count).toBe(1)
  })

  it("GET /friends/requests, incoming and outgoing", async () => {
    const c = await cast("ll-frq")
    const sender = await person("ll-frq-s")
    for (const from of [c.adult, c.minor, c.gone]) await db.friend_requests.create({ data: { sender_id: from.id, recipient_id: c.viewer.id } })
    for (const to of [c.adult, c.minor, c.gone]) await db.friend_requests.create({ data: { sender_id: sender.id, recipient_id: to.id } })
    const list = async (as: Person) => (await call(friendRequestsRoute.GET, "/api/mobile/friends/requests", as)).body
    expect(mentions((await list(c.viewer)).data.incoming, c.minor.id)).toBe(true)
    expect(mentions((await list(sender)).data.outgoing, c.minor.id)).toBe(true)
    await lockAndErase(c)

    const [incoming, outgoing] = [(await list(c.viewer)).data.incoming, (await list(sender)).data.outgoing]
    for (const side of [incoming, outgoing]) {
      expect(mentions(side, c.adult.id)).toBe(true)
      expect(mentions(side, c.minor.id)).toBe(false)
      expect(mentions(side, c.gone.id)).toBe(false)
    }
  })

  it("GET /message-requests, and the bell's names for a friend, message or Lobby request", async () => {
    const c = await cast("ll-mr")
    for (const from of [c.adult, c.minor, c.gone]) {
      await db.message_requests.create({ data: { sender_id: from.id, recipient_id: c.viewer.id, status: "pending", message: "hi" } })
    }
    const list = async () => (await call(messageRequestsRoute.GET, "/api/mobile/message-requests", c.viewer)).body
    expect(mentions(await list(), c.minor.id)).toBe(true)

    // One of each kind from the stamped account and from the adult, as the bell holds them.
    const host = await makeUser(testId("ll-mr-host"), "organizer")
    world.users.push(host)
    const { eventId } = await liveEvent(host)
    const post = await db.board_posts.create({ data: { event_id: eventId, author_id: c.viewer.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    const rowsFrom = async (from: Person) => {
      const friend = await db.friend_requests.create({ data: { sender_id: from.id, recipient_id: c.viewer.id } })
      const message = await db.message_requests.findFirstOrThrow({ where: { sender_id: from.id, recipient_id: c.viewer.id } })
      const board = await db.board_requests.create({ data: { post_id: post.id, event_id: eventId, from_user_id: from.id, to_user_id: c.viewer.id } })
      return [
        { id: randomUUID(), kind: "friend_request", payload: { requestId: friend.id } },
        { id: randomUUID(), kind: "message_request", payload: { requestId: message.id } },
        { id: randomUUID(), kind: "board_request", payload: { requestId: board.id } },
      ]
    }
    const [ofAdult, ofMinor] = [await rowsFrom(c.adult), await rowsFrom(c.minor)]
    const opened = async (rows: { id: string }[]) => {
      const shown = await decorateNotifications(c.viewer.id, rows as never)
      return rows.map((r) => shown.get(r.id)?.open)
    }
    expect(await opened(ofMinor)).toEqual([true, true, true])
    await lockAndErase(c)

    const body = await list()
    expect(mentions(body, c.adult.id)).toBe(true)
    expect(mentions(body, c.minor.id)).toBe(false)
    expect(mentions(body, c.gone.id)).toBe(false)
    expect(body.data.totalCount).toBe(1)
    expect(await opened(ofAdult)).toEqual([true, true, true])
    expect(await opened(ofMinor)).toEqual([false, false, false])
  })

  it("GET /conversations", async () => {
    const c = await cast("ll-inbox")
    const [withAdult, withMinor, withGone] = [await conversationOf(c.viewer, c.adult), await conversationOf(c.viewer, c.minor), await conversationOf(c.viewer, c.gone)]
    const list = async () => (await call(conversationsRoute.GET, "/api/mobile/conversations", c.viewer)).body
    expect(mentions(await list(), withMinor)).toBe(true)
    await lockAndErase(c)

    const body = await list()
    expect(mentions(body, withAdult)).toBe(true)
    expect(mentions(body, withMinor)).toBe(false)
    expect(mentions(body, withGone)).toBe(false)
  })

  it("the Lobby's posts and its asks, both ways", async () => {
    const c = await cast("ll-lobby")
    const host = await makeUser(testId("ll-lobby-host"), "organizer")
    world.users.push(host)
    const { eventId } = await liveEvent(host)
    const event = await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { id: true, ticketing_mode: true } })
    const postBy = async (author: Person) =>
      (await db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })).id
    const [adultPost, minorPost, viewerPost] = [await postBy(c.adult), await postBy(c.minor), await postBy(c.viewer)]
    const ask = async (post: string, from: Person, to: Person) =>
      (await db.board_requests.create({ data: { post_id: post, event_id: eventId, from_user_id: from.id, to_user_id: to.id } })).id
    const fromAdult = await ask(viewerPost, c.adult, c.viewer)
    const fromMinor = await ask(viewerPost, c.minor, c.viewer)
    const toAdult = await ask(adultPost, c.viewer, c.adult)
    const toMinor = await ask(minorPost, c.viewer, c.minor)
    const posts = async () => (await db.board_posts.findMany({ where: livePostsWhere(event, []), select: { author_id: true } })).map((p) => p.author_id)
    const asks = async () => (await call(boardRequestsRoute.GET, "/api/mobile/board/requests", c.viewer)).body
    expect(await posts()).toContain(c.minor.id)
    const before = await asks()
    for (const id of [fromMinor, toMinor]) expect(mentions(before, id)).toBe(true)
    await stamp(c.minor)

    expect(await posts()).toContain(c.adult.id)
    expect(await posts()).not.toContain(c.minor.id)
    const after = await asks()
    for (const id of [fromAdult, toAdult]) expect(mentions(after, id)).toBe(true)
    for (const id of [fromMinor, toMinor]) expect(mentions(after, id)).toBe(false)
  })

  it("the Lobby's \"N new\" on Going", async () => {
    const c = await cast("ll-news")
    const host = await makeUser(testId("ll-news-host"), "organizer")
    world.users.push(host)
    const { eventId } = await liveEvent(host)
    // Doors tomorrow: the Lobby is open, so its new posts are news.
    const start = new Date(Date.now() + 24 * 3600_000)
    const end = new Date(start.getTime() + 3 * 3600_000)
    await db.events.update({ where: { id: eventId }, data: { start_time: start, end_time: end } })
    await db.event_occurrences.updateMany({ where: { event_id: eventId }, data: { start_time: start, end_time: end } })
    const event = await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { id: true, start_time: true, end_time: true, ticketing_mode: true } })
    for (const author of [c.adult, c.minor]) {
      await db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    }
    const news = async () => (await lobbyNewCounts(c.viewer.id, [event])).get(eventId)
    expect(await news()).toBe(2)
    await stamp(c.minor)
    expect(await news()).toBe(1)
  })

  it("a crew's members, and an invite from inside a crew", async () => {
    const c = await cast("ll-crew")
    const { crewId } = await crewOf(c.viewer, [c.adult, c.minor])
    // Members are named by their handle in the crew's room: counted here, as the screen counts them.
    const members = async () => (await api.detail(c.viewer, crewId)).body.data.members.length as number
    expect(await members()).toBe(3)
    // The stamped account invited a friend before the stamp: the invite names a crew with them in it.
    const invitee = await person("ll-crew-i")
    await befriend(c.minor, invitee)
    await db.crew_invites.create({ data: { crew_id: crewId, invited_user_id: invitee.id, invited_by: c.minor.id } })
    expect([...(await acceptableInviteCrewIds(invitee.id, [crewId]))]).toEqual([crewId])
    await stamp(c.minor)

    expect(await members()).toBe(2)
    expect([...(await acceptableInviteCrewIds(invitee.id, [crewId]))]).toEqual([])
    // The accept agrees with the list: no crew, as for a crew nobody has.
    const [joined, nowhere] = [await api.join(invitee, crewId), await api.join(invitee, randomUUID())]
    expect(joined.status).toBe(404)
    expect(joined).toEqual(nowhere)
    expect(await db.crew_members.count({ where: { crew_id: crewId, user_id: invitee.id } })).toBe(0)
  })

  it("the waves waiting in a room", async () => {
    const c = await cast("ll-wave")
    const host = await makeUser(testId("ll-wave-host"), "organizer")
    world.users.push(host)
    const { eventId, occurrenceId } = await liveEvent(host)
    for (const p of [c.viewer, c.adult, c.minor]) await arrive(eventId, occurrenceId, p)
    for (const from of [c.adult, c.minor]) await db.event_waves.create({ data: { event_id: eventId, from_id: from.id, to_id: c.viewer.id } })
    const waves = async () => {
      const got = await receivedWaves(c.viewer.id, eventId)
      if ("refused" in got) throw new Error(got.refused)
      return got.waves.length
    }
    expect(await waves()).toBe(2)
    await stamp(c.minor)
    expect(await waves()).toBe(1)
  })

  it("an add-friend offer and a rating after a match", async () => {
    const c = await cast("ll-match")
    const host = await makeUser(testId("ll-match-host"), "organizer")
    world.users.push(host)
    const eventId = await endedEvent(host, 1)
    world.events.push(eventId)
    const matched = { user1_pseudonym: "Otter", user2_pseudonym: "Heron", user1_revealed: true, user2_revealed: true, origin_event_id: eventId }
    const shapes = { id: true, user1_id: true, user2_id: true, user1_pseudonym: true, user2_pseudonym: true, user1_revealed: true, user2_revealed: true, origin_board_request_id: true, closed_at: true } as const
    const rows: string[] = []
    for (const other of [c.adult, c.minor]) rows.push(await conversationOf(c.viewer, other, matched))
    const conversations = await Promise.all(rows.map((id) => db.private_conversations.findUniqueOrThrow({ where: { id }, select: shapes })))
    const canAdd = async () => [...(await friendOffersFor(c.viewer.id, conversations)).values()].map((o) => o.canAdd)
    const ratable = async () => (await ratablePeers(eventId, c.viewer.id)).map((p) => p.userId).sort()
    expect(await canAdd()).toEqual([true, true])
    expect(await ratable()).toEqual([c.adult.id, c.minor.id].sort())
    await stamp(c.minor)

    expect(await canAdd()).toEqual([true, false])
    expect(await ratable()).toEqual([c.adult.id])
  })
})

describe("one person's card answers for a stamped account as for an erased one", () => {
  it("GET /users/:id, GET /friends/:id and a friend's invite link", async () => {
    const c = await cast("ll-card")
    await befriend(c.viewer, c.adult, c.minor, c.gone)
    const [minorToken, goneToken, adultToken] = [await inviteTokenFor(c.minor.id), await inviteTokenFor(c.gone.id), await inviteTokenFor(c.adult.id)]
    const card = (p: Person) => call(userCardRoute.GET, `/api/mobile/users/${p.id}`, c.viewer, { params: { userId: p.id } })
    const friend = (p: Person) => call(friendCardRoute.GET, `/api/mobile/friends/${p.id}`, c.viewer, { params: { userId: p.id } })
    // Signed out, as a link opened before the app is installed: no viewer for `mayConnect` to ask.
    const preview = async (token: string) => {
      const res = await invitePreviewRoute.GET(new NextRequest(`http://localhost/api/mobile/friends/invite/${token}/preview`), {
        params: Promise.resolve({ token }),
      })
      return { status: res.status, body: await res.json() }
    }
    expect((await card(c.minor)).status).toBe(200)
    expect((await friend(c.minor)).status).toBe(200)
    expect((await preview(minorToken)).status).toBe(200)
    await lockAndErase(c)

    expect((await card(c.adult)).status).toBe(200)
    expect((await friend(c.adult)).status).toBe(200)
    expect((await preview(adultToken)).status).toBe(200)
    const [minorCard, goneCard] = [await card(c.minor), await card(c.gone)]
    expect(minorCard.status).toBe(404)
    expect(minorCard).toEqual(goneCard)
    const [minorFriend, goneFriend] = [await friend(c.minor), await friend(c.gone)]
    expect(minorFriend.status).toBe(404)
    expect(minorFriend).toEqual(goneFriend)
    const [minorPreview, gonePreview] = [await preview(minorToken), await preview(goneToken)]
    expect(minorPreview.status).toBe(404)
    expect(minorPreview).toEqual(gonePreview)
  })
})

describe("a conversation that already exists with a stamped account", () => {
  it("refuses a send as it refuses one to an erased peer, writes nothing, and the history still reads", async () => {
    const c = await cast("ll-send")
    const [withAdult, withMinor, withGone] = [await conversationOf(c.viewer, c.adult), await conversationOf(c.viewer, c.minor), await conversationOf(c.viewer, c.gone)]
    await db.private_messages.create({ data: { conversation_id: withMinor, sender_id: c.minor.id, message_text: "before" } })
    const send = (conversationId: string) =>
      call(messagesRoute.POST, `/api/mobile/conversations/${conversationId}/messages`, c.viewer, {
        method: "POST",
        body: { text: "still there?" },
        params: { conversationId },
      })
    const read = (conversationId: string) =>
      call(messagesRoute.GET, `/api/mobile/conversations/${conversationId}/messages`, c.viewer, { params: { conversationId } })
    expect((await send(withMinor)).status).toBe(200)
    await lockAndErase(c)
    const written = await db.private_messages.count({ where: { conversation_id: withMinor } })

    expect((await send(withAdult)).status).toBe(200)
    const [toMinor, toGone] = [await send(withMinor), await send(withGone)]
    expect(toMinor.status).toBe(404)
    expect(toMinor).toEqual(toGone)
    expect(await db.private_messages.count({ where: { conversation_id: withMinor } })).toBe(written)
    const history = await read(withMinor)
    expect(history.status).toBe(200)
    expect(mentions(history.body, "before")).toBe(true)
  })
})

describe("answering a stamped account's request", () => {
  it("a message request: decline answers as accept does, and as for an erased sender", async () => {
    const c = await cast("ll-respond")
    const requestFrom = async (from: Person) =>
      (await db.message_requests.create({ data: { sender_id: from.id, recipient_id: c.viewer.id, status: "pending", message: "hi" } })).id
    const [ofAdult, ofMinor, ofGone] = [await requestFrom(c.adult), await requestFrom(c.minor), await requestFrom(c.gone)]
    await lockAndErase(c)
    const respond = (requestId: string, action: string) =>
      call(respondRoute.POST, `/api/mobile/message-requests/${requestId}/respond`, c.viewer, { method: "POST", body: { action }, params: { requestId } })

    const [declineMinor, acceptMinor, declineGone] = [await respond(ofMinor, "decline"), await respond(ofMinor, "accept"), await respond(ofGone, "decline")]
    expect(declineMinor.status).toBe(404)
    expect(declineMinor).toEqual(acceptMinor)
    expect(declineMinor).toEqual(declineGone)
    expect(declineMinor).toEqual(await respond(randomUUID(), "decline"))
    expect((await db.message_requests.findUniqueOrThrow({ where: { id: ofMinor } })).status).toBe("pending")
    expect((await respond(ofAdult, "decline")).status).toBe(200)
  })

  it("a Lobby ask: decline answers as accept does", async () => {
    const c = await cast("ll-decide")
    const host = await makeUser(testId("ll-decide-host"), "organizer")
    world.users.push(host)
    const { eventId } = await liveEvent(host)
    const post = await db.board_posts.create({ data: { event_id: eventId, author_id: c.viewer.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    const askFrom = async (from: Person) =>
      (await db.board_requests.create({ data: { post_id: post.id, event_id: eventId, from_user_id: from.id, to_user_id: c.viewer.id } })).id
    const [ofAdult, ofMinor] = [await askFrom(c.adult), await askFrom(c.minor)]
    await stamp(c.minor)
    const decide = (requestId: string, action: string) =>
      call(decideRoute.PATCH, `/api/mobile/board/requests/${requestId}`, c.viewer, { method: "PATCH", body: { action }, params: { requestId } })

    const [declineMinor, acceptMinor] = [await decide(ofMinor, "decline"), await decide(ofMinor, "accept")]
    expect(declineMinor.status).toBe(404)
    expect(declineMinor).toEqual(acceptMinor)
    expect(declineMinor).toEqual(await decide(randomUUID(), "decline"))
    expect((await db.board_requests.findUniqueOrThrow({ where: { id: ofMinor } })).status).toBe("pending")
    expect((await decide(ofAdult, "decline")).status).toBe(200)
  })
})
