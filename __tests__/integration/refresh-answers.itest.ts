import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
// The app's own pool, built on its first query: a statement that waits for a lock is cancelled after a second.
process.env.DATABASE_STATEMENT_TIMEOUT_MS = "1000"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import jwt from "jsonwebtoken"
import * as mobileAuth from "@/lib/mobile-auth"
import { cleanup, closeDb, db, makeUser } from "./helpers"

const { getAuthenticatedUser, signAccessToken, signRefreshToken, storeRefreshToken, verifyRefreshToken } = mobileAuth

/*
 * What a refresh answers when the database could not finish it, on real rows
 * (SCRUM-1830): the route's 500, not the 401 of a refused token. What it answers
 * when the database works is in `refresh-replay` and `installation-bound-refresh`.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require("@/app/api/mobile/auth/refresh/route") as typeof import("@/app/api/mobile/auth/refresh/route")

const PHONE = "7c2f8f0e-4c1e-4c55-9c62-0f3a8a1b2c3d"
const OTHER = "1d9e6b4a-2f7c-4e8b-a1d3-5c6e7f8a9b0c"
/** Whole and the same for every case, so it tells a caller nothing about which one it was. */
const UNFINISHED = { status: 500, body: { success: false, error: "Failed to refresh token", errorCode: "SERVER_ERROR" } }

const users: string[] = []
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  await cleanup(users, [])
  await closeDb()
})

type Presented = { token: string; installationId?: string }

const jti = (token: string) => (jwt.decode(token) as { jti: string }).jti

async function person() {
  const id = await makeUser("rf_answers")
  users.push(id)
  return id
}

/** A session as a sign-in stores it, bound to an installation when one is named. */
async function session(userId: string, installationId?: string) {
  const token = signRefreshToken(userId, `${userId}@itest.invalid`)
  await storeRefreshToken(userId, token, installationId ? { platform: "ios", installationId } : undefined)
  return token
}

const refresh = ({ token, installationId }: Presented) =>
  route.POST(
    new NextRequest("http://localhost/api/mobile/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: token, ...(installationId && { installationId }) }),
    })
  )

/** What a refresh answers, whole. */
async function answerTo(presented: Presented) {
  const res = await refresh(presented)
  return { status: res.status, body: await res.json() }
}

/** A refresh that works, and the token it hands out. */
async function rotate(token: string, installationId?: string) {
  const res = await refresh({ token, installationId })
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: { refreshToken: string } }).data.refreshToken
}

const rows = (userId: string) =>
  db.mobile_refresh_tokens.findMany({ where: { user_id: userId }, select: { id: true, revoked_at: true } })
const live = async (userId: string) => (await rows(userId)).filter((r) => !r.revoked_at).map((r) => r.id)

/** A push token and an access token of theirs; what it returns reads where the two stand, and when their phones were signed out. */
async function phoneOf(userId: string) {
  const access = signAccessToken(userId, `${userId}@itest.invalid`)
  await db.push_tokens.create({ data: { user_id: userId, token: `ExponentPushToken[${userId}]`, platform: "ios" } })
  return async () => ({
    accepted: (await getAuthenticatedUser(new Request("http://localhost", { headers: { authorization: `Bearer ${access}` } }))) !== null,
    ...(await db.user.findUniqueOrThrow({
      where: { id: userId },
      select: { mobile_sessions_revoked_at: true, _count: { select: { push_tokens: true } } },
    })),
  })
}

/** Reads the error lines written from here to the end of the test. */
function errorLines() {
  const said = jest.spyOn(console, "error").mockImplementation(() => undefined)
  return () => said.mock.calls.map(([line]) => String(line))
}
const naming = (userId: string, lines: string[]) =>
  lines.filter((line) => line.includes(userId)).map((line) => line.split(" {")[0])

