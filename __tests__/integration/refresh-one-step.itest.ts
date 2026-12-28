import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
// The app's own pool, built on its first query: a statement that waits for a lock is cancelled after two seconds, so a
// refresh that waits for itself, or for another that waits for it, answers 500 and fails its case instead of hanging.
process.env.DATABASE_STATEMENT_TIMEOUT_MS = "2000"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import type { Prisma } from "@prisma/client"
import jwt from "jsonwebtoken"
import { suspendedMessageFor } from "@/lib/account-refusal"
import { UNDER_18_ACCOUNT } from "@/lib/age"
import * as mobileAuth from "@/lib/mobile-auth"
import { applySuspension } from "@/lib/suspension"
import { cleanup, closeDb, db, makeUser, refusingWrites } from "./helpers"
import { untilWaiting } from "./pair-lock"

const { hashRefreshToken, revokeRefreshToken, revokeUserRefreshTokens, signRefreshToken, storeRefreshToken } = mobileAuth

/*
 * A refresh replaces a token in one step, on real rows (SCRUM-1832): it retires the token's unused successor, stores the
 * new token and points the old one at it, or it changes nothing; and what it decides by is read in that step.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require("@/app/api/mobile/auth/refresh/route") as typeof import("@/app/api/mobile/auth/refresh/route")

const UNFINISHED = { status: 500, body: { success: false, error: "Failed to refresh token", errorCode: "SERVER_ERROR" } }
const REFUSED = { status: 401, body: { success: false, error: "Invalid or expired refresh token", errorCode: "UNAUTHORIZED" } }
const ENDED = {
  status: 401,
  body: {
    success: false,
    error: "Invalid or expired refresh token",
    errorCode: "SESSION_REVOKED_ELSEWHERE",
    reasonCode: "SESSION_REVOKED_ELSEWHERE",
  },
}
const forbidden = (error: string, reasonCode: string) => ({ status: 403, body: { success: false, error, errorCode: "FORBIDDEN", reasonCode } })
const REUSED = "[ERROR] Refresh token replayed after its successor was used, revoking all refresh tokens"

const users: string[] = []
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  await cleanup(users, [])
  await closeDb()
})

const jti = (token: string) => (jwt.decode(token) as { jti: string }).jti
const ids = (...tokens: string[]) => tokens.map(jti).sort()

async function person(role?: "app_admin") {
  const id = await makeUser("rf_one_step", role)
  users.push(id)
  return id
}

/** A session as a sign-in stores it. */
async function session(userId: string) {
  const token = signRefreshToken(userId, `${userId}@itest.invalid`)
  await storeRefreshToken(userId, token)
  return token
}

/** Somebody signed in on two phones. `other` is the second one's token. */
async function twoPhones() {
  const me = await person()
  return { me, token: await session(me), other: await session(me) }
}

