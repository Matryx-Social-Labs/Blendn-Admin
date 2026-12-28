/*
 * An under-18 age or birth date on `PUT /profiles/:userId` locks the account
 * (SCRUM-1462, D-027): the stamp `profiles.under_18_since` is written, no birth
 * date is kept, and from then on the account is treated as every stamped
 * account is (`accountBlockReason`). This process is told at once, the
 * account's open sockets close, its open check-ins end and its push tokens go.
 * The answer is the sentence a locked account reads everywhere.
 *
 * A real Socket.io server with the app's handshake (`initSocketServer`), real
 * rows, the real profile, session and refresh routes.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
// No request scope here for `after` to run in.
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: jest.fn() }))
import { createServer } from "http"
import type { AddressInfo } from "net"
import { NextRequest } from "next/server"
import { io as connect, type Socket as ClientSocket } from "socket.io-client"

import { recentlyBlocked } from "@/lib/account-blocklist"
import { db as appDb } from "@/lib/db"
import { DOB_NOT_A_DATE, DOB_TOO_OLD, UNDER_18_ACCOUNT } from "@/lib/age"
import { signAccessToken, signRefreshToken, storeRefreshToken } from "@/lib/mobile-auth"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { initSocketServer } from "@/lib/socket-server"
import { stopSponsoredScheduler } from "@/lib/sponsored-scheduler"

import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const profileRoute = require("@/app/api/mobile/profiles/[userId]/route") as typeof import("@/app/api/mobile/profiles/[userId]/route")
const sessionRoute = require("@/app/api/mobile/auth/session/route") as typeof import("@/app/api/mobile/auth/session/route")
const refreshRoute = require("@/app/api/mobile/auth/refresh/route") as typeof import("@/app/api/mobile/auth/refresh/route")
const rsvpRoute = require("@/app/api/mobile/events/[eventId]/rsvp/route") as typeof import("@/app/api/mobile/events/[eventId]/rsvp/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const users: string[] = []
const events: string[] = []
const httpServer = createServer()
const io = initSocketServer(httpServer)
const sockets: ClientSocket[] = []

beforeAll(async () => {
  await new Promise<void>((resolve) => httpServer.listen(0, resolve))
})

afterAll(async () => {
  for (const socket of sockets) socket.close()
  stopSponsoredScheduler()
  globalThis.__blendnSocketIo = null
  await new Promise<void>((resolve) => io.close(() => resolve()))
  await db.push_tokens.deleteMany({ where: { user_id: { in: users } } })
  await db.mobile_refresh_tokens.deleteMany({ where: { user_id: { in: users } } })
  await db.profiles.deleteMany({ where: { id: { in: users } } })
  await cleanup(users, events)
  await closeDb()
})

beforeEach(async () => {
  resetMemoryStore()
  await freshBlocklist()
})

/** The blocked-accounts set read now, so the next requests are answered from it without another read. */
async function freshBlocklist() {
  const shared = globalThis as typeof globalThis & { __blendnBlocklist?: { fetchedAt: number } }
  if (shared.__blendnBlocklist) shared.__blendnBlocklist.fetchedAt = 0
  await recentlyBlocked("nobody", Math.floor(Date.now() / 1000))
}

const bornYearsAgo = (years: number) => {
  const d = new Date()
  d.setUTCFullYear(d.getUTCFullYear() - years)
  return d.toISOString().slice(0, 10)
}

async function person(label: string, profile: { age?: number | null; date_of_birth?: Date; onboarded?: boolean } = {}) {
  const id = await makeUser(testId(label))
  users.push(id)
  await db.profiles.create({ data: { id, name: label, onboarded: true, age: 30, ...profile } })
  const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  return { id, email, token: signAccessToken(id, email) }
}

