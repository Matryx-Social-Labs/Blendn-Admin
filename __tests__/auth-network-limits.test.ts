process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"

/*
 * What one network address may ask of each way in (D-097, D-134, D-180): the numbers, and a refusal that says when to
 * come back. The address is counted before the body is read, so an empty body (400) is a try like any other. One
 * address is used throughout: each way in has its own allowance.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("@/lib/db", () => ({ db: { user: { findUnique: async () => null } } }))

import bcrypt from "bcryptjs"
import { NextRequest } from "next/server"
import { POST as apple } from "@/app/api/mobile/auth/apple/route"
import { POST as google } from "@/app/api/mobile/auth/google/route"
import { POST as signin } from "@/app/api/mobile/auth/signin/route"
import { POST as signup } from "@/app/api/mobile/auth/signup/route"

afterEach(() => jest.restoreAllMocks())

const request = (ip: string, body: object = {}) =>
  new NextRequest("http://localhost/api/mobile/auth", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
    body: JSON.stringify(body),
  })
const post = (route: (req: NextRequest) => Promise<Response>, ip: string, body?: object) => route(request(ip, body))

it.each([
  ["email sign-up", 20, 10, signup],
  ["Google sign-in", 100, 10, google],
  ["Apple sign-in", 100, 10, apple],
] as const)("%s: one address gets %i tries in %i minutes, then a 429 that says how long", async (_name, tries, minutes, route) => {
  const statuses: number[] = []
  for (let i = 0; i < tries; i++) statuses.push((await post(route, "198.51.100.7")).status)
  expect(statuses).toEqual(Array(tries).fill(400))

  const oneMore = request("198.51.100.7")
  const refused = await route(oneMore)
  expect(refused.status).toBe(429)
  expect(oneMore.bodyUsed).toBe(false)
  expect(refused.headers.get("X-RateLimit-Limit")).toBe(String(tries))
  const retryAfter = Number(refused.headers.get("Retry-After"))
  expect(retryAfter).toBeGreaterThan((minutes - 1) * 60)
  expect(retryAfter).toBeLessThanOrEqual(minutes * 60)
  expect(await refused.json()).toMatchObject({ errorCode: "RATE_LIMITED", retryAfter })

  expect((await post(route, "198.51.100.8")).status).toBe(400)
})

it("password sign-in: one address gets 30 tries a minute and 300 in 15 minutes, and a try refused there costs the account nothing", async () => {
  let now = Date.now()
  jest.spyOn(Date, "now").mockImplementation(() => now)
  jest.spyOn(bcrypt, "compare").mockImplementation(async () => false)
  const answers = async (count: number, body?: object) => {
    const seen: string[] = []
    for (let i = 0; i < count; i++) {
      const res = await post(signin, "198.51.100.7", body)
      seen.push(res.status === 429 ? `over ${res.headers.get("X-RateLimit-Limit")}, wait ${res.headers.get("Retry-After")}` : String(res.status))
    }
    return seen
  }
  const guess = (name: string) => ({ email: `${name}@itest.invalid`, password: "wrong-guess" })

  // Six refused guesses each time: one more than an account has on one network.
  for (let minute = 0; minute < 10; minute++) {
    expect(await answers(30)).toEqual(Array(30).fill("400"))
    expect(await answers(6, guess(`minute-${minute}`))).toEqual(Array(6).fill("over 30, wait 60"))
    now += 60_001
  }
  expect(await answers(6, guess("quarter"))).toEqual(Array(6).fill("over 300, wait 300"))
  const unread = request("198.51.100.7")
  expect((await signin(unread)).status).toBe(429)
  expect(unread.bodyUsed).toBe(false)
  expect((await post(signin, "198.51.100.8")).status).toBe(400)

  // The address starts over, inside the 15 minutes either account's window would have had: both still have all five.
  now += 300_000
  for (const name of ["minute-9", "quarter"]) {
    expect(await answers(6, guess(name))).toEqual([...Array(5).fill("401"), "over 5, wait 900"])
  }
})
