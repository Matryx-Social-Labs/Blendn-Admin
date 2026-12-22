/**
 * Asking to be friends when one of the two has reported the other (SCRUM-1635).
 *
 * A report never tells the person it is about that it exists, and it never
 * makes a friendship:
 *
 * - an invite link, a person's or a crew's, answers as a link nobody has;
 * - in a match where both swapped names the offer stays and the ask is
 *   answered "requested", as any ask is. It is stored held
 *   (`friend_requests.held_at`), so nothing reaches the other person;
 * - whatever was waiting between the two is never accepted, and reads to its
 *   sender as a request still waiting;
 * - two who are friends already stay friends, with everything that goes with it.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-friend-report-secret-of-32-chars-x"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { CREW } from "@/lib/constants"
import { conversationPair } from "@/lib/conversations"
import { friendOfferFor } from "@/lib/friend-offer"
import { unfriend } from "@/lib/friends"
import { resetMemoryStore } from "@/lib/rate-limit-store"

import { api, befriend, call, cleanupCrewWorld, crewOf, person, routes, world, type Person } from "./crew-world"
import { db } from "./helpers"
import { raceTheLock } from "./pair-lock"

/* eslint-disable @typescript-eslint/no-require-imports */
const invite = require("@/app/api/mobile/friends/invite/route") as typeof import("@/app/api/mobile/friends/invite/route")
const inviteByToken = require("@/app/api/mobile/friends/invite/[token]/route") as typeof import("@/app/api/mobile/friends/invite/[token]/route")
const invitePreview = require("@/app/api/mobile/friends/invite/[token]/preview/route") as typeof import("@/app/api/mobile/friends/invite/[token]/preview/route")
const requests = require("@/app/api/mobile/friends/requests/route") as typeof import("@/app/api/mobile/friends/requests/route")
const feed = require("@/app/api/mobile/notifications/route") as typeof import("@/app/api/mobile/notifications/route")
const requestById = require("@/app/api/mobile/friends/requests/[requestId]/route") as typeof import("@/app/api/mobile/friends/requests/[requestId]/route")
const conversation = require("@/app/api/mobile/conversations/[conversationId]/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/route")
const revealRoute = require("@/app/api/mobile/conversations/[conversationId]/reveal/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/reveal/route")
const leaveRoute = require("@/app/api/mobile/conversations/[conversationId]/leave/route") as typeof import("@/app/api/mobile/conversations/[conversationId]/leave/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const UNKNOWN = "AAAAAAAAAAAAAAAAAAAAAA"

beforeEach(() => resetMemoryStore())
afterAll(async () => {
  const theirs = { in: world.users }
  await db.private_conversations.deleteMany({ where: { OR: [{ user1_id: theirs }, { user2_id: theirs }] } })
  await cleanupCrewWorld()
})

const report = (by: Person, about: Person) => db.user_reports.create({ data: { reporter_id: by.id, reported_id: about.id, reason: "harassment" } })
/** Who reported whom, from the side of the one who asks. */
const EITHER_WAY = [
  ["the other person reported the one who asks", (asker: Person, other: Person) => report(other, asker)],
  ["the one who asks reported the other person", (asker: Person, other: Person) => report(asker, other)],
] as const

const linkOf = async (p: Person) => (await call(invite.GET, "/api/mobile/friends/invite", p)).body.data.token as string
const openLink = (as: Person, token: string) => call(inviteByToken.GET, `/api/mobile/friends/invite/${token}`, as, { params: { token } })
const previewLink = (as: Person, token: string) => call(invitePreview.GET, `/api/mobile/friends/invite/${token}/preview`, as, { params: { token } })
const previewCrewLink = (as: Person, token: string) =>
  call(routes.linkPreview.GET, `/api/mobile/crews/links/${token}/preview`, as, { params: { token } })
const ask = (as: Person, body: { token: string } | { userId: string }) =>
  call(requests.POST, "/api/mobile/friends/requests", as, { method: "POST", body })
const respond = (as: Person, requestId: string, action: "accept" | "dismiss") =>
  call(requestById.POST, `/api/mobile/friends/requests/${requestId}`, as, { method: "POST", body: { action }, params: { requestId } })
const accept = (as: Person, requestId: string) => respond(as, requestId, "accept")
const takeBack = (as: Person, requestId: string) =>
  call(requestById.DELETE, `/api/mobile/friends/requests/${requestId}`, as, { method: "DELETE", params: { requestId } })

interface Waiting {
  id: string
  person: { userId: string }
}
const waiting = async (as: Person) => (await call(requests.GET, "/api/mobile/friends/requests", as)).body.data as { incoming: Waiting[]; outgoing: Waiting[] }
/** What the asker's list says of their request to `to`, without what is always different: ids and times. */
const askedOf = async (as: Person, to: Person) => {
  const row = (await waiting(as)).outgoing.find((r) => r.person.userId === to.id)
  return row && { ...row, id: "", createdAt: "", person: { ...row.person, userId: "" } }
}

/** A conversation born of a match, both names swapped unless said otherwise. */
async function matched(a: Person, b: Person, swapped = true) {
  const [user1_id, user2_id] = conversationPair(a.id, b.id)
  const row = await db.private_conversations.create({
    data: { user1_id, user2_id, user1_pseudonym: "Otter", user2_pseudonym: "Heron", user1_revealed: swapped, user2_revealed: swapped },
  })
  return row.id
}
/** What `as` is offered about `other`: the chat's own field, and the profile's, which never disagree. */
async function offer(as: Person, other: Person, conversationId: string) {
  const { friend } = (await call(conversation.GET, `/api/mobile/conversations/${conversationId}`, as, { params: { conversationId } })).body.data
  expect(await friendOfferFor(as.id, other.id)).toEqual(friend)
  return friend
}

const stored = (from: Person, to: Person) => db.friend_requests.findUnique({ where: { sender_id_recipient_id: { sender_id: from.id, recipient_id: to.id } } })
const friendships = (p: Person) => db.friendships.count({ where: { OR: [{ user1_id: p.id }, { user2_id: p.id }] } })
const bells = (p: Person) => db.notifications.count({ where: { user_id: p.id, kind: { in: ["friend_request", "friend_accepted"] } } })
/** A push writes its bell row after the answer: wait for one that comes, so that none for somebody else means none. */
async function bellOf(p: Person, rows = 1) {
  for (let i = 0; i < 50 && (await bells(p)) < rows; i++) await new Promise((r) => setTimeout(r, 100))
  expect(await bells(p)).toBe(rows)
}
interface BellRow {
  open?: boolean
  data: { requestId?: string }
}
/** The bell's row about a request, without what is always different: ids and times. */
async function bellAbout(p: Person, requestId: string) {
  const { notifications } = (await call(feed.GET, "/api/mobile/notifications", p)).body.data as { notifications: BellRow[] }
  const row = notifications.find((n) => n.data.requestId === requestId)
  return row && { ...row, id: "", createdAt: "", data: { ...row.data, requestId: "" } }
}
const leave = (as: Person, conversationId: string, body: object = {}) =>
  call(leaveRoute.POST, `/api/mobile/conversations/${conversationId}/leave`, as, { method: "POST", body, params: { conversationId } })

describe("an invite link between two who are not friends", () => {
  it.each(EITHER_WAY)("is a link nobody has when %s: no name, nothing stored", async (_, file) => {
    const [ana, ben] = [await person("fr-link-a"), await person("fr-link-b")]
    const token = await linkOf(ben)
    expect((await openLink(ana, token)).status).toBe(200)
    await file(ana, ben)

    for (const door of [openLink, previewLink, (as: Person, t: string) => ask(as, { token: t })]) {
      const refused = await door(ana, token)
      expect(refused).toEqual(await door(ana, UNKNOWN))
      expect(refused).toMatchObject({ status: 404, body: { reasonCode: "INVITE_UNAVAILABLE" } })
    }
    expect(await stored(ana, ben)).toBeNull()
  })

  it("is one too when the report lands while the ask waits for the pair's lock", async () => {
    const [ana, ben] = [await person("fr-lrace-a"), await person("fr-lrace-b")]
    const token = await linkOf(ben)

    const refused = await raceTheLock(ana, ben, () => ask(ana, { token }), () => report(ben, ana))
    expect(refused).toEqual(await ask(ana, { token: UNKNOWN }))
    expect(refused.status).toBe(404)
    expect(await stored(ana, ben)).toBeNull()
  })

  it.each(EITHER_WAY)("into a crew is one too when %s, and is not spent", async (_, file) => {
    const [ana, ben, mate] = [await person("fr-crew-a"), await person("fr-crew-b"), await person("fr-crew-m")]
    const { crewId } = await crewOf(ben, [mate])
    const token = (await api.makeLink(ben, crewId)).body.data.token as string
    await file(ana, ben)

    for (const door of [api.openLink, previewCrewLink, (as: Person, t: string) => api.joinLink(as, t)]) {
      const refused = await door(ana, token)
      expect(refused).toEqual(await door(ana, UNKNOWN))
      expect(refused).toMatchObject({ status: 404, body: { reasonCode: "INVITE_UNAVAILABLE" } })
    }
    expect(await friendships(ana)).toBe(0)
    expect((await api.joinLink(await person("fr-crew-c"), token)).status).toBe(200)
  })

  it.each(EITHER_WAY)("into a crew is one before anything is said of the crews the holder is in, when %s", async (_, file) => {
    const [ana, ben, mate] = [await person("fr-ten-a"), await person("fr-ten-b"), await person("fr-ten-m")]
    const { crewId } = await crewOf(ben, [mate])
    const token = (await api.makeLink(ben, crewId)).body.data.token as string
    for (let i = 0; i < CREW.MAX_JOINED; i++) {
      const crew = await db.crews.create({ data: { name: `Lot ${i}`, emblem_seed: "s", created_by: ana.id } })
      await db.crew_members.create({ data: { crew_id: crew.id, user_id: ana.id, consented_reveal_at: new Date() } })
    }
    expect((await api.joinLink(ana, token)).status).toBe(409)
    await file(ana, ben)

    expect(await api.joinLink(ana, token)).toEqual(await api.joinLink(ana, UNKNOWN))
  })
})

describe("asking a match you swapped names with", () => {
  it.each(EITHER_WAY)("reads as any ask to the one who asks when %s, and reaches nobody", async (_, file) => {
    const [ana, ben, eve] = [await person("fr-ask-a"), await person("fr-ask-b", "Priya Shah"), await person("fr-ask-e", "Priya Shah")]
    const [withBen, withEve] = [await matched(ana, ben), await matched(ana, eve)]
    await file(ana, ben)

    expect(await offer(ana, ben, withBen)).toEqual({ state: "none", canAdd: true })
    // The first ask, and asking again.
    for (let i = 0; i < 2; i++) {
      const asked = await ask(ana, { userId: ben.id })
      expect(asked).toEqual(await ask(ana, { userId: eve.id }))
      expect(asked).toMatchObject({ status: 200, body: { data: { state: "requested" } } })
    }
    expect(await offer(ana, ben, withBen)).toEqual(await offer(ana, eve, withEve))
    expect(await offer(ana, ben, withBen)).toEqual({ state: "requested", canAdd: false })
    expect(await askedOf(ana, ben)).toEqual(await askedOf(ana, eve))
    expect(await askedOf(ana, ben)).toBeDefined()

    // Eve hears of hers. Ben of nothing.
    await bellOf(eve)
    expect((await waiting(eve)).incoming).toHaveLength(1)
    expect(await bells(ben)).toBe(0)
    expect((await waiting(ben)).incoming).toEqual([])
    expect(await offer(ben, ana, withBen)).toEqual({ state: "none", canAdd: true })
    expect((await stored(ana, ben))?.held_at).not.toBeNull()

    // Leaving the chat takes neither request off the asker's list.
    for (const id of [withBen, withEve]) {
      expect((await leave(ana, id)).status).toBe(200)
    }
    expect(await askedOf(ana, ben)).toEqual(await askedOf(ana, eve))
    expect(await askedOf(ana, ben)).toBeDefined()
  })

  it("makes no friends when both ask, or by the request's id", async () => {
    const [ana, ben] = [await person("fr-both-a"), await person("fr-both-b")]
    const chat = await matched(ana, ben)
    await report(ben, ana)

    expect((await ask(ana, { userId: ben.id })).body.data).toEqual({ state: "requested" })
    expect((await ask(ben, { userId: ana.id })).body.data).toEqual({ state: "requested" })
    const anas = (await stored(ana, ben))!
    expect(await accept(ben, anas.id)).toEqual(await accept(ben, crypto.randomUUID()))

    for (const [p, other] of [[ana, ben], [ben, ana]]) {
      expect(await offer(p, other, chat)).toEqual({ state: "requested", canAdd: false })
      expect((await waiting(p)).incoming).toEqual([])
      expect((await waiting(p)).outgoing).toHaveLength(1)
      expect(await friendships(p)).toBe(0)
    }
    // Somebody else's ask reaches each of them, and is the only one that does.
    const eve = await person("fr-both-e")
    for (const p of [ana, ben]) {
      await ask(eve, { token: await linkOf(p) })
      await bellOf(p)
      expect(await bellAbout(p, (await stored(eve, p))!.id)).toMatchObject({ open: true })
    }
  })
})

describe("a request that was waiting before the report", () => {
  it.each([
    ["accepting it", (ben: Person, _ana: Person, requestId: string) => accept(ben, requestId), 404],
    ["asking back", (ben: Person, ana: Person) => ask(ben, { userId: ana.id }), 200],
  ] as const)("is not made a friendship by %s; its sender still reads requested, and it leaves the other's list", async (_, answer, status) => {
    const [ana, ben] = [await person("fr-old-a"), await person("fr-old-b")]
    const chat = await matched(ana, ben)
    await ask(ana, { userId: ben.id })
    const [request] = (await waiting(ben)).incoming
    await report(ben, ana)

    expect((await answer(ben, ana, request.id)).status).toBe(status)
    expect(await friendships(ana)).toBe(0)
    expect(await offer(ana, ben, chat)).toEqual({ state: "requested", canAdd: false })
    expect((await waiting(ana)).outgoing.map((r) => r.id)).toEqual([request.id])
    expect((await waiting(ben)).incoming).toEqual([])
    expect(await respond(ben, request.id, "dismiss")).toEqual(await respond(ben, crypto.randomUUID(), "dismiss"))
  })

  it.each([
    ["the one who asked", (ana: Person, ben: Person) => api.report(ana, ben.id)],
    ["the one who was asked", (ana: Person, ben: Person) => api.report(ben, ana.id)],
  ] as const)("reads as one taken back to the one who was asked once %s files a report, and as waiting to its sender", async (_, file) => {
    const [ana, ben, eve] = [await person("fr-back-a", "Priya Shah"), await person("fr-back-b"), await person("fr-back-e", "Priya Shah")]
    const [withAna, withEve] = [await matched(ana, ben), await matched(eve, ben)]
    for (const p of [ana, eve]) await ask(p, { userId: ben.id })
    const [anas, eves] = [(await stored(ana, ben))!.id, (await stored(eve, ben))!.id]
    expect((await waiting(ben)).incoming.map((r) => r.id).sort()).toEqual([anas, eves].sort())
    await bellOf(ben, 2)
    expect(await bellAbout(ben, anas)).toMatchObject({ open: true })
    expect((await file(ana, ben)).status).toBe(201)
    expect((await takeBack(eve, eves)).status).toBe(200)

    expect((await waiting(ben)).incoming).toEqual([])
    expect(await bellAbout(ben, anas)).toEqual(await bellAbout(ben, eves))
    expect(await bellAbout(ben, anas)).toMatchObject({ open: false })
    expect(await offer(ben, ana, withAna)).toEqual(await offer(ben, eve, withEve))
    for (const action of ["dismiss", "accept"] as const) expect(await respond(ben, anas, action)).toEqual(await respond(ben, eves, action))
    expect(await ask(ben, { userId: ana.id })).toEqual(await ask(ben, { userId: eve.id }))
    expect(await offer(ana, ben, withAna)).toEqual({ state: "requested", canAdd: false })
    expect(await askedOf(ana, ben)).toBeDefined()

    // The chats left, an old id says the same, and takes nothing of their own with it.
    for (const id of [withAna, withEve]) expect((await leave(ben, id)).status).toBe(200)
    expect(await respond(ben, anas, "accept")).toEqual(await respond(ben, eves, "accept"))
    expect(await askedOf(ben, ana)).toEqual(await askedOf(ben, eve))
    expect(await askedOf(ben, ana)).toBeDefined()
    expect(await friendships(ben)).toBe(0)
  })

  it("costs no report: while somebody else holds the request's row, the report is written without it", async () => {
    const [ana, ben] = [await person("fr-row-a"), await person("fr-row-b")]
    await ask(ana, { token: await linkOf(ben) })
    const { id } = (await stored(ana, ben))!

    const filed = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "friend_requests" WHERE "id" = ${id}::uuid FOR UPDATE`
        return api.report(ben, ana.id)
      },
      { timeout: 20_000 }
    )
    expect(filed.status).toBe(201)
    expect(await db.user_reports.count({ where: { reporter_id: ben.id, reported_id: ana.id } })).toBe(1)
    expect((await stored(ana, ben))?.held_at).toBeNull()
    expect((await accept(ben, id)).status).toBe(404)
  })

  it("reads the same whether its sender left the chat with a report or without one", async () => {
    const [ana, ben, eve] = [await person("fr-left-a"), await person("fr-left-b"), await person("fr-left-e")]
    const [withAna, withEve] = [await matched(ana, ben), await matched(eve, ben)]
    for (const p of [ana, eve]) await ask(p, { userId: ben.id })
    const [anas, eves] = [(await stored(ana, ben))!.id, (await stored(eve, ben))!.id]
    await bellOf(ben, 2)
    expect((await leave(ana, withAna, { report: { reason: "harassment" } })).body.data).toMatchObject({ reported: true })
    expect((await leave(eve, withEve)).status).toBe(200)

    const { incoming } = await waiting(ben)
    expect(incoming.map((r) => r.id).sort()).toEqual([anas, eves].sort())
    for (const id of [anas, eves]) expect(await bellAbout(ben, id)).toMatchObject({ open: true })
    expect(await accept(ben, anas)).toEqual(await accept(ben, eves))
    expect((await waiting(ben)).incoming).toEqual([])
  })

  it("is not accepted when the report lands while the accept waits for the pair's lock", async () => {
    const [ana, ben] = [await person("fr-race-a"), await person("fr-race-b")]
    await ask(ana, { token: await linkOf(ben) })
    const [request] = (await waiting(ben)).incoming

    expect((await raceTheLock(ana, ben, () => accept(ben, request.id), () => report(ben, ana))).status).toBe(404)
    expect(await friendships(ana)).toBe(0)
    expect((await waiting(ana)).outgoing.map((r) => r.id)).toEqual([request.id])
  })

  it("stays held when the two swap names after it", async () => {
    const [ana, ben] = [await person("fr-held-a"), await person("fr-held-b")]
    // A swap shows a photo, so it needs one.
    await db.profiles.updateMany({ where: { id: { in: [ana.id, ben.id] } }, data: { photos: ["https://img.invalid/fr-held.jpg"] } })
    const chat = await matched(ana, ben, false)
    await ask(ana, { token: await linkOf(ben) })
    await report(ben, ana)
    for (const p of [ana, ben]) {
      expect((await call(revealRoute.POST, `/api/mobile/conversations/${chat}/reveal`, p, { method: "POST", params: { conversationId: chat } })).status).toBe(200)
    }

    expect((await waiting(ben)).incoming).toEqual([])
    expect(await offer(ben, ana, chat)).toEqual({ state: "none", canAdd: true })
    expect(await offer(ana, ben, chat)).toEqual({ state: "requested", canAdd: false })
    expect((await stored(ana, ben))?.held_at).not.toBeNull()
  })
})

describe("two who already have what the link would give", () => {
  it.each(EITHER_WAY)("friends stay so, links and all, when %s", async (_, file) => {
    const [ana, ben, mate] = [await person("fr-pals-a"), await person("fr-pals-b"), await person("fr-pals-m")]
    await befriend(ana, ben)
    const { crewId } = await crewOf(ben, [mate])
    await file(ana, ben)

    const token = await linkOf(ben)
    expect((await openLink(ana, token)).body.data).toMatchObject({ person: { userId: ben.id }, state: "friends" })
    expect((await previewLink(ana, token)).status).toBe(200)
    expect((await ask(ana, { token })).body.data).toEqual({ state: "friends" })
    const crewToken = (await api.makeLink(ben, crewId)).body.data.token as string
    expect((await api.openLink(ana, crewToken)).status).toBe(200)
    expect((await api.joinLink(ana, crewToken)).status).toBe(200)
    expect(await friendships(ana)).toBe(1)
  })

  it.each(EITHER_WAY)("in one crew but not friends still open its link when %s", async (_, file) => {
    const [ana, ben] = [await person("fr-mate-a"), await person("fr-mate-b")]
    const { crewId } = await crewOf(ben, [ana])
    await unfriend(ana.id, ben.id)
    await file(ana, ben)

    const token = (await api.makeLink(ben, crewId)).body.data.token as string
    expect((await api.openLink(ana, token)).body.data).toMatchObject({ crewId, member: true })
    expect((await previewCrewLink(ana, token)).status).toBe(200)
    expect((await api.joinLink(ana, token)).status).toBe(200)
    expect(await friendships(ana)).toBe(0)
  })
})
