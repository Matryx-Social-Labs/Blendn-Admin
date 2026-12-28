/*
 * Signing out has to take the push token with it.
 *
 * This was the worst defect in the product and it needed three things to fail
 * at once, which is why nobody caught it:
 *
 *  1. The client cleared its access token *before* firing the authenticated
 *     DELETE for the push token, so that request always 401'd.
 *  2. The Settings sign-out never attempted the removal at all.
 *  3. This route revoked refresh tokens and never touched `push_tokens`.
 *
 * The row then co-existed with the next user's, because the unique on that
 * table is `(user_id, token)` and not `(token)`. So the next person to sign in
 * on that phone received the previous account's notifications — and DM push
 * bodies carry up to 100 characters of verbatim message text. Only uninstalling
 * the app ever cleared it.
 *
 * The server half is tested rather than the client half because the server is
 * the one that cannot be raced: whatever the client does with its own storage,
 * the row is gone by the time this handler returns.
 */

const mockTx = {}
const mockDb = {
  push_tokens: { deleteMany: jest.fn() },
  // The check-in that ends with the last phone (SCRUM-1330): signout-last-phone.itest.ts, on real rows.
  mobile_refresh_tokens: { count: jest.fn() },
  event_check_ins: { findFirst: jest.fn() },
  $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(mockTx)),
}

const mockAuth = jest.fn()
const mockEndPhones = jest.fn()
const mockPhonesEnded = jest.fn()
const mockRevokeOne = jest.fn()
const mockCheckout = jest.fn()
const mockLogError = jest.fn()

jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/mobile-auth", () => ({
  getAuthenticatedUser: (...a: unknown[]) => mockAuth(...a),
  revokeRefreshToken: (...a: unknown[]) => mockRevokeOne(...a),
}))
jest.mock("@/lib/session-end", () => ({
  endPhoneSessions: (...a: unknown[]) => mockEndPhones(...a),
  phoneSessionsEnded: (...a: unknown[]) => mockPhonesEnded(...a),
}))
jest.mock("@/lib/checkout", () => ({ performCheckout: (...a: unknown[]) => mockCheckout(...a) }))
jest.mock("@/lib/logger", () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: (...a: unknown[]) => mockLogError(...a) } }))
jest.mock("@/lib/audit-log", () => ({
  auditLog: jest.fn(),
  getRequestIp: () => "127.0.0.1",
}))

import { NextRequest } from "next/server"

import { POST } from "@/app/api/mobile/auth/signout/route"
import { auditLog } from "@/lib/audit-log"

const USER = "11111111-1111-1111-1111-111111111111"
const DEVICE = "ExponentPushToken[this-phone]"

const req = (body?: Record<string, unknown>) =>
  new NextRequest("https://api.blendn.app/api/mobile/auth/signout", {
    method: "POST",
    ...(body ? { body: JSON.stringify(body) } : {}),
  })

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ userId: USER })
  mockDb.push_tokens.deleteMany.mockResolvedValue({ count: 1 })
  mockEndPhones.mockResolvedValue({ live: 1, at: new Date() })
  mockDb.mobile_refresh_tokens.count.mockResolvedValue(0)
  mockDb.event_check_ins.findFirst.mockResolvedValue(null)
})

