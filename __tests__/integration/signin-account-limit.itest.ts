import { NextRequest } from "next/server"
import bcrypt from "bcryptjs"

/*
 * The per-account sign-in limits, wrong passwords only: 10 in 15 minutes per
 * email from however many addresses (SCRUM-450), and 5 in 15 minutes per email
 * on one network address (D-134). Every try also counts against the address
 * itself (auth-network-limits.test.ts).
 *
 * The first one's cases give almost every request an address of its own, so
 * that the second is not what answers. A 429 says which limit answered: `X-RateLimit-Limit` is 10 for the
 * account's anywhere, 5 for the account's on one network.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { POST as resetPassword } from "@/app/api/auth/reset-password/route"
import { clearSigninCounters, KNOWN_PHONE_DAY_MAX, refuseOverKnownPhoneDay } from "@/lib/dashboard-signin-limits"
import { phoneLimitKey } from "@/lib/known-device"
import { hashInviteToken } from "@/lib/org-invites"
import { closeDb, db, testId } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const signinRoute = require("@/app/api/mobile/auth/signin/route") as
  typeof import("@/app/api/mobile/auth/signin/route")

const PASSWORD = "orchard-lantern-quiet-42"
const users: string[] = []

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { resource_id: { in: users } } })
  await db.password_reset_tokens.deleteMany({ where: { user_id: { in: users } } })
  await db.mobile_refresh_tokens.deleteMany({ where: { user_id: { in: users } } })
  await db.user.deleteMany({ where: { id: { in: users } } })
  await closeDb()
})

async function account() {
  const id = testId("signin_acct")
  const email = `${id}@itest.invalid`
  await db.user.create({ data: { id, email, name: "Limit", role: "attendee", password: await bcrypt.hash(PASSWORD, 4) } })
  users.push(id)
  return email
}

// One attempt per address; the second octet is per run, in case a Redis outlives it.
const net = `10.${Math.floor(Math.random() * 200) + 50}`
let n = 0
const nextIp = () => `${net}.0.${++n}`
const PHONE = "7c2f8f0e-4c1e-4c55-9c62-0f3a8a1b2c3d"
const OTHER = "1d9e6b4a-2f7c-4e8b-a1d3-5c6e7f8a9b0c"
const signin = (email: string, password: string, ip = nextIp(), knownDevice?: string, installationId = PHONE) =>
  signinRoute.POST(
    new NextRequest("http://localhost/api/mobile/auth/signin", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": ip },
      body: JSON.stringify({
        email,
        password,
        ...(knownDevice !== undefined && { knownDevice, deviceInfo: { installationId } }),
      }),
    })
  )
/** A right sign-in from PHONE, returning the proof it hands back. */
const proofFor = async (email: string) => {
  const res = await signin(email, PASSWORD, nextIp(), "", PHONE)
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: { knownDevice: string | null } }).data.knownDevice
}

/** Refused by the account's limit: 10 from anywhere, 5 on one network, each for 15 minutes. */
async function expectAccountLimited(res: Response, limit: 5 | 10 = 10) {
  expect(res.status).toBe(429)
  expect(((await res.json()) as { errorCode?: string }).errorCode).toBe("RATE_LIMITED")
  expect(res.headers.get("X-RateLimit-Limit")).toBe(String(limit))
  const retryAfter = Number(res.headers.get("Retry-After"))
  expect(retryAfter).toBeGreaterThan(14 * 60)
  expect(retryAfter).toBeLessThanOrEqual(15 * 60)
}

