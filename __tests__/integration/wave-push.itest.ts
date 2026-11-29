import { NextRequest } from "next/server"

/*
 * A wave pushes the person waved at (SCRUM-1527, register D-060), through the real route on a db:migrate database:
 * one bell row of kind `wave` and one Expo message, naming nobody, opening the event's room on installed builds; none
 * for somebody not inside, blocked, or with waves switched off; three an hour, the fourth wave stored and listed but
 * pushing nothing; a wave back that makes a match is the match's push alone. Every count reads only this file's people.
 *
 * Expo's client is mocked (a synthetic token would answer DeviceNotRegistered). The push is fire and forget, so each
 * case awaits what the route started (`settled`).
 */
const sent = jest.fn(async (msgs: Array<Record<string, unknown>>) => msgs.map(() => ({ status: "ok", id: "ticket" })))
jest.mock("expo-server-sdk", () => {
  class Expo {
    static isExpoPushToken(t: string) {
      return t.startsWith("ExponentPushToken[")
    }
    chunkPushNotifications(m: unknown[]) {
      return [m]
    }
    sendPushNotificationsAsync(chunk: Array<Record<string, unknown>>) {
      return sent(chunk)
    }
  }
  return { Expo }
})
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-wave-push-secret-of-32-characters!"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { logger } from "@/lib/logger"
import { signAccessToken } from "@/lib/mobile-auth"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { roomHandle } from "@/lib/room-handle"
import * as wavePush from "@/lib/wave-push"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, onboard, putInRoom, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const wavesRoute = require("@/app/api/mobile/events/[eventId]/waves/route") as typeof import("@/app/api/mobile/events/[eventId]/waves/route")
const bellRoute = require("@/app/api/mobile/notifications/route") as typeof import("@/app/api/mobile/notifications/route")
const prefsRoute = require("@/app/api/mobile/me/notification-preferences/route") as typeof import("@/app/api/mobile/me/notification-preferences/route")
/* eslint-enable @typescript-eslint/no-require-imports */

type Handler = (req: NextRequest, ctx: { params: Promise<never> }) => Promise<Response>
interface Person {
  id: string
  token: string
  pseudonym: string
}

const MONTH_AGO = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
const users: string[] = []
const events: string[] = []
let eventId: string
let eventTitle: string
let occurrenceId: string
let groupId: string

const notifyWave = jest.spyOn(wavePush, "notifyWave")

async function person(label: string): Promise<Person> {
  const id = await makeUser(label)
  users.push(id)
  await onboard(id)
  await db.user.update({ where: { id }, data: { createdAt: MONTH_AGO } })
  const pseudonym = testId(`Zq ${label}`)
  await db.chat_group_members.create({ data: { chat_group_id: groupId, user_id: id, anonymous_name: pseudonym } })
  await putInRoom({ eventId, occurrenceId, userId: id })
  await db.push_tokens.create({ data: { user_id: id, token: `ExponentPushToken[itest-${id}]`, platform: "ios" } })
  return { id, token: signAccessToken(id, `${id}@itest.invalid`), pseudonym }
}

async function wave(from: Person, to: Person) {
  const res = await (wavesRoute.POST as unknown as Handler)(
    new NextRequest(`http://localhost/api/mobile/events/${eventId}/waves`, {
      method: "POST",
      headers: { authorization: `Bearer ${from.token}`, "content-type": "application/json" },
      body: JSON.stringify({ toUserId: roomHandle(eventId, to.id) }),
    }),
    { params: Promise.resolve({ eventId }) as Promise<never> }
  )
  // The push the route started, finished: the route never awaits it.
  await Promise.all(notifyWave.mock.results.map((r) => r.value))
  return res.status
}

const waveRows = (p: Pick<Person, "id">) =>
  db.notifications.findMany({ where: { user_id: p.id, kind: "wave" }, select: { title: true, body: true, data: true, held_until: true } })
const pushesTo = (p: Pick<Person, "id">) => sent.mock.calls.flatMap(([msgs]) => msgs).filter((m) => m.to === `ExponentPushToken[itest-${p.id}]`)
const leave = (p: Person) =>
  db.event_check_ins.updateMany({ where: { event_id: eventId, user_id: p.id }, data: { status: "checked_out", check_out_time: new Date() } })

beforeAll(async () => {
  const host = await makeUser("wp-host", "organizer")
  users.push(host)
  eventId = await makeEvent(host)
  events.push(eventId)
  eventTitle = (await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { title: true } })).title
  occurrenceId = await occurrenceOf(eventId)
  groupId = (await db.chat_groups.create({ data: { event_id: eventId, name: "room" }, select: { id: true } })).id
}, 30_000)

beforeEach(() => {
  resetMemoryStore()
  sent.mockClear()
  notifyWave.mockClear()
})