const put = (id: string, token: string, body: unknown) =>
  profileRoute.PUT(
    new NextRequest(`http://localhost/api/mobile/profiles/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ userId: id }) }
  )

const session = (token: string) =>
  sessionRoute.GET(new NextRequest("http://localhost/api/mobile/auth/session", { headers: { authorization: `Bearer ${token}` } }))

const row = (id: string) =>
  db.profiles.findUniqueOrThrow({ where: { id }, select: { under_18_since: true, date_of_birth: true, age: true, onboarded: true, bio: true } })

function handshake(token: string): Promise<{ socket: ClientSocket; closed: string[] }> {
  const { port } = httpServer.address() as AddressInfo
  const socket = connect(`http://localhost:${port}`, { auth: { token }, transports: ["websocket"], reconnection: false })
  sockets.push(socket)
  const closed: string[] = []
  socket.on("disconnect", (reason) => closed.push(reason))
  return new Promise((resolve, reject) => {
    socket.on("connect", () => resolve({ socket, closed }))
    socket.on("connect_error", reject)
  })
}

async function until(done: () => boolean, ms = 3000) {
  for (let waited = 0; !done() && waited < ms; waited += 50) await new Promise((r) => setTimeout(r, 50))
}

describe("an under-18 entry", () => {
  it("is refused with the locked account's sentence, stamps the account and keeps no birth date", async () => {
    const minor = await person("u18e-dob", { onboarded: false, age: null })
    const before = Date.now()

    const res = await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(16), onboarded: true, bio: "hi" })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ success: false, error: UNDER_18_ACCOUNT, errorCode: "FORBIDDEN", reasonCode: "AGE_RESTRICTED" })
    const after = await row(minor.id)
    expect(after.under_18_since?.getTime()).toBeGreaterThanOrEqual(before - 1000)
    expect(after.date_of_birth).toBeNull()
    // Nothing else the request carried is written.
    expect(after.onboarded).toBe(false)
    expect(after.bio).toBeNull()
  })

  it("stamps an account onboarded as an adult, and clears the birth date it had", async () => {
    const adult = await person("u18e-was-adult", { date_of_birth: new Date(Date.UTC(1995, 5, 15)) })

    expect((await put(adult.id, adult.token, { dateOfBirth: bornYearsAgo(15) })).status).toBe(403)

    const after = await row(adult.id)
    expect(after.under_18_since).not.toBeNull()
    expect(after.date_of_birth).toBeNull()
    // The stamp says how old; the adult age from before is not kept beside it.
    expect(after.age).toBeNull()
  })

  it("locks an account that has no profile row yet", async () => {
    const id = await makeUser(testId("u18e-norow"))
    users.push(id)
    const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })

    expect((await put(id, signAccessToken(id, email), { age: 16 })).status).toBe(403)

    expect((await db.profiles.findUniqueOrThrow({ where: { id } })).under_18_since).not.toBeNull()
  })

  it("stamps an age under 18 as it does a birth date", async () => {
    const minor = await person("u18e-age")

    const res = await put(minor.id, minor.token, { age: 16 })

    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe(UNDER_18_ACCOUNT)
    expect((await row(minor.id)).under_18_since).not.toBeNull()
  })

  it("refuses the account's next request at once, so the adult date straight after stores nothing", async () => {
    const minor = await person("u18e-retry")
    expect((await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(16) })).status).toBe(403)
    const stamp = (await row(minor.id)).under_18_since

    // No blocklist read in between: this process was told by the route.
    expect((await session(minor.token)).status).toBe(401)
    expect((await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(25) })).status).toBe(401)
    // And no RSVP with the same token: refused, nothing written.
    const host = await makeUser(testId("u18e-retry-host"))
    users.push(host)
    const eventId = await makeEvent(host)
    events.push(eventId)
    const rsvp = await rsvpRoute.POST(
      new NextRequest(`http://localhost/api/mobile/events/${eventId}/rsvp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${minor.token}` },
        body: JSON.stringify({ status: "going" }),
      }),
      { params: Promise.resolve({ eventId }) }
    )
    expect(rsvp.status).toBe(401)
    expect(await db.event_rsvps.count({ where: { user_id: minor.id } })).toBe(0)

    const after = await row(minor.id)
    expect(after.date_of_birth).toBeNull()
    expect(after.under_18_since).toEqual(stamp)
  })

  it("leaves the refresh token working only to say the sentence: the refresh answers the lock, no new session", async () => {
    const minor = await person("u18e-refresh")
    const refreshToken = signRefreshToken(minor.id, minor.email)
    await storeRefreshToken(minor.id, refreshToken)

    expect((await put(minor.id, minor.token, { age: 17 })).status).toBe(403)

    const res = await refreshRoute.POST(
      new NextRequest("http://localhost/api/mobile/auth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": "10.15.0.1" },
        body: JSON.stringify({ refreshToken }),
      })
    )
    expect(res.status).toBe(403)
    const body = (await res.json()) as { error: string; reasonCode: string; data?: unknown }
    expect(body.error).toBe(UNDER_18_ACCOUNT)
    expect(body.reasonCode).toBe("AGE_RESTRICTED")
    expect(body.data).toBeUndefined()
  })

  it("closes the account's open socket at once and leaves a bystander connected", async () => {
    const minor = await person("u18e-socket")
    const adult = await person("u18e-bystander")
    const open = await handshake(minor.token)
    const bystander = await handshake(adult.token)

    expect((await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(16) })).status).toBe(403)

    await until(() => open.closed.length > 0, 1000)
    expect(open.closed).toEqual(["io server disconnect"])
    expect(open.socket.connected).toBe(false)
    expect(bystander.socket.connected).toBe(true)
  })

  it("ends the account's open check-in and deletes its push tokens", async () => {
    const minor = await person("u18e-checkin")
    const host = await makeUser(testId("u18e-host"))
    users.push(host)
    const eventId = await makeEvent(host)
    events.push(eventId)
    const checkIn = await db.event_check_ins.create({
      data: { user_id: minor.id, event_id: eventId, occurrence_id: await occurrenceOf(eventId), check_in_time: new Date(), status: "checked_in" },
    })
    await db.push_tokens.create({ data: { user_id: minor.id, token: `ExponentPushToken[${minor.id}]`, platform: "ios" } })
    const other = await person("u18e-other-stamped")
    await db.profiles.update({ where: { id: other.id }, data: { under_18_since: new Date() } })
    const otherCheckIn = await db.event_check_ins.create({
      data: { user_id: other.id, event_id: eventId, occurrence_id: await occurrenceOf(eventId), check_in_time: new Date(), status: "checked_in" },
    })

    expect((await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(16) })).status).toBe(403)

    expect((await db.event_check_ins.findUniqueOrThrow({ where: { id: checkIn.id } })).status).toBe("checked_out")
    expect(await db.push_tokens.count({ where: { user_id: minor.id } })).toBe(0)
    // Only this account's: another stamped account's open check-in is the script's to end.
    expect((await db.event_check_ins.findUniqueOrThrow({ where: { id: otherCheckIn.id } })).status).toBe("checked_in")
  })

  it("answers the lock when its check-ins cannot be read, and the account stays stamped", async () => {
    const minor = await person("u18e-checkout-fails")
    const host = await makeUser(testId("u18e-host2"))
    users.push(host)
    const eventId = await makeEvent(host)
    events.push(eventId)
    await db.event_check_ins.create({
      data: { user_id: minor.id, event_id: eventId, occurrence_id: await occurrenceOf(eventId), check_in_time: new Date(), status: "checked_in" },
    })
    const spy = jest.spyOn(appDb.event_check_ins, "findMany").mockRejectedValueOnce(new Error("database went away"))
    try {
      const res = await put(minor.id, minor.token, { age: 16 })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: string }).error).toBe(UNDER_18_ACCOUNT)
    } finally {
      spy.mockRestore()
    }
    expect((await row(minor.id)).under_18_since).not.toBeNull()
  })

  it("refuses a stamped account the route reaches before this process knows, whatever the date, and stores nothing", async () => {
    // Stamped elsewhere (the script, another process): the blocklist here has not read it yet.
    const minor = await person("u18e-elsewhere", { date_of_birth: new Date(Date.UTC(1995, 5, 15)) })
    await db.profiles.update({ where: { id: minor.id }, data: { under_18_since: new Date() } })

    const res = await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(25) })

    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe(UNDER_18_ACCOUNT)
    // Locked as a first entry is: the birth date it had is not kept, and this process refuses its token now.
    expect((await row(minor.id)).date_of_birth).toBeNull()
    expect((await session(minor.token)).status).toBe(401)
  })

  it("refuses an age sent to an account stamped elsewhere, as it does a birth date", async () => {
    const minor = await person("u18e-elsewhere-age")
    await db.profiles.update({ where: { id: minor.id }, data: { under_18_since: new Date() } })

    expect((await put(minor.id, minor.token, { age: 30 })).status).toBe(403)
    expect((await row(minor.id)).age).toBeNull()
  })

  it("never writes a birth date over a stamp set after the route read the profile", async () => {
    // The stamp lands between this request's read and its write (another request's lock).
    const minor = await person("u18e-race")
    await db.profiles.update({ where: { id: minor.id }, data: { under_18_since: new Date() } })
    const read = appDb.profiles.findUnique.bind(appDb.profiles)
    const spy = jest.spyOn(appDb.profiles, "findUnique").mockImplementation(((args: Parameters<typeof read>[0]) =>
      read(args).then((r) => (r && "under_18_since" in r ? { ...r, under_18_since: null } : r))) as never)
    let status: number
    try {
      status = (await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(25) })).status
    } finally {
      spy.mockRestore()
    }

    expect(status).not.toBe(200)
    const after = await row(minor.id)
    expect(after.date_of_birth).toBeNull()
    expect(after.under_18_since).not.toBeNull()
  })

  it("never moves a stamp already set: the 14 days run from the first", async () => {
    const minor = await person("u18e-restamp")
    const first = new Date(Date.now() - 3 * 86_400_000)
    await db.profiles.update({ where: { id: minor.id }, data: { under_18_since: first } })

    expect((await put(minor.id, minor.token, { dateOfBirth: bornYearsAgo(16) })).status).toBe(403)

    expect((await row(minor.id)).under_18_since).toEqual(first)
  })
})

