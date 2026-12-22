import { NextRequest } from "next/server"

/*
 * SCRUM-1672. Every signed-in phone refreshes about once in fifteen minutes, so
 * phones that share one network address must not share one small allowance.
 * What is limited is the token presented; the address keeps a ceiling for scripts.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW } from "@/lib/constants"
import { signRefreshToken, storeRefreshToken } from "@/lib/mobile-auth"
import { hit } from "@/lib/rate-limit-store"
import { cleanup, closeDb, db, makeUser } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require("@/app/api/mobile/auth/refresh/route") as typeof import("@/app/api/mobile/auth/refresh/route")

const users: string[] = []

afterAll(async () => {
  await cleanup(users, [])
  await closeDb()
})

const refresh = (refreshToken: string, ip: string) =>
  route.POST(
    new NextRequest("http://localhost/api/mobile/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({ refreshToken }),
    })
  )

const successorOf = async (res: Response) => ((await res.json()) as { data: { refreshToken: string } }).data.refreshToken

async function signedIn(label: string) {
  const userId = await makeUser(label)
  users.push(userId)
  const token = signRefreshToken(userId, `${userId}@itest.invalid`)
  await storeRefreshToken(userId, token)
  return { userId, token }
}

it("refreshes a hundred accounts behind one address", async () => {
  const statuses: number[] = []
  for (let batch = 0; batch < 10; batch++) {
    const phones = await Promise.all(Array.from({ length: 10 }, (_, i) => signedIn(`rl-venue-${batch}-${i}`)))
    const answers = await Promise.all(phones.map(({ token }) => refresh(token, "198.51.100.10")))
    statuses.push(...answers.map((res) => res.status))
  }
  expect(statuses).toEqual(Array(100).fill(200))
})

it("limits one token refreshed in a loop, whatever address it comes from, and nobody else", async () => {
  const { userId, token } = await signedIn("rl-loop")
  const statuses: number[] = []
  let newest = ""
  for (let i = 0; i < 25; i++) {
    const res = await refresh(token, `203.0.113.${i}`)
    statuses.push(res.status)
    if (res.status === 200) newest = await successorOf(res)
    else expect(await res.json()).toMatchObject({ errorCode: "RATE_LIMITED", retryAfter: expect.any(Number) })
  }
  expect(statuses).toEqual([...Array(20).fill(200), ...Array(5).fill(429)])

  // A refusal is "later", never the end of the session: the last pair issued still works.
  expect(await db.mobile_refresh_tokens.count({ where: { user_id: userId, revoked_at: null } })).toBe(1)
  expect((await refresh(newest, "203.0.113.0")).status).toBe(200)

  const neighbor = await signedIn("rl-neighbor")
  expect((await refresh(neighbor.token, "203.0.113.0")).status).toBe(200)
})

it("still ends the family when a used token comes back, however often its successors were refreshed", async () => {
  // The holder of a copied token refreshes on and on; the owner's phone then
  // presents what it still holds. An allowance shared by the account would
  // answer that with a 429, and the reuse check would never run.
  const { userId, token } = await signedIn("rl-reuse")
  let held = token
  for (let i = 0; i < 25; i++) held = await successorOf(await refresh(held, `192.0.2.${i}`))
  expect(await db.mobile_refresh_tokens.count({ where: { user_id: userId, revoked_at: null } })).toBe(1)

  expect((await refresh(token, "192.0.2.200")).status).toBe(401)
  expect(await db.mobile_refresh_tokens.count({ where: { user_id: userId, revoked_at: null } })).toBe(0)
})

it("keeps a ceiling per address, far above a full venue", async () => {
  expect(RATE_LIMIT_MAX_REQUESTS.REFRESH).toBeGreaterThanOrEqual(5_000)
  for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS.REFRESH; i++) await hit("rl:auth:refresh:198.51.100.77", RATE_LIMIT_WINDOW.REFRESH)

  expect((await refresh("not-a-token", "198.51.100.77")).status).toBe(429)
  expect((await refresh("not-a-token", "198.51.100.78")).status).toBe(401)
})
