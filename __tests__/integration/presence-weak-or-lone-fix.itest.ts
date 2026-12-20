import { NextRequest } from "next/server"
import { Prisma } from "@prisma/client"

/*
 * SCRUM-1326 (serving/07c): a weak fix, or one lone outside reading, never
 * checks anybody out. Real routes (the door, the ping) and the real sweeper,
 * against real rows. Unit rules: __tests__/presence.test.ts.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { signAccessToken } from "@/lib/mobile-auth"
import { sweepPresence } from "@/lib/presence-sweeper"
import { CONFIRMED_WINDOW_MINUTES, DEPARTURE_ALLOWANCE_MINUTES, DEPARTURE_GRACE_MINUTES } from "@/lib/presence"
import { hereNowFor } from "@/lib/attendee-counts"
import { MAX_GPS_ACCURACY_METERS } from "@/lib/geofence"
import * as reviewAccounts from "@/lib/review-accounts"
import { closeDb, db, makeUser, onboard, testId } from "./helpers"
import * as gl from "./go-live-world"

/* eslint-disable @typescript-eslint/no-require-imports */
const checkinRoute = require("@/app/api/mobile/events/[eventId]/checkin/route") as typeof import("@/app/api/mobile/events/[eventId]/checkin/route")
const checkoutRoute = require("@/app/api/mobile/events/[eventId]/checkout/route") as typeof import("@/app/api/mobile/events/[eventId]/checkout/route")
const presenceRoute = require("@/app/api/mobile/events/[eventId]/presence/route") as typeof import("@/app/api/mobile/events/[eventId]/presence/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const users: string[] = []
const events: string[] = []

const VENUE = { lat: 12.9784, lng: 77.6408 }
/** ~500 m north: outside anything the allowance can excuse. */
const OUTSIDE = { lat: 12.9829, lng: 77.6408 }
const WEAK = 400 // a Balanced fix indoors
const GOOD = 20

afterAll(async () => {
  await db.presence_sessions.deleteMany({ where: { user_id: { in: users } } })
  await db.event_check_ins.deleteMany({ where: { event_id: { in: events } } })
  await db.chat_group_members.deleteMany({ where: { chat_group: { event_id: { in: events } } } })
  await db.chat_groups.deleteMany({ where: { event_id: { in: events } } })
  await db.event_match_preferences.deleteMany({ where: { event_id: { in: events } } })
  await db.event_occurrences.deleteMany({ where: { event_id: { in: events } } })
  await db.events.deleteMany({ where: { id: { in: events } } })
  await db.profiles.deleteMany({ where: { id: { in: users } } })
  await db.user.deleteMany({ where: { id: { in: users } } })
  await gl.cleanupWorld()
  await closeDb()
})

const minutes = (n: number) => n * 60_000
const later = (mins: number) => new Date(Date.now() + minutes(mins))

async function liveEvent() {
  const owner = await makeUser(testId("wf_own"), "organizer")
  users.push(owner)
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("wf"),
      title: "Weak fix fixture",
      description: "integration fixture",
      start_time: new Date(now - minutes(30)),
      end_time: new Date(now + minutes(5 * 60)),
      timezone: "Asia/Kolkata",
      city: "Bengaluru",
      status: "published",
      visibility: "public",
      organizer_id: owner,
      latitude: VENUE.lat,
      longitude: VENUE.lng,
      geofence: { type: "circle", lat: VENUE.lat, lng: VENUE.lng, radius: 60, buffer: 20 },
    },
  })
  events.push(event.id)
  await db.event_occurrences.create({
    data: { event_id: event.id, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })
  return event.id
}

