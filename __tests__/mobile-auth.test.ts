process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"

// `jose` ships ESM-only and ts-jest can't transform it. It's only reached by
// Apple ID token verification, which these tests don't exercise.
jest.mock("jose", () => ({
  jwtVerify: jest.fn(),
  createRemoteJWKSet: jest.fn(),
}))

const mockDb = {
  $queryRaw: jest.fn(),
  $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>): Promise<unknown> => work(mockDb)),
  user: { update: jest.fn() },
  push_tokens: { deleteMany: jest.fn() },
  mobile_refresh_tokens: {
    count: jest.fn(),
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
}

jest.mock("@/lib/db", () => ({ db: mockDb }))

// The stored hash in these fixtures is not real; the graced-replay path is the
// one that reaches the compare, so it is answered explicitly per test.
const mockBcryptCompare = jest.fn()
jest.mock("bcryptjs", () => ({
  ...jest.requireActual("bcryptjs"),
  compare: (...a: unknown[]) => mockBcryptCompare(...a),
}))

import { createHash } from "crypto"
import jwt from "jsonwebtoken"
import {
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  storeRefreshToken,
  extractBearerToken,
} from "@/lib/mobile-auth"
import * as sessionEnd from "@/lib/session-end"

const USER = "user_abc"
const EMAIL = "user@example.com"

beforeEach(() => {
  jest.clearAllMocks()
})

describe("signAccessToken / verifyAccessToken", () => {
  it("round-trips the user identity", () => {
    const decoded = verifyAccessToken(signAccessToken(USER, EMAIL))

    expect(decoded).not.toBeNull()
    expect(decoded!.userId).toBe(USER)
    expect(decoded!.email).toBe(EMAIL)
    expect(decoded!.type).toBe("access")
  })

  it("issues access tokens with a 15-minute lifetime", () => {
    const decoded = verifyAccessToken(signAccessToken(USER, EMAIL))!
    expect(decoded.exp! - decoded.iat!).toBe(15 * 60)
  })

  it("rejects a refresh token presented as an access token", () => {
    // Type confusion: a 30-day refresh token must not be usable as a 15-minute
    // access credential just because both are signed with the same secret.
    expect(verifyAccessToken(signRefreshToken(USER, EMAIL))).toBeNull()
  })

  it("rejects a token signed with a different secret", () => {
    const forged = jwt.sign({ userId: USER, email: EMAIL, type: "access" }, "wrong-secret")
    expect(verifyAccessToken(forged)).toBeNull()
  })

  it("rejects a tampered payload", () => {
    const [header, , signature] = signAccessToken(USER, EMAIL).split(".")
    const forgedPayload = Buffer.from(
      JSON.stringify({ userId: "attacker", email: EMAIL, type: "access" })
    ).toString("base64url")

    expect(verifyAccessToken(`${header}.${forgedPayload}.${signature}`)).toBeNull()
  })

  it("rejects an expired token", () => {
    const expired = jwt.sign(
      { userId: USER, email: EMAIL, type: "access" },
      process.env.MOBILE_JWT_SECRET!,
      { expiresIn: "-1s" }
    )
    expect(verifyAccessToken(expired)).toBeNull()
  })

  it("rejects garbage without throwing", () => {
    expect(verifyAccessToken("not-a-jwt")).toBeNull()
    expect(verifyAccessToken("")).toBeNull()
  })
})

describe("signRefreshToken", () => {
  it("carries a jti so the token can be tracked and revoked in the DB", () => {
    // storeRefreshToken uses this jti as the mobile_refresh_tokens row id;
    // without it, rotation and revocation have nothing to key on.
    const decoded = jwt.decode(signRefreshToken(USER, EMAIL)) as Record<string, unknown>
    expect(decoded.jti).toEqual(expect.any(String))
    expect(decoded.type).toBe("refresh")
  })

  it("issues a distinct jti per token so rotation is traceable", () => {
    const a = jwt.decode(signRefreshToken(USER, EMAIL)) as Record<string, unknown>
    const b = jwt.decode(signRefreshToken(USER, EMAIL)) as Record<string, unknown>
    expect(a.jti).not.toBe(b.jti)
  })

  it("issues refresh tokens with a 30-day lifetime", () => {
    const decoded = jwt.decode(signRefreshToken(USER, EMAIL)) as Record<string, number>
    expect(decoded.exp - decoded.iat).toBe(30 * 24 * 60 * 60)
  })
})

