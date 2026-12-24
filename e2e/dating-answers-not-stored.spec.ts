import { test, expect, request as playwrightRequest, type APIRequestContext, type APIResponse } from "@playwright/test"
import { randomUUID } from "node:crypto"

import { signAccessToken } from "../lib/mobile-auth"
import { ROLE_ACCOUNTS } from "./fixtures/auth"
import { db } from "./fixtures/db"

/**
 * Dating is not offered (SCRUM-1470), driven over the mobile API of the built
 * server as an installed build uses it. Two people send their dating answers
 * with the rest of a profile, check in, answer the room's question with
 * "dating" in it and make a crew with it. Every save is a 200 that answers with
 * what is stored; neither the match card, the other's profile nor the crew
 * carries it. Then the rows, and the four counts over the whole seeded
 * database, which are 0.
 */
const LAT = 12.9784
const LNG = 77.6408
const HOUR = 3_600_000
const tag = `e2e-1470-${randomUUID().slice(0, 8)}`

const SENT = { gender: "woman", orientations: ["queer"], orientation: "queer", interested_in: ["man"], show_orientation: true }
const EMPTY = { gender: null, orientations: [], interested_in: [], show_orientation: false }
const DATING = /dating|gender|orientation|interested_in/i

type Phone = { id: string; api: APIRequestContext }
const phones: Phone[] = []
let eventId = ""

