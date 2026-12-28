/**
 * Arrive together (crews NOTES §6 S1–S3, owner 1A): "With {crew}" at your own
 * hold tells the crew with no second tap; the crew's strip names who is in
 * with it; the push names who is in, never who is not, never where; the bell's
 * line says how many (SCRUM-1816).
 *
 * Every check-in here goes through the real door with a GPS fix: the hold is
 * the only check-in, and nobody is checked in by anybody else (CR-I04).
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("expo-server-sdk", () => jest.requireActual("./pushes"))
process.env.NEXTAUTH_SECRET ??= "itest-redesign-secret-of-32-characters-x"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { resetMemoryStore } from "@/lib/rate-limit-store"
import { db, testId } from "./helpers"
import { api, call, cleanupCrewWorld, crewOf, person as someone, world, type Person } from "./crew-world"
import { phone, pushed } from "./pushes"

/* eslint-disable @typescript-eslint/no-require-imports */
const checkinRoute = require("@/app/api/mobile/events/[eventId]/checkin/route") as typeof import("@/app/api/mobile/events/[eventId]/checkin/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const LAT = 12.9716
const LNG = 77.5946
const VENUE = "Toit Brewpub Indiranagar"

beforeEach(() => resetMemoryStore())
afterAll(() => cleanupCrewWorld())

/** Everybody here has a phone, so what leaves for them can be read. */
async function person(label: string, name?: string): Promise<Person> {
  const p = await someone(label, name)
  await db.push_tokens.create({ data: phone(p.id) })
  return p
}

/** A live event with a fence at (LAT, LNG), its room and its one occurrence. */
async function fencedEvent(host: Person) {
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("arr"),
      title: `${VENUE} night`,
      description: "integration fixture",
      start_time: new Date(now - 30 * 60_000),
      end_time: new Date(now + 2 * 60 * 60_000),
      timezone: "UTC",
      status: "published",
      visibility: "public",
      organizer_id: host.id,
      latitude: LAT,
      longitude: LNG,
      geofence: { type: "circle", lat: LAT, lng: LNG, radius: 60, buffer: 20 },
    },
  })
  world.events.push(event.id)
  await db.chat_groups.create({ data: { event_id: event.id, name: "room" } })
  await db.event_occurrences.create({
    data: { event_id: event.id, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })
  return event.id
}

const hold = (eventId: string, p: Person, withCrewId?: string) =>
  call(checkinRoute.POST, `/api/mobile/events/${eventId}/checkin`, p, {
    method: "POST",
    body: { latitude: LAT, longitude: LNG, ...(withCrewId && { withCrewId }) },
    params: { eventId },
  })

const pushesTo = (userId: string) => pushed(userId, "crew_here")
const bellOf = (userId: string) =>
  db.notifications.findMany({ where: { kind: "crew_here", user_id: userId }, select: { body: true, title: true }, orderBy: { created_at: "asc" } })

const strip = async (p: Person, eventId: string, crewId: string) => {
  const res = await api.atEvent(p, eventId)
  expect(res.status).toBe(200)
  return (res.body.data.myCrews as { crewId: string; here: { userId: string; name: string; photo: string | null; you: boolean }[] }[]).find((c) => c.crewId === crewId)
}