/** The same refresh while another transaction holds the account's live rows: a write to them waits and is cancelled. */
async function refreshWhileHeld(userId: string, presented: Presented) {
  const lines = errorLines()
  const answer = await db.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT 1 AS held FROM mobile_refresh_tokens WHERE user_id = ${userId} AND revoked_at IS NULL FOR UPDATE`
      return answerTo(presented)
    },
    { timeout: 15_000 }
  )
  return { answer, lines: lines() }
}

it("answers 500 when a refresh could not be finished, and the same token goes on at the next try", async () => {
  const me = await person()
  const token = await session(me)
  const unused = await rotate(token)

  const { answer } = await refreshWhileHeld(me, { token })

  expect(answer).toEqual(UNFINISHED)
  expect(await live(me)).toEqual([jti(unused)])
  const next = await rotate(token)
  expect(await live(me)).toEqual([jti(next)])
})

it.each<[name: string, signal: string, present: (userId: string) => Promise<Presented>]>([
  [
    "a live token from another installation",
    "Refresh token presented from another installation, revoking all refresh tokens",
    async (userId) => ({ token: await session(userId, PHONE), installationId: OTHER }),
  ],
  [
    "a bound token naming no installation, after its successor was used",
    "Rotated bound refresh token replayed with no installation after its successor was used, revoking all",
    async (userId) => {
      const token = await session(userId, PHONE)
      await rotate(await rotate(token, PHONE), PHONE)
      return { token }
    },
  ],
  [
    "a token after its successor was used",
    "Refresh token replayed after its successor was used, revoking all refresh tokens",
    async (userId) => {
      const token = await session(userId)
      await rotate(await rotate(token))
      return { token }
    },
  ],
  [
    "a token past the grace",
    "Refresh token reuse detected, revoking all refresh tokens",
    async (userId) => {
      const token = await session(userId)
      await rotate(token)
      await db.mobile_refresh_tokens.update({
        where: { id: jti(token) },
        data: { revoked_at: new Date(Date.now() - 25 * 60_000) },
      })
      return { token }
    },
  ],
])("%s: answers 500 when it could not be finished, and the next try finishes it", async (_name, signal, present) => {
  const me = await person()
  const presented = await present(me)
  const before = await live(me)
  const phone = await phoneOf(me)
  const asItWas = { accepted: true, mobile_sessions_revoked_at: null, _count: { push_tokens: 1 } }
  expect(await phone()).toEqual(asItWas)

  const { answer, lines } = await refreshWhileHeld(me, presented)

  expect(answer).toEqual(UNFINISHED)
  expect(before).toHaveLength(1)
  expect(await live(me)).toEqual(before)
  expect(await phone()).toEqual(asItWas)
  // What was seen, that it could not be finished, and the route's own line: each names the account.
  expect(naming(me, lines)).toEqual([
    `[ERROR] ${signal}`,
    "[ERROR] Revoking every refresh token of an account failed",
    "[ERROR] Token refresh error",
  ])
  // No token and no token's id, in any line.
  const secrets = [presented.token, ...(await rows(me)).map((row) => row.id)]
  expect(secrets.filter((secret) => lines.join("\n").includes(secret))).toEqual([])

  expect((await refresh(presented)).status).toBe(401)
  expect(await live(me)).toEqual([])
  expect(await phone()).toEqual({ accepted: false, mobile_sessions_revoked_at: expect.any(Date), _count: { push_tokens: 0 } })
})

it.each<[name: string, end: (userId: string, token: string) => Promise<unknown>]>([
  [
    "a session that was ended",
    (_userId, token) =>
      db.mobile_refresh_tokens.update({
        where: { id: jti(token) },
        data: { revoked_at: new Date(), revoked_reason: "signout_all" },
      }),
  ],
  [
    "a session opened before the account signed out everywhere",
    // A minute ahead, because it is compared with a time the database wrote.
    (userId) =>
      db.user.update({ where: { id: userId }, data: { mobile_sessions_revoked_at: new Date(Date.now() + 60_000) } }),
  ],
])("%s: answers the same 500 when the reason for its refusal could not be read", async (_name, end) => {
  const me = await person()
  const token = await session(me)
  await end(me, token)
  const lines = errorLines()
  jest.spyOn(mobileAuth, "refusedRefreshReason").mockRejectedValueOnce(new Error("connection lost"))

  await expect(answerTo({ token })).resolves.toEqual(UNFINISHED)
  expect(naming(me, lines())).toEqual(["[ERROR] Token refresh error"])

  expect((await refresh({ token })).status).toBe(401)
})

it("passes a database error on, and answers for the token once it can be read", async () => {
  const me = await person()
  const token = await session(me)

  await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE mobile_refresh_tokens IN ACCESS EXCLUSIVE MODE`
      await expect(verifyRefreshToken(token)).rejects.toThrow(/57014|statement timeout/)
    },
    { timeout: 15_000 }
  )

  await expect(verifyRefreshToken(token)).resolves.toMatchObject({ userId: me, jti: jti(token) })
})
