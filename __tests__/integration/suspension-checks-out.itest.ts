/**
 * SCRUM-1808. Suspending somebody also checks them out of the event or venue
 * they are in, with the decision, and the room hears it once the decision has
 * committed. Before, their row stayed open: they were counted and listed as
 * inside until the day was over. Driven through the real moderation action, the
 * real socket server over a fake `io`, and the rows read back.
 */
process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
let session: { user: { id: string; role: "app_admin" } } | null = null
jest.mock("@/lib/auth", () => ({ getAuth: async () => (session?.user ? { ...session, user: { signedInAt: Date.now(), ...session.user } } : session) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { resolveReport } from "@/app/dashboard/moderation/reports/actions"
import { recentlyBlocked } from "@/lib/account-blocklist"
import { trackArrival } from "@/lib/arrivals-in-flight"
import { setOrganisationStatus } from "@/lib/onboarding-actions"
import * as push from "@/lib/push-notifications"
import { applySuspension, liftSuspension } from "@/lib/suspension"

import { checkInOf, cleanupWorld, goLive, openSessionOf, person, sessionOf, until, venue } from "./go-live-world"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, putInRoom, refusingWrites, testId } from "./helpers"

const MINUTE = 60_000
const users: string[] = []
const events: string[] = []
const orgs: string[] = []
let admin = ""

/** What the socket server was asked for, in order: `to` is one person for a copy of their own, else the room. */
let heard: { to: string; what: string; payload?: Record<string, unknown> }[] = []

/** A fake `io` with one socket for each of `inside` in every event's room. */
function listen(...inside: string[]) {
  const hear = (to: string, what: string, payload?: Record<string, unknown>) => void heard.push({ to, what, payload })
  const target = (room: string) => ({
    fetchSockets: async () =>
      room.startsWith("event:") && !room.startsWith("event:room:")
        ? inside.map((userId) => ({ id: `sock-${userId}`, data: { userId }, emit: (what: string, payload: Record<string, unknown>) => hear(userId, what, payload), leave: () => undefined }))
        : [],
    except: () => target(room),
    emit: (what: string, payload: Record<string, unknown>) => hear(room, what, payload),
    socketsLeave: () => hear(room, "socketsLeave"),
    disconnectSockets: () => hear(room, "disconnect"),
  })
  ;(globalThis as { __blendnSocketIo?: unknown }).__blendnSocketIo = { in: target, to: target }
}

const departures = () => heard.filter((h) => h.what === "event:checkout")
/** Long enough for an emit nobody waits for to have been made. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 300))

beforeAll(async () => {
  admin = await makeUser("sco_admin", "app_admin")
  users.push(admin)
  session = { user: { id: admin, role: "app_admin" } }
})

beforeEach(() => {
  heard = []
})

afterEach(() => {
  delete (globalThis as { __blendnSocketIo?: unknown }).__blendnSocketIo
})

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: admin } })
  await db.user_reports.deleteMany({ where: { reporter_id: { in: users } } })
  await db.notifications.deleteMany({ where: { user_id: { in: users } } })
  await cleanupWorld()
  await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

async function reportOn(reported: string) {
  const reporter = await makeUser(testId("sco_reporter"))
  users.push(reporter)
  return (await db.user_reports.create({ data: { reporter_id: reporter, reported_id: reported, reason: "harassment", status: "pending" } })).id
}

/** `guest` and `viewer` in an event's room since an hour ago, and a report about `guest` waiting. */
async function atAnEvent(arrived = new Date(Date.now() - 60 * MINUTE)) {
  const [host, guest, viewer] = [await makeUser(testId("sco_host"), "organizer"), await makeUser(testId("sco_guest")), await makeUser(testId("sco_viewer"))]
  users.push(host, guest, viewer)
  const eventId = await makeEvent(host)
  events.push(eventId)
  const occurrenceId = await occurrenceOf(eventId)
  await putInRoom({ eventId, occurrenceId, userId: guest, at: arrived })
  await putInRoom({ eventId, occurrenceId, userId: viewer })
  await db.chat_groups.create({
    data: { event_id: eventId, name: "room", status: "active", members: { create: { user_id: guest, anonymous_name: testId("Heron"), status: "active" } } },
  })
  return { eventId, guest, viewer, report: await reportOn(guest) }
}

it("checks them out of the event they are at, as leaving does, and bans them from its room", async () => {
  const { eventId, guest, report } = await atAnEvent()

  await resolveReport("user", report, "suspend")

  const row = await checkInOf(eventId, guest)
  expect(row.status).toBe("checked_out")
  expect(await sessionOf(eventId, guest)).toMatchObject({ departed_at: row.check_out_time, departed_source: "user" })
  expect(await db.chat_group_members.findFirstOrThrow({ where: { user_id: guest } })).toMatchObject({
    status: "banned",
    banned_by: null,
    last_allowed_at: row.check_out_time,
  })
})

it("ends a Go Live at a venue too, and closes their sockets before anything is told", async () => {
  const guest = await person("sco_live")
  const dayId = (await goLive(guest.token, await venue())).json.data.venueDayId as string
  await openSessionOf(dayId, guest.id)
  listen()

  await resolveReport("user", await reportOn(guest.id), "suspend")

  expect((await checkInOf(dayId, guest.id)).status).toBe("checked_out")
  expect((await sessionOf(dayId, guest.id)).departed_source).toBe("user")
  expect(heard.filter((h) => h.to === `user:${guest.id}`).map((h) => h.what)).toEqual(["disconnect", "live:ended", "socketsLeave"])
})

it("tells the room once, with the count without them", async () => {
  const { eventId, viewer, report } = await atAnEvent()
  listen(viewer)

  await resolveReport("user", report, "suspend")

  await until(async () => departures().length, (n) => n > 0)
  await quiet()
  expect(departures()).toEqual([{ to: viewer, what: "event:checkout", payload: expect.objectContaining({ eventId, hereCount: 1 }) }])
})

it("leaves them where they are, and tells nobody, when the decision cannot be recorded; the next try does it all", async () => {
  const { eventId, guest, viewer, report } = await atAnEvent()
  listen(viewer)

  await refusingWrites("audit_logs", "INSERT", `NEW.resource_id = '${report}'`, async () => {
    await expect(resolveReport("user", report, "suspend")).rejects.toThrow()
  })
  await quiet()

  expect((await checkInOf(eventId, guest)).status).toBe("checked_in")
  expect((await sessionOf(eventId, guest)).departed_at).toBeNull()
  expect((await db.user.findUniqueOrThrow({ where: { id: guest } })).suspended_at).toBeNull()
  expect(heard).toEqual([])

  await resolveReport("user", report, "suspend")
  expect((await checkInOf(eventId, guest)).status).toBe("checked_out")
})

it("suspends somebody whose arrival is stamped by a clock ahead of this one", async () => {
  const { eventId, guest, report } = await atAnEvent(new Date(Date.now() + MINUTE))

  await expect(resolveReport("user", report, "suspend")).resolves.toBeUndefined()

  const visit = await sessionOf(eventId, guest)
  expect(visit.departed_at).toEqual(visit.arrived_at)
})

it("does not put them back when it is lifted: they are in again when they check in again", async () => {
  const guest = await person("sco_back")
  const place = await venue()
  const dayId = (await goLive(guest.token, place)).json.data.venueDayId as string
  await openSessionOf(dayId, guest.id)

  await db.$transaction((tx) => applySuspension(tx, guest.id, admin))
  await db.$transaction((tx) => liftSuspension(tx, guest.id))
  expect((await checkInOf(dayId, guest.id)).status).toBe("checked_out")

  expect((await goLive(guest.token, place)).status).toBe(200)
  expect((await checkInOf(dayId, guest.id)).status).toBe("checked_in")
  expect((await db.chat_group_members.findFirstOrThrow({ where: { user_id: guest.id } })).status).toBe("active")
})

it("keeps the check-out of somebody who had already left, and the room hears nothing", async () => {
  const { eventId, guest, viewer, report } = await atAnEvent()
  const left = new Date(Date.now() - 20 * MINUTE)
  await db.event_check_ins.updateMany({ where: { event_id: eventId, user_id: guest }, data: { status: "checked_out", check_out_time: left } })
  await db.presence_sessions.updateMany({ where: { event_id: eventId, user_id: guest }, data: { departed_at: left, departed_source: "user" } })
  listen(viewer)

  await resolveReport("user", report, "suspend")
  await quiet()

  expect((await db.user.findUniqueOrThrow({ where: { id: guest } })).suspended_at).not.toBeNull()
  expect((await checkInOf(eventId, guest)).check_out_time).toEqual(left)
  expect(departures()).toEqual([])
})

it("ends their access at once, before the room or the person who reported them is told", async () => {
  const { eventId, guest, report } = await atAnEvent()
  const blocked = () => recentlyBlocked(guest, Math.floor(Date.now() / 1000))
  // Read now and good for 30 s, so the answer below is what the action said and not a fresh read of the database.
  expect(await blocked()).toBe(false)
  ;(globalThis as typeof globalThis & { __blendnBlocklist: { fetchedAt: number } }).__blendnBlocklist.fetchedAt = Date.now()
  let arrive = () => {}
  let answer = () => {}
  // Both waits are held: the room's, for the broadcast of their arrival (2 s at most), and the reporter's push.
  void trackArrival(eventId, guest, new Promise<void>((resolve) => (arrive = resolve)))
  const pushed = jest.spyOn(push, "notifyReportActioned").mockReturnValueOnce(new Promise((resolve) => (answer = () => resolve(true))))

  const decision = resolveReport("user", report, "suspend")
  try {
    await until(async () => (await db.user_reports.findUniqueOrThrow({ where: { id: report } })).status, (status) => status === "resolved")
    expect(await until(blocked, Boolean, 1_000)).toBe(true)
  } finally {
    arrive()
    answer()
    await decision
    pushed.mockRestore()
  }
})

it("suspending an organisation checks nobody out: neither its people nor its guests", async () => {
  const { eventId, guest, viewer: owner } = await atAnEvent()
  const org = await db.organisations.create({ data: { display_name: testId("Org"), status: "verified", members: { create: { user_id: owner, role: "owner" } } } })
  orgs.push(org.id)
  await db.events.update({ where: { id: eventId }, data: { organizer_org_id: org.id } })
  listen(owner)

  await setOrganisationStatus(org.id, "suspended", "Repeated safety reports at their events.")
  await quiet()

  expect((await db.events.findUniqueOrThrow({ where: { id: eventId } })).status).toBe("draft")
  expect((await checkInOf(eventId, guest)).status).toBe("checked_in")
  expect((await checkInOf(eventId, owner)).status).toBe("checked_in")
  expect(departures()).toEqual([])
})