describe("With {crew} at the hold (S1)", () => {
  it("tells the crew on your own check-in — one line, one push each — and checks nobody else in", async () => {
    const host = await person("arr-host")
    const eventId = await fencedEvent(host)
    const priya = await person("arr-priya", "Priya Raman")
    const arjun = await person("arr-arjun", "Arjun Mehta")
    const meera = await person("arr-meera", "Meera Iyer")
    const { crewId, roomId } = await crewOf(priya, [arjun, meera], "Nebula")

    const res = await hold(eventId, priya, crewId)
    expect(res.status).toBe(200)
    expect(res.body.data.crewTold).toBe(true)

    // Nobody else is checked in by it.
    expect(await db.event_check_ins.count({ where: { event_id: eventId, user_id: { in: [arjun.id, meera.id] } } })).toBe(0)
    // The crew chat line, once, by Priya.
    const lines = await db.chat_messages.findMany({ where: { chat_group_id: roomId, type: "system" }, select: { user_id: true, metadata: true } })
    expect(lines).toHaveLength(1)
    expect(lines[0].user_id).toBe(priya.id)
    expect(lines[0].metadata).toMatchObject({ kind: "crew_here", eventId })
    // The push names who is in, never where, and tells the others to hold when they get there; the bell says how many.
    for (const p of [arjun, meera]) {
      expect(pushesTo(p.id)).toEqual([{ title: "Nebula", body: "Priya is in. Hold to Blend’n when you get there." }])
      expect(await bellOf(p.id)).toEqual([{ title: "Nebula", body: "1 of your crew is in. Hold to Blend’n when you get there." }])
    }
    expect(await bellOf(priya.id)).toEqual([])

    // A second hold the same night: already told, nobody pushed twice.
    expect((await hold(eventId, priya, crewId)).body.data.crewTold).toBe(true)
    expect(await bellOf(arjun.id)).toHaveLength(1)
    expect(pushesTo(arjun.id)).toHaveLength(1)
    const inside = await db.event_check_ins.findMany({ where: { event_id: eventId }, select: { user_id: true, status: true } })
    expect(inside).toEqual([{ user_id: priya.id, status: "checked_in" }])
    console.log(`SCRUM-663 read back: event_check_ins after "with my crew" ${inside.length} (${inside[0].status}); crew chat lines ${lines.length} (crew_here); crew pushes to each crewmate 1`)
  })

  it("names everyone in, and leaves the hold line off for a crewmate already in", async () => {
    const host = await person("arr2-host")
    const eventId = await fencedEvent(host)
    const priya = await person("arr2-priya", "Priya Raman")
    const arjun = await person("arr2-arjun", "Arjun Mehta")
    const meera = await person("arr2-meera", "Meera Iyer")
    const { crewId } = await crewOf(priya, [arjun, meera], "Nebula")

    await hold(eventId, priya, crewId)
    await hold(eventId, arjun, crewId)
    // Priya is in already: she gets the names, not "hold when you get there".
    expect(pushesTo(priya.id).map((p) => p.body)).toEqual(["Arjun is in."])
    expect((await bellOf(priya.id)).map((p) => p.body)).toEqual(["1 of your crew is in."])
    // Meera is not in yet: both names, then the hold line.
    expect(pushesTo(meera.id).map((p) => p.body)).toEqual([
      "Priya is in. Hold to Blend’n when you get there.",
      "Priya and Arjun are in. Hold to Blend’n when you get there.",
    ])
    for (const p of pushesTo(meera.id)) expect(p.body).not.toContain(VENUE)
    // One updating row per crew a night (owner 2026-11-14): the second arrival replaces the first, so her bell holds the
    // latest only.
    expect((await bellOf(meera.id)).map((p) => p.body)).toEqual(["2 of your crew are in. Hold to Blend’n when you get there."])
    // The row carries how many are in, for the bell's "2 from {crew} are here"; never a plan's mark.
    const count = (userId: string) => db.notifications.findFirstOrThrow({ where: { kind: "crew_here", user_id: userId }, select: { data: true } }).then((n) => n.data)
    expect(await count(meera.id)).toMatchObject({ count: "2" })
    expect(await count(priya.id)).toMatchObject({ count: "1" })
    expect(await count(meera.id)).not.toHaveProperty("kind")
  })

  it("a crew that is not yours, or no crew at all: the check-in is the same, and nobody is told", async () => {
    const host = await person("arr3-host")
    const eventId = await fencedEvent(host)
    const owner = await person("arr3-owner", "Kabir Das")
    const mate = await person("arr3-mate", "Ira Sen")
    const outsider = await person("arr3-out", "Zoya Khan")
    const { crewId, roomId } = await crewOf(owner, [mate], "Orbit")

    const theirs = await hold(eventId, outsider, crewId)
    expect(theirs.status).toBe(200)
    expect(theirs.body.data.crewTold).toBe(false)
    // A crew that does not exist answers the same.
    const none = await hold(eventId, owner, "00000000-0000-4000-8000-000000000000")
    expect(none.status).toBe(200)
    expect(none.body.data.crewTold).toBe(false)
    // Control: a hold without a crew tells nobody either, and answers in the old shape.
    expect((await hold(eventId, mate)).body.data).not.toHaveProperty("crewTold")
    expect(await db.chat_messages.count({ where: { chat_group_id: roomId, type: "system" } })).toBe(0)
    expect(await bellOf(owner.id)).toEqual([])
    expect(await bellOf(mate.id)).toEqual([])
  })

  it("crews off at the event: checked in, crew not told", async () => {
    const host = await person("arr4-host")
    const eventId = await fencedEvent(host)
    await db.events.update({ where: { id: eventId }, data: { crews_enabled: false } })
    const owner = await person("arr4-owner")
    const mate = await person("arr4-mate")
    const { crewId } = await crewOf(owner, [mate], "Offline")
    const res = await hold(eventId, owner, crewId)
    expect(res.status).toBe(200)
    expect(res.body.data.crewTold).toBe(false)
    expect(await bellOf(mate.id)).toEqual([])
  })
})

