/*
 * The check-ins batch read counts the signed-in person (the per-user `read` policy), with a ceiling per network
 * address far above a full venue.
 */
jest.mock("@/lib/mobile-auth", () => ({
  getAuthenticatedUser: async (req: Request) => {
    const userId = req.headers.get("authorization")
    return userId ? { userId } : null
  },
}))
jest.mock("@/lib/db", () => ({ db: { event_check_ins: { findMany: async () => [] } } }))

import { NextRequest } from "next/server"
import { POST } from "@/app/api/mobile/events/checkins/batch/route"
import { hit, resetMemoryStore } from "@/lib/rate-limit-store"

const VENUE = "198.51.100.20"
const batch = (userId: string | null, ip = VENUE) =>
  POST(
    new NextRequest("http://localhost/api/mobile/events/checkins/batch", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip, ...(userId && { authorization: userId }) },
      body: JSON.stringify({ eventIds: ["00000000-0000-4000-8000-0000000000e1"] }),
    })
  )
const statusesOf = async (n: number, call: () => Promise<Response>) => {
  const statuses: number[] = []
  for (let i = 0; i < n; i++) statuses.push((await call()).status)
  return statuses
}

beforeEach(() => resetMemoryStore())

it("gives two people behind one address an allowance each", async () => {
  expect(await statusesOf(60, () => batch("ana"))).toEqual(Array(60).fill(200))
  const refused = await batch("ana")
  expect(refused.status).toBe(429)
  expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0)

  expect(await statusesOf(60, () => batch("ben"))).toEqual(Array(60).fill(200))
})

it("asks who is calling first, so a request with no session spends nobody's allowance", async () => {
  expect(await statusesOf(70, () => batch(null))).toEqual(Array(70).fill(401))
  expect((await batch("ana")).status).toBe(200)
})

it("stops at 3,000 a minute per address, and does not count what a person's own limit refused", async () => {
  await statusesOf(61, () => batch("ana"))
  for (let i = 60; i < 2_999; i++) await hit(`rl:checkins-batch-net:${VENUE}`, 60_000)
  expect(await statusesOf(2, () => batch("ben"))).toEqual([200, 429])
  expect((await batch("ben", "198.51.100.21")).status).toBe(200)
})