afterAll(async () => {
  await db.event_waves.deleteMany({ where: { OR: [{ from_id: { in: users } }, { to_id: { in: users } }] } })
  await db.event_likes.deleteMany({ where: { OR: [{ liker_id: { in: users } }, { liked_id: { in: users } }] } })
  await db.blocked_users.deleteMany({ where: { OR: [{ blocker_id: { in: users } }, { blocked_id: { in: users } }] } })
  await db.notifications.deleteMany({ where: { user_id: { in: users } } })
  await db.push_tokens.deleteMany({ where: { user_id: { in: users } } })
  await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await closeDb()
})

describe("the migrations", () => {
  it("add the `wave` kind and profiles.push_waves, NOT NULL default true", async () => {
    const kinds = await db.$queryRaw<Array<{ k: string }>>`SELECT unnest(enum_range(NULL::notification_kind))::text AS k`
    expect(kinds.map((r) => r.k)).toContain("wave")
    const [column] = await db.$queryRaw<Array<{ data_type: string; is_nullable: string; column_default: string }>>`
      SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'profiles' AND column_name = 'push_waves'`
    expect(column).toEqual({ data_type: "boolean", is_nullable: "NO", column_default: "true" })
  })
})

describe("a wave between two people inside", () => {
  it("writes one bell row and one push to the person waved at, naming nobody, opening the room", async () => {
    const ana = await person("wp-ana")
    const ben = await person("wp-ben")
    expect(await wave(ana, ben)).toBe(200)

    const sentence = `Someone at ${eventTitle} waved at you`
    expect(await waveRows(ben)).toEqual([{ title: eventTitle, body: sentence, data: { type: "wave", eventId, chatGroupId: groupId }, held_until: null }])
    expect(await waveRows(ana)).toEqual([])

    const [push, ...more] = pushesTo(ben)
    expect(more).toEqual([])
    expect(pushesTo(ana)).toEqual([])
    expect(push).toMatchObject({
      title: eventTitle,
      body: sentence,
      sound: "default",
      channelId: "messages",
      data: { type: "group_message", kind: "wave", eventId, chatGroupId: groupId, notificationId: expect.any(String) },
    })
    expect(Object.keys(push.data as object).sort()).toEqual(["chatGroupId", "eventId", "kind", "notificationId", "type"])
    // Nothing of the sender anywhere in what reaches the phone: id, room handle, pseudonym, name.
    const wire = JSON.stringify(push)
    for (const leak of [ana.id, roomHandle(eventId, ana.id), ana.pseudonym, "Test wp-ana"]) expect(wire).not.toContain(leak)
  })

  it("the bell serves the row as its room, titled with the sentence, for an installed build", async () => {
    const cy = await person("wp-cy")
    const di = await person("wp-di")
    await wave(cy, di)
    const res = await (bellRoute.GET as unknown as (r: NextRequest) => Promise<Response>)(
      new NextRequest("http://localhost/api/mobile/notifications", { headers: { authorization: `Bearer ${di.token}` } })
    )
    const [row] = (await res.json()).data.notifications
    expect(row).toMatchObject({ kind: "wave", title: `Someone at ${eventTitle} waved at you`, data: { type: "group_message", kind: "wave", eventId, chatGroupId: groupId } })
  })
})

describe("no push", () => {
  it("to somebody who has left: the wave is refused and nothing is written", async () => {
    const ed = await person("wp-ed")
    const flo = await person("wp-flo")
    await leave(flo)
    expect(await wave(ed, flo)).toBe(403)
    expect(await waveRows(flo)).toEqual([])
    expect(pushesTo(flo)).toEqual([])
  })

  it("to a suspended recipient: refused as not here, nothing written", async () => {
    const nia = await person("wp-nia")
    const oz = await person("wp-oz")
    await db.user.update({ where: { id: oz.id }, data: { suspended_at: new Date() } })
    expect(await wave(nia, oz)).toBe(403)
    expect(await waveRows(oz)).toEqual([])
    expect(pushesTo(oz)).toEqual([])
  })

  it("across a block, either way", async () => {
    const gil = await person("wp-gil")
    const hal = await person("wp-hal")
    await db.blocked_users.create({ data: { blocker_id: hal.id, blocked_id: gil.id } })
    expect(await wave(gil, hal)).toBe(403)
    expect(await waveRows(hal)).toEqual([])
    expect(pushesTo(hal)).toEqual([])
  })

  it("to somebody who switched waves off in settings: the wave stands, no row and no push", async () => {
    const ivy = await person("wp-ivy")
    const jo = await person("wp-jo")
    const off = await prefsRoute.PUT(
      new NextRequest("http://localhost/api/mobile/me/notification-preferences", {
        method: "PUT",
        headers: { authorization: `Bearer ${jo.token}`, "content-type": "application/json" },
        body: JSON.stringify({ waves: false }),
      })
    )
    expect((await off.json()).data).toEqual({ matches: true, crew: true, night: true, waves: false })
    expect(await wave(ivy, jo)).toBe(200)
    expect(await db.event_waves.count({ where: { event_id: eventId, from_id: ivy.id, to_id: jo.id } })).toBe(1)
    expect(await waveRows(jo)).toEqual([])
    expect(pushesTo(jo)).toEqual([])
  })

  it("for a wave back that makes a match: the match's push only", async () => {
    const kai = await person("wp-kai")
    const lu = await person("wp-lu")
    await wave(kai, lu)
    sent.mockClear()
    expect(await wave(lu, kai)).toBe(200)
    expect(await waveRows(kai)).toEqual([])
    // The match's push is fire and forget inside `openIfMutual`: wait for it, up to two seconds.
    for (let i = 0; i < 40 && pushesTo(kai).length === 0; i++) await new Promise((r) => setTimeout(r, 50))
    expect(pushesTo(kai).map((m) => (m.data as { type: string }).type)).toEqual(["match"])
  })
})