describe("signing out clears the push token", () => {
  it("deletes this device's token when the client names it", async () => {
    await POST(req({ refreshToken: "rt-abc", pushToken: DEVICE }))

    expect(mockDb.push_tokens.deleteMany).toHaveBeenCalledWith({
      where: { user_id: USER, token: DEVICE },
    })
  })

  it("always scopes by user_id, so a shared phone keeps the other account's token", async () => {
    await POST(req({ refreshToken: "rt-abc", pushToken: DEVICE }))

    const { where } = mockDb.push_tokens.deleteMany.mock.calls[0][0]
    expect(where.user_id).toBe(USER)
  })

  it("clears every token when signing out of all devices", async () => {
    /*
     * "Signed out from all devices" has to mean everywhere. A phone still
     * holding a token after that is the same bug with a longer name.
     */
    await POST(req({}))

    expect(mockEndPhones).toHaveBeenCalledWith(mockTx, USER, "signout_all")
    expect(mockPhonesEnded).toHaveBeenCalledWith(USER, expect.any(Date))
    expect(mockDb.push_tokens.deleteMany).toHaveBeenCalledWith({
      where: { user_id: USER },
    })
  })

  it("clears every token when the client did not say which device it is", async () => {
    /*
     * An older build, or a cold start that lost the module-level ref. We cannot
     * delete the right row, and the two ways to be wrong are not symmetric:
     * clearing too much costs a re-registration, clearing too little leaves a
     * stranger reading somebody's DMs. Fail toward the annoyance.
     */
    await POST(req({ refreshToken: "rt-abc" }))

    expect(mockEndPhones).not.toHaveBeenCalled()
    expect(mockDb.push_tokens.deleteMany).toHaveBeenCalledWith({
      where: { user_id: USER },
    })
  })

  it("clears every token when the body is absent entirely", async () => {
    await POST(req())

    expect(mockEndPhones).toHaveBeenCalledWith(mockTx, USER, "signout_all")
    expect(mockPhonesEnded).toHaveBeenCalledWith(USER, expect.any(Date))
    expect(mockDb.push_tokens.deleteMany).toHaveBeenCalledWith({
      where: { user_id: USER },
    })
  })

  it("does not touch tokens for an unauthenticated caller", async () => {
    mockAuth.mockResolvedValue(null)

    const res = await POST(req({ pushToken: DEVICE }))

    expect(res.status).toBe(401)
    expect(mockDb.push_tokens.deleteMany).not.toHaveBeenCalled()
  })
})

describe("a sign-out that did not end the session", () => {
  it("clears this device's push token whatever the answer", async () => {
    // The push token goes whatever became of the session, and before the answer.
    mockRevokeOne.mockRejectedValueOnce(new Error("connection lost"))

    const res = await POST(req({ refreshToken: "rt-abc", pushToken: DEVICE }))

    expect(mockDb.push_tokens.deleteMany).toHaveBeenCalledWith({ where: { user_id: USER, token: DEVICE } })
    expect(res.status).toBe(500)
    // The session may still be live, so nobody has left the room and no sign-out is recorded.
    expect(mockDb.mobile_refresh_tokens.count).not.toHaveBeenCalled()
    expect(mockDb.event_check_ins.findFirst).not.toHaveBeenCalled()
    expect(auditLog).not.toHaveBeenCalled()
  })

  it("logs a push token it could not clear as well", async () => {
    // The session's own failure is logged where it happens (`revokeRefreshToken`, revoke-jti-and-probe-token.test.ts).
    mockRevokeOne.mockRejectedValueOnce(new Error("the session"))
    mockDb.push_tokens.deleteMany.mockRejectedValue(new Error("the push token"))

    const res = await POST(req({ refreshToken: "rt-abc", pushToken: DEVICE }))

    expect(mockLogError.mock.calls).toEqual([["Signout error", { error: "the push token" }]])
    expect(res.status).toBe(500)
  })

  it("clears no push token unless every session ended", async () => {
    // Signing out everywhere is all or nothing, push tokens included.
    mockEndPhones.mockRejectedValueOnce(new Error("connection lost"))

    const res = await POST(req({}))

    expect(res.status).toBe(500)
    expect(mockDb.push_tokens.deleteMany).not.toHaveBeenCalled()
  })
})

describe("a check-out that fails at sign-out", () => {
  it("is logged with who it was and no token, and the sign-out stands", async () => {
    // The session is already revoked: a 500 here would tell the app it is still signed in.
    mockDb.event_check_ins.findFirst.mockResolvedValue({ id: "row-1" })
    mockCheckout.mockRejectedValue(new Error("connection lost"))

    const res = await POST(req({ refreshToken: "rt-abc", pushToken: DEVICE }))

    expect(res.status).toBe(200)
    expect(mockCheckout).toHaveBeenCalledWith("row-1", "manual", expect.any(Date))
    expect(mockLogError.mock.calls).toEqual([["Check-out at sign-out failed", { userId: USER, error: "connection lost" }]])
  })
})

it("asks for this person's open check-in and nobody else's", async () => {
  // On the query itself: `findFirst` has no order, so on real rows a missing filter can still land on the right one.
  await POST(req({ refreshToken: "rt-abc", pushToken: DEVICE }))

  expect(mockDb.event_check_ins.findFirst).toHaveBeenCalledWith({
    where: { user_id: USER, status: "checked_in" },
    select: { id: true },
  })
})
