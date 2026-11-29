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
import { inboxCountsFor } from "@/lib/badge-count"
import { boardWriteDenial } from "@/lib/board-access"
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
const summaryRoute = require("@/app/api/mobile/events/[eventId]/board/summary/route") as typeof import("@/app/api/mobile/events/[eventId]/board/summary/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const categories: string[] = []

afterAll(async () => {
  const users = world.users
  await db.user_interests.deleteMany({ where: { user_id: { in: users } } })
  await db.categories.deleteMany({ where: { id: { in: categories } } })
  await db.event_rsvps.deleteMany({ where: { event_id: { in: world.events } } })
  // A post with a room is never deleted (board_post_id ON DELETE RESTRICT): its room goes first.
  const boardRooms = { chat_group: { board_post: { event_id: { in: world.events } } } }
  await db.chat_messages.deleteMany({ where: boardRooms })
  await db.chat_group_members.deleteMany({ where: boardRooms })
  await db.chat_groups.deleteMany({ where: { board_post: { event_id: { in: world.events } } } })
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
    // Settled asks, both ways: each list has its own slice for them.
    const settled = async (id: string) => db.board_requests.update({ where: { id }, data: { status: "accepted", decided_at: new Date() } })
    const settledFromMinor = await ask(await postBy(c.viewer), c.minor, c.viewer)
    const settledToMinor = await ask(await postBy(c.minor), c.viewer, c.minor)
    for (const id of [settledFromMinor, settledToMinor]) await settled(id)
    // Lapsed asks, both ways: pending on a night that ended an hour ago, its Lobby still readable.
    const { eventId: endedId } = await liveEvent(host)
    const ago = (h: number) => new Date(Date.now() - h * 3600_000)
    await db.events.update({ where: { id: endedId }, data: { start_time: ago(4), end_time: ago(1) } })
    await db.event_occurrences.updateMany({ where: { event_id: endedId }, data: { start_time: ago(4), end_time: ago(1) } })
    const endedPost = async (author: Person) =>
      (await db.board_posts.create({ data: { event_id: endedId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })).id
    const lapsed = async (post: string, from: Person, to: Person) =>
      (await db.board_requests.create({ data: { post_id: post, event_id: endedId, from_user_id: from.id, to_user_id: to.id } })).id
    const lapsedFromMinor = await lapsed(await endedPost(c.viewer), c.minor, c.viewer)
    const lapsedToMinor = await lapsed(await endedPost(c.minor), c.viewer, c.minor)
    const lapsedFromAdult = await lapsed(await endedPost(c.viewer), c.adult, c.viewer)
    const minors = [fromMinor, toMinor, settledFromMinor, settledToMinor, lapsedFromMinor, lapsedToMinor]

    const posts = async () => (await db.board_posts.findMany({ where: livePostsWhere(event, []), select: { author_id: true } })).map((p) => p.author_id)
    const asks = async () => (await call(boardRequestsRoute.GET, "/api/mobile/board/requests", c.viewer)).body
    expect(await posts()).toContain(c.minor.id)
    const before = await asks()
    for (const id of minors) expect(mentions(before, id)).toBe(true)
    await stamp(c.minor)

    expect(await posts()).toContain(c.adult.id)
    expect(await posts()).not.toContain(c.minor.id)
    const after = await asks()
    for (const id of [fromAdult, toAdult, lapsedFromAdult]) expect(mentions(after, id)).toBe(true)
    for (const id of minors) expect(mentions(after, id)).toBe(false)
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
    // A suspended and a deleted author are not news either: the same rule as the Lobby's list.
    const [suspended, deleted] = [await person("ll-news-s"), await person("ll-news-x")]
    for (const author of [c.adult, c.minor, suspended, deleted]) {
      await db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    }
    const news = async () => (await lobbyNewCounts(c.viewer.id, [event])).get(eventId)
    expect(await news()).toBe(4)
    await db.user.update({ where: { id: suspended.id }, data: { suspended_at: new Date() } })
    await db.user.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } })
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

describe("the counts agree with the lists", () => {
  it("the app's badge, the Lobby summary and the ask cap count no stamped account", async () => {
    const c = await cast("ll-count")
    const host = await makeUser(testId("ll-count-host"), "organizer")
    world.users.push(host)
    const { eventId, occurrenceId } = await liveEvent(host)
    await arrive(eventId, occurrenceId, c.viewer)
    await db.event_rsvps.create({ data: { event_id: eventId, user_id: c.viewer.id, status: "going" } })
    // Everything the board asks of whoever asks: two interests and why they go out.
    for (const slug of [testId("ll-int-a"), testId("ll-int-b")]) {
      const { id } = await db.categories.create({ data: { name: slug, slug }, select: { id: true } })
      categories.push(id)
      await db.user_interests.create({ data: { user_id: c.viewer.id, category_id: id } })
    }
    await db.profiles.update({ where: { id: c.viewer.id }, data: { intent_default: ["friendship"] } })

    const post = (author: Person) =>
      db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } }).then((p) => p.id)
    const ask = (postId: string, from: Person, to: Person) =>
      db.board_requests.create({ data: { post_id: postId, event_id: eventId, from_user_id: from.id, to_user_id: to.id } })
    const viewerPost = await post(c.viewer)
    for (const other of [c.adult, c.minor]) {
      await db.message_requests.create({ data: { sender_id: other.id, recipient_id: c.viewer.id, status: "pending", message: "hi" } })
      const conversation = await conversationOf(c.viewer, other)
      await db.private_messages.create({ data: { conversation_id: conversation, sender_id: other.id, message_text: "unread" } })
      await ask(viewerPost, other, c.viewer)
    }
    // Five asks out, one of them to the stamped account: the cap is reached until the stamp.
    for (let i = 0; i < 4; i++) await ask(await post(c.adult), c.viewer, c.adult)
    await ask(await post(c.minor), c.viewer, c.minor)

    const counts = async () => {
      const { threads, messageRequests, lobbyAsks } = (await inboxCountsFor([c.viewer.id])).get(c.viewer.id)!
      const summary = await call(summaryRoute.GET, `/api/mobile/events/${eventId}/board/summary`, c.viewer, { params: { eventId } })
      return { threads, messageRequests, lobbyAsks, asks: summary.body.data.asks, cap: await boardWriteDenial(eventId, c.viewer.id) }
    }
    expect(await counts()).toEqual({ threads: 2, messageRequests: 2, lobbyAsks: 2, asks: { yours: 5, waitingOnYou: 2 }, cap: "too_many_outstanding" })
    await stamp(c.minor)
    expect(await counts()).toEqual({ threads: 1, messageRequests: 1, lobbyAsks: 1, asks: { yours: 4, waitingOnYou: 1 }, cap: null })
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
    // A block stays open to everyone.
    expect((await respond(ofMinor, "block")).status).toBe(200)
    expect((await db.message_requests.findUniqueOrThrow({ where: { id: ofMinor } })).status).toBe("blocked")
  })

  it("a Lobby ask: decline answers as accept does", async () => {
    const c = await cast("ll-decide")
    const host = await makeUser(testId("ll-decide-host"), "organizer")
    world.users.push(host)
    const { eventId } = await liveEvent(host)
    const post = await db.board_posts.create({ data: { event_id: eventId, author_id: c.viewer.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    const askFrom = async (from: Person) =>
      (await db.board_requests.create({ data: { post_id: post.id, event_id: eventId, from_user_id: from.id, to_user_id: c.viewer.id } })).id
    const [ofAdult, ofMinor, ofGone] = [await askFrom(c.adult), await askFrom(c.minor), await askFrom(c.gone)]
    // The viewer's own ask to the stamped account's post: withdrawing it stays open.
    const theirPost = await db.board_posts.create({ data: { event_id: eventId, author_id: c.minor.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    const mine = (await db.board_requests.create({ data: { post_id: theirPost.id, event_id: eventId, from_user_id: c.viewer.id, to_user_id: c.minor.id } })).id
    await lockAndErase(c)
    const decide = (requestId: string, action: string) =>
      call(decideRoute.PATCH, `/api/mobile/board/requests/${requestId}`, c.viewer, { method: "PATCH", body: { action }, params: { requestId } })

    const [declineMinor, acceptMinor] = [await decide(ofMinor, "decline"), await decide(ofMinor, "accept")]
    expect(declineMinor.status).toBe(404)
    expect(declineMinor).toEqual(acceptMinor)
    expect(declineMinor).toEqual(await decide(randomUUID(), "decline"))
    expect(declineMinor).toEqual(await decide(ofGone, "decline"))
    expect((await db.board_requests.findUniqueOrThrow({ where: { id: ofMinor } })).status).toBe("pending")
    expect((await decide(ofAdult, "decline")).status).toBe(200)
    expect((await decide(mine, "withdraw")).status).toBe(200)

    // A ride the stamped account was accepted into before the stamp: the next accept seats the room without them.
    const ride = await db.board_posts.create({ data: { event_id: eventId, author_id: c.viewer.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    // A room needs two accepted askers: another adult was accepted before the stamp too.
    const earlier = await person("ll-decide-e")
    for (const from of [c.minor, earlier]) {
      await db.board_requests.create({
        data: { post_id: ride.id, event_id: eventId, from_user_id: from.id, to_user_id: c.viewer.id, status: "accepted", decided_at: new Date() },
      })
    }
    const adultAsk = await db.board_requests.create({ data: { post_id: ride.id, event_id: eventId, from_user_id: c.adult.id, to_user_id: c.viewer.id } })
    expect((await decide(adultAsk.id, "accept")).status).toBe(200)
    const room = await db.chat_groups.findUniqueOrThrow({ where: { board_post_id: ride.id }, select: { members: { select: { user_id: true } } } })
    const seated = room.members.map((m) => m.user_id)
    expect(seated).toEqual(expect.arrayContaining([c.viewer.id, c.adult.id, earlier.id]))
    expect(seated).not.toContain(c.minor.id)
  })
})