describe("extractBearerToken", () => {
  it("pulls the token out of a well-formed header", () => {
    expect(extractBearerToken("Bearer abc.def.ghi")).toBe("abc.def.ghi")
  })

  it("returns null for a missing or malformed header", () => {
    expect(extractBearerToken(null)).toBeNull()
    expect(extractBearerToken("")).toBeNull()
    expect(extractBearerToken("abc.def.ghi")).toBeNull()
    expect(extractBearerToken("Basic abc")).toBeNull()
  })

  it("is case-sensitive on the scheme", () => {
    expect(extractBearerToken("bearer abc")).toBeNull()
  })
})

describe("storeRefreshToken", () => {
  it("refuses to store a token with no jti instead of writing undefined as the row id", async () => {
    const noJti = jwt.sign(
      { userId: USER, email: EMAIL, type: "refresh" },
      process.env.MOBILE_JWT_SECRET!
    )
    await expect(storeRefreshToken(USER, noJti)).rejects.toThrow(/jti/)
    expect(mockDb.mobile_refresh_tokens.create).not.toHaveBeenCalled()
  })

  it("keys the row on the token's jti so rotation can find it", async () => {
    const token = signRefreshToken(USER, EMAIL)
    const { jti } = jwt.decode(token) as { jti: string }

    await storeRefreshToken(USER, token)

    expect(mockDb.mobile_refresh_tokens.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ id: jti, user_id: USER }),
      })
    )
  })
})

describe("verifyRefreshToken — reuse handling", () => {
  const withStoredToken = (overrides: Record<string, unknown>) => {
    const token = signRefreshToken(USER, EMAIL)
    const { jti } = jwt.decode(token) as { jti: string }
    mockDb.mobile_refresh_tokens.findUnique.mockResolvedValue({
      id: jti,
      user_id: USER,
      token_hash: "$2a$04$notarealhash",
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null,
      ...overrides,
    })
    return token
  }

  it("rejects an unknown token", async () => {
    mockDb.mobile_refresh_tokens.findUnique.mockResolvedValue(null)
    await expect(verifyRefreshToken(signRefreshToken(USER, EMAIL))).resolves.toBeNull()
  })

  it("accepts a token replayed seconds after rotation, and writes nothing", async () => {
    /*
     * The refresh route rotates before the client has stored the new pair. A
     * client whose refresh timed out replays the old token — that is recovery,
     * not theft. This used to reject it without touching the family, which
     * still signed *this* device out: the issued pair reached nobody and the
     * held pair was dead. Driven on an emulator, thirty minutes in. Whether its
     * successor was used is read where the route replaces the token.
     */
    const token = withStoredToken({ revoked_at: new Date(Date.now() - 5_000), replaced_by: "succ-1" })
    mockBcryptCompare.mockResolvedValue(true)

    await expect(verifyRefreshToken(token)).resolves.toMatchObject({ userId: USER, type: "refresh" })
    expect(mockDb.mobile_refresh_tokens.updateMany).not.toHaveBeenCalled()
  })

  it("accepts it a quarter of an hour later too (the idle phone, SCRUM-138), and writes nothing", async () => {
    const token = withStoredToken({ revoked_at: new Date(Date.now() - 869_000), replaced_by: "succ-1" })
    mockBcryptCompare.mockResolvedValue(true)
    await expect(verifyRefreshToken(token)).resolves.toMatchObject({ userId: USER, type: "refresh" })
    expect(mockDb.mobile_refresh_tokens.updateMany).not.toHaveBeenCalled()
  })

  it("still rejects a graced replay whose hash does not match", async () => {
    const token = withStoredToken({ revoked_at: new Date(Date.now() - 5_000), replaced_by: "succ-1" })
    mockBcryptCompare.mockResolvedValue(false)
    await expect(verifyRefreshToken(token)).resolves.toBeNull()
  })

  it("passes on an error while it reads why a successor ended", async () => {
    const { count, findUnique, updateMany } = mockDb.mobile_refresh_tokens
    // Bound to an installation, and presented naming none: the one case that reads it here.
    const token = withStoredToken({
      revoked_at: new Date(Date.now() - 5_000),
      replaced_by: "succ-1",
      device_info: { installationId: "a-phone" },
    })
    count.mockResolvedValueOnce(0)
    // The first read is the token's own row; the second, of its successor, fails.
    findUnique.mockResolvedValueOnce(await findUnique()).mockRejectedValueOnce(new Error("connection lost"))

    await expect(verifyRefreshToken(token)).rejects.toThrow("connection lost")
    // Nothing is ended on a reason that could not be read.
    expect(updateMany).not.toHaveBeenCalled()
  })

  it("revokes the whole family when a token is replayed long after rotation", async () => {
    const token = withStoredToken({ revoked_at: new Date(Date.now() - 25 * 60_000) })

    await expect(verifyRefreshToken(token)).resolves.toBeNull()
    expect(mockDb.mobile_refresh_tokens.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { user_id: USER, revoked_at: null },
        data: { revoked_at: expect.any(Date), revoked_reason: "signout_all" },
      })
    )
  })

  it("tells the phones once the ending is committed, and only then", async () => {
    const order: string[] = []
    const told = jest.spyOn(sessionEnd, "phoneSessionsEnded").mockImplementation(() => void order.push("told"))
    const token = withStoredToken({ revoked_at: new Date(Date.now() - 25 * 60_000) })

    mockDb.$transaction.mockImplementationOnce(async (work) => {
      const ended = await work(mockDb)
      order.push("committed")
      return ended
    })
    await expect(verifyRefreshToken(token)).resolves.toBeNull()
    expect(order).toEqual(["committed", "told"])

    mockDb.$transaction.mockImplementationOnce(async (work) => {
      await work(mockDb)
      throw new Error("connection lost")
    })
    await expect(verifyRefreshToken(token)).rejects.toThrow("connection lost")
    expect(order).toEqual(["committed", "told"])
    told.mockRestore()
  })

  it("rejects a DB-expired token", async () => {
    const token = withStoredToken({ expires_at: new Date(Date.now() - 1_000) })
    await expect(verifyRefreshToken(token)).resolves.toBeNull()
    expect(mockDb.mobile_refresh_tokens.updateMany).not.toHaveBeenCalled()
  })

  it("rejects an access token presented as a refresh token", async () => {
    await expect(verifyRefreshToken(signAccessToken(USER, EMAIL))).resolves.toBeNull()
    expect(mockDb.mobile_refresh_tokens.findUnique).not.toHaveBeenCalled()
  })
})