describe("the per-account sign-in limit", () => {
  it("refuses the 11th attempt on one email from a fresh address, even with the right password", async () => {
    const email = await account()
    for (let i = 0; i < 10; i++) expect((await signin(email, "wrong-guess")).status).toBe(401)

    const fresh = `${net}.1.1`
    await expectAccountLimited(await signin(email, PASSWORD, fresh))
    // The same inbox in capitals is the same account, and the same bucket.
    expect((await signin(email.toUpperCase(), PASSWORD, `${net}.1.2`)).status).toBe(429)
    // The limit is the account's: another email from the same address is still answered.
    expect((await signin(await account(), "wrong-guess", fresh)).status).toBe(401)
  })

  it("counts an email nobody has, so the limit tells nobody which accounts exist", async () => {
    const email = `nobody-${testId("signin_acct")}@itest.invalid`
    for (let i = 0; i < 10; i++) expect((await signin(email, "wrong-guess")).status).toBe(401)
    await expectAccountLimited(await signin(email, "wrong-guess"))
  })

  it("lets the 10th attempt through, so a person who mistyped nine times still gets in", async () => {
    const email = await account()
    for (let i = 0; i < 9; i++) expect((await signin(email, "wrong-guess")).status).toBe(401)
    expect((await signin(email, PASSWORD)).status).toBe(200)
  })

  /*
   * Only failures are counted, and a reset starts the account over (SCRUM-944 part 1, owner row A-18, decided by lean on
   * 2026-10-31; reverse if wanted). Successes used to count, so two bursts of wrong guesses from strangers plus the owner's
   * own sign-ins kept the right password at 429, and a completed reset did not clear this window.
   */
  it("does not count a right password", async () => {
    const email = await account()
    for (let i = 0; i < 12; i++) expect((await signin(email, PASSWORD)).status).toBe(200)
    expect((await signin(email, "wrong-guess")).status).toBe(401)
  })

  it("starts over after a completed password reset", async () => {
    const email = await account()
    for (let i = 0; i < 10; i++) expect((await signin(email, "wrong-guess")).status).toBe(401)
    await expectAccountLimited(await signin(email, PASSWORD))
    await clearSigninCounters(email, nextIp())
    expect((await signin(email, PASSWORD)).status).toBe(200)
  })

  /*
   * The known-device escape (owner ruling A-18, 2026-11-01): a phone that has signed in to this account before is not
   * locked out by strangers' wrong guesses. A right sign-in returns `knownDevice`, a proof bound to the address, the
   * installation and the account's current password and sessions. Presenting it moves the attempt from the account's
   * window to the phone's own (the same 10 in 15 minutes), so the holder's own wrong guesses still count.
   */
  it("lets a phone that signed in before past a lockout strangers caused", async () => {
    const email = await account()
    const proof = await proofFor(email)
    expect(typeof proof).toBe("string")
    for (let i = 0; i < 10; i++) expect((await signin(email, "wrong-guess")).status).toBe(401)
    await expectAccountLimited(await signin(email, PASSWORD))

    expect((await signin(email, PASSWORD, nextIp(), proof!)).status).toBe(200)
    // Still a password check: the proof waives the strangers' window, not the credential.
    expect((await signin(email, "wrong-guess", nextIp(), proof!)).status).toBe(401)
  })

  it("still counts the holder's own wrong guesses, in the phone's window", async () => {
    const email = await account()
    const proof = await proofFor(email)
    for (let i = 0; i < 10; i++) expect((await signin(email, "wrong-guess", nextIp(), proof!)).status).toBe(401)
    await expectAccountLimited(await signin(email, PASSWORD, nextIp(), proof!))
  })

  it("does not accept the proof from another installation, for another account, or forged", async () => {
    const [mine, theirs] = [await account(), await account()]
    const proof = await proofFor(mine)
    for (let i = 0; i < 10; i++) expect((await signin(mine, "wrong-guess")).status).toBe(401)
    await expectAccountLimited(await signin(mine, PASSWORD, nextIp(), proof!, OTHER))
    for (let i = 0; i < 10; i++) expect((await signin(theirs, "wrong-guess")).status).toBe(401)
    await expectAccountLimited(await signin(theirs, PASSWORD, nextIp(), proof!))
    await expectAccountLimited(await signin(theirs, PASSWORD, nextIp(), `${Date.now()}.forged`))
  })

  it("dies with a password change and with sign-out everywhere", async () => {
    const [changed, signedOut] = [await account(), await account()]
    const [p1, p2] = [await proofFor(changed), await proofFor(signedOut)]
    await db.user.update({ where: { email: changed }, data: { password: await bcrypt.hash("a-new-long-password-77", 4) } })
    await db.user.update({ where: { email: signedOut }, data: { mobile_sessions_revoked_at: new Date() } })
    for (const email of [changed, signedOut]) for (let i = 0; i < 10; i++) expect((await signin(email, "wrong-guess")).status).toBe(401)
    await expectAccountLimited(await signin(changed, "a-new-long-password-77", nextIp(), p1!))
    await expectAccountLimited(await signin(signedOut, PASSWORD, nextIp(), p2!))
  })

  // Security review: the phone's own window is per 15 minutes, so it also has a day cap of its own, lower than the
  // account's 200: a lifted proof is worth at most KNOWN_PHONE_DAY_MAX guesses a day.
  /** The key the route counts this phone under, for the account as it stands now. */
  const phoneKey = async (email: string) => {
    const u = await db.user.findUniqueOrThrow({ where: { email }, select: { password: true, mobile_sessions_revoked_at: true } })
    return phoneLimitKey({ email, installationId: PHONE, password: u.password, sessionsRevokedAt: u.mobile_sessions_revoked_at })
  }
  const fillPhoneDay = async (email: string) => {
    const key = await phoneKey(email)
    for (let i = 0; i < KNOWN_PHONE_DAY_MAX; i++) await refuseOverKnownPhoneDay(email, key)
  }

  it("refuses a known phone past its own daily cap, even with the right password", async () => {
    const email = await account()
    const proof = await proofFor(email)
    await fillPhoneDay(email)
    const res = await signin(email, PASSWORD, nextIp(), proof!)
    expect(res.status).toBe(429)
    expect(((await res.json()) as { errorCode?: string }).errorCode).toBe("RATE_LIMITED")
    expect(res.headers.get("X-RateLimit-Limit")).toBe(String(KNOWN_PHONE_DAY_MAX))
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(23 * 60 * 60)
  })

  // Security review: a reset must not leave the owner's phone behind a day cap a thief filled with the old proof.
  it("starts a phone on fresh counters after a password reset", async () => {
    const email = await account()
    await proofFor(email)
    await fillPhoneDay(email)
    const NEW = "a-new-long-password-88"
    await db.user.update({ where: { email }, data: { password: await bcrypt.hash(NEW, 4), password_changed_at: new Date() } })
    await clearSigninCounters(email, nextIp())
    const fresh = ((await (await signin(email, NEW, nextIp(), "", PHONE)).json()) as { data: { knownDevice: string } }).data.knownDevice
    expect((await signin(email, NEW, nextIp(), fresh)).status).toBe(200)
  })

  it("is not issued to an app that names no installation", async () => {
    const res = await signin(await account(), PASSWORD)
    expect(((await res.json()) as { data: { knownDevice: string | null } }).data.knownDevice).toBeNull()
  })
})

