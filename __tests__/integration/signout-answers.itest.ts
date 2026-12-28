import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
// The app's own pool, built on its first query: a statement that waits for a locked row is cancelled after a second.
process.env.DATABASE_STATEMENT_TIMEOUT_MS = "1000"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import jwt from "jsonwebtoken"
import { signAccessToken, signRefreshToken, storeRefreshToken } from "@/lib/mobile-auth"
import { cleanup, closeDb, db, makeUser } from "./helpers"

/*
 * What a sign-out that names its session answers, on real rows (SCRUM-1811).
 * `__tests__/signout-clears-push-tokens.test.ts` has the same route with the
 * database mocked: no check-out and no audit row when the session was not ended.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const signout = require("@/app/api/mobile/auth/signout/route") as typeof import("@/app/api/mobile/auth/signout/route")

const users: string[] = []
afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, [])
  await closeDb()
})

/** Somebody signed in on one phone, which has registered for pushes. */
async function person() {
  const id = await makeUser("so_answers")
  users.push(id)
  const refresh = signRefreshToken(id, `${id}@itest.invalid`)
  await storeRefreshToken(id, refresh)
  const push = `ExponentPushToken[${id}]`
  await db.push_tokens.create({ data: { user_id: id, token: push, platform: "ios" } })
  return { id, refresh, push, access: signAccessToken(id, `${id}@itest.invalid`) }
}

const signOut = (access: string, body: { refreshToken: string; pushToken?: string }) =>
  signout.POST(
    new NextRequest("http://localhost/api/mobile/auth/signout", {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  )

const liveSessions = (userId: string) => db.mobile_refresh_tokens.count({ where: { user_id: userId, revoked_at: null } })

const part = (text: string) => Buffer.from(text).toString("base64url")

it.each([
  ["plain text", "not a token"],
  ["claims that are not JSON", `${part('{"alg":"HS256","typ":"JWT"}')}.${part("not json")}.c2ln`],
  ["an id that cannot be a row", jwt.sign({ jti: "not-a-row" }, "any-secret-of-sufficient-length-here")],
])("answers 200 to a body that names no session, and ends none: %s", async (_case, refreshToken) => {
  const me = await person()

  const res = await signOut(me.access, { refreshToken })

  expect(res.status).toBe(200)
  expect(await liveSessions(me.id)).toBe(1)
})

it("answers from what the database did", async () => {
  const me = await person()
  const { id: row } = await db.mobile_refresh_tokens.findFirstOrThrow({ where: { user_id: me.id }, select: { id: true } })
  const said = jest.spyOn(console, "error").mockImplementation(() => undefined)

  // Another transaction holds the session's row, so the route's write waits for it and is cancelled.
  const res = await db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 AS held FROM mobile_refresh_tokens WHERE id = ${row}::uuid FOR UPDATE`
      return signOut(me.access, { refreshToken: me.refresh, pushToken: me.push })
    },
    { timeout: 15_000 }
  )
  const lines = said.mock.calls.flat().join("\n")
  said.mockRestore()

  expect(res.status).toBe(500)
  expect(await liveSessions(me.id)).toBe(1)
  expect(await db.push_tokens.count({ where: { user_id: me.id } })).toBe(0)
  // The line as it is written for a real error: whose session, which row and once, and no token.
  expect(lines).toContain(me.id)
  expect(lines.split(row)).toHaveLength(2)
  expect(lines).not.toContain(me.refresh)
})
