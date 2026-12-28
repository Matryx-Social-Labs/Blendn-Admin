import { logger } from "./logger"
import jwt from "jsonwebtoken"
import { createHash, randomUUID, timingSafeEqual } from "crypto"
import bcrypt from "bcryptjs"
import { jwtVerify, createRemoteJWKSet } from "jose"
import { db } from "./db"
import { recentlyBlocked } from "./account-blocklist"
import { isUuid } from "./api-input"
import { SYSTEM_USER_ID } from "./event-kind"
import { PRODUCT_EVENTS, record } from "./product-events"
import { endPhoneSessions, phoneSessionsEnded } from "./session-end"
import { Prisma } from "@prisma/client"
import { oauthDisplayName } from "./moderation/oauth-name"
import { isSuspendedIdentity } from "./suspended-identity"

function getJwtSecret(): string {
  const secret = process.env.MOBILE_JWT_SECRET
  if (!secret) {
    throw new Error("MOBILE_JWT_SECRET environment variable is not set")
  }
  return secret
}
const GOOGLE_CLIENT_IDS = [
  process.env.GOOGLE_WEB_CLIENT_ID,
  process.env.GOOGLE_IOS_CLIENT_ID,
  process.env.GOOGLE_ANDROID_CLIENT_ID,
].filter(Boolean) as string[]

// Apple identity tokens issued to the native app have this as the audience
const APPLE_AUDIENCE = process.env.APPLE_BUNDLE_ID || "com.matryxsociallabs.blendn"
const appleJwks = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"))

const ACCESS_TOKEN_EXPIRY = "15m"
const REFRESH_TOKEN_EXPIRY = "30d"
const REFRESH_TOKEN_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000 // 30 days in ms

/**
 * How long after rotation a replayed refresh token is treated as a client
 * retry rather than as theft.
 *
 * The refresh route revokes the old token *before* the client has stored the
 * new one, so a lost response (app backgrounded or killed mid-refresh, flaky
 * network) leaves the client holding a token the server already revoked.
 * Replaying it is the normal recovery path, not an attack — and because
 * `mobile_refresh_tokens` has no family/chain column, the theft response can
 * only revoke *every* session for the user. Without this window an interrupted
 * refresh on one phone signs the user out on all their devices.
 *
 * Sixty seconds was the first value, and it covered a client that retries
 * at once. The client does not: after a timed-out refresh it keeps the old
 * token and presents it at the *next* 401, which on an idle phone is one
 * access-token lifetime later. Driven on staging (SCRUM-138): a rotation at
 * 20:50 UTC, the phone's replay 869 s later, and every session for the
 * account revoked as "reuse" — the user found the sign-in screen next morning.
 *
 * So the window is the access-token lifetime plus a margin, and it applies
 * only while the successor has **never been used** (still live, not itself
 * rotated). A successor that was used means somebody else already holds the
 * chain, and a replay of its predecessor is the theft signature whatever the
 * clock says. A stolen token replayed inside the window still costs the thief
 * nothing they did not already have, and the legitimate device's next refresh
 * ends the family exactly as before.
 */
const REFRESH_REUSE_GRACE_MS = 20 * 60 * 1000 // the 15-minute access token, plus a margin
/** How long a revoked row outlives its revocation — comfortably past the grace. */
const REVOKED_TOKEN_RETENTION_MS = 60 * 60 * 1000

export interface TokenPayload {
  userId: string
  email: string
  type: "access" | "refresh"
  jti?: string
}

export interface DecodedToken extends TokenPayload {
  iat: number
  exp: number
}

/*
 * Refresh tokens are hashed with SHA-256, not bcrypt. A slow hash protects a
 * guessable secret; a refresh token is a signed JWT carrying a random jti, so
 * bcrypt bought nothing and cost two ~250 ms bcryptjs runs on the event loop per
 * refresh (579 ms p50 on staging, 2026-10-18). It also read only the first 72
 * bytes — the header and the start of `userId`, alike for every token a user holds.
 */
export const hashRefreshToken = (token: string): string => createHash("sha256").update(token).digest("hex")

/**
 * Rows written before the switch hold a bcrypt hash and still verify through
 * bcrypt, so nobody is signed out by the deploy.
 * ponytail: drop the bcrypt branch once every pre-switch row has expired —
 * 30 days (REFRESH_TOKEN_EXPIRY) after this ships to production. Confirm with
 * `SELECT count(*) FROM mobile_refresh_tokens WHERE token_hash LIKE '$2%' AND
 * expires_at > now()` returning 0 first.
 */
async function refreshTokenMatches(token: string, stored: string): Promise<boolean> {
  if (stored.startsWith("$2")) return bcrypt.compare(token, stored)
  const given = Buffer.from(hashRefreshToken(token))
  const want = Buffer.from(stored)
  return given.length === want.length && timingSafeEqual(given, want)
}