/** An onboarded adult, signed in on their phone. */
async function phone(baseURL: string, label: string): Promise<Phone> {
  const user = await db.user.create({ data: { email: `${tag}-${label}@e2e.invalid`, name: `E2E ${label}`, role: "attendee" } })
  const p = { id: user.id, api: await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${signAccessToken(user.id, user.email)}` } }) }
  phones.push(p)
  await db.profiles.create({ data: { id: user.id, name: `E2E ${label}`, onboarded: true, date_of_birth: new Date(Date.now() - 30 * 365.25 * 24 * HOUR) } })
  return p
}

async function data(res: APIResponse, status = 200) {
  expect(res.status(), await res.text()).toBe(status)
  return (await res.json()).data
}

test.afterAll(async () => {
  const people = { in: phones.map((p) => p.id) }
  const rooms = { OR: [{ event_id: eventId || randomUUID() }, { crew: { created_by: people } }] }
  await db.chat_messages.deleteMany({ where: { chat_group: rooms } })
  await db.chat_group_members.deleteMany({ where: { chat_group: rooms } })
  await db.chat_groups.deleteMany({ where: rooms })
  await db.crew_members.deleteMany({ where: { crew: { created_by: people } } })
  await db.crews.deleteMany({ where: { created_by: people } })
  if (eventId) {
    await db.presence_sessions.deleteMany({ where: { event_id: eventId } })
    await db.event_match_preferences.deleteMany({ where: { event_id: eventId } })
    await db.event_check_ins.deleteMany({ where: { event_id: eventId } })
    await db.events.deleteMany({ where: { id: eventId } })
  }
  await db.profiles.deleteMany({ where: { id: people } })
  await db.user.deleteMany({ where: { id: people } })
  for (const p of phones) await p.api.dispose()
  await db.$disconnect()
})

test("two people send their dating answers: every save is a 200, nothing is stored, and nobody is shown it", async ({ baseURL }) => {
  const host = await db.user.findUniqueOrThrow({ where: { email: ROLE_ACCOUNTS.organizer.email }, select: { id: true } })
  const start = new Date(Date.now() - HOUR)
  const end = new Date(Date.now() + 2 * HOUR)
  const event = await db.events.create({
    data: {
      slug: tag, title: "Board games (e2e 1470)", description: "Saved by e2e/dating-answers-not-stored.spec.ts.", start_time: start, end_time: end,
      timezone: "Asia/Kolkata", status: "published", visibility: "public", city: "Bengaluru", organizer_id: host.id, latitude: LAT, longitude: LNG,
      geofence: { type: "circle", lat: LAT, lng: LNG, radius: 60, buffer: 20 },
    },
  })
  eventId = event.id
  await db.event_occurrences.create({ data: { event_id: eventId, occurs_on: new Date(start.toISOString().slice(0, 10)), start_time: start, end_time: end } })
  const [asha, dev] = [await phone(baseURL!, "asha"), await phone(baseURL!, "dev")]

  for (const { id, api } of [asha, dev]) {
    const saved = await data(
      await api.put(`/api/mobile/profiles/${id}`, { data: { ...SENT, bio: "Ask me about trains", intent_default: ["dating", "networking"], looking_for: ["Dating", "Travel"] } })
    )
    expect(saved.profile).toMatchObject({ ...EMPTY, bio: "Ask me about trains", intent_default: ["networking"], looking_for: ["Travel"] })

    await data(await api.post(`/api/mobile/events/${eventId}/checkin`, { data: { latitude: LAT, longitude: LNG } }))
    const answered = await data(await api.put(`/api/mobile/events/${eventId}/matches/preferences`, { data: { intent: ["dating", "friendship"], remember: true } }))
    expect(answered.intent).toEqual(["friendship"])
  }

  const { crewId } = await data(await asha.api.post("/api/mobile/crews", { data: { name: "Late Trains", intent: ["dating"], inviteUserIds: [], revealConsent: true } }), 201)
  expect((await data(await asha.api.get(`/api/mobile/crews/${crewId}`))).intent).toEqual([])
  expect((await data(await asha.api.patch(`/api/mobile/crews/${crewId}`, { data: { intent: ["dating", "networking"] } }))).intent).toEqual(["networking"])

  // The owner's own read keeps the four keys, empty; nobody else's has them.
  expect((await data(await asha.api.get(`/api/mobile/profiles/${asha.id}`))).profile).toMatchObject({ ...EMPTY, intent_default: ["friendship"] })
  const { matches } = await data(await dev.api.get(`/api/mobile/events/${eventId}/matches`))
  expect(matches).toHaveLength(1)
  expect(matches[0].sharedIntents).toEqual(["friendship"])
  expect(JSON.stringify(matches)).not.toMatch(DATING)
  expect(JSON.stringify(await data(await dev.api.get(`/api/mobile/profiles/${encodeURIComponent(matches[0].userId)}`)))).not.toMatch(DATING)

  // Read back: the two people's rows (a list never written is NULL), then the four counts over the whole database.
  const rows = await db.$queryRaw`
    SELECT p.gender, COALESCE(p.orientations, '{}') AS orientations, COALESCE(p.interested_in, '{}') AS interested_in, p.show_orientation, p.intent_default::text[] AS usual, p.looking_for, m.intent::text[] AS tonight,
           (SELECT array_agg(c.intent::text) FROM crews c WHERE c.created_by = p.id) AS crews
    FROM profiles p JOIN event_match_preferences m ON m.user_id = p.id AND m.event_id = ${eventId}::uuid
    WHERE p.id IN (${asha.id}, ${dev.id}) ORDER BY crews NULLS LAST`
  console.log(`READBACK dating answers, the two people: ${JSON.stringify(rows)}`)
  const row = { ...EMPTY, usual: ["friendship"], looking_for: ["Travel"], tonight: ["friendship"] }
  expect(rows).toEqual([{ ...row, crews: ["{networking}"] }, { ...row, crews: null }])

  const counts = await db.$queryRaw`SELECT
    (SELECT count(*)::int FROM profiles WHERE show_orientation OR gender IS NOT NULL OR cardinality(orientations) > 0 OR cardinality(interested_in) > 0) AS answers,
    (SELECT count(*)::int FROM profiles WHERE 'dating' = ANY (intent_default)) AS profiles,
    (SELECT count(*)::int FROM event_match_preferences WHERE 'dating' = ANY (intent)) AS preferences,
    (SELECT count(*)::int FROM crews WHERE 'dating' = ANY (intent)) AS crews`
  console.log(`READBACK dating answers, the whole database: ${JSON.stringify(counts)}`)
  expect(counts).toEqual([{ answers: 0, profiles: 0, preferences: 0, crews: 0 }])
})
