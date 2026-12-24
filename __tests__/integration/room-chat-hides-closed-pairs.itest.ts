process.env.NEXTAUTH_SECRET ??= "itest-room-chat-hides-secret-32-chars!!"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { conversationPair } from "@/lib/conversations"

import { api, arrive, befriend, call, cleanupCrewWorld, liveEvent, person, socketHarness, until, world, type Person } from "./crew-world"
import { db } from "./helpers"

/**
 * An event room's chat and its Lobby hide what the deck hides (SCRUM-1476, 23b):
 * blocks either way, a pair that closed a conversation (an unmatch, either side),
 * and anybody the viewer reported (one direction: the reported person is told
 * nothing and still sees the reporter). Friends stay visible in chat. A live
 * handle that types in the room but is on no roster would otherwise single out
 * the person you unmatched or reported.
 *
 * V and X are a closed pair, V reported C, V blocked B, S is a stranger, F is V's
 * friend; all in one event room, through the real routes and the real socket server.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const eventChat = require("@/app/api/mobile/events/[eventId]/chat/route") as typeof import("@/app/api/mobile/events/[eventId]/chat/route")
const board = require("@/app/api/mobile/events/[eventId]/board/route") as typeof import("@/app/api/mobile/events/[eventId]/board/route")
const boardPost = require("@/app/api/mobile/events/[eventId]/board/[postId]/route") as typeof import("@/app/api/mobile/events/[eventId]/board/[postId]/route")
const askRoute = require("@/app/api/mobile/events/[eventId]/board/[postId]/requests/route") as typeof import("@/app/api/mobile/events/[eventId]/board/[postId]/requests/route")
const asksRoute = require("@/app/api/mobile/board/requests/route") as typeof import("@/app/api/mobile/board/requests/route")
const decideRoute = require("@/app/api/mobile/board/requests/[requestId]/route") as typeof import("@/app/api/mobile/board/requests/[requestId]/route")
const previewRoute = require("@/app/api/mobile/events/[eventId]/board/preview/route") as typeof import("@/app/api/mobile/events/[eventId]/board/preview/route")
const summaryRoute = require("@/app/api/mobile/events/[eventId]/board/summary/route") as typeof import("@/app/api/mobile/events/[eventId]/board/summary/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const sockets = socketHarness()
const settle = () => new Promise((r) => setTimeout(r, 250))

async function closePair(a: Person, b: Person) {
  const [user1_id, user2_id] = conversationPair(a.id, b.id)
  await db.private_conversations.create({ data: { user1_id, user2_id, closed_at: new Date() } })
}

/** Going, with a profile complete enough to read the Lobby and ask on it (the board's own gates). */
async function going(eventId: string, people: Person[]) {
  const categories = await Promise.all(
    [1, 2].map((n) => db.categories.create({ data: { name: `rch${n}-${eventId.slice(0, 8)}`, slug: `rch${n}-${eventId.slice(0, 8)}` }, select: { id: true } }))
  )
  const born = new Date()
  born.setFullYear(born.getFullYear() - 30)
  for (const p of people) {
    await db.profiles.update({ where: { id: p.id }, data: { date_of_birth: born, intent_default: ["friendship"] } })
    await db.user_interests.createMany({ data: categories.map((c) => ({ user_id: p.id, category_id: c.id })) })
    await db.event_rsvps.create({ data: { event_id: eventId, user_id: p.id, status: "going" } })
  }
}

const postBy = async (eventId: string, author: Person) =>
  (await db.board_posts.create({ data: { event_id: eventId, author_id: author.id, kind: "offer", body: "two seats", spaces_left: 2 }, select: { id: true } })).id

let V: Person, X: Person, C: Person, S: Person, B: Person, F: Person
let eventId = ""
let roomId = ""
const label = new Map<string, string>()

beforeAll(async () => {
  await sockets.start()
  const host = await person("rch-host")
  ;[V, X, C, S, B, F] = [await person("rch-v"), await person("rch-x"), await person("rch-c"), await person("rch-s"), await person("rch-b"), await person("rch-f")]
  ;[[V, "V"], [X, "X"], [C, "C"], [S, "S"], [B, "B"], [F, "F"]].forEach(([p, l]) => label.set((p as Person).id, l as string))
  const live = await liveEvent(host.id)
  eventId = live.eventId
  for (const p of [V, X, C, S, B, F]) await arrive(eventId, live.occurrenceId, p)
  roomId = (await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId }, select: { id: true } })).id
  await going(eventId, [V, X, C, S, B, F])

  await befriend(V, F)
  await closePair(V, X)
  expect((await api.report(V, C.id)).status).toBeLessThan(300)
  await db.blocked_users.create({ data: { blocker_id: V.id, blocked_id: B.id } })
})