/**
 * Why this account may not hold a session — or `null` if it may.
 *
 * Suspension existed as two columns and one check, in `socket-ops-auth.ts`,
 * which guards the *organiser* ops socket. Nothing on the mobile side looked at
 * it, so suspending an attendee stopped them opening a dashboard they never had
 * and let them carry on in the app. A moderation queue whose only real lever
 * does nothing is worse than one that admits it has no lever.
 *
 * Pure, and takes the fields rather than an id, because every caller has
 * already loaded the user — a helper that re-queried would add a round trip to
 * the two hottest auth paths to re-read what the caller is holding.
 *
 * Deletion comes back as its own reason so callers keep saying "invalid email
 * or password" to a deleted account and never confirm it existed. Suspension is
 * the opposite: the person is told, because a silent failure to sign in is
 * indistinguishable from a bug and generates a support thread instead of an
 * appeal.
 *
 * This is checked where tokens are *issued* — sign-in, OAuth, refresh, session.
 * `getAuthenticatedUser` adds one more, cheap, check: `recentlyBlocked`, a
 * per-process set of accounts deleted or suspended in the last few minutes
 * (and of phones signed out, whose older tokens it refuses — SCRUM-603),
 * refreshed from one query every 30 seconds. Because deletion and
 * suspension revoke refresh tokens, the only access token that can outlive
 * either is at most one lifetime old — so the set only ever needs the last
 * twenty minutes, and it is small. Without it, a deleted account's still-valid
 * token could put a name back on the erased profile and RSVP for it for
 * fifteen minutes (SCRUM-132), and a suspended one kept a live session for
 * the same span (SCRUM-119 recorded the bound; this closes it to seconds).
 */
export function accountBlockReason(
  user: {
    id?: string
    deletedAt: Date | null
    suspended_at: Date | null
    role: string
    /** Required, so a caller whose select leaves it out does not typecheck: a missing stamp would read as "not locked". */
    profile: { under_18_since: Date | null } | null
  } | null
): AccountBlock | null {
  // The owner of every venue day is nobody to be (lib/event-kind.ts).
  if (!user || user.deletedAt || user.id === SYSTEM_USER_ID) return "deleted"
  if (user.suspended_at) return "suspended"
  /*
   * Known to be under 18 and stamped (scripts/under-18-accounts.ts, D-026): the
   * account is locked until a staff correction clears the stamp or it is
   * erased. Only the stamp: an unstamped account with an age under 18 on file
   * is refused at each entry instead (`participationDenial`, lib/age.ts).
   */
  if (user.profile?.under_18_since) return "under_18"
  /*
   * The app is for attendees (SCRUM-198). Organisers, venue owners, sponsors
   * and admins have the dashboard, and an operator app is planned for after
   * the launch; until then a staff account in the attendee app is a person
   * checking in to their own event and rating it. Read from the row, never
   * the token — a role change must not outlive a 30-day refresh cycle.
   */
  if (user.role !== "attendee") return "staff"
  return null
}

export type AccountBlock = "deleted" | "suspended" | "staff" | "under_18"

/** What a suspended account is told, in the app, at every entry point. */
export const SUSPENDED_MESSAGE =
  "This account has been suspended. Contact support@blendn.app if you think that’s a mistake."

/** What a staff account is told, in the app, at every entry point but the password sign-in (a generic 401 there). */
export const STAFF_MESSAGE =
  "This app is for attendees. Organizers, venue owners and sponsors sign in at the dashboard."

/**
 * Sign an access token (15 min expiry)
 */
export function signAccessToken(userId: string, email: string): string {
  const payload: TokenPayload = {
    userId,
    email,
    type: "access",
  }
  return jwt.sign(payload, getJwtSecret(), { expiresIn: ACCESS_TOKEN_EXPIRY })
}

/**
 * Sign a refresh token (30 day expiry) with a jti for DB lookup
 */
export function signRefreshToken(userId: string, email: string): string {
  const tokenId = randomUUID()
  const payload: TokenPayload = {
    userId,
    email,
    type: "refresh",
    jti: tokenId,
  }
  return jwt.sign(payload, getJwtSecret(), { expiresIn: REFRESH_TOKEN_EXPIRY })
}

/**
 * Verify and decode an access token
 */
export function verifyAccessToken(token: string): DecodedToken | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as DecodedToken
    if (decoded.type !== "access") {
      return null
    }
    return decoded
  } catch {
    return null
  }
}

/**
 * The account of a refresh token we signed that has not expired, or `null`. The
 * signature only: whether its session still stands is `verifyRefreshToken`'s.
 */
export function refreshTokenAccount(token: string): string | null {
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as DecodedToken
    return decoded.type === "refresh" ? decoded.userId : null
  } catch {
    return null
  }
}

/**
 * Store a hashed refresh token in the database
 * Uses the JWT's jti claim as the record ID for lookups
 */
