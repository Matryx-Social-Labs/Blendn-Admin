/*
 * An account stamped as known to be under 18 (SCRUM-1479, D-026) is listed and
 * answered as a deleted one is. Every list below shows a person through
 * `REACHABLE` (lib/room-people.ts): before the stamp the account is there, after
 * it the list is what it is for an account erased through `eraseAccount`, with
 * an ordinary adult still listed (the control). A send into a conversation that
 * already exists with the stamped account, and an answer to its request, get
 * byte for byte the answer an erased peer gets, and write nothing.
 *
 * The room, crew and Blend lists follow the same rule for all three accounts
 * nobody can reach (stamped, suspended, deleted), and a count shown beside a
 * list is the number of its rows.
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
import { hereNowFor } from "@/lib/attendee-counts"
import { CREW } from "@/lib/constants"
import { myCrewPlansAt } from "@/lib/crews/plans"
import { nightsTogether } from "@/lib/crews/signals"
import { acceptableInviteCrewIds } from "@/lib/crews/views"
import { friendOffersFor } from "@/lib/friend-offer"
import { inviteTokenFor } from "@/lib/friends"
import { friendsHere } from "@/lib/friends-here"
import { inboxCountsFor } from "@/lib/badge-count"
import { boardWriteDenial } from "@/lib/board-access"
import { livePostsWhere } from "@/lib/lobby"
import { lobbyNewCounts } from "@/lib/lobby-news"
import { decorateNotifications } from "@/lib/notification-display"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { idForViewer, roomHandle } from "@/lib/room-handle"
import { admittingBlendRooms } from "@/lib/room-kind"
import { roomPreview } from "@/lib/room-preview"
import { chatJoinDenial } from "@/lib/socket-auth"
import { liftSuspension } from "@/lib/suspension"
import { ratablePeers } from "@/lib/trust"
import { receivedWaves } from "@/lib/waves"

import { arrive, befriend, call, cleanupCrewWorld, crewOf, api, liveEvent, person, routes, world, type Person } from "./crew-world"
import { db, endedEvent, makeUser, occurrenceOf, putInRoom, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const friendsRoute = require("@/app/api/mobile/friends/route") as typeof import("@/app/api/mobile/friends/route")
const friendRequestsRoute = require("@/app/api/mobile/friends/requests/route") as typeof import("@/app/api/mobile/friends/requests/route")
const friendCardRoute = require("@/app/api/mobile/friends/[userId]/route") as typeof import("@/app/api/mobile/friends/[userId]/route")
const invitePreviewRoute = require("@/app/api/mobile/friends/invite/[token]/preview/route") as typeof import("@/app/api/mobile/friends/invite/[token]/preview/route")
const userCardRoute = require("@/app/api/mobile/users/[userId]/route") as typeof import("@/app/api/mobile/users/[userId]/route")
const messageRequestsRoute = require("@/app/api/mobile/message-requests/route") as typeof import("@/app/api/mobile/message-requests/route")
const respondRoute = require("@/app/api/mobile/message-requests/[requestId]/respond/route") as typeof import("@/app/api/mobile/message-requests/[requestId]/respond/route")
const conversationsRoute = require("@/app/api/mobile/conversations/route") as typeof import("@/app/api/mobile/conversations/route")
const conversationRoute = require("@/app/api/mobile/conversations/[conversationId]/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/route")
const swapRoute = require("@/app/api/mobile/conversations/[conversationId]/reveal/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/reveal/route")
const messagesRoute = require("@/app/api/mobile/conversations/[conversationId]/messages/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/messages/route")
const boardRequestsRoute = require("@/app/api/mobile/board/requests/route") as typeof import("@/app/api/mobile/board/requests/route")
const decideRoute = require("@/app/api/mobile/board/requests/[requestId]/route") as typeof import("@/app/api/mobile/board/requests/[requestId]/route")
const profileRoute = require("@/app/api/mobile/profiles/[userId]/route") as typeof import("@/app/api/mobile/profiles/[userId]/route")
const interestsRoute = require("@/app/api/mobile/profiles/[userId]/interests/route") as typeof import("@/app/api/mobile/profiles/[userId]/interests/route")
const sharedEventsRoute = require("@/app/api/mobile/users/[userId]/shared-events/route") as typeof import("@/app/api/mobile/users/[userId]/shared-events/route")
const matchesRoute = require("@/app/api/mobile/events/[eventId]/matches/route") as typeof import("@/app/api/mobile/events/[eventId]/matches/route")
const peopleRoute = require("@/app/api/mobile/events/[eventId]/people/route") as typeof import("@/app/api/mobile/events/[eventId]/people/route")
const summaryRoute = require("@/app/api/mobile/events/[eventId]/board/summary/route") as typeof import("@/app/api/mobile/events/[eventId]/board/summary/route")
const boardRoute = require("@/app/api/mobile/events/[eventId]/board/route") as typeof import("@/app/api/mobile/events/[eventId]/board/route")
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

/** The three accounts nobody can reach, each by its own column alone: what `REACHABLE` reads. */
const makeUnreachable = {
  locked: stamp,
  suspended: (p: Person) => db.user.update({ where: { id: p.id }, data: { suspended_at: new Date() } }),
  deleted: (p: Person) => db.user.update({ where: { id: p.id }, data: { deletedAt: new Date() } }),
}
const STATES = ["locked", "suspended", "deleted"] as const
/** The two that may be lifted, so whoever was kept apart from the account before still is. */
const LIFTABLE = ["locked", "suspended"] as const

