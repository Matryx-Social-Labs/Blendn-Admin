/*
 * Dating is not offered (SCRUM-1470). Installed builds still send it, so every
 * write takes it, stores the rest, and answers with what is stored; no answer
 * about somebody else carries it; and somebody whose only intent it was is
 * somebody who never stated one. Real routes, real rows.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-dating-not-stored-secret-32-chars-x"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { randomUUID } from "node:crypto"

import { rankCrewsFor } from "@/lib/crews/signals"
import { userIdFromRef } from "@/lib/room-handle"

import { db, testId } from "./helpers"
import { api, arrive, call, cleanupCrewWorld, crewOf, liveEvent, person, routes, world, type Person } from "./crew-world"

/* eslint-disable @typescript-eslint/no-require-imports */
const profileRoute = require("@/app/api/mobile/profiles/[userId]/route") as typeof import("@/app/api/mobile/profiles/[userId]/route")
const checkinRoute = require("@/app/api/mobile/events/[eventId]/checkin/route") as typeof import("@/app/api/mobile/events/[eventId]/checkin/route")
const boardRoute = require("@/app/api/mobile/events/[eventId]/board/route") as typeof import("@/app/api/mobile/events/[eventId]/board/route")
const matchesRoute = require("@/app/api/mobile/events/[eventId]/matches/route") as typeof import("@/app/api/mobile/events/[eventId]/matches/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const LAT = 12.9784
const LNG = 77.6408
const HOUR = 3_600_000

const categories: string[] = []
afterAll(async () => {
  await db.board_posts.deleteMany({ where: { author_id: { in: world.users } } })
  await db.user_interests.deleteMany({ where: { user_id: { in: world.users } } })
  await db.categories.deleteMany({ where: { id: { in: categories } } })
  await cleanupCrewWorld()
})

const putProfile = (p: Person, body: object) => call(profileRoute.PUT, `/api/mobile/profiles/${p.id}`, p, { method: "PUT", body, params: { userId: p.id } })
const getProfile = (p: Person) => call(profileRoute.GET, `/api/mobile/profiles/${p.id}`, p, { params: { userId: p.id } })
const getPrefs = (p: Person, eventId: string) => call(routes.prefs.GET, `/api/mobile/events/${eventId}/matches/preferences`, p, { params: { eventId } })
const editCrew = (p: Person, crewId: string, body: object) => call(routes.crew.PATCH, `/api/mobile/crews/${crewId}`, p, { method: "PATCH", body, params: { crewId } })
const deck = (p: Person, eventId: string) => call(matchesRoute.GET, `/api/mobile/events/${eventId}/matches`, p, { params: { eventId } })

const profileRow = (p: Person) => db.profiles.findUniqueOrThrow({ where: { id: p.id } })
const prefIntent = async (p: Person, eventId: string) =>
  (await db.event_match_preferences.findUniqueOrThrow({ where: { event_id_user_id: { event_id: eventId, user_id: p.id } } })).intent
const crewIntent = async (id: string) => (await db.crews.findUniqueOrThrow({ where: { id } })).intent

/** A live event with an area, so the check-in route can be used. */
async function night(label: string) {
  const w = await liveEvent((await person(`${label}-host`)).id)
  await db.events.update({
    where: { id: w.eventId },
    data: { latitude: LAT, longitude: LNG, geofence: { type: "circle", lat: LAT, lng: LNG, radius: 60, buffer: 20 } },
  })
  const checkIn = (p: Person) =>
    call(checkinRoute.POST, `/api/mobile/events/${w.eventId}/checkin`, p, { method: "POST", body: { latitude: LAT, longitude: LNG }, params: { eventId: w.eventId } })
  return { ...w, checkIn }
}

const NOTHING = { gender: null, orientations: [], interested_in: [], show_orientation: false }

describe("a save answers 200 with what was stored, and stores no dating", () => {
  it("the profile: the four dating answers and the word, beside fields that are kept", async () => {
    const me = await person("dns-profile")
    const sent = { gender: "woman", orientations: ["queer"], orientation: "queer", interested_in: ["man"], show_orientation: true }
    const stored = { ...NOTHING, bio: "hello", intent_default: ["networking"], looking_for: ["travel"] }

    const saved = await putProfile(me, { ...sent, bio: "hello", intent_default: ["dating", "networking"], looking_for: ["Dating", "travel"] })
    expect(saved.status).toBe(200)
    expect(saved.body.data.profile).toMatchObject(stored)
    expect(await profileRow(me)).toMatchObject(stored)
    // The owner's own read keeps the keys installed builds look for.
    expect((await getProfile(me)).body.data.profile).toMatchObject(stored)

    const only = await putProfile(me, { intent_default: ["dating"], looking_for: ["dating"] })
    expect(only.body.data.profile).toMatchObject({ intent_default: [], looking_for: [] })
    expect(await profileRow(me)).toMatchObject({ intent_default: [], looking_for: [] })
    // As before: "just here" stands alone, and a refused save changes nothing.
    expect((await putProfile(me, { bio: "no", intent_default: ["just_here", "dating"] })).status).toBe(400)
    expect((await profileRow(me)).bio).toBe("hello")
  })

  it("event preferences, with and without remember", async () => {
    const { eventId, occurrenceId } = await night("dns-prefs")
    const me = await person("dns-prefs")
    await arrive(eventId, occurrenceId, me)
    await db.profiles.update({ where: { id: me.id }, data: { intent_default: ["networking"] } })

    const save = async (body: Record<string, unknown>) => {
      const res = await api.prefs(me, eventId, body)
      expect(res.status).toBe(200)
      return { answered: res.body.data.intent, stored: await prefIntent(me, eventId), usual: (await profileRow(me)).intent_default }
    }
    expect(await save({ intent: ["dating"] })).toEqual({ answered: [], stored: [], usual: ["networking"] })
    expect(await save({ intent: ["dating", "friendship"], rememberIntent: true })).toEqual({ answered: ["friendship"], stored: ["friendship"], usual: ["friendship"] })
    expect(await save({ intent: ["dating"], remember: true })).toEqual({ answered: [], stored: [], usual: [] })
    expect((await getPrefs(me, eventId)).body.data.intent).toEqual([])
    expect((await api.prefs(me, eventId, { intent: ["just_here", "dating"] })).status).toBe(400)
  })

  it("a crew, made and edited", async () => {
    const owner = await person("dns-crew")
    const only = await api.create(owner, { name: "Only One", inviteUserIds: [], intent: ["dating"] })
    expect(only.status).toBe(201)
    // Making one answers no intent; the crew's own page does.
    expect(Object.keys(only.body.data).sort()).toEqual(["chatGroupId", "crewId", "invited"])
    expect(await crewIntent(only.body.data.crewId)).toEqual([])
    expect((await api.detail(owner, only.body.data.crewId)).body.data.intent).toEqual([])

    const both = await api.create(owner, { name: "Both", inviteUserIds: [], intent: ["dating", "friendship"] })
    const { crewId } = both.body.data
    expect(await crewIntent(crewId)).toEqual(["friendship"])
    for (const [sent, stored] of [[["networking", "dating"], ["networking"]], [["dating"], []]]) {
      const edited = await editCrew(owner, crewId, { intent: sent })
      expect([edited.status, edited.body.data.intent]).toEqual([200, stored])
      expect(await crewIntent(crewId)).toEqual(stored)
    }
  })

  it("check-in copies the usual intent to the night without it", async () => {
    const w = await night("dns-door")
    const [both, only] = [await person("dns-door"), await person("dns-door-only")]
    // As rows written while the servers were being swapped.
    await db.profiles.update({ where: { id: both.id }, data: { intent_default: ["dating", "networking"] } })
    await db.profiles.update({ where: { id: only.id }, data: { intent_default: ["dating"] } })
    for (const [me, intentNeeded, stored] of [[both, false, ["networking"]], [only, true, []]] as const) {
      const door = await w.checkIn(me)
      expect(door.status).toBe(200)
      expect(JSON.stringify(door.body)).not.toContain("dating")
      expect(door.body.data.intentNeeded).toBe(intentNeeded)
      expect(await prefIntent(me, w.eventId)).toEqual(stored)
    }
  })
})

describe("no answer about somebody else carries it, whatever the row holds", () => {
  it("two people who both hold it: not on the card, and the rest of what they share is", async () => {
    const { eventId, occurrenceId } = await night("dns-deck")
    const [me, them] = [await person("dns-me"), await person("dns-them")]
    for (const p of [me, them]) {
      await arrive(eventId, occurrenceId, p)
      await db.event_match_preferences.create({ data: { event_id: eventId, user_id: p.id, intent: ["dating", "friendship"] } })
      await db.profiles.update({ where: { id: p.id }, data: { gender: "woman", interested_in: ["woman"], orientations: ["gay"], show_orientation: true } })
    }
    const cards = (await deck(me, eventId)).body.data.matches
    expect(cards).toHaveLength(1)
    expect(cards[0].sharedIntents).toEqual(["friendship"])
    expect(JSON.stringify(cards)).not.toMatch(/dating|gender|orientation|interested_in/)
  })

  it("a crew: its card in the room, its page and the list of yours", async () => {
    const { eventId, occurrenceId } = await night("dns-cards")
    const [owner, friend, guest] = [await person("dns-owner"), await person("dns-friend"), await person("dns-guest")]
    const { crewId } = await crewOf(owner, [friend])
    await db.crews.update({ where: { id: crewId }, data: { intent: ["dating", "friendship"], open_to_solo: true } })
    for (const p of [owner, friend, guest]) await arrive(eventId, occurrenceId, p)
    await api.prefs(guest, eventId, { openToCrews: true })

    const shown = (await api.atEvent(guest, eventId)).body.data.crews
    expect(shown).toMatchObject([{ intent: ["friendship"] }])
    expect((await api.detail(owner, crewId)).body.data.intent).toEqual(["friendship"])
    expect((await call(routes.crews.GET, "/api/mobile/crews", owner)).body.data.crews).toMatchObject([{ intent: ["friendship"] }])
  })

  it("a crew that holds it is ranked as one that said nothing", async () => {
    const crew = (intent: string[]) => ({ id: randomUUID(), intent, present: ["a", "b"], members: ["a", "b"] })
    const [holds, silent] = [crew(["dating"]), crew([])]
    const ranked = await rankCrewsFor({ viewerId: "me", viewerCheckedInAt: null, mine: null, viewerIntents: ["dating"], crews: [holds, silent], roomSize: 3 })
    expect(ranked.get(holds.id)!.score).toBe(ranked.get(silent.id)!.score)
  })
})

describe("somebody whose only intent was dating is somebody who never stated one", () => {
  it("at the door and in the deck", async () => {
    const w = await night("dns-same")
    const [cleared, never, viewer] = [await person("dns-cleared"), await person("dns-never"), await person("dns-viewer")]
    expect((await putProfile(cleared, { intent_default: ["dating"] })).status).toBe(200)

    for (const p of [cleared, never]) expect((await w.checkIn(p)).body.data.intentNeeded).toBe(true)
    // Tonight's answer was only dating too: still nothing stated, so the next door asks again.
    expect((await api.prefs(cleared, w.eventId, { intent: ["dating"] })).status).toBe(200)
    expect((await w.checkIn(cleared)).body.data.intentNeeded).toBe(true)

    expect((await w.checkIn(viewer)).status).toBe(200)
    await api.prefs(viewer, w.eventId, { intent: ["friendship"] })
    const cards = (await deck(viewer, w.eventId)).body.data.matches as { userId: string; sharedIntents: string[] }[]
    expect(new Map(cards.map((c) => [userIdFromRef(c.userId), c.sharedIntents]))).toEqual(new Map([[cleared.id, []], [never.id, []]]))
  })

  it("in the Lobby: a post gets the same answer from each of them, and goes through once they say why they go out", async () => {
    const { eventId } = await night("dns-lobby")
    // The Lobby takes posts until doors.
    const start = new Date(Date.now() + 24 * HOUR)
    await db.events.update({ where: { id: eventId }, data: { start_time: start, end_time: new Date(start.getTime() + 3 * HOUR) } })
    const ids = await Promise.all(
      ["A", "B"].map(async (name) => (await db.categories.create({ data: { name: testId(name), slug: testId(name) } })).id)
    )
    categories.push(...ids)
    const [cleared, held, never] = [await person("dns-lob-cleared"), await person("dns-lob-held"), await person("dns-lob-never")]
    for (const p of [cleared, held, never]) {
      await db.user_interests.createMany({ data: ids.map((category_id) => ({ user_id: p.id, category_id })) })
      await db.event_rsvps.create({ data: { event_id: eventId, user_id: p.id, status: "going" } })
    }
    expect((await putProfile(cleared, { intent_default: ["dating"] })).status).toBe(200)
    // As a row written while the servers were being swapped.
    await db.profiles.update({ where: { id: held.id }, data: { intent_default: ["dating"] } })

    const post = (p: Person) =>
      call(boardRoute.POST, `/api/mobile/events/${eventId}/board`, p, { method: "POST", body: { kind: "chat", body: "Anyone going early?" }, params: { eventId } })
    const neverStated = await post(never)
    expect(neverStated).toMatchObject({ status: 403, body: { reasonCode: "BOARD_PROFILE_INCOMPLETE" } })
    expect([await post(cleared), await post(held)]).toEqual([neverStated, neverStated])
    for (const p of [cleared, held, never]) {
      await putProfile(p, { intent_default: ["networking"] })
      expect((await post(p)).status).toBe(201)
    }
  })

  it("a crew with no intent left is on the cards and can be waved at", async () => {
    const { eventId, occurrenceId } = await night("dns-empty")
    const [owner, friend, guest] = [await person("dns-eo"), await person("dns-ef"), await person("dns-eg")]
    const { crewId } = await crewOf(owner, [friend])
    expect((await editCrew(owner, crewId, { intent: ["dating"], openToSolo: true })).body.data.intent).toEqual([])
    for (const p of [owner, friend, guest]) await arrive(eventId, occurrenceId, p)
    await api.prefs(guest, eventId, { openToCrews: true, intent: ["dating"] })

    expect((await api.atEvent(guest, eventId)).body.data.crews).toMatchObject([{ intent: [] }])
    expect((await api.waveCrew(guest, eventId, crewId)).body.data).toEqual({ liked: true, waved: true, blend: null })
  })
})