export async function storeRefreshToken(
  userId: string,
  token: string,
  deviceInfo?: Prisma.InputJsonValue,
  /** A transaction to write in, with the hash made before its row lock was taken. */
  within?: { client: Prisma.TransactionClient; tokenHash: string }
): Promise<void> {
  // Decode without verification to extract jti (we just signed it)
  const decoded = jwt.decode(token) as DecodedToken | null
  if (!decoded?.jti) {
    // signRefreshToken always sets a jti; if it is missing the token is not one
    // of ours and there would be nothing to key rotation or revocation on.
    throw new Error("Cannot store a refresh token without a jti")
  }

  const tokenHash = within?.tokenHash ?? hashRefreshToken(token)
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_EXPIRY_MS)

  await (within?.client ?? db).mobile_refresh_tokens.create({
    data: {
      id: decoded.jti,
      user_id: userId,
      token_hash: tokenHash,
      /*
       * Spread, not `device_info: deviceInfo`.
       *
       * `strictUndefinedChecks` makes an explicit `undefined` a runtime error
       * rather than "leave this field alone", and `deviceInfo` is optional —
       * every caller that omits it was sending `undefined`. That took down
       * **every authentication path at once**: signup, signin and refresh all
       * store a refresh token through here, so nobody could get a token at all.
       *
       * It is invisible to `tsc` (the field is optional) and to the unit suite
       * (which mocks `@/lib/db`), which is exactly the failure mode the flag's
       * own rollout note predicted: "do not enable the flag alone — it
       * typechecks and tests green while being broken in production".
       */
      ...(deviceInfo !== undefined ? { device_info: deviceInfo } : {}),
      expires_at: expiresAt,
    },
  })
}

/**
 * Why `endPhoneSessions` revoked a refresh token, as stored in
 * `mobile_refresh_tokens.revoked_reason` — and the `errorCode` the refresh
 * answers with when that token is presented again (Flow 15). Suspension and
 * deletion are not here: they answer `ACCOUNT_SUSPENDED` / `ACCOUNT_DELETED`
 * from the account itself.
 */
export const REVOKED_REASON_CODE = {
  password_reset: "PASSWORD_RESET",
  signout_all: "SESSION_REVOKED_ELSEWHERE",
} as const
export type RevokedReason = keyof typeof REVOKED_REASON_CODE

/**
 * Why a refused refresh token was refused, for the token's holder (Flow 15): a
 * suspension that ended it, an erased account, or a password reset / sign-out
 * everywhere (`REVOKED_REASON_CODE`). One signature check and at most two reads.
 * Scoped as tightly as each case allows, so a leaked old token is not a 30-day
 * oracle for the account's standing:
 *
 * - suspension: a token we signed, unexpired, whose row was revoked **at or after**
 *   the account's `suspended_at` (a session live when the suspension landed; SCRUM-290);
 * - deletion: a token we signed, unexpired, whose row is **gone** (erasure
 *   hard-deletes them) for a user whose `deletedAt` is set. A row that still
 *   exists says nothing about deletion;
 * - reason: a row of the same user, revoked, carrying a `revoked_reason`.
 *
 * Anything else (forged, expired, an ordinary sign-out, a rotation) is null: the
 * plain 401 it always was. A suspension carries its `owner`, the verified token's
 * account, so its holder is told the category (`accountRefusal`).
 */
export type RefusedRefreshReason = "ACCOUNT_SUSPENDED" | "ACCOUNT_DELETED" | (typeof REVOKED_REASON_CODE)[RevokedReason]

export async function refusedRefreshReason(
  token: string
): Promise<{ code: RefusedRefreshReason; owner?: { suspension_reason: string | null } } | null> {
  let claim: DecodedToken
  try {
    claim = jwt.verify(token, getJwtSecret()) as DecodedToken
  } catch {
    return null
  }
  if (claim.type !== "refresh" || !claim.jti) return null

  const row = await db.mobile_refresh_tokens.findUnique({
    where: { id: claim.jti },
    select: {
      user_id: true,
      revoked_at: true,
      revoked_reason: true,
      user: { select: { suspended_at: true, deletedAt: true, suspension_reason: true } },
    },
  })
  if (!row) {
    const user = await db.user.findUnique({ where: { id: claim.userId }, select: { deletedAt: true } })
    return user?.deletedAt ? { code: "ACCOUNT_DELETED" } : null
  }
  if (row.user_id !== claim.userId) return null

  const suspendedAt = row.user.suspended_at
  if (!row.user.deletedAt && suspendedAt && row.revoked_at && row.revoked_at >= suspendedAt) return { code: "ACCOUNT_SUSPENDED", owner: row.user }
  const code = row.revoked_at && row.revoked_reason ? REVOKED_REASON_CODE[row.revoked_reason as RevokedReason] : undefined
  if (code) return { code }
  return null
}

export type SignInMethod = "password" | "google" | "apple"