describe("The crew's strip names who is in with it (S2)", () => {
  it("lists crewmates who came in with the crew, first in first — not one who came on their own, not one kept apart", async () => {
    const host = await person("str-host")
    const eventId = await fencedEvent(host)
    const priya = await person("str-priya", "Priya Raman")
    const arjun = await person("str-arjun", "Arjun Mehta")
    const solo = await person("str-solo", "Dev Solo")
    const blocked = await person("str-blocked", "Rhea Blocked")
    const { crewId } = await crewOf(priya, [arjun, solo, blocked], "Nebula")

    expect((await api.block(arjun, blocked.id)).status).toBe(200)
    await hold(eventId, priya, crewId)
    await hold(eventId, arjun, crewId)
    await hold(eventId, blocked, crewId)
    // Came in on their own: checked in, the crew not told.
    expect((await hold(eventId, solo)).body.data).not.toHaveProperty("crewTold")

    const mine = await strip(priya, eventId, crewId)
    expect(mine!.here.map((h) => h.name)).toEqual(["Priya", "Arjun", "Rhea"])
    expect(mine!.here.map((h) => h.you)).toEqual([true, false, false])
    // Yours real, everyone else's as a crew-room handle — never an account id.
    expect(mine!.here[0].userId).toBe(priya.id)
    expect(mine!.here[1].userId).not.toBe(arjun.id)
    // Arjun blocked Rhea: she is not on his strip.
    expect((await strip(arjun, eventId, crewId))!.here.map((h) => h.name)).toEqual(["Priya", "Arjun"])
    // The solo member sees the strip, without themselves on it.
    expect((await strip(solo, eventId, crewId))!.here.map((h) => h.name)).toEqual(["Priya", "Arjun", "Rhea"])
    // Rhea's pushes never name Arjun, nor his hers: a block holds across any member.
    expect(pushesTo(blocked.id).map((p) => p.body).join(" ")).not.toContain("Arjun")
    expect(pushesTo(arjun.id).map((p) => p.body).join(" ")).not.toContain("Rhea")
    // Control: Priya's last push names both, and each of theirs named her.
    expect(pushesTo(priya.id).at(-1)!.body).toBe("Arjun and Rhea are in.")
    for (const p of [arjun, blocked]) expect(pushesTo(p.id).map((m) => m.body)).toEqual(["Priya is in. Hold to Blend’n when you get there."])
  })

  it("shows each crewmate as the crew room does: an anonymous member without a photo, an erased one not at all", async () => {
    const host = await person("anon-host")
    const eventId = await fencedEvent(host)
    const priya = await person("anon-priya", "Priya Raman")
    const anon = await person("anon-anika", "Anika Hidden Sharma")
    const open = await person("anon-omar", "Omar Open Qureshi")
    const gone = await person("anon-gone", "Gita Erased Pillai")
    const { crewId } = await crewOf(priya, [anon, open, gone], "Nebula")
    const ANON_PHOTO = "https://img.invalid/anika-face.jpg"
    const OPEN_PHOTO = "https://img.invalid/omar-face.jpg"
    for (const [p, photo] of [[anon, ANON_PHOTO], [open, OPEN_PHOTO]] as const) {
      await db.user.update({ where: { id: p.id }, data: { image: photo } })
      await db.profiles.update({ where: { id: p.id }, data: { photos: [photo] } })
    }
    expect((await api.settings(anon, crewId, true)).status).toBe(200)

    for (const p of [anon, open, gone]) await hold(eventId, p, crewId)
    await db.user.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })
    await hold(eventId, priya, crewId)

    const mine = await strip(priya, eventId, crewId)
    const byName = Object.fromEntries(mine!.here.map((h) => [h.name, h]))
    // Control: a member who is not anonymous shows with their photo.
    expect(byName.Omar.photo).toBe(OPEN_PHOTO)
    // Anonymous: the first name the crew chat already calls them, never their face or full name.
    expect(byName.Anika.photo).toBeNull()
    // Erased: not on the strip at all.
    expect(Object.keys(byName).sort()).toEqual(["Anika", "Omar", "Priya"])
    const body = JSON.stringify(mine)
    for (const leak of [ANON_PHOTO, "Sharma", "Hidden", "Gita", "Pillai"]) expect(body).not.toContain(leak)
    // The push takes its names from the same place: no full name, nobody erased.
    const said = pushesTo(open.id).map((p) => p.body).join(" ")
    expect(said).toContain("Anika")
    for (const leak of ["Sharma", "Hidden", "Pillai"]) expect(said).not.toContain(leak)
    expect(pushesTo(open.id).at(-1)!.body).toBe("Anika and Priya are in.")
  })

  it("a stranger in the room sees the crew as a card with counts, never who", async () => {
    const host = await person("strc-host")
    const eventId = await fencedEvent(host)
    const a = await person("strc-a", "Tara Nair")
    const b = await person("strc-b", "Kiran Rao")
    const stranger = await person("strc-x", "Omar Stranger")
    const { crewId } = await crewOf(a, [b], "Visible")
    await db.crews.update({ where: { id: crewId }, data: { open_to_solo: true } })
    await hold(eventId, a, crewId)
    await hold(eventId, b, crewId)
    await hold(eventId, stranger)
    await db.event_match_preferences.upsert({
      where: { event_id_user_id: { event_id: eventId, user_id: stranger.id } },
      create: { event_id: eventId, user_id: stranger.id, intent: ["friendship"], open_to_crews_until: new Date(Date.now() + 3_600_000) },
      update: { open_to_crews_until: new Date(Date.now() + 3_600_000) },
    })
    const seen = await api.atEvent(stranger, eventId)
    expect(seen.status).toBe(200)
    // Control: the card is there, so the absence below means something.
    expect(seen.body.data.crews.map((c: { crewId: string }) => c.crewId)).toEqual([crewId])
    expect(seen.body.data.crews[0].presentCount).toBe(2)
    const body = JSON.stringify(seen.body)
    for (const leak of ["Tara", "Kiran", a.id, b.id, '"here"']) expect(body).not.toContain(leak)
  })
})