describe("the per-account sign-in limit on one network", () => {
  const wrongTries = async (email: string, count: number, ip: string, proof?: string) => {
    const statuses: number[] = []
    for (let i = 0; i < count; i++) statuses.push((await signin(email, "wrong-guess", ip, proof)).status)
    return statuses
  }

  it("signs in thirty people behind one address", async () => {
    const statuses: number[] = []
    for (let i = 0; i < 30; i++) statuses.push((await signin(await account(), PASSWORD, `${net}.2.1`)).status)
    expect(statuses).toEqual(Array(30).fill(200))
  })

  it("refuses an account's sixth wrong password on one address, and nobody else's try", async () => {
    const [email, ip] = [await account(), `${net}.2.2`]
    expect(await wrongTries(email, 5, ip)).toEqual(Array(5).fill(401))
    await expectAccountLimited(await signin(email, "wrong-guess", ip), 5)
    await expectAccountLimited(await signin(email, PASSWORD, ip), 5)

    // A refused try spends nothing of the account's allowance anywhere else: not its 10, not its email's 20.
    expect(await wrongTries(email, 20, ip)).toEqual(Array(20).fill(429))
    expect((await signin(email, PASSWORD, `${net}.2.3`)).status).toBe(200)
    expect((await signin(await account(), PASSWORD, ip)).status).toBe(200)
  })

  it("answers an email nobody has exactly as one somebody has", async () => {
    const answers = async (email: string) => {
      const seen: unknown[] = []
      for (let i = 0; i < 6; i++) {
        const res = await signin(email, "wrong-guess", `${net}.2.4`)
        const { retryAfter, ...body } = (await res.json()) as { retryAfter?: number }
        seen.push({ status: res.status, limit: res.headers.get("X-RateLimit-Limit"), waits: retryAfter !== undefined, body })
      }
      return seen
    }
    const somebody = await answers(await account())
    expect(somebody.map((a) => (a as { status: number }).status)).toEqual([401, 401, 401, 401, 401, 429])
    expect(await answers(`nobody-${testId("signin_acct")}@itest.invalid`)).toEqual(somebody)
  })

  it("gives a right password its try back", async () => {
    // IPv6, where a network is the /64 and not the address.
    const [email, ip] = [await account(), `2001:db8:${net.split(".")[1]}::5`]
    for (let i = 0; i < 7; i++) expect((await signin(email, PASSWORD, ip)).status).toBe(200)
    expect(await wrongTries(email, 5, ip)).toEqual(Array(5).fill(401))
    await expectAccountLimited(await signin(email, PASSWORD, ip), 5)
  })

  it("starts over on the network a password reset was completed from, and on no other", async () => {
    const [email, ip, elsewhere] = [await account(), `${net}.2.6`, `${net}.2.8`]
    await wrongTries(email, 5, elsewhere)
    await wrongTries(email, 5, ip)
    await expectAccountLimited(await signin(email, PASSWORD, ip), 5)

    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } })
    const [token, newPassword] = [testId("reset"), "a-new-long-password-99"]
    await db.password_reset_tokens.create({
      data: { user_id: id, token_hash: hashInviteToken(token), expires_at: new Date(Date.now() + 3_600_000) },
    })
    const reset = await resetPassword(
      new NextRequest("http://localhost/api/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": ip },
        body: JSON.stringify({ token, password: newPassword }),
      })
    )
    expect(reset.status).toBe(200)
    expect((await signin(email, newPassword, ip)).status).toBe(200)
    await expectAccountLimited(await signin(email, newPassword, elsewhere), 5)
  })

  it("answers a phone that signed in before the same once its account is not an attendee's, and keeps the try counted", async () => {
    const email = await account()
    const proof = await proofFor(email)
    await db.user.update({ where: { email }, data: { role: "organizer" } })
    const ip = nextIp()
    for (let i = 0; i < 5; i++) expect((await signin(email, PASSWORD, ip, proof!)).status).toBe(401)
    await expectAccountLimited(await signin(email, PASSWORD, ip, proof!), 5)
  })

  it("counts a phone that signed in before in its own window", async () => {
    const [email, ip] = [await account(), `${net}.2.7`]
    const proof = (await proofFor(email))!
    await wrongTries(email, 5, ip)
    await expectAccountLimited(await signin(email, PASSWORD, ip), 5)

    expect((await signin(email, PASSWORD, ip, proof)).status).toBe(200)
    expect(await wrongTries(email, 5, ip, proof)).toEqual(Array(5).fill(401))
    await expectAccountLimited(await signin(email, PASSWORD, ip, proof), 5)
  })
})