describe("what does not stamp", () => {
  it("an adult birth date is saved and stamps nothing", async () => {
    const adult = await person("u18e-adult")

    expect((await put(adult.id, adult.token, { dateOfBirth: bornYearsAgo(25) })).status).toBe(200)

    const after = await row(adult.id)
    expect(after.under_18_since).toBeNull()
    expect(after.date_of_birth).not.toBeNull()
    expect((await session(adult.token)).status).toBe(200)
  })

  it("a birth date too old, or not a date, is refused as before and stamps nothing", async () => {
    const tooOld = await person("u18e-too-old")
    const notADate = await person("u18e-not-a-date")

    const old = await put(tooOld.id, tooOld.token, { dateOfBirth: bornYearsAgo(120) })
    const junk = await put(notADate.id, notADate.token, { dateOfBirth: "16 years ago" })

    expect(old.status).toBe(400)
    expect(JSON.stringify(await old.json())).toContain(DOB_TOO_OLD)
    expect(junk.status).toBe(400)
    expect(JSON.stringify(await junk.json())).toContain(DOB_NOT_A_DATE)
    expect((await row(tooOld.id)).under_18_since).toBeNull()
    expect((await row(notADate.id)).under_18_since).toBeNull()
  })

  it("an unstamped account whose stored age is under 18 still edits its bio", async () => {
    const teen = await person("u18e-teen-bio", { age: 16 })

    expect((await put(teen.id, teen.token, { bio: "still here" })).status).toBe(200)
    expect((await row(teen.id)).under_18_since).toBeNull()
  })
})
