import { test, expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { randomUUID } from "node:crypto"

import { UNDER_18_ACCOUNT } from "../lib/age"

/**
 * SCRUM-1462 driven through the real server and database. A fresh account signs
 * up through `POST /auth/signup` and enters a birth date 16 years ago on
 * `PUT /profiles/:id`: refused with the locked account's sentence, the account
 * stamped (`profiles.under_18_since`) and no birth date kept. An adult date sent
 * straight after is refused, and so is an RSVP, with the same token. Signing in
 * again with the right password answers the sentence and hands out no session.
 * After each step the profile row is read back and printed (`[readback]`). An
 * ordinary account with an adult date is the control: 200 and no stamp. No
 * device: the iOS leg is driven separately.
 */
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const tag = `e2e-t15-${randomUUID().slice(0, 8)}`
const DAY = 24 * 60 * 60 * 1000
const users: string[] = []
const events: string[] = []
const contexts: APIRequestContext[] = []

const bornYearsAgo = (years: number) => {
  const d = new Date()
  d.setUTCFullYear(d.getUTCFullYear() - years)
  return d.toISOString().slice(0, 10)
}

async function readBack(step: string, userId: string) {
  const [row] = await db.$queryRaw<{ under_18_since: Date | null; date_of_birth: Date | null; age: number | null; onboarded: boolean }[]>`
    SELECT under_18_since, date_of_birth, age, onboarded FROM profiles WHERE id = ${userId}::text`
  console.log(`[readback] ${step}: SELECT under_18_since, date_of_birth, age, onboarded FROM profiles WHERE id = '${userId}'; -> ${JSON.stringify(row)}`)
  return row
}

/** A fresh sign-up through the real route, from its own documentation-range address. */
async function signUp(baseURL: string, label: string) {
  const api = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: { "x-real-ip": `198.51.100.${1 + Math.floor(Math.random() * 250)}` } })
  contexts.push(api)
  const email = `${tag}-${label}@e2e.invalid`
  const password = `Mauve-otter-${randomUUID()}`
  const res = await api.post("/api/mobile/auth/signup", { data: { email, password, name: `${tag} ${label}`, age: 25 } })
  expect(res.status(), await res.text()).toBe(201)
  const { user, accessToken } = (await res.json()).data as { user: { id: string }; accessToken: string }
  users.push(user.id)
  const auth = { Authorization: `Bearer ${accessToken}` }
  const put = async (data: object) => {
    const r = await api.put(`/api/mobile/profiles/${user.id}`, { data, headers: auth })
    return { status: r.status(), body: await r.json() }
  }
  return { api, id: user.id, email, password, auth, put }
}

test.afterAll(async () => {
  try {
    for (const c of contexts) await c.dispose()
    await db.event_rsvps.deleteMany({ where: { user_id: { in: users } } })
    await db.event_occurrences.deleteMany({ where: { event_id: { in: events } } })
    await db.events.deleteMany({ where: { id: { in: events } } })
    await db.mobile_refresh_tokens.deleteMany({ where: { user_id: { in: users } } })
    await db.profiles.deleteMany({ where: { id: { in: users } } })
    await db.user.deleteMany({ where: { id: { in: users } } })
  } finally {
    await db.$disconnect()
  }
})

test("an under-18 birth date locks the account: no adult retry, no RSVP, no new session", async ({ baseURL }) => {
  const host = await db.user.create({ data: { email: `${tag}-host@e2e.invalid`, name: `${tag} host`, role: "organizer" } })
  users.push(host.id)
  const start = new Date(Date.now() + DAY)
  const event = await db.events.create({
    data: {
      slug: tag,
      title: `${tag} night`,
      description: "e2e fixture",
      start_time: start,
      end_time: new Date(start.getTime() + 3 * 60 * 60 * 1000),
      timezone: "Asia/Kolkata",
      status: "published",
      organizer_id: host.id,
    },
  })
  events.push(event.id)
  await db.event_occurrences.create({
    data: { event_id: event.id, occurs_on: new Date(start.toISOString().slice(0, 10)), start_time: start, end_time: event.end_time },
  })

  const teen = await signUp(baseURL!, "teen")
  await readBack("after sign-up", teen.id)

  const entry = await teen.put({ dateOfBirth: bornYearsAgo(16) })
  expect(entry).toEqual({ status: 403, body: { success: false, error: UNDER_18_ACCOUNT, errorCode: "FORBIDDEN", reasonCode: "AGE_RESTRICTED" } })
  const stamped = await readBack("after the under-18 birth date", teen.id)
  expect(stamped.under_18_since).not.toBeNull()
  expect(stamped.date_of_birth).toBeNull()

  const retry = await teen.put({ dateOfBirth: bornYearsAgo(25) })
  expect(retry.status).toBe(401)
  const afterRetry = await readBack("after the adult retry", teen.id)
  expect(afterRetry.date_of_birth).toBeNull()
  expect(afterRetry.under_18_since).toEqual(stamped.under_18_since)

  const rsvp = await teen.api.post(`/api/mobile/events/${event.id}/rsvp`, { headers: teen.auth, data: {} })
  expect(rsvp.status()).toBe(401)
  expect(await db.event_rsvps.count({ where: { user_id: teen.id } })).toBe(0)
  await readBack("after the RSVP attempt", teen.id)

  const signIn = await teen.api.post("/api/mobile/auth/signin", { data: { email: teen.email, password: teen.password } })
  expect(signIn.status()).toBe(403)
  const signInBody = await signIn.json()
  expect(signInBody.error).toBe(UNDER_18_ACCOUNT)
  expect(signInBody.reasonCode).toBe("AGE_RESTRICTED")
  expect(JSON.stringify(signInBody)).not.toContain("accessToken")
  const afterSignIn = await readBack("after signing in again", teen.id)
  expect(afterSignIn.under_18_since).toEqual(stamped.under_18_since)
  console.log(
    `[drive] entry ${entry.status} ${JSON.stringify(entry.body)} | adult retry ${retry.status} | rsvp ${rsvp.status()} | sign-in ${signIn.status()} ${JSON.stringify(signInBody)}`
  )

  // The control: an ordinary account with an adult date.
  const adult = await signUp(baseURL!, "adult")
  const saved = await adult.put({ dateOfBirth: bornYearsAgo(25) })
  expect(saved.status).toBe(200)
  const control = await readBack("control, after the adult birth date", adult.id)
  expect(control.under_18_since).toBeNull()
  expect(control.date_of_birth).not.toBeNull()
})