const refresh = (refreshToken: string) =>
  route.POST(
    new NextRequest("http://localhost/api/mobile/auth/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    })
  )

/** What a refresh answers, whole. */
async function answerTo(token: string) {
  const res = await refresh(token)
  return { status: res.status, body: await res.json() }
}

/** A refresh that works, and the token it hands out. */
async function rotate(token: string) {
  const res = await refresh(token)
  expect(res.status).toBe(200)
  return ((await res.json()) as { data: { refreshToken: string } }).data.refreshToken
}

const rows = (userId: string) =>
  db.mobile_refresh_tokens.findMany({
    where: { user_id: userId },
    select: { id: true, revoked_at: true, replaced_by: true },
    orderBy: { id: "asc" },
  })
const live = async (userId: string) => (await rows(userId)).filter((row) => !row.revoked_at).map((row) => row.id)

/** Reads the error lines written from here to the end of the test. */
function errorLines() {
  const said = jest.spyOn(console, "error").mockImplementation(() => undefined)
  return () => said.mock.calls.map(([line]) => String(line))
}
const naming = (userId: string, lines: string[]) =>
  lines.filter((line) => line.includes(userId)).map((line) => line.split(" {")[0])

/** Runs `run` while another transaction holds the account's row: a refresh waits for it and is cancelled, nothing written. */
const whileAccountIsHeld = (userId: string, run: () => Promise<unknown>) =>
  db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 AS held FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`
      await run()
    },
    { timeout: 15_000 }
  )

/** Runs `meanwhile` while a refresh stands between its first check and its transaction, or in it about to store. */
async function whileUnderWay<T>(
  request: () => Promise<T>,
  meanwhile: () => Promise<unknown>,
  where: "before its transaction" | "about to store" = "before its transaction"
): Promise<T> {
  let arrive!: () => void
  const arrived = new Promise<void>((resolve) => (arrive = resolve))
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const pause = () => {
    arrive()
    return released
  }
  if (where === "about to store") {
    jest.spyOn(mobileAuth, "storeRefreshToken").mockImplementationOnce((...args) => pause().then(() => storeRefreshToken(...args)))
  } else {
    // The first check hashes too, and does not wait. The route awaits its own hash, the second, so that may be a promise.
    jest
      .spyOn(mobileAuth, "hashRefreshToken")
      .mockImplementationOnce(hashRefreshToken)
      .mockImplementationOnce((token) => pause().then(() => hashRefreshToken(token)) as never)
  }
  const answer = request()
  try {
    // Or its answer, if it never comes so far.
    await Promise.race([arrived, answer])
    await meanwhile()
  } finally {
    release()
    await answer
  }
  return answer
}

/** What refreshes of these tokens answer when all of them have come to wait behind `lock` before any goes on. */
async function togetherBehind(lock: (tx: Prisma.TransactionClient) => Promise<unknown>, tokens: string[]) {
  const { pending } = await db.$transaction(
    async (tx) => {
      await lock(tx)
      const started = tokens.map(refresh)
      await untilWaiting(tokens.length)
      return { pending: started }
    },
    { timeout: 15_000 }
  )
  return (await Promise.all(pending)).map((res) => res.status)
}

it.each<[name: string, failing: (userId: string, run: () => Promise<unknown>) => Promise<unknown>]>([
  ["before it reaches the session's rows", whileAccountIsHeld],
  [
    "where it stores the new token",
    (userId, run) => refusingWrites("mobile_refresh_tokens", "INSERT", `NEW.user_id = '${userId}'`, run),
  ],
])("a refresh that fails %s changes nothing, and the next try goes on", async (_name, failing) => {
  const { me, token, other } = await twoPhones()
  await rotate(token)
  const before = await rows(me)
  const lines = errorLines()

  await failing(me, async () => expect(await answerTo(token)).toEqual(UNFINISHED))

  expect(await rows(me)).toEqual(before)
  const next = await rotate(token)
  expect(await live(me)).toEqual(ids(other, next))
  expect(naming(me, lines())).toEqual(["[ERROR] Token refresh error"])
})

it("a refresh that failed, and the successor used since: the next try is refused, and every session has ended", async () => {
  const { me, token } = await twoPhones()
  const successor = await rotate(token)
  errorLines()

  await whileAccountIsHeld(me, async () => expect(await answerTo(token)).toEqual(UNFINISHED))
  await rotate(successor)

  expect(await answerTo(token)).toEqual(ENDED)
  expect(await live(me)).toEqual([])
})

it("two refreshes of one token at once: both answered, one live token, the other phone untouched", async () => {
  const { me, token, other } = await twoPhones()
  const successor = await rotate(token)

  const statuses = await togetherBehind(
    (tx) => tx.$queryRaw`SELECT 1 AS held FROM mobile_refresh_tokens WHERE id = ${jti(successor)} FOR UPDATE`,
    [token, token]
  )

  expect(statuses).toEqual([200, 200])
  const left = await live(me)
  expect(left).toHaveLength(2)
  expect(left).toContain(jti(other))
})

it.each([
  ["replaced already", true],
  ["still live", false],
])("a token %s at its first check, its successor used before its turn: refused once every session has ended", async (_name, replaced) => {
  const { me, token } = await twoPhones()
  const successor = replaced ? await rotate(token) : null
  const lines = errorLines()

  const answer = await whileUnderWay(
    () => answerTo(token),
    async () => rotate(successor ?? (await rotate(token)))
  )

  expect(answer).toEqual(ENDED)
  const after = await rows(me)
  expect(after.filter((row) => !row.revoked_at)).toEqual([])
  expect(naming(me, lines())).toEqual([REUSED])
  // No token and no token's id, in any line.
  const secrets = [token, ...after.map((row) => row.id)]
  expect(secrets.filter((secret) => lines().join("\n").includes(secret))).toEqual([])
})

it("two phones' tokens at once, the successor of each used: both refused, and every session has ended", async () => {
  const { me, token, other } = await twoPhones()
  for (const old of [token, other]) await rotate(await rotate(old))
  const lines = errorLines()

  // Reads and row locks pass this one, writes wait: each goes on only when the other has come as far.
  const statuses = await togetherBehind((tx) => tx.$executeRaw`LOCK TABLE mobile_refresh_tokens IN SHARE MODE`, [token, other])

  expect(statuses).toEqual([401, 401])
  expect(await live(me)).toEqual([])
  expect(naming(me, lines())).toEqual([REUSED, REUSED])
})

type Phones = { me: string; first: string; token: string; other: string }
it.each<[name: string, meanwhile: (phones: Phones) => Promise<string[]>, expected: typeof REFUSED]>([
  ["every session of the account ends", ({ me }) => revokeUserRefreshTokens(me).then(() => []), ENDED],
  ["its phone signs out", ({ me, token, other }) => revokeRefreshToken(token, undefined, me).then(() => [other]), REFUSED],
  ["the token before it is presented again", async ({ first, other }) => [other, await rotate(first)], REFUSED],
])("a refresh under way when %s stores nothing", async (_name, meanwhile, expected) => {
  const { me, token: first, other } = await twoPhones()
  const token = await rotate(first)
  let left: string[] = []

  const answer = await whileUnderWay(
    () => answerTo(token),
    async () => {
      left = await meanwhile({ me, first, token, other })
    }
  )

  expect(answer).toEqual(expected)
  expect(await live(me)).toEqual(ids(...left))
})

it("a refresh about to store when every session of the account ends: its new token has ended too", async () => {
  const { me, token } = await twoPhones()
  let ending: Promise<void> | undefined

  const res = await whileUnderWay(
    () => refresh(token),
    async () => {
      ending = revokeUserRefreshTokens(me)
      await untilWaiting(1)
    },
    "about to store"
  )
  await ending

  expect(res.status).toBe(200)
  expect(await live(me)).toEqual([])
})

it.each([
  [19, forbidden(suspendedMessageFor("guidelines"), "ACCOUNT_SUSPENDED")],
  [21, ENDED],
])("a token replaced %i minutes ago, its account suspended since: what it answers, and nothing changes", async (minutes, expected) => {
  const { me, token } = await twoPhones()
  await rotate(token)
  await db.mobile_refresh_tokens.update({
    where: { id: jti(token) },
    data: { revoked_at: new Date(Date.now() - minutes * 60_000) },
  })
  const admin = await person("app_admin")
  await db.$transaction((tx) => applySuspension(tx, me, admin))
  const before = await rows(me)
  errorLines()

  expect(await answerTo(token)).toEqual(expected)
  expect(await rows(me)).toEqual(before)
})

it.each<[name: string, block: (id: string) => Promise<unknown>, expected: typeof REFUSED]>([
  [
    "a staff account",
    (id) => db.user.update({ where: { id }, data: { role: "organizer" } }),
    forbidden(mobileAuth.STAFF_MESSAGE, "ACCOUNT_STAFF"),
  ],
  [
    "an account known to be under 18",
    (id) => db.profiles.create({ data: { id, name: "Test", onboarded: true, age: 16, under_18_since: new Date() } }),
    forbidden(UNDER_18_ACCOUNT, "AGE_RESTRICTED"),
  ],
])("a token replaced a moment ago, for %s: the account's own refusal, and nothing changes", async (_name, block, expected) => {
  const { me, token } = await twoPhones()
  await rotate(await rotate(token))
  await block(me)
  const before = await rows(me)
  const lines = errorLines()

  expect(await answerTo(token)).toEqual(expected)
  expect(await rows(me)).toEqual(before)
  expect(naming(me, lines())).toEqual([])
})