/** A live event of a host's, and everybody given checked in at it. */
async function liveRoom(label: string, ...people: Person[]) {
  const host = await makeUser(testId(`${label}-host`), "organizer")
  world.users.push(host)
  const live = await liveEvent(host)
  for (const p of people) await arrive(live.eventId, live.occurrenceId, p)
  const { id: roomId } = await db.chat_groups.findUniqueOrThrow({ where: { event_id: live.eventId }, select: { id: true } })
  return { ...live, roomId, host }
}

/** A crew that takes one more person tonight, so a guest without a crew is shown its card. */
async function openCrew(owner: Person, members: Person[]) {
  const crew = await crewOf(owner, members)
  await db.crews.update({ where: { id: crew.crewId }, data: { open_to_solo: true, intent: ["friendship"] } })
  return crew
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

  it("the bell's match rows, and a request there to swap names", async () => {
    const c = await cast("ll-bell")
    const rowsWith = async (other: Person) => {
      const theirs = conversationPair(c.viewer.id, other.id)[0] === other.id ? "user1" : "user2"
      // They tapped Swap names and the viewer has not: the request waits on the viewer.
      const conversationId = await conversationOf(c.viewer, other, { [`${theirs}_pseudonym`]: "Heron", [`${theirs}_revealed`]: true })
      return ["match", "reveal_request"].map((kind) => ({ id: randomUUID(), kind, payload: { conversationId } }))
    }
    const [ofAdult, ofMinor] = [await rowsWith(c.adult), await rowsWith(c.minor)]
    const shown = async (rows: { id: string }[]) => {
      const decorated = await decorateNotifications(c.viewer.id, rows as never)
      return rows.map((r) => decorated.get(r.id))
    }
    const waiting = [{ display: { context: "Heron", visual: { type: "creature", pseudonym: "Heron" } } }, { open: true }]
    expect(await shown(ofMinor)).toEqual(waiting)
    await stamp(c.minor)

    expect(await shown(ofMinor)).toEqual([undefined, { open: false }])
    expect(await shown(ofAdult)).toEqual(waiting)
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

  it("the Lobby counts the asks on a post, the replies to you and who joined through it by the people who can be reached", async () => {
    const c = await cast("ll-joined")
    const { eventId } = await liveRoom("ll-joined", c.viewer)
    await db.event_rsvps.create({ data: { event_id: eventId, user_id: c.viewer.id, status: "going" } })
    const post = async (author: Person, ...joined: Person[]) => {
      const { id } = await db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
      for (const from of joined) {
        await db.board_requests.create({
          data: { post_id: id, event_id: eventId, from_user_id: from.id, to_user_id: author.id, status: "accepted", decided_at: new Date() },
        })
      }
      return id
    }
    const [both, onlyMinor, theirs] = [await post(c.viewer, c.adult, c.minor), await post(c.viewer, c.minor), await post(c.adult, c.viewer, c.minor)]

    const shown = async () => {
      const board = (await call(boardRoute.GET, `/api/mobile/events/${eventId}/board`, c.viewer, { params: { eventId } })).body.data
      const summary = (await call(summaryRoute.GET, `/api/mobile/events/${eventId}/board/summary`, c.viewer, { params: { eventId } })).body.data
      return {
        asks: Object.fromEntries(board.posts.map((p: { id: string; requestCount: number }) => [p.id, p.requestCount])),
        replies: board.counts.replies,
        others: Object.fromEntries(summary.joined.map((j: { postId: string; others: number }) => [j.postId, j.others])),
      }
    }
    expect(await shown()).toEqual({ asks: { [both]: 2, [onlyMinor]: 1, [theirs]: 2 }, replies: 3, others: { [both]: 2, [onlyMinor]: 1, [theirs]: 2 } })
    await stamp(c.minor)
    expect(await shown()).toEqual({ asks: { [both]: 1, [onlyMinor]: 0, [theirs]: 1 }, replies: 2, others: { [both]: 1, [theirs]: 1 } })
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
  it("refuses a send as it refuses one to an erased peer, writes nothing, and answers a read of it the same way", async () => {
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
    expect(history.status).toBe(404)
    expect(history).toEqual(await read(withGone))
  })
})

describe("a thread with an account nobody can reach", () => {
  const reads = (as: Person, conversationId: string) =>
    Promise.all([
      call(conversationRoute.GET, `/api/mobile/conversations/${conversationId}`, as, { params: { conversationId } }),
      call(messagesRoute.GET, `/api/mobile/conversations/${conversationId}/messages`, as, { params: { conversationId } }),
    ])
  const statuses = async (as: Person, conversationId: string) => (await reads(as, conversationId)).map((r) => r.status)
  /** A thread holding one message the viewer has not opened yet. */
  async function unreadThread(viewer: Person, from: Person) {
    const conversation_id = await conversationOf(viewer, from)
    await db.private_messages.create({ data: { conversation_id, sender_id: from.id, message_text: "before" } })
    return conversation_id
  }

  it.each(STATES)("a %s account: the thread and its messages answer as for an id nobody has, and nothing is written", async (state) => {
    const [viewer, adult, other] = [await person(`ll-th-${state}-v`), await person(`ll-th-${state}-a`), await person(`ll-th-${state}-o`)]
    const [withAdult, withOther] = [await unreadThread(viewer, adult), await unreadThread(viewer, other)]
    await makeUnreachable[state](other)
    const stored = () => db.private_conversations.findUniqueOrThrow({ where: { id: withOther }, include: { messages: true } })
    const before = await stored()

    const nobody = await reads(viewer, randomUUID())
    expect(nobody.map((r) => r.status)).toEqual([404, 404])
    expect(await reads(viewer, withOther)).toEqual(nobody)
    // Not closed, and the message neither read nor delivered.
    expect(await stored()).toEqual(before)
    expect(await statuses(viewer, withAdult)).toEqual([200, 200])
  })

  it.each([
    ["suspended", "reinstated", (p: Person) => liftSuspension(db, p.id)],
    ["locked", "unlocked", (p: Person) => db.profiles.update({ where: { id: p.id }, data: { under_18_since: null } })],
  ] as const)("is back whole once the %s account is %s", async (state, _lifted, lift) => {
    const [viewer, other] = [await person(`ll-back-${state}-v`), await person(`ll-back-${state}-o`)]
    const thread = await unreadThread(viewer, other)
    await makeUnreachable[state](other)
    expect(await statuses(viewer, thread)).toEqual([404, 404])

    await lift(other)
    expect(await statuses(viewer, thread)).toEqual([200, 200])
    expect(mentions((await reads(viewer, thread))[1].body, "before")).toBe(true)
  })
})

describe("Swap names with an account nobody can reach", () => {
  it.each(STATES)("a %s account: a tap and taking one back answer as for an id nobody has, and nothing is written", async (state) => {
    const [viewer, adult, other] = [await person(`ll-sw-${state}-v`), await person(`ll-sw-${state}-a`), await person(`ll-sw-${state}-o`)]
    await db.profiles.update({ where: { id: viewer.id }, data: { photos: ["https://img.invalid/a.jpg"] } })
    const names = { user1_pseudonym: "Otter", user2_pseudonym: "Heron" }
    const [withAdult, withOther] = [await conversationOf(viewer, adult, names), await conversationOf(viewer, other, names)]
    const swap = (method: "POST" | "DELETE", conversationId: string) =>
      call(swapRoute[method], `/api/mobile/conversations/${conversationId}/reveal`, viewer, { method, params: { conversationId } })
    const stored = () => db.private_conversations.findUniqueOrThrow({ where: { id: withOther } })
    const untapped = await stored()
    await makeUnreachable[state](other)

    const nobody = await swap("POST", randomUUID())
    expect(nobody.status).toBe(404)
    expect(await swap("POST", withOther)).toEqual(nobody)
    expect(await stored()).toEqual(untapped)
    // A tap made before stays as it was: taking it back writes nothing either.
    const mine = untapped.user1_id === viewer.id ? "user1_revealed" : "user2_revealed"
    await db.private_conversations.update({ where: { id: withOther }, data: { [mine]: true } })
    const tapped = await stored()
    expect(await swap("DELETE", withOther)).toEqual(nobody)
    expect(await stored()).toEqual(tapped)

    expect((await swap("POST", withAdult)).body.data).toEqual({ revealed: true, mutual: false })
    expect((await swap("DELETE", withAdult)).body.data).toEqual({ revealed: false })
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

describe("the reads of one person answer for an account nobody can reach, and across a block, as for an id nobody has", () => {
  /** `call`, with the headers of the answer beside its status and body. */
  const whole = async (handler: (...args: never[]) => Promise<Response>, path: string, as: Person, ref: string) => {
    let headers: [string, string][] = []
    const kept = async (...args: never[]) => {
      const res = await handler(...args)
      headers = [...res.headers]
      return res
    }
    return { ...(await call(kept, path, as, { params: { userId: ref } })), headers }
  }
  const reads = (as: Person, ref: string) =>
    Promise.all([
      whole(profileRoute.GET, `/api/mobile/profiles/${ref}`, as, ref),
      whole(interestsRoute.GET, `/api/mobile/profiles/${ref}/interests`, as, ref),
      whole(sharedEventsRoute.GET, `/api/mobile/users/${ref}/shared-events`, as, ref),
    ])
  const seen = async (as: Person, ref: string) => {
    const [profile, interests, nights] = await reads(as, ref)
    return {
      profile: profile.status,
      interests: interests.body.data.interests.map((i: { id: string }) => i.id),
      nights: nights.body.data.events.map((e: { id: string }) => e.id),
      total: nights.body.data.pagination.totalCount,
    }
  }

  it("an id nobody has: no profile, and an empty list of interests and of nights, never a 404", async () => {
    const [profile, interests, nights] = await reads(await person("ll-read-nobody"), testId("nobody"))
    expect(profile.status).toBe(404)
    expect([interests.status, interests.body.data]).toEqual([200, { interests: [] }])
    expect([nights.status, nights.body.data.events, nights.body.data.pagination.totalCount]).toEqual([200, [], 0])
  })

  const block = (by: Person, of: Person) => db.blocked_users.create({ data: { blocker_id: by.id, blocked_id: of.id } })
  // By their id, and by their handle in a room you are both in: a row each, since not the same check answers both.
  it.each(
    [
      ...STATES.map((state) => [`a ${state} account`, (_viewer: Person, other: Person) => makeUnreachable[state](other)] as const),
      ["somebody you blocked", (viewer: Person, other: Person) => block(viewer, other)] as const,
      ["somebody who blocked you", (viewer: Person, other: Person) => block(other, viewer)] as const,
    ].flatMap(([who, shut]) => (["id", "handle"] as const).map((by) => [who, by, shut] as const))
  )("%s, by %s: its profile, its interests and the nights you share", async (_who, by, shut) => {
    const [viewer, adult, other] = [await person("ll-read-v"), await person("ll-read-a"), await person("ll-read-o")]
    await befriend(viewer, adult, other)
    const { eventId, host } = await liveRoom("ll-read", viewer, adult, other)
    const slug = testId("ll-read")
    const { id: category_id } = await db.categories.create({ data: { name: slug, slug }, select: { id: true } })
    categories.push(category_id)
    await db.user_interests.createMany({ data: [adult, other].map((p) => ({ user_id: p.id, category_id })) })
    // A night that is over, all three there; both are named to the viewer there, and in the live room.
    const night = await endedEvent(host, 1)
    world.events.push(night)
    const [occurrence_id, at] = [await occurrenceOf(night), new Date(Date.now() - 26 * 3_600_000)]
    await db.event_check_ins.createMany({
      data: [viewer, adult, other].map((p) => ({ event_id: night, occurrence_id, user_id: p.id, status: "checked_out" as const, check_in_time: at, check_out_time: at })),
    })
    await db.event_match_preferences.createMany({
      data: [eventId, night].flatMap((event_id) => [adult, other].map((p) => ({ event_id, user_id: p.id, revealed: true }))),
    })
    const ref = (p: Person) => (by === "id" ? p.id : roomHandle(eventId, p.id))
    const shown = { profile: 200, interests: [category_id], nights: [night], total: 1 }
    expect(await seen(viewer, ref(other))).toEqual(shown)
    await shut(viewer, other)

    expect(await reads(viewer, ref(other))).toEqual(await reads(viewer, testId("nobody")))
    expect(await seen(viewer, ref(adult))).toEqual(shown)
  })
})

describe("an event room's lists hold nobody who cannot be reached, and each total is its rows", () => {
  type Read = (as: Person, eventId: string, roomId: string) => Promise<{ rows: { userId: string }[]; total: number }>
  const lists: Record<string, Read> = {
    "the deck": async (as, eventId) => {
      const { matches } = (await call(matchesRoute.GET, `/api/mobile/events/${eventId}/matches?limit=50`, as, { params: { eventId } })).body.data
      return { rows: matches, total: matches.length }
    },
    "the participants": async (as, _eventId, roomId) => {
      const { participants, totalCount } = (await api.roster(as, roomId)).body.data
      return { rows: participants, total: totalCount }
    },
    "the night's people": async (as, eventId) => {
      const { people, total } = (await call(peopleRoute.GET, `/api/mobile/events/${eventId}/people?limit=50`, as, { params: { eventId } })).body.data
      return { rows: people, total }
    },
  }

  /** You, an ordinary adult (the control) and one about to be in each of the three states, all here. */
  async function five(label: string) {
    const [viewer, adult, locked, suspended, deleted] = [
      await person(`${label}-v`),
      await person(`${label}-a`),
      await person(`${label}-l`),
      await person(`${label}-s`),
      await person(`${label}-d`),
    ]
    const others = { locked, suspended, deleted }
    const room = await liveRoom(label, viewer, adult, locked, suspended, deleted)
    const leave = async () => {
      for (const state of STATES) await makeUnreachable[state](others[state])
    }
    return { ...room, viewer, adult, others, leave }
  }

  it.each(Object.keys(lists))("%s", async (name) => {
    const w = await five("ll-room")
    // The participants list you too, by your own id.
    const listed = async () => {
      const { rows, total } = await lists[name](w.viewer, w.eventId, w.roomId)
      expect(total).toBe(rows.length)
      return rows.map((r) => r.userId).filter((id) => id !== w.viewer.id).sort()
    }
    const handles = (...people: Person[]) => people.map((p) => roomHandle(w.eventId, p.id)).sort()
    expect(await listed()).toEqual(handles(w.adult, ...Object.values(w.others)))
    await w.leave()
    expect(await listed()).toEqual(handles(w.adult))
  })

  it("the number here now, beside them", async () => {
    const w = await five("ll-here")
    expect((await hereNowFor(w.eventId)).hereCount).toBe(5)
    await w.leave()
    expect((await hereNowFor(w.eventId)).hereCount).toBe(2)
  })

  it("the number who share your taste", async () => {
    const people = [await person("ll-taste-v"), await person("ll-taste-a"), await person("ll-taste-b"), await person("ll-taste-m")]
    const [viewer, , , minor] = people
    const { eventId } = await liveRoom("ll-taste", ...people)
    const slug = testId("ll-taste")
    const { id: category_id } = await db.categories.create({ data: { name: slug, slug }, select: { id: true } })
    categories.push(category_id)
    await db.user_interests.createMany({ data: people.map((p) => ({ user_id: p.id, category_id })) })
    // Three others share it, the smallest number that is said; two are not a number.
    expect((await roomPreview(eventId, viewer.id)).tasteMatchCount).toBe(3)
    await stamp(minor)
    expect((await roomPreview(eventId, viewer.id)).tasteMatchCount).toBeNull()
  })

  it("your friends here", async () => {
    const c = await cast("ll-fhere")
    await befriend(c.viewer, c.adult, c.minor)
    await db.profiles.updateMany({ where: { id: { in: [c.adult.id, c.minor.id] } }, data: { friends_see_me_in_rooms: true, show_online: true } })
    const { eventId } = await liveRoom("ll-fhere", c.viewer, c.adult, c.minor)
    const here = async () => {
      const page = await friendsHere(eventId, c.viewer.id, { order: "name", limit: 10 })
      expect(page.total).toBe(page.friends.length)
      return page.friends.map((f) => f.userId).sort()
    }
    expect(await here()).toEqual([c.adult.id, c.minor.id].sort())
    await stamp(c.minor)
    expect(await here()).toEqual([c.adult.id])
  })
})

describe("a crew's lists hold nobody who is locked", () => {
  it("its invite link: the card, the preview without a sign-in, and the join", async () => {
    const c = await cast("ll-link")
    const joiner = await person("ll-link-j")
    const { crewId, roomId } = await crewOf(c.viewer, [c.adult, c.minor])
    const linkOf = async (p: Person) => (await api.makeLink(p, crewId)).body.data.token as string
    const [ofAdult, ofMinor] = [await linkOf(c.adult), await linkOf(c.minor)]
    const preview = async (token: string) => {
      const res = await routes.linkPreview.GET(new NextRequest(`http://localhost/api/mobile/crews/links/${token}/preview`), { params: Promise.resolve({ token }) })
      return { status: res.status, body: await res.json() }
    }
    const answers = async (token: string) => [await api.openLink(joiner, token), await preview(token)]
    const sizes = async (token: string) => (await answers(token)).map((r) => r.body.data.size)
    expect(await sizes(ofAdult)).toEqual([3, 3])
    expect(await sizes(ofMinor)).toEqual([3, 3])
    await stamp(c.minor)

    expect(await sizes(ofAdult)).toEqual([2, 2])
    // Their own link is a link that never existed, and lets nobody in.
    const never = "A".repeat(22)
    expect(await answers(ofMinor)).toEqual(await answers(never))
    const refused = await api.joinLink(joiner, ofMinor)
    expect(refused.status).toBe(404)
    expect(refused).toEqual(await api.joinLink(joiner, never))
    expect(await db.crew_members.count({ where: { crew_id: crewId, user_id: joiner.id } })).toBe(0)
    expect((await api.joinLink(joiner, ofAdult)).body.data).toEqual({ crewId, chatGroupId: roomId })
  })

  it("who is going, on its plan for a night", async () => {
    const c = await cast("ll-plan")
    const { crewId, roomId } = await crewOf(c.viewer, [c.adult, c.minor])
    const { eventId, occurrenceId } = await liveRoom("ll-plan")
    await db.crew_plans.create({ data: { crew_id: crewId, occurrence_id: occurrenceId, created_by: c.viewer.id } })
    await db.event_rsvps.createMany({ data: [c.adult, c.minor].map((p) => ({ event_id: eventId, user_id: p.id, status: "going" as const })) })
    const going = async () => (await myCrewPlansAt(c.viewer.id, eventId))[0].going.map((g) => g.userId).sort()
    const handles = (...people: Person[]) => people.map((p) => idForViewer(c.viewer.id, { kind: "crew", groupId: roomId }, p.id)).sort()
    expect(await going()).toEqual(handles(c.adult, c.minor))
    await stamp(c.minor)
    expect(await going()).toEqual(handles(c.adult))
  })

  it("who of it is at an event, and its size there", async () => {
    const c = await cast("ll-at")
    const guest = await person("ll-at-g")
    await openCrew(c.viewer, [c.adult, c.minor])
    const { eventId } = await liveRoom("ll-at", c.viewer, c.adult, c.minor, guest)
    await api.prefs(guest, eventId, { openToCrews: true })
    const card = async () => (await api.atEvent(guest, eventId)).body.data.crews.map((crew: { size: number; presentCount: number }) => [crew.size, crew.presentCount])
    expect(await card()).toEqual([[3, 3]])
    await stamp(c.minor)
    expect(await card()).toEqual([[2, 2]])
  })

  it.each(STATES)("its nights out together: a %s member's add nothing", async (state) => {
    const [owner, member] = [await person(`ll-nights-${state}-o`), await person(`ll-nights-${state}-m`)]
    const { crewId } = await crewOf(owner, [member])
    await db.crew_members.updateMany({ where: { crew_id: crewId }, data: { joined_at: new Date(Date.now() - 30 * 24 * 3600_000) } })
    const { eventId, occurrenceId } = await liveRoom(`ll-nights-${state}`)
    for (const p of [owner, member]) await putInRoom({ eventId, occurrenceId, userId: p.id, at: new Date(Date.now() - 5 * 24 * 3600_000) })
    const now = Date.now()
    const nights = async (at: number) => (await nightsTogether([crewId], at)).get(crewId)
    expect(await nights(now)).toBe(1)
    await makeUnreachable[state](member)
    // Past the minute a count is kept.
    expect(await nights(now + 61_000)).toBe(0)
  })
})

describe("a crew's door asks about everybody in it, whoever can be reached", () => {
  it.each(LIFTABLE)("somebody kept apart from a %s member is not asked in, sees no invite, and neither an invite nor a link lets them in", async (state) => {
    const [owner, member] = [await person(`ll-door-${state}-o`), await person(`ll-door-${state}-m`)]
    // Two kept apart from the member, by a block either way, and two who are not (the control); one of each holds an invite.
    const [apart, fine] = [await person(`ll-door-${state}-a`), await person(`ll-door-${state}-f`)]
    const [unasked, guest] = [await person(`ll-door-${state}-u`), await person(`ll-door-${state}-g`)]
    const { crewId } = await crewOf(owner, [member])
    await befriend(owner, apart, fine, unasked, guest)
    expect((await api.invite(owner, crewId, [apart.id, fine.id])).status).toBe(200)
    const token = (await api.makeLink(owner, crewId)).body.data.token as string
    await db.blocked_users.createMany({ data: [{ blocker_id: apart.id, blocked_id: member.id }, { blocker_id: member.id, blocked_id: unasked.id }] })
    await makeUnreachable[state](member)

    const doors = async (p: Person) => ({
      // Each invite with the size it shows: the members who can be reached, the owner alone.
      invites: (await call(routes.crews.GET, "/api/mobile/crews", p)).body.data.invites.map((i: { crewId: string; size: number }) => [i.crewId, i.size]),
      bell: [...(await acceptableInviteCrewIds(p.id, [crewId]))],
      card: (await api.openLink(p, token)).status,
      accept: (await api.join(p, crewId)).status,
      link: (await api.joinLink(p, token)).status,
    })
    const shut = { invites: [], bell: [], card: 404, accept: 404, link: 404 }
    expect(await doors(apart)).toEqual(shut)
    expect(await doors(unasked)).toEqual(shut)
    // Asked for both, told "2" as always; only one of them is asked.
    expect((await api.invite(owner, crewId, [unasked.id, guest.id])).body.data.invited).toBe(2)
    const asked = await db.crew_invites.findMany({ where: { crew_id: crewId, invited_user_id: { in: [unasked.id, guest.id] } }, select: { invited_user_id: true } })
    expect(asked).toEqual([{ invited_user_id: guest.id }])

    expect(await doors(fine)).toEqual({ invites: [[crewId, 1]], bell: [crewId], card: 200, accept: 200, link: 200 })
    expect((await api.joinLink(guest, token)).status).toBe(200)
    const inside = await db.crew_members.findMany({ where: { crew_id: crewId }, select: { user_id: true } })
    expect(inside.map((m) => m.user_id).sort()).toEqual([owner.id, member.id, fine.id, guest.id].sort())
  })

  it.each(LIFTABLE)("whoever blocked, reported or is friends with a %s member sees neither the crew's card nor its wave, and anybody else sees both", async (state) => {
    const [owner, mate, member] = await Promise.all(["o", "m", "x"].map((l) => person(`ll-card-${state}-${l}`)))
    const [blocker, reporter, friend, fine] = await Promise.all(["b", "r", "p", "f"].map((l) => person(`ll-card-${state}-${l}`)))
    const { crewId } = await openCrew(owner, [mate, member])
    const { eventId } = await liveRoom(`ll-card-${state}`, owner, mate, member, blocker, reporter, friend, fine)
    for (const p of [blocker, reporter, friend, fine]) {
      await api.prefs(p, eventId, { openToCrews: true })
      await api.wave(owner, eventId, roomHandle(eventId, p.id), crewId)
    }
    const seen = async (p: Person) => ({
      cards: (await api.atEvent(p, eventId)).body.data.crews.map((c: { crewId: string; size: number }) => [c.crewId, c.size]),
      waves: (await api.waves(p, eventId)).body.data.crewWaves.map((w: { crewId: string }) => w.crewId),
    })
    await makeUnreachable[state](member)
    const shown = { cards: [[crewId, 2]], waves: [crewId] }
    for (const p of [blocker, reporter, friend, fine]) expect(await seen(p)).toEqual(shown)
    await db.blocked_users.create({ data: { blocker_id: blocker.id, blocked_id: member.id } })
    await db.user_reports.create({ data: { reporter_id: reporter.id, reported_id: member.id, reason: "harassment" } })
    await befriend(friend, member)

    for (const p of [blocker, reporter, friend]) expect(await seen(p)).toEqual({ cards: [], waves: [] })
    expect(await seen(fine)).toEqual(shown)
    // A wave back: a crew not there for the one who blocked and for the friend, no Mix for the one who reported, a Mix for anybody else.
    const mixes = async (p: Person) => {
      const { status, body } = await api.waveCrew(p, eventId, crewId)
      return status === 200 ? body.data.blend !== null : status
    }
    expect([await mixes(blocker), await mixes(friend), await mixes(reporter), await mixes(fine)]).toEqual([404, 404, false, true])
    expect([(await api.hide(blocker, crewId)).status, (await api.hide(fine, crewId)).status]).toEqual([404, 200])
  })

  it.each(LIFTABLE)("somebody in the crew who blocked a %s member: its link's card is shut to them, and open to the others in it", async (state) => {
    const [owner, member, apart, fine] = await Promise.all(["o", "m", "a", "f"].map((l) => person(`ll-in-${state}-${l}`)))
    const { crewId } = await crewOf(owner, [member, apart, fine])
    const token = (await api.makeLink(owner, crewId)).body.data.token as string
    await makeUnreachable[state](member)
    const card = async (p: Person) => {
      const { status, body } = await api.openLink(p, token)
      return status === 200 ? [body.data.member, body.data.size] : status
    }
    expect(await card(apart)).toEqual([true, 3])
    await db.blocked_users.create({ data: { blocker_id: apart.id, blocked_id: member.id } })
    expect(await card(apart)).toBe(404)
    expect(await card(fine)).toEqual([true, 3])
  })

  it("a suspended member keeps their seat: a full crew takes nobody by a link", async () => {
    const [owner, member, joiner] = [await person("ll-seat-o"), await person("ll-seat-m"), await person("ll-seat-j")]
    const { crewId } = await crewOf(owner, [member])
    const token = (await api.makeLink(owner, crewId)).body.data.token as string
    const fillers = await Promise.all(Array.from({ length: CREW.MAX_MEMBERS - 2 }, (_, i) => makeUser(testId(`ll-seat-fill${i}`))))
    world.users.push(...fillers)
    await db.crew_members.createMany({ data: fillers.map((id) => ({ crew_id: crewId, user_id: id, consented_reveal_at: new Date() })) })
    await makeUnreachable.suspended(member)
    expect((await api.joinLink(joiner, token)).status).toBe(409)
    // A seat somebody gave up is free (the control).
    await db.crew_members.deleteMany({ where: { crew_id: crewId, user_id: fillers[0] } })
    expect((await api.joinLink(joiner, token)).status).toBe(200)
  })
})

describe("a crew's, a Lobby post's and a Blend's room list nobody who is locked", () => {
  const listed = async (as: Person, groupId: string) => {
    const { participants, totalCount } = (await api.roster(as, groupId)).body.data as { participants: { userId: string }[]; totalCount: number }
    expect(totalCount).toBe(participants.length)
    return participants.map((p) => p.userId).sort()
  }
  const handles = (viewer: Person, kind: "crew" | "board_post" | "blend", groupId: string, ...people: Person[]) =>
    people.map((p) => idForViewer(viewer.id, { kind, groupId }, p.id)).sort()
  /** The Blend rooms whose door opens for this person, of the one given; `apart` is who they are kept apart from. */
  const doors = async (p: Person, blendId: string, ...apart: Person[]) =>
    (await admittingBlendRooms([blendId], p.id, new Set(apart.map((a) => a.id)))).map((r) => r.id)

  /** Whether the room's own door, the one a socket's join asks, lets this person in. */
  const mayJoin = async (p: Person, groupId: string) => (await chatJoinDenial(p.id, groupId)) === null

  it("a crew's room", async () => {
    const c = await cast("ll-croom")
    const { roomId } = await crewOf(c.viewer, [c.adult, c.minor])
    expect(await listed(c.viewer, roomId)).toEqual(handles(c.viewer, "crew", roomId, c.viewer, c.adult, c.minor))
    expect(await mayJoin(c.minor, roomId)).toBe(true)
    await stamp(c.minor)
    expect(await listed(c.viewer, roomId)).toEqual(handles(c.viewer, "crew", roomId, c.viewer, c.adult))
    expect(await mayJoin(c.minor, roomId)).toBe(false)
    expect(await mayJoin(c.adult, roomId)).toBe(true)
  })

  const craneOf = (p: Person) => `Crane ${p.id}`
  /** A Lobby post's room: its author and the askers they said yes to, each by a name of their own there. */
  async function postRoom(eventId: string, author: Person, ...askers: Person[]) {
    const post = await db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    for (const asker of askers) {
      await db.board_requests.create({
        data: { post_id: post.id, event_id: eventId, from_user_id: asker.id, to_user_id: author.id, status: "accepted", decided_at: new Date() },
      })
    }
    const members = { create: [author, ...askers].map((p) => ({ user_id: p.id, anonymous_name: craneOf(p) })) }
    return (await db.chat_groups.create({ data: { kind: "board_post", board_post_id: post.id, name: "Car to the venue", members }, select: { id: true } })).id
  }

  it("a Lobby post's room, its author included", async () => {
    const c = await cast("ll-broom")
    const { eventId } = await liveRoom("ll-broom")
    const roomId = await postRoom(eventId, c.minor, c.viewer, c.adult)
    expect(await listed(c.viewer, roomId)).toEqual(handles(c.viewer, "board_post", roomId, c.viewer, c.adult, c.minor))
    await stamp(c.minor)
    expect(await listed(c.viewer, roomId)).toEqual(handles(c.viewer, "board_post", roomId, c.viewer, c.adult))
  })

  it("a Lobby post's room, to its author: who it is with, and the card a handle from it opens", async () => {
    const c = await cast("ll-with")
    const { eventId } = await liveRoom("ll-with")
    const roomId = await postRoom(eventId, c.viewer, c.adult, c.minor)
    const others = async () => {
      const room = (await api.chatGroups(c.viewer)).body.data.rooms.find((r: { id: string }) => r.id === roomId)
      return { names: [...room.others.names].sort(), count: room.others.count }
    }
    const card = async (id: string) => {
      const ref = idForViewer(c.viewer.id, { kind: "board_post", groupId: roomId }, id)
      return call(profileRoute.GET, `/api/mobile/profiles/${ref}`, c.viewer, { params: { userId: ref } })
    }
    expect(await others()).toEqual({ names: [craneOf(c.adult), craneOf(c.minor)].sort(), count: 2 })
    expect((await card(c.minor.id)).body.data.name).toBe(craneOf(c.minor))
    await stamp(c.minor)

    expect(await others()).toEqual({ names: [craneOf(c.adult)], count: 1 })
    const nobody = await card(testId("ll-with-nobody"))
    expect(nobody.status).toBe(404)
    expect(await card(c.minor.id)).toEqual(nobody)
    expect((await card(c.adult.id)).body.data.name).toBe(craneOf(c.adult))
  })

  it.each(LIFTABLE)("a Lobby post's next seats: nobody who blocked a %s person seated already sits beside them, and anybody else does", async (state) => {
    const [author, mate, seated, blocker, fine] = await Promise.all(["a", "m", "s", "b", "f"].map((l) => person(`ll-seat-${state}-${l}`)))
    const { eventId } = await liveRoom(`ll-seat-${state}`)
    const roomId = await postRoom(eventId, author, mate, seated)
    const { board_post_id } = await db.chat_groups.findUniqueOrThrow({ where: { id: roomId }, select: { board_post_id: true } })
    await db.blocked_users.create({ data: { blocker_id: blocker.id, blocked_id: seated.id } })
    await makeUnreachable[state](seated)
    const accept = async (from: Person) => {
      const { id: requestId } = await db.board_requests.create({ data: { post_id: board_post_id!, event_id: eventId, from_user_id: from.id, to_user_id: author.id } })
      return (await call(decideRoute.PATCH, `/api/mobile/board/requests/${requestId}`, author, { method: "PATCH", body: { action: "accept" }, params: { requestId } })).status
    }
    expect([await accept(blocker), await accept(fine)]).toEqual([200, 200])

    const members = await db.chat_group_members.findMany({ where: { chat_group_id: roomId }, select: { user_id: true } })
    expect(members.map((m) => m.user_id).sort()).toEqual([author, mate, seated, fine].map((p) => p.id).sort())
  })

  /** Two crews here, one with a member about to be locked, and the wave each way that makes their Blend. */
  async function twoCrews(label: string) {
    const [viewer, mate, other, second, minor] = await Promise.all(["v", "m", "o", "s", "l"].map((l) => person(`${label}-${l}`)))
    const A = await crewOf(viewer, [mate], "Night Owls")
    const B = await crewOf(other, [second, minor], "Early Birds")
    const { eventId } = await liveRoom(label, viewer, mate, other, second, minor)
    const blend = async () => {
      await api.waveCrew(viewer, eventId, B.crewId, A.crewId)
      return (await api.waveCrew(other, eventId, A.crewId, B.crewId)).body.data.blend as { blendId: string; chatGroupId: string }
    }
    return { viewer, mate, other, second, minor, blend, eventId, A: A.crewId, B: B.crewId }
  }

  it("a Blend's room made before the lock, its door, and who a reveal in it names", async () => {
    const w = await twoCrews("ll-bl")
    const { blendId, chatGroupId } = await w.blend()
    expect(await listed(w.viewer, chatGroupId)).toEqual(handles(w.viewer, "blend", chatGroupId, w.viewer, w.mate, w.other, w.second, w.minor))
    expect(await doors(w.minor, blendId)).toEqual([chatGroupId])
    expect(await mayJoin(w.minor, chatGroupId)).toBe(true)
    await stamp(w.minor)

    expect(await listed(w.viewer, chatGroupId)).toEqual(handles(w.viewer, "blend", chatGroupId, w.viewer, w.mate, w.other, w.second))
    expect(await doors(w.minor, blendId)).toEqual([])
    expect(await doors(w.second, blendId)).toEqual([chatGroupId])
    expect([await mayJoin(w.minor, chatGroupId), await mayJoin(w.second, chatGroupId)]).toEqual([false, true])
    expect((await api.reveal(w.other, blendId)).status).toBe(200)
    const revealed = await db.blend_reveals.findMany({ where: { blend_id: blendId }, select: { user_id: true } })
    expect(revealed.map((r) => r.user_id).sort()).toEqual([w.other.id, w.second.id].sort())
  })

  it.each(LIFTABLE)("a Blend with a %s person: a block on them shuts it to whoever blocked them, and takes each crew off the other's cards", async (state) => {
    const w = await twoCrews(`ll-blk-${state}`)
    const { blendId, chatGroupId } = await w.blend()
    await makeUnreachable[state](w.minor)
    const opens = async (p: Person, ...apart: Person[]) => [await mayJoin(p, chatGroupId), await doors(p, blendId, ...apart)]
    const cards = async (p: Person) => (await api.atEvent(p, w.eventId)).body.data.crews.map((c: { crewId: string }) => c.crewId)
    const open = [true, [chatGroupId]]
    expect([await opens(w.viewer), await opens(w.mate)]).toEqual([open, open])
    expect([await cards(w.viewer), await cards(w.other)]).toEqual([[w.B], [w.A]])
    await db.blocked_users.create({ data: { blocker_id: w.viewer.id, blocked_id: w.minor.id } })

    expect(await opens(w.viewer, w.minor)).toEqual([false, []])
    expect(await opens(w.mate)).toEqual(open)
    expect(await listed(w.mate, chatGroupId)).toEqual(handles(w.mate, "blend", chatGroupId, w.mate, w.other, w.second))
    expect([await cards(w.viewer), await cards(w.other)]).toEqual([[], []])
  })

  it.each(LIFTABLE)("a crew's wave is not shown to a crew with somebody who had reported a %s person in it, and is shown without a report", async (state) => {
    const w = await twoCrews(`ll-rep-${state}`)
    await makeUnreachable[state](w.minor)
    await api.waveCrew(w.other, w.eventId, w.A, w.B)
    const waved = async () => (await api.atEvent(w.viewer, w.eventId)).body.data.crews.map((c: { wavedAtYou: boolean }) => c.wavedAtYou)
    expect(await waved()).toEqual([true])
    const before = new Date(Date.now() - 3600_000)
    await db.user_reports.create({ data: { reporter_id: w.mate.id, reported_id: w.minor.id, reason: "harassment", created_at: before } })
    expect(await waved()).toEqual([false])
  })

  it("a Blend's room made after it", async () => {
    const w = await twoCrews("ll-bla")
    await stamp(w.minor)
    const { chatGroupId } = await w.blend()
    const seated = await db.chat_group_members.findMany({ where: { chat_group_id: chatGroupId }, select: { user_id: true } })
    expect(seated.map((m) => m.user_id).sort()).toEqual([w.viewer.id, w.mate.id, w.other.id, w.second.id].sort())
  })

  it("a Blend's room with one person on the other side", async () => {
    const c = await cast("ll-solo")
    const { crewId } = await crewOf(c.viewer, [c.adult])
    const { occurrenceId } = await liveRoom("ll-solo", c.viewer, c.adult, c.minor)
    const { id: blendId } = await db.blends.create({
      data: { occurrence_id: occurrenceId, a_crew_id: crewId, b_user_id: c.minor.id, closes_at: new Date(Date.now() + 12 * 3600_000) },
      select: { id: true },
    })
    const { id: roomId } = await db.chat_groups.create({
      data: { kind: "blend", blend_id: blendId, name: "Night Owls + 1", members: { create: [c.viewer, c.adult, c.minor].map((p) => ({ user_id: p.id })) } },
      select: { id: true },
    })
    expect(await listed(c.viewer, roomId)).toEqual(handles(c.viewer, "blend", roomId, c.viewer, c.adult, c.minor))
    expect(await doors(c.minor, blendId)).toEqual([roomId])
    expect(await mayJoin(c.minor, roomId)).toBe(true)
    await stamp(c.minor)
    expect(await listed(c.viewer, roomId)).toEqual(handles(c.viewer, "blend", roomId, c.viewer, c.adult))
    expect(await doors(c.minor, blendId)).toEqual([])
    expect(await doors(c.viewer, blendId)).toEqual([roomId])
    expect([await mayJoin(c.minor, roomId), await mayJoin(c.viewer, roomId)]).toEqual([false, true])
  })
})