describe("three an hour per recipient", () => {
  it("the fourth wave is stored and listed but pushes nothing, and one line says it was capped", async () => {
    const mo = await person("wp-mo")
    const senders = await Promise.all(["wp-s1", "wp-s2", "wp-s3", "wp-s4"].map(person))
    const info = jest.spyOn(logger, "info")
    for (const s of senders) expect(await wave(s, mo)).toBe(200)

    expect(await waveRows(mo)).toHaveLength(3)
    expect(pushesTo(mo)).toHaveLength(3)
    expect(await db.event_waves.count({ where: { event_id: eventId, to_id: mo.id } })).toBe(4)
    expect(info.mock.calls.filter(([m]) => m === "Wave push capped")).toEqual([["Wave push capped", { eventId }]])
    info.mockRestore()

    // The hour rolls: three rows from 61 minutes ago no longer count, and the next wave pushes.
    await db.notifications.updateMany({ where: { user_id: mo.id, kind: "wave" }, data: { created_at: new Date(Date.now() - 61 * 60 * 1000) } })
    expect(await wave(await person("wp-s5"), mo)).toBe(200)
    expect(pushesTo(mo)).toHaveLength(4)
  })
})

describe("where it lands", () => {
  it("on a Flow 9 build, the matches channel, still opening the room", async () => {
    const pia = await person("wp-pia")
    const quin = await person("wp-quin")
    await db.push_tokens.updateMany({ where: { user_id: quin.id }, data: { channel_set: 2 } })
    await wave(pia, quin)
    expect(pushesTo(quin)).toEqual([expect.objectContaining({ channelId: "matches", data: expect.objectContaining({ type: "group_message", chatGroupId: groupId }) })])
  })

  it("at night on the event's clock it rings at once for the checked-in recipient, while the same push to somebody out is held", async () => {
    // A zone where it is 23:00-09:00 now: these eight are never more than 5.5 h apart, and the quiet span is 10 h.
    const zones = ["Pacific/Honolulu", "America/Los_Angeles", "America/Toronto", "Europe/London", "Europe/Moscow", "Asia/Kolkata", "Asia/Tokyo", "Pacific/Auckland"]
    const hourIn = (zone: string) => Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: zone }).format(new Date()))
    const night = zones.find((z) => hourIn(z) >= 23 || hourIn(z) < 9)!
    const was = (await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { timezone: true } })).timezone
    const quietHours = process.env.PUSH_QUIET_HOURS
    delete process.env.PUSH_QUIET_HOURS
    await db.events.update({ where: { id: eventId }, data: { timezone: night } })
    try {
      const rae = await person("wp-rae")
      const sol = await person("wp-sol")
      expect(await wave(rae, sol)).toBe(200)
      expect(pushesTo(sol)).toHaveLength(1)
      expect(await waveRows(sol)).toEqual([expect.objectContaining({ held_until: null })])

      // Control: the same push to somebody with no open check-in is held to 09:00, so the case above is not vacuous.
      // Never checked in here (a check-in row for the event would exempt them too), with a device.
      const out = { id: await makeUser("wp-out") }
      users.push(out.id)
      await onboard(out.id)
      await db.push_tokens.create({ data: { user_id: out.id, token: `ExponentPushToken[itest-${out.id}]`, platform: "ios" } })
      await wavePush.notifyWave(eventId, out.id)
      expect(pushesTo(out)).toEqual([])
      expect((await waveRows(out))[0]?.held_until).toBeInstanceOf(Date)
    } finally {
      await db.events.update({ where: { id: eventId }, data: { timezone: was } })
      if (quietHours === undefined) delete process.env.PUSH_QUIET_HOURS
      else process.env.PUSH_QUIET_HOURS = quietHours
    }
  })
})
