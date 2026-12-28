import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { signAccessToken, signRefreshToken, storeRefreshToken } from "@/lib/mobile-auth"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, putInRoom, testId } from "./helpers"

/*
 * Signing out ends the check-in with the last phone, and not before
 * (SCRUM-1330). Nothing pings for a person with no phone signed in, and
 * silence never checks anybody out, so they stayed in the count until the day
 * was over. With a second phone still signed in they are still in the room.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const signout = require("@/app/api/mobile/auth/signout/route") as typeof import("@/app/api/mobile/auth/signout/route")

const users: string[] = []
const events: string[] = []
let eventId = ""

beforeAll(async () => {
  const host = await makeUser(testId("lp_host"), "organizer")
  users.push(host)
  eventId = await makeEvent(host)
  events.push(eventId)
})

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, events)
  await closeDb()
})

/** Somebody in the room, signed in on `phones` phones. */
async function guest(phones: number) {
  const id = await makeUser(testId("lp_guest"))
  users.push(id)
  await putInRoom({ eventId, occurrenceId: await occurrenceOf(eventId), userId: id })
  const refresh: string[] = []
  for (let i = 0; i < phones; i++) {
    const token = signRefreshToken(id, `${id}@itest.invalid`)
    await storeRefreshToken(id, token)
    refresh.push(token)
  }
  return { id, access: signAccessToken(id, `${id}@itest.invalid`), refresh }
}

async function signOut(access: string, body: { refreshToken?: string }) {
  const res = await signout.POST(
    new NextRequest("http://localhost/api/mobile/auth/signout", {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )
  expect(res.status).toBe(200)
}

/** The check-in and the presence session, which a checkout closes together. */
async function inTheRoom(userId: string) {
  const row = await db.event_check_ins.findFirstOrThrow({ where: { event_id: eventId, user_id: userId }, select: { status: true } })
  const visit = await db.presence_sessions.findFirstOrThrow({ where: { event_id: eventId, user_id: userId }, select: { departed_source: true } })
  return { status: row.status, departed: visit.departed_source }
}
const IN = { status: "checked_in", departed: null }
const OUT = { status: "checked_out", departed: "user" }

it("keeps the check-in while another phone is signed in, and ends it with the last one", async () => {
  const me = await guest(2)

  await signOut(me.access, { refreshToken: me.refresh[0] })
  expect(await inTheRoom(me.id)).toEqual(IN)

  await signOut(me.access, { refreshToken: me.refresh[1] })
  expect(await inTheRoom(me.id)).toEqual(OUT)
})

it("does not count a session that has expired as a phone", async () => {
  const me = await guest(2)
  await db.mobile_refresh_tokens.updateMany({ where: { user_id: me.id }, data: { expires_at: new Date(Date.now() - 60_000) } })

  // The other session is left unrevoked, and over.
  await signOut(me.access, { refreshToken: me.refresh[1] })
  expect(await inTheRoom(me.id)).toEqual(OUT)
})

it("ends it when every phone is signed out at once, and nobody else's", async () => {
  const me = await guest(2)
  const other = await guest(1)

  await signOut(me.access, {})
  expect(await inTheRoom(me.id)).toEqual(OUT)
  expect(await inTheRoom(other.id)).toEqual(IN)
})