const post = (route: typeof checkinRoute, path: string, eventId: string, token: string, body: Record<string, unknown>) =>
  route.POST(
    new NextRequest(`http://localhost/api/mobile/events/${eventId}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ eventId }) }
  )

/** Checked in at the door, at the centre, with a good fix. */
async function guest(label: string) {
  const eventId = await liveEvent()
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  const token = signAccessToken(id, `${id}@itest.invalid`)
  const res = await post(checkinRoute, "checkin", eventId, token, { latitude: VENUE.lat, longitude: VENUE.lng, deviceInfo: { gpsAccuracy: GOOD } })
  expect(res.status).toBe(200)
  const ping = async (at: { lat: number; lng: number }, accuracy: number) => {
    const r = await post(presenceRoute as unknown as typeof checkinRoute, "presence", eventId, token, { latitude: at.lat, longitude: at.lng, accuracy })
    return (await r.json()).data as { status: string; reason?: string }
  }
  /** Any body, as sent: the heartbeat is `{ heartbeat: true }` with no coordinates (SCRUM-1579). */
  const send = async (body: Record<string, unknown>) => {
    const r = await post(presenceRoute as unknown as typeof checkinRoute, "presence", eventId, token, body)
    return { status: r.status, json: await r.json() }
  }
  const beat = async () => (await send({ heartbeat: true })).json.data as { status: string; reason?: string }
  const row = () =>
    db.event_check_ins.findFirstOrThrow({
      where: { event_id: eventId, user_id: id },
      select: { id: true, status: true, left_area_at: true, last_seen_at: true },
    })
  /** Move the stored readings back, as if they had been taken `mins` ago. */
  const shift = async (fields: { left_area_at?: number; last_seen_at?: number }) => {
    const { id: rowId } = await row()
    await db.event_check_ins.update({
      where: { id: rowId },
      data: Object.fromEntries(Object.entries(fields).map(([k, m]) => [k, new Date(Date.now() - minutes(m))])),
    })
  }
  return { id, eventId, token, ping, send, beat, row, shift }
}

describe("a weak fix (worse than the door accepts) never starts or advances the outside clock", () => {
  it("leaves left_area_at alone and answers unknown (last_seen_at unmoved here only because the 5-minute write throttle holds it)", async () => {
    const g = await guest("wf-weak")
    const before = await g.row()
    const res = await g.ping(OUTSIDE, WEAK)
    expect(res.status).toBe("unknown")
    const after = await g.row()
    expect(after.left_area_at).toBeNull()
    expect(after.last_seen_at).toEqual(before.last_seen_at)
  })

  it("with no outside reading on record, moves last_seen_at so the guest stays here now, and checks nobody out (D-065)", async () => {
    const g = await guest("wf-weak-here")
    // Silent past the here-now window (and the write throttle): only a blurry fix indoors from here on.
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    expect((await hereNowFor(g.eventId)).hereCount).toBe(0)
    expect((await g.ping(OUTSIDE, WEAK)).status).toBe("unknown")
    const after = await g.row()
    expect(after.left_area_at).toBeNull()
    expect(Date.now() - after.last_seen_at!.getTime()).toBeLessThan(60_000)
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
    await sweepPresence(later(1))
    expect((await g.row()).status).toBe("checked_in")
  })

  it("does not stand in for the second outside reading after a lone good one", async () => {
    const g = await guest("wf-weak-second")
    expect((await g.ping(OUTSIDE, GOOD)).status).toBe("outside")
    await g.shift({ left_area_at: CONFIRMED_WINDOW_MINUTES + 1, last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    const shifted = await g.row()
    // Pocketed indoors: blurry fixes only from here on. Past the write throttle, so the route writes this one.
    expect((await g.ping(OUTSIDE, WEAK)).status).toBe("unknown")
    // The check-in's last_seen_at must not move (it would pass for the second outside reading)...
    expect((await g.row()).last_seen_at).toEqual(shifted.last_seen_at)
    // ...so after an outside reading weak fixes do not keep a silent guest here now (the accepted hole, D-065).
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 0, hereConfirmed: 0, earlierCount: 1 })
    // ...while the session's heartbeat does: the phone is alive.
    const session = await db.presence_sessions.findFirstOrThrow({ where: { event_id: g.eventId, departed_at: null }, select: { last_seen_at: true } })
    expect(Date.now() - session.last_seen_at!.getTime()).toBeLessThan(60_000)
    await sweepPresence(later(1))
    expect((await g.row()).status).toBe("checked_in")
  })
})

describe("here now through the real door and the real ping (D-065)", () => {
  it("a good ping from inside returns a guest silent for 31 minutes", async () => {
    const g = await guest("hn-good-back")
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 0, hereConfirmed: 0, earlierCount: 1 })
    expect((await g.ping(VENUE, GOOD)).status).toBe("inside")
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
  })

  it("a check-in stamps last_seen_at, and so does a check-in again after a checkout", async () => {
    const g = await guest("hn-again")
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
    const out = await post(checkoutRoute as unknown as typeof checkinRoute, "checkout", g.eventId, g.token, {})
    expect(out.status).toBe(200)
    await g.shift({ last_seen_at: 120 })
    const back = await post(checkinRoute, "checkin", g.eventId, g.token, { latitude: VENUE.lat, longitude: VENUE.lng, deviceInfo: { gpsAccuracy: GOOD } })
    expect(back.status).toBe(200)
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
  })
})

describe("a ping with no coordinates is a heartbeat, judged as silence (SCRUM-1579)", () => {
  it("returns a guest silent for 31 minutes to here now, answers as a weak fix does, and starts no clock", async () => {
    const g = await guest("hb-back")
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 0, hereConfirmed: 0, earlierCount: 1 })
    const res = await g.send({ heartbeat: true })
    expect(res.status).toBe(200)
    expect(res.json.data).toEqual({
      status: "unknown",
      reason: "no_signal",
      shortfallMetres: null,
      graceEndsAt: null,
      expiresAt: null,
      nextPingInSeconds: 300,
    })
    const after = await g.row()
    expect(after.left_area_at).toBeNull()
    expect(Date.now() - after.last_seen_at!.getTime()).toBeLessThan(60_000)
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
    await sweepPresence(later(1))
    expect(await g.row()).toMatchObject({ status: "checked_in", left_area_at: null })
  })

  it("inside the 5-minute write throttle writes nothing", async () => {
    const g = await guest("hb-throttle")
    const before = await g.row()
    expect((await g.beat()).status).toBe("unknown")
    expect(await g.row()).toEqual(before)
  })

  it("never stamps last_seen_at once an outside reading is on record, even when the clock is already running", async () => {
    const g = await guest("hb-out")
    expect((await g.ping(OUTSIDE, GOOD)).status).toBe("outside")
    // Out twice, a grace apart, 17 minutes ago: the departure clock runs, the allowance has not passed.
    await g.shift({ left_area_at: 17, last_seen_at: 17 - DEPARTURE_GRACE_MINUTES - 1 })
    const before = await g.row()
    expect(await g.beat()).toMatchObject({ status: "outside", reason: "grace_expired" })
    expect(await g.row()).toEqual(before)
  })

  it("closes an out-twice guest past the allowance exactly as the sweeper would", async () => {
    const g = await guest("hb-gone")
    await g.ping(OUTSIDE, GOOD)
    await g.shift({ left_area_at: DEPARTURE_ALLOWANCE_MINUTES + 1, last_seen_at: DEPARTURE_ALLOWANCE_MINUTES + 1 - DEPARTURE_GRACE_MINUTES - 1 })
    expect(await g.beat()).toEqual({ status: "checked_out", reason: "left_area" })
    expect((await g.row()).status).toBe("checked_out")
  })

  it("from a checked-out guest changes nothing", async () => {
    const g = await guest("hb-left")
    const out = await post(checkoutRoute as unknown as typeof checkinRoute, "checkout", g.eventId, g.token, {})
    expect(out.status).toBe(200)
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    const before = await g.row()
    expect(await g.beat()).toEqual({ status: "not_checked_in" })
    expect(await g.row()).toEqual(before)
  })

  it("is only the literal flag with no coordinates: {}, a half body and a string flag stay 400, and coordinates win over the flag", async () => {
    const g = await guest("hb-shape")
    const required = { status: 400, error: "latitude and longitude are required" }
    for (const body of [{}, { latitude: VENUE.lat }, { heartbeat: "true" }, { heartbeat: true, latitude: VENUE.lat }, { latitude: "12.9", longitude: "77.6" }]) {
      const res = await g.send(body)
      expect({ status: res.status, error: res.json.error }).toEqual(required)
    }
    // Both numbers: a normal ping, judged by its fix.
    const fix = await g.send({ heartbeat: true, latitude: OUTSIDE.lat, longitude: OUTSIDE.lng, accuracy: GOOD })
    expect(fix.json.data).toMatchObject({ status: "outside", reason: "left_area" })
    expect((await g.row()).left_area_at).not.toBeNull()
  })

  it("at an event whose fence was removed after doors, a heartbeat and a ping both keep the guest here (no_geofence)", async () => {
    const g = await guest("hb-nofence")
    await db.events.update({ where: { id: g.eventId }, data: { geofence: Prisma.DbNull, latitude: null, longitude: null } })
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    expect(await g.beat()).toEqual({ status: "inside", reason: "no_geofence" })
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    expect(await g.ping(VENUE, GOOD)).toEqual({ status: "inside", reason: "no_geofence" })
    expect(await hereNowFor(g.eventId)).toEqual({ hereCount: 1, hereConfirmed: 1, earlierCount: 0 })
    expect((await g.row()).left_area_at).toBeNull()
  })
})

describe("a heartbeat on the paths the #1206 review found untested (SCRUM-1579, L4)", () => {
  const sessionSeen = (g: { id: string; eventId: string }) =>
    db.presence_sessions.findFirstOrThrow({ where: { event_id: g.eventId, user_id: g.id, departed_at: null }, select: { last_seen_at: true } })
  // The door writes the session without awaiting it: wait for it, or a late write would pass for the heartbeat's.
  const ageSession = async (g: { id: string; eventId: string }) => {
    await gl.openSessionOf(g.eventId, g.id)
    await db.presence_sessions.updateMany({
      where: { event_id: g.eventId, user_id: g.id, departed_at: null },
      data: { last_seen_at: new Date(Date.now() - minutes(CONFIRMED_WINDOW_MINUTES + 1)) },
    })
  }

  it("moves the presence session's last_seen_at, also when left_area_at holds the check-in's still", async () => {
    const g = await guest("hb-session")
    // No outside reading on record: both move.
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    await ageSession(g)
    expect((await g.beat()).status).toBe("unknown")
    expect(Date.now() - (await sessionSeen(g)).last_seen_at!.getTime()).toBeLessThan(60_000)
    expect(Date.now() - (await g.row()).last_seen_at!.getTime()).toBeLessThan(60_000)
    // One outside reading on record: the check-in's stays put, the session's still moves (the phone is alive).
    expect((await g.ping(OUTSIDE, GOOD)).status).toBe("outside")
    await g.shift({ left_area_at: CONFIRMED_WINDOW_MINUTES + 1, last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    await ageSession(g)
    const held = await g.row()
    await g.beat()
    expect((await g.row()).last_seen_at).toEqual(held.last_seen_at)
    expect(Date.now() - (await sessionSeen(g)).last_seen_at!.getTime()).toBeLessThan(60_000)
  })

  it("closes the check-in once the occurrence ended more than 60 minutes ago (occurrence_ended)", async () => {
    const g = await guest("hb-ended")
    const now = Date.now()
    await db.event_occurrences.updateMany({
      where: { event_id: g.eventId },
      data: { start_time: new Date(now - minutes(5 * 60)), end_time: new Date(now - minutes(61)) },
    })
    expect(await g.beat()).toEqual({ status: "checked_out", reason: "occurrence_ended" })
    expect((await g.row()).status).toBe("checked_out")
    expect(await db.presence_sessions.count({ where: { event_id: g.eventId, user_id: g.id, departed_at: { not: null } } })).toBe(1)
  })

  it("from an attendee at a venue day never carries the Go Live window on, where an inside ping does", async () => {
    const v = await gl.venue()
    const me = await gl.person("hb-day")
    const { json } = await gl.goLive(me.token, v, { stay: true })
    const dayId = json.data.venueDayId as string
    expect((await gl.checkInOf(dayId, me.id)).kind).toBe("attendee")
    const ending = new Date(Date.now() + minutes(2))
    await db.event_check_ins.updateMany({ where: { event_id: dayId, user_id: me.id }, data: { expires_at: ending } })
    const presence = (body: object) =>
      gl.routes.presence.POST(gl.req(`/api/mobile/events/${dayId}/presence`, me.token, "POST", body), gl.eventParams(dayId))

    const beat = await presence({ heartbeat: true })
    expect(beat.status).toBe(200)
    expect((await beat.json()).data).toMatchObject({ status: "unknown", reason: "no_signal", expiresAt: ending.toISOString() })
    expect((await gl.checkInOf(dayId, me.id)).expires_at).toEqual(ending)

    // The control: the same window, an inside ping, carried on.
    await presence({ ...gl.INSIDE, accuracy: GOOD })
    expect((await gl.checkInOf(dayId, me.id)).expires_at!.getTime() - Date.now()).toBeGreaterThan(minutes(15))
  })

  it("from a review account at a review_demo event is not judged at the fence centre and records no bypass", async () => {
    const g = await guest("hb-review")
    await db.events.update({ where: { id: g.eventId }, data: { review_demo: true } })
    await g.shift({ last_seen_at: CONFIRMED_WINDOW_MINUTES + 1 })
    // Not called through: the real one writes an audit row after the response, past any cleanup.
    const bypass = jest.spyOn(reviewAccounts, "recordReviewBypass").mockImplementation(() => undefined)
    process.env.REVIEW_ACCOUNT_IDS = g.id
    try {
      expect(await g.beat()).toMatchObject({ status: "unknown", reason: "no_signal" })
      expect(bypass).not.toHaveBeenCalled()
      // The control: a ping from 500 m out is judged at the centre for this account, and recorded.
      expect(await g.ping(OUTSIDE, GOOD)).toMatchObject({ status: "inside", reason: "inside" })
      expect(bypass).toHaveBeenCalledWith(g.id, "geofence", { eventId: g.eventId, at: "presence" })
    } finally {
      delete process.env.REVIEW_ACCOUNT_IDS
      bypass.mockRestore()
    }
  })
})

describe("one outside reading alone never checks anyone out", () => {
  it("survives 25 minutes of silence after a single good outside reading", async () => {
    const g = await guest("wf-lone")
    expect((await g.ping(OUTSIDE, GOOD)).status).toBe("outside")
    expect((await g.row()).left_area_at).not.toBeNull()
    await sweepPresence(later(DEPARTURE_ALLOWANCE_MINUTES + 5))
    expect((await g.row()).status).toBe("checked_in")
  })

  it("an inside reading clears the clock", async () => {
    const g = await guest("wf-back")
    await g.ping(OUTSIDE, GOOD)
    expect((await g.ping(VENUE, GOOD)).status).toBe("inside")
    expect((await g.row()).left_area_at).toBeNull()
  })
})

describe("a guest who really left is still checked out", () => {
  it("by the sweeper, after two good outside readings a grace period apart and 20 minutes", async () => {
    const g = await guest("wf-gone-sweep")
    await g.ping(OUTSIDE, GOOD)
    // First reading 25 min ago, second 13 min ago (the 5-minute write throttle stores it).
    await g.shift({ left_area_at: 25, last_seen_at: 25 - DEPARTURE_GRACE_MINUTES - 2 })
    await sweepPresence()
    const r = await g.row()
    expect(r.status).toBe("checked_out")
  })

  it("by the ping itself, when the second good outside reading comes 20+ minutes after the first", async () => {
    const g = await guest("wf-gone-ping")
    await g.ping(OUTSIDE, GOOD)
    await g.shift({ left_area_at: DEPARTURE_ALLOWANCE_MINUTES + 1, last_seen_at: DEPARTURE_ALLOWANCE_MINUTES + 1 })
    expect((await g.ping(OUTSIDE, GOOD)).status).toBe("checked_out")
  })
})

describe("the door is unchanged", () => {
  it("still refuses a fix worse than its limit", async () => {
    const eventId = await liveEvent()
    const id = await makeUser(testId("wf-door"))
    users.push(id)
    await onboard(id)
    const token = signAccessToken(id, `${id}@itest.invalid`)
    const res = await post(checkinRoute, "checkin", eventId, token, {
      latitude: VENUE.lat,
      longitude: VENUE.lng,
      deviceInfo: { gpsAccuracy: MAX_GPS_ACCURACY_METERS + 1 },
    })
    expect(res.status).toBe(400)
    expect(JSON.stringify(await res.json())).toMatch(/GPS signal is too weak/)
  })
})