/**
 * What this account can sign in with, for the one row the app shows or hides.
 * The session does not know which way *this* phone signed in (the tokens carry
 * no method), so it answers for the account: a password first — it is the
 * method that has a password to change — else the provider linked most
 * recently. `oauth_accounts` must be loaded newest first.
 */
export function signInMethodOf(user: { password: string | null; oauth_accounts: { provider: string }[] }): SignInMethod {
  if (user.password) return "password"
  const provider = user.oauth_accounts[0]?.provider
  return provider === "google" || provider === "apple" ? provider : "password"
}

/** The installation a refresh session recorded (`deviceInfo.installationId`), if the app sent one. */
export function installationOf(deviceInfo: Prisma.JsonValue | null | undefined): string | null {
  const id = deviceInfo && typeof deviceInfo === "object" && !Array.isArray(deviceInfo) ? deviceInfo.installationId : null
  return typeof id === "string" ? id : null
}

/** Whether a refresh row was ended deliberately (`endPhoneSessions`), not rotated or used. */
async function endedOnPurpose(id: string, client: Prisma.TransactionClient = db): Promise<boolean> {
  const row = await client.mobile_refresh_tokens.findUnique({ where: { id }, select: { revoked_reason: true } })
  return row?.revoked_reason != null
}

/**
 * Retire the successor of a token that is being replaced again, in the transaction that replaces it and under that
 * token's row lock. The lost-response case has one shape: the successor nobody stored is still live and was never
 * itself rotated. When it is not, it was ended on purpose (sign-out everywhere, a reset), or somebody used it, and
 * that is reuse.
 */
export async function retireSuccessor(tx: Prisma.TransactionClient, id: string): Promise<"retired" | "ended" | "used"> {
  const { count } = await tx.mobile_refresh_tokens.updateMany({
    where: { id, revoked_at: null, replaced_by: null },
    data: { revoked_at: new Date() },
  })
  if (count > 0) return "retired"
  return (await endedOnPurpose(id, tx)) ? "ended" : "used"
}

/**
 * Verify a refresh token against the database: the decoded token, or null when
 * it is refused. A database error is thrown: it says nothing about the token.
 */
export async function verifyRefreshToken(
  token: string,
  installationId?: string
): Promise<DecodedToken | null> {
  // Only the signature and expiry may refuse by throwing; an error below is the server's, and the route answers 500.
  let decoded: DecodedToken
  try {
    decoded = jwt.verify(token, getJwtSecret()) as DecodedToken
  } catch {
    return null
  }
  if (decoded.type !== "refresh" || !decoded.jti) {
    return null
  }

  // Look up the token record by jti (stored as the record id)
  const storedToken = await db.mobile_refresh_tokens.findUnique({
    where: { id: decoded.jti },
  })

  if (!storedToken) {
    return null
  }

  /*
   * A session bound to an installation answers only that installation (owner ruling A-18 (2)), live or replayed
   * inside the grace: another one is somebody else holding a copy, and the family ends; a request naming none is
   * refused alone (final security review: an app path that forgot the field must not sign its owner out everywhere).
   * The JWT is already verified, so this costs a thief their stolen token and nobody else anything. A session that
   * recorded no installation (an older app) keeps the old rule; only a sign-in binds one (never a refresh, or a thief
   * could claim an unbound session first).
   */
  // A session ended on purpose (a reset, sign-out everywhere) is dead, not stolen: refused below, and never a reason
  // to end the sessions opened since (security review of SCRUM-944).
  const bound = storedToken.revoked_reason ? null : installationOf(storedToken.device_info)
  /*
   * Naming none is the owner's own app on a path that forgot it far more often than a thief. A LIVE token is refused
   * alone; a revoked one goes on to the reuse rules below (past the grace, or after its successor was used, the
   * family ends) and is never re-issued (review 5 of SCRUM-944).
   */
  const unnamed = bound !== null && installationId === undefined
  if (unnamed && !storedToken.revoked_at) {
    logger.warn("Bound refresh token presented with no installation, refusing", { userId: storedToken.user_id })
    return null
  }
  if (bound !== null && installationId !== undefined && bound !== installationId) {
    logger.error("Refresh token presented from another installation, revoking all refresh tokens", {
      userId: storedToken.user_id,
    })
    await revokeUserRefreshTokens(storedToken.user_id)
    return null
  }

  // A revoked token presented again was already rotated out and is being
  // replayed — usually the classic signal that it was stolen. Kill the whole
  // token family so both the attacker and the legitimate holder are forced to
  // re-authenticate.
  //
  // Exception: a replay within REFRESH_REUSE_GRACE_MS of rotation is almost
  // certainly the client retrying after it never received the new token.
  // This used to reject that request too ("don't sign the user out
  // everywhere") — which signed them out *here*, because the pair the server
  // issued reached nobody and the pair the client still held was dead.
  // Driven on an emulator: one refresh timed out on the client after the
  // server had rotated, and thirty minutes into the session the app was at
  // the sign-in screen. On a slow venue network that is the ordinary case,
  // not the edge.
  //
  // So a replay inside the grace is accepted, and nothing is written here: the
  // refresh route revokes the successor nobody holds where it rotates again
  // from this token (`retireSuccessor`), or finds it was used. One live
  // token per device still holds — a stolen token replayed in the window
  // kills the legitimate successor, and the legitimate device's next
  // refresh then trips reuse detection and ends the family.
  if (storedToken.revoked_at) {
    // Ended on purpose (a password reset, a sign-out-everywhere) and not
    // rotated by `endPhoneSessions`: there is no successor to retire, and a
    // replay is a phone that was told to sign out, not theft. Without this it
    // read as reuse and revoked whatever sessions the person had opened since.
    // This covers only rows carrying a reason; a rotated token's replay still
    // goes through the grace and reuse rules below.
    if (storedToken.revoked_reason) return null

    const sinceRevokedMs = Date.now() - storedToken.revoked_at.getTime()

    if (sinceRevokedMs <= REFRESH_REUSE_GRACE_MS) {
      // Only a token retired *by rotation* is re-issuable — one revoked by
      // sign-out, suspension, or by being the orphan of an earlier replay
      // has no successor to retire and is simply refused.
      if (!storedToken.replaced_by) {
        logger.info("Revoked refresh token replayed inside the grace window, refusing", {
          userId: storedToken.user_id,
          sinceRevokedMs,
        })
        return null
      }
      if (unnamed) {
        // Never re-issued without its installation: refused while the successor is unused, theft once it was used.
        const successorUnused = await db.mobile_refresh_tokens.count({
          where: { id: storedToken.replaced_by, revoked_at: null, replaced_by: null },
        })
        if (successorUnused > 0 || (await endedOnPurpose(storedToken.replaced_by))) {
          logger.warn("Rotated bound refresh token replayed with no installation inside the grace, refusing", {
            userId: storedToken.user_id,
            sinceRevokedMs,
          })
          return null
        }
        logger.error("Rotated bound refresh token replayed with no installation after its successor was used, revoking all", {
          userId: storedToken.user_id,
          sinceRevokedMs,
        })
        await revokeUserRefreshTokens(storedToken.user_id)
        return null
      }
    } else {
      logger.error("Refresh token reuse detected, revoking all refresh tokens", {
        userId: storedToken.user_id,
        sinceRevokedMs,
      })
      await revokeUserRefreshTokens(storedToken.user_id)
      return null
    }
  }

  // Check if token is expired in DB
  if (storedToken.expires_at < new Date()) {
    return null
  }

  const isValid = await refreshTokenMatches(token, storedToken.token_hash)
  if (!isValid) {
    return null
  }

  return decoded
}