/*
 * Refresh tokens are hashed with SHA-256, not bcrypt.
 *
 * bcrypt is for guessable secrets; a refresh token is a signed JWT with a random
 * jti, so a slow hash buys nothing. It cost two ~250 ms bcryptjs runs on the event
 * loop per refresh (579 ms p50 on staging), and bcrypt reads only the first 72
 * bytes — for a JWT, the header and the start of `userId`, the same for every
 * token a user holds. Rows written before this keep verifying through bcrypt.
 */
describe("refresh token hashing", () => {
  const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")
  const rowFor = (token: string, token_hash: string) => {
    const { jti } = jwt.decode(token) as { jti: string }
    mockDb.mobile_refresh_tokens.findUnique.mockResolvedValue({
      id: jti,
      user_id: USER,
      token_hash,
      expires_at: new Date(Date.now() + 60_000),
      revoked_at: null,
    })
  }

  it("stores the SHA-256 of the whole token", async () => {
    const token = signRefreshToken(USER, EMAIL)
    await storeRefreshToken(USER, token)
    const { data } = mockDb.mobile_refresh_tokens.create.mock.calls[0][0]
    expect(data.token_hash).toBe(sha256(token))
  })

  it("verifies a token against its SHA-256 row without touching bcrypt", async () => {
    const token = signRefreshToken(USER, EMAIL)
    rowFor(token, sha256(token))
    await expect(verifyRefreshToken(token)).resolves.toMatchObject({ userId: USER, type: "refresh" })
    expect(mockBcryptCompare).not.toHaveBeenCalled()
  })

  it("rejects a row hashed from another token of the same user", async () => {
    // Both share their first 72 bytes, so bcrypt would have matched them.
    const held = signRefreshToken(USER, EMAIL)
    const other = signRefreshToken(USER, EMAIL)
    expect(held.slice(0, 72)).toBe(other.slice(0, 72))
    rowFor(held, sha256(other))
    await expect(verifyRefreshToken(held)).resolves.toBeNull()
  })

  it("still verifies a row written as bcrypt before the switch, so nobody is signed out", async () => {
    const token = signRefreshToken(USER, EMAIL)
    rowFor(token, "$2a$12$legacyrowfromthebcryptdays")
    mockBcryptCompare.mockResolvedValue(true)
    await expect(verifyRefreshToken(token)).resolves.toMatchObject({ userId: USER })
    expect(mockBcryptCompare).toHaveBeenCalledWith(token, "$2a$12$legacyrowfromthebcryptdays")
  })
})
