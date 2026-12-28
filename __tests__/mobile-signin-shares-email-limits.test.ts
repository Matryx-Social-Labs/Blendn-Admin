/*
 * The mobile sign-in route is a second door onto the same passwords (security
 * review of fix/security-auth, M1): it verified a staff account's password and
 * answered 403 ACCOUNT_STAFF only when it was right, under limits of its own, so
 * it was a password oracle that stepped around the dashboard's per-email caps;
 * and it skipped bcrypt for an unknown email, so its timing named the accounts.
 */
process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"
process.env.NEXTAUTH_SECRET = "test-nextauth-secret-at-least-32-characters"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("@auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }))
jest.mock("next/headers", () => ({ cookies: async () => ({ set: jest.fn() }) }))
const mockFindUnique = jest.fn()
jest.mock("@/lib/db", () => ({
  db: {
    $queryRaw: () => mockSessionRows(mockFindUnique()),
    user: { findUnique: (...a: unknown[]) => mockFindUnique(...a) },
    mobile_refresh_tokens: { create: jest.fn() },
  },
}))
const mockCompare = jest.fn(async (given: string, stored: string) => given === stored)
jest.mock("bcryptjs", () => ({ ...jest.requireActual("bcryptjs"), compare: (...a: [string, string]) => mockCompare(...a) }))

import { NextRequest } from "next/server"
import type { NextAuthOptions } from "next-auth"

import { authOptions } from "@/lib/auth"
import { emailKeysFor, mobileAccountKey } from "@/lib/dashboard-signin-limits"
import { peek } from "@/lib/rate-limit-store"
import { SIGNIN_ACCOUNT_LOCKED } from "@/lib/rbac"
import { POST } from "@/app/api/mobile/auth/signin/route"
import { mockSessionRows } from "./support/session-account"

type Authorize = (c: Record<string, string>, req?: { headers: Record<string, string> }) => Promise<unknown>
const authorize = (authOptions as NextAuthOptions & { providers: { options: { authorize: Authorize } }[] }).providers[0].options.authorize

const PASSWORD = "the-right-one"
const run = Math.random().toString(36).slice(2)
let n = 0
const lone = () => {
  const c = ++n + 5000
  return `10.${50 + (c >> 16)}.${(c >> 8) & 255}.${c & 255}`
}
const staff = (email: string) => ({ id: "s1", email, name: "S", role: "organizer", password: PASSWORD, deletedAt: null, suspended_at: null, profile: null })
const mobile = (email: string, password: string, ip = lone()) =>
  POST(
    new NextRequest("http://localhost/api/mobile/auth/signin", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({ email, password }),
    })
  )

afterEach(() => jest.restoreAllMocks())
beforeEach(() => {
  mockFindUnique.mockReset()
  mockCompare.mockClear()
})

it("refuses a staff account's right password once the email is over its caps, 20 in 15 minutes then 200 a day, and says how long to wait", async () => {
  jest.spyOn(Date, "now").mockReturnValue(Date.now())
  const email = `staff-${run}-1@x.test`
  mockFindUnique.mockResolvedValue(staff(email))
  const wrongAtTheDashboard = async (count: number) => {
    for (let i = 0; i < count; i++) await authorize({ email, password: "wrong" }, { headers: { "x-real-ip": lone() } }).catch(() => null)
  }
  const refusal = async () => {
    const res = await mobile(email, PASSWORD)
    return [res.status, res.headers.get("X-RateLimit-Limit"), res.headers.get("Retry-After"), await res.json()]
  }
  const body = { success: false, error: "Too many requests", errorCode: "RATE_LIMITED" }

  await wrongAtTheDashboard(20)
  expect(await refusal()).toEqual([429, "20", "900", { ...body, retryAfter: 900 }])
  // Over both windows it names the one that ends later.
  await wrongAtTheDashboard(180)
  expect(await refusal()).toEqual([429, "200", "86400", { ...body, retryAfter: 86_400 }])
})

it("counts the mobile route's wrong passwords against the same email as the dashboard's", async () => {
  const email = `staff-${run}-2@x.test`
  mockFindUnique.mockResolvedValue(staff(email))
  for (let i = 0; i < 10; i++) expect((await mobile(email, "wrong")).status).toBe(401)
  for (let i = 0; i < 10; i++) await authorize({ email, password: "wrong" }, { headers: { "x-real-ip": lone() } })
  await expect(authorize({ email, password: PASSWORD }, { headers: { "x-real-ip": lone() } })).rejects.toThrow(SIGNIN_ACCOUNT_LOCKED)
})

describe("one try at the app's password sign-in", () => {
  /** What it answers, the work it does, and what stays counted: this network, any network, the email's 15 minutes and its day. */
  const tried = async (name: string, role: string, password: string) => {
    const [email, ip] = [`${name}-${run}@x.test`, lone()]
    mockFindUnique.mockResolvedValue({ ...staff(email), role })
    const res = await mobile(email, password, ip)
    const [app, both] = [`rl:${mobileAccountKey(email)}`, emailKeysFor(email)]
    return {
      answer: [res.status, Object.fromEntries(res.headers), await res.json()],
      work: { lookups: mockFindUnique.mock.calls.length, comparedWith: mockCompare.mock.calls.map(([, stored]) => stored) },
      counted: await Promise.all([`${app}:${ip}`, app, both.account, both.accountDay].map((key) => peek(key))),
    }
  }
  const REFUSED = {
    answer: [401, { "content-type": "application/json" }, { success: false, error: "Invalid email or password", errorCode: "UNAUTHORIZED" }],
    work: { lookups: 1, comparedWith: [PASSWORD] },
    counted: [1, 1, 1, 1],
  }

  it.each([
    ["the right", PASSWORD],
    ["a wrong", "wrong"],
  ])("on an account that is not an attendee's, with %s password, is refused, compared and counted the same", async (name, password) => {
    expect(await tried(`host-${name.replace(" ", "-")}`, "organizer", password)).toEqual(REFUSED)
  })

  it("on an attendee's account is counted when the password is wrong and given back when it is right", async () => {
    expect(await tried("guest-wrong", "attendee", "wrong")).toEqual(REFUSED)
    const { answer, counted } = await tried("guest-right", "attendee", PASSWORD)
    expect([answer[0], counted]).toEqual([200, [0, 0, 0, 0]])
  })
})

it("pays for a password comparison when the email has no account", async () => {
  mockFindUnique.mockResolvedValue(null)
  expect((await mobile(`ghost-${run}@x.test`, "x")).status).toBe(401)
  expect(mockCompare).toHaveBeenCalledTimes(1)
  expect(mockCompare).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/^\$2[aby]\$12\$.{53}$/))
})

it("refuses an email longer than 254 characters before it becomes a limiter key", async () => {
  const res = await mobile(`${"a".repeat(250)}@x.test`, "x")
  expect(res.status).toBe(400)
  expect(mockFindUnique).not.toHaveBeenCalled()
})