/**
 * Revoke all refresh tokens for a user. The line a caller writes before this
 * says "revoking", so a failed write is logged under its own message and thrown.
 *
 * The account's row is locked first, as `endPhoneSessions` does: a refresh under
 * way has stored its new token, which ends here too, or finds its own ended.
 * So never call it inside a transaction that holds that row.
 */
export async function revokeUserRefreshTokens(userId: string): Promise<void> {
  try {
    await db.$transaction([
      db.$queryRaw`SELECT 1 FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`,
      db.mobile_refresh_tokens.updateMany({
        where: {
          user_id: userId,
          revoked_at: null,
        },
        data: {
          revoked_at: new Date(),
        },
      }),
    ])
  } catch (error) {
    logger.error("Revoking every refresh token of an account failed", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

/**
 * Revoke a specific refresh token. On rotation, `replacedBy` is the successor's
 * id, and the revocation time is (re)stamped so a replay inside the grace
 * window is measured from the rotation the client actually missed.
 *
 * The token is decoded, not verified, so `userId` scopes the revocation to a
 * row its caller owns: a signed-in user presenting someone else's token (or a
 * guessed jti) revokes nothing (API L10). A string that names no row is nothing
 * to revoke; a write that fails is logged here and given to the caller.
 */
export async function revokeRefreshToken(token: string, replacedBy?: string, userId?: string): Promise<void> {
  let decoded: DecodedToken | null
  try {
    decoded = jwt.decode(token) as DecodedToken | null
  } catch {
    return // It says it is a JWT and its claims are not JSON.
  }
  // The token is unverified: `jti` can be any JSON value. An object would be a filter, and only a UUID can be a row.
  const jti = decoded?.jti
  if (!isUuid(jti)) return

  try {
    await db.mobile_refresh_tokens.updateMany({
      where: {
        ...(replacedBy ? { id: jti } : { id: jti, revoked_at: null }),
        ...(userId !== undefined && { user_id: userId }),
      },
      data: {
        revoked_at: new Date(),
        ...(replacedBy != null && { replaced_by: replacedBy }),
      },
    })
  } catch (error) {
    logger.error("Revoking a refresh token failed", { userId, refreshTokenId: jti, error: error instanceof Error ? error.message : String(error) })
    throw error
  }
}

/**
 * Extract bearer token from Authorization header
 */
export function extractBearerToken(
  authHeader: string | null
): string | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null
  }
  return authHeader.slice(7)
}

/**
 * Get authenticated user from request
 * Returns null if not authenticated. `issuedAt` is the access token's `iat`, in seconds.
 */
export async function getAuthenticatedUser(
  request: Request
): Promise<{ userId: string; email: string; issuedAt: number } | null> {
  const authHeader = request.headers.get("Authorization")
  const token = extractBearerToken(authHeader)

  if (!token) {
    return null
  }

  const decoded = verifyAccessToken(token)
  if (!decoded) {
    return null
  }

  if (await recentlyBlocked(decoded.userId, decoded.iat)) {
    return null
  }

  /*
   * An authenticated request IS the app being open.
   *
   * DAU had no signal at all: `activeThisWeek` counts distinct refresh-token
   * holders in seven days, which is documented in-repo as a proxy and is really
   * "whose token happened to expire this week". Publishing D1/D7/D30 on top of
   * it would be wrong in a way a diligent investor finds.
   *
   * Recorded here rather than at a new endpoint, because every mobile route
   * already funnels through this function — so the signal needs no client
   * release, cannot be forgotten by a route added later, and cannot disagree
   * with itself. Deduped to one row per person per day and cached per process,
   * so the ordinary cost is a Set lookup.
   *
   * Deliberately not awaited: counting somebody must never delay serving them,
   * and `record` swallows its own failures.
   */
  record({ name: PRODUCT_EVENTS.app_opened, userId: decoded.userId })

  return {
    userId: decoded.userId,
    email: decoded.email,
    issuedAt: decoded.iat,
  }
}

/**
 * Clean up expired refresh tokens (can be called periodically)
 */
export async function cleanupExpiredTokens(): Promise<number> {
  // Revoked rows are kept for a while, not deleted on sight: a rotated token's
  // row is what lets a client that lost the rotation response be re-issued
  // (see verifyRefreshToken), and deleting it inside the grace window turned
  // that path into a plain 401.
  //
  // A row with a `revoked_reason` (a password reset, a sign-out everywhere) is
  // not swept with them: it is what tells the phone that comes back a day later
  // why it was signed out, and it goes at `expires_at` like any other.
  const revokedBefore = new Date(Date.now() - REVOKED_TOKEN_RETENTION_MS)
  const result = await db.mobile_refresh_tokens.deleteMany({
    where: {
      OR: [
        { expires_at: { lt: new Date() } },
        { revoked_at: { lt: revokedBefore }, revoked_reason: null },
      ],
    },
  })
  return result.count
}

/**
 * Google OAuth token payload structure
 */
export interface GoogleTokenPayload {
  sub: string // Google user ID
  email: string
  email_verified: boolean
  name?: string
  picture?: string
  given_name?: string
  family_name?: string
  aud: string
  iss: string
  exp: number
  iat: number
}

/**
 * Verify a Google ID token using Google's tokeninfo endpoint
 * Returns the decoded payload if valid, null otherwise
 */
export async function verifyGoogleIdToken(
  idToken: string
): Promise<GoogleTokenPayload | null> {
  try {
    // Verify the token with Google's tokeninfo endpoint
    const response = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`
    )

    if (!response.ok) {
      logger.warn("Google token verification failed", { status: response.status })
      return null
    }

    const payload = (await response.json()) as GoogleTokenPayload

    /*
     * Fail closed when no client id is configured.
     *
     * This used to read `GOOGLE_CLIENT_IDS.length > 0 && !includes(aud)`, so
     * with the three optional env vars unset the audience was not checked at
     * all -- and `aud` is the only claim that ties a Google token to *us*.
     * Everything else (`iss`, `exp`, signature) is satisfied by any token
     * Google ever issued to anyone. Someone could stand up an unrelated app
     * with Google Sign-In, collect its users' id tokens legitimately, replay
     * one here, and be handed Blendn tokens for that person's account.
     *
     * The Apple path never had this hole: it pins `APPLE_AUDIENCE` with a
     * literal fallback rather than falling back to no check.
     */
    if (GOOGLE_CLIENT_IDS.length === 0) {
      logger.error(
        "Google sign-in attempted with no GOOGLE_*_CLIENT_ID configured; refusing to skip the audience check"
      )
      return null
    }
    if (!GOOGLE_CLIENT_IDS.includes(payload.aud)) {
      /*
       * Log which audience arrived. Client ids are public -- they ship inside
       * the app binary and appear in every OAuth redirect -- so this leaks
       * nothing, and without it the two causes are indistinguishable: a
       * replayed token from someone else's app, and our own web client id
       * missing from the environment. The second is what actually happened,
       * and "Google token audience mismatch" alone read like the first.
       */
      logger.warn("Google token audience mismatch", {
        received: payload.aud,
        configured: GOOGLE_CLIENT_IDS,
      })
      return null
    }

    // Verify the issuer
    if (!["accounts.google.com", "https://accounts.google.com"].includes(payload.iss)) {
      logger.warn("Google token issuer mismatch")
      return null
    }

    // Verify the token is not expired
    if (payload.exp * 1000 < Date.now()) {
      logger.warn("Google token expired")
      return null
    }

    /*
     * Compare explicitly, because this payload comes from Google's `tokeninfo`
     * endpoint rather than a locally-decoded JWT, and that endpoint returns
     * every claim as a **string**: `"email_verified": "false"`. A truthiness
     * test therefore accepted an unverified address, since `"false"` is a
     * non-empty string. The `exp` check above survives the same coercion only
     * by luck -- `"1433981953" * 1000` happens to work.
     *
     * `AppleTokenPayload` already types this field `boolean | string`, so the
     * string form was known here; it just was not applied to the path where it
     * decides whether someone owns an address.
     */
    if (payload.email_verified !== true && String(payload.email_verified) !== "true") {
      logger.warn("Google email not verified")
      return null
    }

    return payload
  } catch (error) {
    logger.error("Error verifying Google ID token", { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * Find or create a user from Google OAuth
 * Returns the user ID and whether this is a new user
 */
/**
 * Attach a provider identity to an existing account, safely.
 *
 * ## The hole this closes
 *
 * `POST /auth/signup` creates a `User` from any email with **no proof of
 * ownership** -- no verification mail is sent and `emailVerified` is left null.
 * Both OAuth paths then resolved an unknown provider `sub` by looking the email
 * up and silently linking to whatever row they found. So:
 *
 *   1. Attacker signs up as `victim@gmail.com` with a password they choose.
 *      Nothing is sent to the victim; nothing tells them an account exists.
 *   2. Victim later taps "Continue with Google". Their token is genuine, the
 *      `sub` is unknown, the email matches -- and they are logged into the
 *      **attacker's row**. They onboard, check in, send DMs.
 *   3. The attacker signs in with the password they set in step 1 and has the
 *      victim's account, conversations and check-in history.
 *
 * ## Why the password is cleared
 *
 * Google and Apple have *proved* control of the address. An unverified password
 * signup has proved nothing. So when the two disagree the OAuth identity wins:
 * we mark the address verified and drop the password credential, which evicts
 * a squatter and costs a legitimate user -- someone who really did sign up with
 * a password and never verified -- one password reset.
 *
 * An account whose email is already verified was reached by proving ownership,
 * so its password is left alone and the link is ordinary.
 */
async function linkVerifiedOAuthIdentity(
  existingUser: { id: string; emailVerified: Date | null; password: string | null },
  provider: "google" | "apple",
  providerId: string,
  email: string
): Promise<void> {
  const unproven = existingUser.emailVerified === null

  /*
   * An unproven account is evicted whole, not just its password: every phone
   * session ends and its push tokens go, in the same transaction. The squatter's
   * refresh token otherwise rotated for thirty days and their phone kept the
   * victim's DM previews (security audit 2026-10-24, API H1). `password_reset`
   * is the reason that is true -- the credential is gone -- and the phone is
   * told PASSWORD_RESET (Flow 15).
   */
  const ended = await db.$transaction(async (tx) => {
    await tx.user_oauth_accounts.create({
      data: {
        user_id: existingUser.id,
        provider,
        provider_id: providerId,
        email,
      },
    })
    await tx.user.update({
      where: { id: existingUser.id },
      data: unproven
        ? { emailVerified: new Date(), password: null }
        : { emailVerified: existingUser.emailVerified },
    })
    return unproven ? endPhoneSessions(tx, existingUser.id, "password_reset") : null
  })
  if (ended) phoneSessionsEnded(existingUser.id, ended.at)

  if (unproven && existingUser.password) {
    // Worth knowing about: either a squatter was just evicted, or someone will
    // wonder why their password stopped working.
    logger.warn("Cleared an unverified password credential on OAuth link", {
      userId: existingUser.id,
      provider,
    })
  }
}

/** A new Google or Apple account would be a suspended person's: the route answers `accountRefusal("suspended")`. */
export class SuspendedIdentityError extends Error {}

export async function findOrCreateGoogleUser(
  googlePayload: GoogleTokenPayload
): Promise<{ userId: string; email: string; isNewUser: boolean }> {
  // First, check if we have an existing OAuth account for this Google ID
  const existingOAuth = await db.user_oauth_accounts.findUnique({
    where: {
      provider_provider_id: {
        provider: "google",
        provider_id: googlePayload.sub,
      },
    },
    include: { user: true },
  })

  if (existingOAuth) {
    return {
      userId: existingOAuth.user_id,
      email: existingOAuth.user.email,
      isNewUser: false,
    }
  }

  // Check if a user exists with this email. Stored lowercase (SCRUM-328).
  const email = googlePayload.email.trim().toLowerCase()
  const existingUser = await db.user.findUnique({
    where: { email },
  })

  if (existingUser) {
    await linkVerifiedOAuthIdentity(existingUser, "google", googlePayload.sub, email)

    return {
      userId: existingUser.id,
      email: existingUser.email,
      isNewUser: false,
    }
  }

  if (await isSuspendedIdentity(email)) throw new SuspendedIdentityError()

  // Create a new user with the Google account. The name is capped and screened (oauthDisplayName).
  const googleName = oauthDisplayName(googlePayload.name || googlePayload.given_name)
  const newUser = await db.user.create({
    data: {
      email,
      name: googleName,
      /*
       * The Google avatar is deliberately NOT taken.
       *
       * `User.image` is a mirror of the photo somebody chose on their profile,
       * and a provider avatar is not a choice — it is whatever Google had. It
       * also arrives having been through no moderation at all, while every
       * other photo in the product now goes through `lib/photos.ts`, so
       * accepting it would leave exactly one unscreened image per Google
       * account sitting on match cards and DM avatars.
       *
       * The effect a user sees: sign up with Google and you have no photo until
       * you pick one. That is the honest state, and the reveal gate says so at
       * the moment it matters.
       */
      emailVerified: new Date(), // Google email is verified
      profile: {
        create: {
          name: googleName,
          onboarded: false,
        },
      },
      oauth_accounts: {
        create: {
          provider: "google",
          provider_id: googlePayload.sub,
          email,
        },
      },
    },
  })

  return {
    userId: newUser.id,
    email: newUser.email,
    isNewUser: true,
  }
}

export interface AppleTokenPayload {
  sub: string // Apple user ID
  email?: string
  email_verified?: boolean | string
  aud: string
  iss: string
  exp: number
  iat: number
}

/**
 * Verify an Apple Sign in identity token (JWT signed by Apple, verified
 * against Apple's published JWKS).
 */
export async function verifyAppleIdToken(
  identityToken: string
): Promise<AppleTokenPayload | null> {
  try {
    const { payload } = await jwtVerify(identityToken, appleJwks, {
      issuer: "https://appleid.apple.com",
      audience: APPLE_AUDIENCE,
    })

    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) {
      logger.warn("Apple token expired")
      return null
    }

    // Apple sends the claim as a boolean or as a string, as Google's tokeninfo does (see verifyGoogleIdToken).
    if (payload.email && payload.email_verified !== true && String(payload.email_verified) !== "true") {
      logger.warn("Apple email not verified")
      return null
    }

    return payload as unknown as AppleTokenPayload
  } catch (error) {
    logger.error("Error verifying Apple identity token", { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * Find or create a user from Sign in with Apple.
 * `fullName` is only ever sent by Apple on the user's first authorization,
 * so it must be passed through from the client on that first call.
 */
export async function findOrCreateAppleUser(
  applePayload: AppleTokenPayload,
  fullName?: { givenName?: string | null; familyName?: string | null }
): Promise<{ userId: string; email: string; isNewUser: boolean }> {
  const existingOAuth = await db.user_oauth_accounts.findUnique({
    where: {
      provider_provider_id: {
        provider: "apple",
        provider_id: applePayload.sub,
      },
    },
    include: { user: true },
  })

  if (existingOAuth) {
    return {
      userId: existingOAuth.user_id,
      email: existingOAuth.user.email,
      isNewUser: false,
    }
  }

  // Sent by the app, not signed by Apple: capped and screened, and a refused one leaves no name (onboarding asks).
  const displayName = oauthDisplayName([fullName?.givenName, fullName?.familyName].filter(Boolean).join(" "))

  // Apple may omit email on tokens after the first authorization; in that
  // case Apple guarantees `sub` is stable so the OAuth-account lookup above
  // is the source of truth. A missing email at this point only happens on
  // a genuinely new user, which Apple does not allow without an email scope.
  const email = applePayload.email?.trim().toLowerCase()

  if (email) {
    const existingUser = await db.user.findUnique({ where: { email } })

    if (existingUser) {
      await linkVerifiedOAuthIdentity(existingUser, "apple", applePayload.sub, email)

      return {
        userId: existingUser.id,
        email: existingUser.email,
        isNewUser: false,
      }
    }
  }

  if (!email) {
    throw new Error("Apple sign in did not provide an email for a new user")
  }
  if (await isSuspendedIdentity(email)) throw new SuspendedIdentityError()

  const newUser = await db.user.create({
    data: {
      email,
      name: displayName,
      emailVerified: new Date(),
      profile: {
        create: {
          name: displayName,
          onboarded: false,
        },
      },
      oauth_accounts: {
        create: {
          provider: "apple",
          provider_id: applePayload.sub,
          email,
        },
      },
    },
  })

  return {
    userId: newUser.id,
    email: newUser.email,
    isNewUser: true,
  }
}