afterAll(async () => {
  await sockets.stop()
  await db.board_alert_preferences.deleteMany({ where: { event_id: { in: world.events } } })
  await db.board_requests.deleteMany({ where: { event_id: { in: world.events } } })
  await db.board_posts.deleteMany({ where: { event_id: { in: world.events } } })
  await db.event_rsvps.deleteMany({ where: { event_id: { in: world.events } } })
  await db.user_interests.deleteMany({ where: { user_id: { in: world.users } } })
  await db.categories.deleteMany({ where: { slug: { startsWith: "rch" } } })
  await db.user_reports.deleteMany({ where: { reporter_id: { in: world.users } } })
  await db.friendships.deleteMany({ where: { OR: [{ user1_id: { in: world.users } }, { user2_id: { in: world.users } }] } })
  await db.private_conversations.deleteMany({ where: { OR: [{ user1_id: { in: world.users } }, { user2_id: { in: world.users } }] } })
  await cleanupCrewWorld()
})

describe("an event room's chat: lines, history, typing, the rooms list and departures", () => {
  type Online = Awaited<ReturnType<typeof sockets.online>>
  const on = new Map<string, Online>()
  const left = new Map<string, string[]>()
  const senders = (o: Online) => o.heard.message.map((m) => m.message.content.split(" ").pop()!)
  const historySenders = (messages: { content: string }[]) => [...new Set(messages.map((m) => m.content.split(" ").pop()!))].sort()

  beforeAll(async () => {
    for (const p of [V, X, C, S, B, F]) {
      const o = await sockets.online(p)
      expect(await sockets.joins(o, roomId)).toBe(true)
      left.set(p.id, [])
      o.socket.on("chat:memberLeft", (e: { userId: string }) => left.get(p.id)!.push(e.userId))
      on.set(p.id, o)
    }
    // Both send routes; C speaks last, so a rooms-list preview that ignored the report would show C's line.
    for (const p of [V, F, S, X, B, C]) {
      const l = label.get(p.id)!
      expect((await api.send(p, roomId, `groups from ${l}`)).status).toBeLessThan(300)
      const viaEvent = await call(eventChat.POST, `/api/mobile/events/${eventId}/chat`, p, { method: "POST", body: { content: `event from ${l}` }, params: { eventId } })
      expect(viaEvent.status).toBeLessThan(300)
    }
    await until(() => senders(on.get(S.id)!).filter((s) => s === "C").length === 2)
    await settle()
  })

  it("V hears the stranger and the friend live, never the closed pair, the reported person or the blocked one", () => {
    const heard = senders(on.get(V.id)!)
    expect(heard.filter((s) => s === "S")).toHaveLength(2)
    // A friend under a pseudonym in chat is deliberate.
    expect(heard.filter((s) => s === "F")).toHaveLength(2)
    expect(heard.filter((s) => ["X", "C", "B"].includes(s))).toEqual([])
  })

  it("the closed pair is hidden from both sides; the reported person still hears V; the stranger hears everyone", () => {
    expect(senders(on.get(X.id)!)).not.toContain("V")
    expect(senders(on.get(X.id)!)).toContain("S")
    expect(senders(on.get(C.id)!).filter((s) => s === "V")).toHaveLength(2)
    expect(senders(on.get(B.id)!)).not.toContain("V")
    expect(senders(on.get(B.id)!)).toContain("S")
    expect([...new Set(senders(on.get(S.id)!))].sort()).toEqual(["B", "C", "F", "S", "V", "X"])
  })

  // Before any history read: reading the room marks it read.
  it("V's rooms list previews and counts only lines the history shows", async () => {
    const list = await api.chatGroups(V)
    expect(list.status).toBe(200)
    const row = (list.body.data.groups as { id: string; unreadCount: number; lastMessage: { content: string } | null }[]).find((g) => g.id === roomId)!
    expect(row.lastMessage?.content).toBe("event from S")
    expect(row.unreadCount).toBe(4)
  })

  it("both history routes leave the same people out for V, and C's still shows V", async () => {
    const groups = await api.read(V, roomId)
    const viaEvent = await call(eventChat.GET, `/api/mobile/events/${eventId}/chat`, V, { params: { eventId } })
    expect(historySenders(groups.body.data.messages)).toEqual(["F", "S", "V"])
    expect(historySenders(viaEvent.body.data.messages)).toEqual(["F", "S", "V"])
    // The total is the rows V can read, not the room's.
    expect(viaEvent.body.data.pagination.totalCount).toBe(6)
    expect(historySenders((await api.read(C, roomId)).body.data.messages)).toContain("V")
    expect(historySenders((await api.read(X, roomId)).body.data.messages)).not.toContain("V")
    expect(historySenders((await api.read(B, roomId)).body.data.messages)).toEqual(["B", "C", "F", "S", "X"])
  })

  it("a reply: V gets no quote of a hidden author and no reply push from one; C still gets V's", async () => {
    const push = await import("@/lib/push-notifications")
    const spy = jest.spyOn(push, "notifyRoomReply").mockResolvedValue(true)
    try {
      const line = async (p: Person) =>
        (await db.chat_messages.findFirstOrThrow({ where: { chat_group_id: roomId, user_id: p.id, content: `groups from ${label.get(p.id)}` }, select: { id: true } })).id
      const [ofV, ofC] = [await line(V), await line(C)]
      for (const [p, parent, content] of [
        [S, ofC, "quote of C by S"],
        [S, ofV, "quote of V by S"],
        [C, ofV, "reply to V by C"],
        [X, ofV, "reply to V by X"],
        [V, ofC, "reply to C by V"],
      ] as const) expect((await api.reply(p, roomId, parent, content)).status).toBeLessThan(300)
      await until(() => spy.mock.calls.length >= 3)
      await settle()
      // V is pushed for the stranger's reply only; C (one direction) for S's and V's.
      expect(spy.mock.calls.map(([r]) => `${label.get(r.recipientId)}<-${r.preview}`).sort()).toEqual(
        ["C<-quote of C by S", "C<-reply to C by V", "V<-quote of V by S"].sort()
      )
      const history = (await api.read(V, roomId)).body.data.messages as { content: string; parent_message: { id: string } | null }[]
      const quoteIn = (content: string) => history.find((m) => m.content === content)
      // The stranger's quote of C is shown without the quote; of V, with it.
      expect(quoteIn("quote of C by S")?.parent_message).toBeNull()
      expect(quoteIn("quote of V by S")?.parent_message?.id).toBe(ofV)
      expect(quoteIn("reply to V by C")).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  it("typing: V sees the stranger type and nobody V hides; C still sees V type, X does not", async () => {
    for (const p of [X, C, S, B]) on.get(p.id)!.socket.emit("chat:startTyping", roomId)
    await until(() => on.get(V.id)!.heard.typing.length > 0)
    on.get(V.id)!.socket.emit("chat:startTyping", roomId)
    await until(() => on.get(C.id)!.heard.typing.length >= 3)
    // X hears C and S (and F, B) type, so its "not V" below is about V.
    await until(() => on.get(X.id)!.heard.typing.length >= 2)
    await settle()
    const pseudonym = async (p: Person) =>
      (await db.chat_group_members.findUniqueOrThrow({ where: { chat_group_id_user_id: { chat_group_id: roomId, user_id: p.id } }, select: { anonymous_name: true } })).anonymous_name
    const [v, s] = [await pseudonym(V), await pseudonym(S)]
    expect(on.get(V.id)!.heard.typing.map((t) => t.userName)).toEqual([s])
    expect(on.get(X.id)!.heard.typing.map((t) => t.userName)).toContain(s)
    expect(on.get(C.id)!.heard.typing.map((t) => t.userName)).toContain(v)
    expect(on.get(X.id)!.heard.typing.map((t) => t.userName)).not.toContain(v)
  })

  it("a departure is not announced to whoever's chat hides the leaver", async () => {
    for (const p of [X, C]) expect((await api.leave(p, roomId)).status).toBe(200)
    await until(() => left.get(S.id)!.length >= 2)
    await settle()
    expect(left.get(S.id)!.length).toBe(2)
    expect(left.get(V.id)).toEqual([])
  })
})

describe("the Lobby: posts, one post, asks and the summary", () => {
  it("V's Lobby lists the stranger's post and nobody V hides; C's still lists V's", async () => {
    const [ofV, ofX, ofC, ofS, ofB, ofF] = [await postBy(eventId, V), await postBy(eventId, X), await postBy(eventId, C), await postBy(eventId, S), await postBy(eventId, B), await postBy(eventId, F)]
    const ids = async (as: Person) => {
      const res = await call(board.GET, `/api/mobile/events/${eventId}/board`, as, { params: { eventId } })
      expect(res.status).toBe(200)
      return (res.body.data.posts as { id: string }[]).map((p) => p.id)
    }
    const seen = await ids(V)
    expect(seen).toContain(ofS)
    // The Lobby, unlike chat, hides friends too.
    expect(seen.filter((id) => [ofX, ofC, ofB, ofF].includes(id))).toEqual([])
    expect(await ids(C)).toContain(ofV)
    const ofX_seen = await ids(X)
    expect(ofX_seen).toContain(ofS)
    expect(ofX_seen).not.toContain(ofV)

    const one = (postId: string) => call(boardPost.GET, `/api/mobile/events/${eventId}/board/${postId}`, V, { params: { eventId, postId } })
    const [toC, toX, toB] = [await one(ofC), await one(ofX), await one(ofB)]
    expect(toB.status).toBe(404)
    expect([toC.status, toC.body.error]).toEqual([toB.status, toB.body.error])
    expect([toX.status, toX.body.error]).toEqual([toB.status, toB.body.error])
  })

  it("an ask to a hidden author is the blocked author's answer, a closed pair's is a stranger's; C's ask to V is not shown to V", async () => {
    // An open Lobby (before doors).
    const host = await person("rch-host2")
    const future = await liveEvent(host.id)
    await db.events.update({ where: { id: future.eventId }, data: { start_time: new Date(Date.now() + 24 * 3600_000), end_time: new Date(Date.now() + 27 * 3600_000) } })
    await going(future.eventId, [V, X, C, S, B])
    const ask = (as: Person, postId: string) =>
      call(askRoute.POST, `/api/mobile/events/${future.eventId}/board/${postId}/requests`, as, { method: "POST", body: {}, params: { eventId: future.eventId, postId } })

    const [ofV, ofC, ofB, ofX, ofS] = [await postBy(future.eventId, V), await postBy(future.eventId, C), await postBy(future.eventId, B), await postBy(future.eventId, X), await postBy(future.eventId, S)]
    // A block refuses even when the pair also closed a conversation: only a closed pair alone is a stranger's ask.
    await closePair(V, B)
    const toB = await ask(V, ofB)
    expect(toB.status).toBe(404)
    expect(await db.board_requests.count({ where: { event_id: future.eventId, from_user_id: V.id, to_user_id: B.id } })).toBe(0)
    const toC = await ask(V, ofC)
    expect([toC.status, toC.body.error]).toEqual([toB.status, toB.body.error])
    expect(await db.board_requests.count({ where: { event_id: future.eventId, from_user_id: V.id, to_user_id: C.id } })).toBe(0)
    // A closed pair's ask is answered as a stranger's (H1/H4, task 23): pending to the asker, silenced, never shown.
    for (const [from, postId] of [[V, ofX], [X, ofV]] as const) {
      const res = await ask(from, postId)
      expect([res.status, res.body.data?.status]).toEqual([201, "pending"])
      expect((await db.board_requests.findUniqueOrThrow({ where: { id: res.body.data.id } })).silenced_at).not.toBeNull()
    }

    // One direction: C may ask on V's post and is answered as anybody is; it is
    // silenced, so V is never pushed or shown it. The stranger's ask is the control.
    const fromC = await ask(C, ofV)
    expect(fromC.status).toBe(201)
    expect((await ask(S, ofV)).status).toBe(201)
    const rows = await db.board_requests.findMany({ where: { event_id: future.eventId, to_user_id: V.id }, select: { id: true, from_user_id: true, silenced_at: true } })
    expect(rows.map((r) => [label.get(r.from_user_id), r.silenced_at !== null]).sort()).toEqual([["C", true], ["S", false], ["X", true]])
    const asks = await call(asksRoute.GET, "/api/mobile/board/requests", V)
    expect(asks.status).toBe(200)
    const shown = JSON.stringify(asks.body.data)
    expect(shown).toContain(rows.find((r) => r.from_user_id === S.id)!.id)
    expect(shown).not.toContain(fromC.body.data.id)
    const summary = await call(summaryRoute.GET, `/api/mobile/events/${future.eventId}/board/summary`, V, { params: { eventId: future.eventId } })
    expect(summary.status).toBe(200)
    expect(summary.body.data.asks.waitingOnYou).toBe(1)
    // Accepting it by id is the answer for an ask V was never shown.
    const accept = await call(decideRoute.PATCH, `/api/mobile/board/requests/${fromC.body.data.id}`, V, { method: "PATCH", body: { action: "accept" }, params: { requestId: fromC.body.data.id } })
    expect(accept.status).toBe(404)

    // The event page's preview and Going's "Lobby · N new" count what the list shows.
    const preview = await call(previewRoute.GET, `/api/mobile/events/${future.eventId}/board/preview`, V, { params: { eventId: future.eventId } })
    const list = await call(board.GET, `/api/mobile/events/${future.eventId}/board`, V, { params: { eventId: future.eventId } })
    expect(preview.status).toBe(200)
    const listed = (list.body.data.posts as { id: string }[]).map((p) => p.id).sort()
    expect(listed).toEqual([ofS, ofV].sort())
    expect(preview.body.data.counts.all).toBe(listed.length)
    expect((preview.body.data.latest as { id: string }[]).map((p) => p.id).sort()).toEqual(listed)
    const { lobbyNewCounts } = await import("@/lib/lobby-news")
    const ev = await db.events.findUniqueOrThrow({ where: { id: future.eventId }, select: { id: true, start_time: true, end_time: true, ticketing_mode: true } })
    expect((await lobbyNewCounts(V.id, [ev])).get(future.eventId)).toBe(1)
  })
})

describe("the Lobby's match push", () => {
  it("tells neither of two of an offer by the other when one reported the other; the stranger is told", async () => {
    const { matchRecipients } = await import("@/lib/lobby")
    for (const seeker of [V, S]) {
      await db.board_posts.create({ data: { event_id: eventId, author_id: seeker.id, kind: "seeking", sub_kind: "ride", body: "need a ride" } })
      await db.board_alert_preferences.create({ data: { user_id: seeker.id, event_id: eventId, offers_match: true } })
    }
    // C offers what V and S look for; V reported C. X (closed pair) and B (blocked) offer too.
    expect(await matchRecipients({ event_id: eventId, author_id: C.id, sub_kind: "ride" })).toEqual([S.id])
    expect(await matchRecipients({ event_id: eventId, author_id: X.id, sub_kind: "ride" })).toEqual([S.id])
    expect(await matchRecipients({ event_id: eventId, author_id: B.id, sub_kind: "ride" })).toEqual([S.id])
    // Nor is C told of V's: a push is not a list, so nothing shows that one was not sent (SCRUM-1631).
    await db.board_posts.create({ data: { event_id: eventId, author_id: C.id, kind: "seeking", sub_kind: "ride", body: "need a ride too" } })
    await db.board_alert_preferences.create({ data: { user_id: C.id, event_id: eventId, offers_match: true } })
    expect(await matchRecipients({ event_id: eventId, author_id: V.id, sub_kind: "ride" })).toEqual([S.id])
  })
})

describe("read back", () => {
  it("the rows the hiding rests on", async () => {
    const [user1_id, user2_id] = conversationPair(V.id, X.id)
    const closed = await db.private_conversations.findUniqueOrThrow({ where: { user1_id_user2_id: { user1_id, user2_id } }, select: { closed_at: true } })
    const reported = await db.user_reports.findMany({ where: { reporter_id: V.id }, select: { reported_id: true } })
    expect(closed.closed_at).not.toBeNull()
    expect(reported.map((r) => r.reported_id)).toEqual([C.id])
    const lines = await db.chat_messages.groupBy({ by: ["user_id"], where: { chat_group_id: roomId, type: "text" }, _count: true })
    console.log(
      `[read-back] closed_at=${closed.closed_at?.toISOString()} reported=${reported.map((r) => label.get(r.reported_id)).join(",")} ` +
        `stored lines=${lines.map((l) => `${label.get(l.user_id)}:${l._count}`).sort().join(" ")}`
    )
  })
})
