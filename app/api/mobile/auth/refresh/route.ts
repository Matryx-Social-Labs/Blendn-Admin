import { logger } from "@/lib/logger"
import { accountRefusal } from "@/lib/account-refusal"
import jwt from "jsonwebtoken"
import { NextRequest } from "next/server"
import { db } from "@/lib/db"
import {
  accountBlockReason,
  type AccountBlock,
  hashRefreshToken,
  refreshTokenAccount,
  refusedRefreshReason,
  signAccessToken,
  signRefreshToken,
  storeRefreshToken,
  verifyRefreshToken,
} from "@/lib/mobile-auth"
import {
  successResponse,
  validationErrorResponse,
  errorResponse,
  ErrorCode,
  serverErrorResponse,
} from "@/lib/api-response"
import { refreshTokenSchema } from "@/lib/validations/auth"
import { RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW } from "@/lib/constants"
import { rateLimit, createAuthRateLimit, networkLimit } from "@/lib/rate-limit"
import { readJson } from "@/lib/api-input"

/**
 * A refused refresh token, with the reason when its holder may be told one
 * (`refusedRefreshReason`). A token the suspension ended is that account's own,
 * so its holder is told the category and where to appeal. Awaited where it is
 * returned: a read that fails in here is the route's 500.
 */
async function refusedRefresh(token: string) {
  const refused = await refusedRefreshReason(token)
  if (refused?.code === "ACCOUNT_SUSPENDED") return accountRefusal("suspended", refused.owner)
  if (refused) return errorResponse("Invalid or expired refresh token", 401, refused.code, refused.code)
  return errorResponse("Invalid or expired refresh token", 401, ErrorCode.UNAUTHORIZED)
}

/** `owner`: the account the verified token belongs to (`accountRefusal`). */
function accountBlockedResponse(reason: AccountBlock, owner?: { suspension_reason: string | null } | null) {
  if (reason === "deleted") return errorResponse("User not found", 401, ErrorCode.ACCOUNT_DELETED, ErrorCode.ACCOUNT_DELETED)
  return accountRefusal(reason, owner)
}

export async function POST(request: NextRequest) {
  // The address first, before the body is read: a ceiling for scripts. A phone meets its account's limit, below.
  const rateLimitResult = await rateLimit(request, createAuthRateLimit("refresh"))
  if (rateLimitResult) {
    return rateLimitResult
  }

  let accountId: string | null = null
  try {
    const body = await readJson(request)

    // Validate input
    const parsed = refreshTokenSchema.safeParse(body)
    if (!parsed.success) {
      return validationErrorResponse(parsed.error)
    }

    const { refreshToken: oldRefreshToken, installationId } = parsed.data

    /*
     * One account's allowance on one network, whether it repeats a token or
     * follows its own rotation. On its network: what is spent on another never
     * stands between the owner's phone and the reuse check below.
     * Only a token we signed names an account, so a made-up one opens no counter.
     */
    accountId = refreshTokenAccount(oldRefreshToken)
    const accountLimited =
      accountId &&
      (await rateLimit(
        request,
        networkLimit(`auth:refresh:account:${accountId}`, RATE_LIMIT_WINDOW.REFRESH, RATE_LIMIT_MAX_REQUESTS.REFRESH_ACCOUNT)
      ))
    if (accountLimited) return accountLimited

    // Verify the refresh token
    const decoded = await verifyRefreshToken(oldRefreshToken, installationId)
    if (!decoded) return await refusedRefresh(oldRefreshToken)

    // Check if user still exists
    const user = await db.user.findUnique({
      where: { id: decoded.userId },
      include: { profile: { select: { under_18_since: true } } },
    })

    /*
     * The boundary that actually enforces a suspension.
     *
     * Access tokens are 15 minutes and are verified without a database read, so
     * this — plus revoking refresh tokens at the moment of suspension — is what
     * bounds a suspended session's remaining life. Refusing here without
     * rotating means the token they are holding stays revoked-free but useless.
     */
    const blocked = accountBlockReason(user)
    if (blocked) return accountBlockedResponse(blocked, user)
    // `!user` is already covered by `blocked === "deleted"`; naming it again is
    // what narrows the type for everything below.
    if (!user) return accountBlockedResponse("deleted")

    // Generate new tokens
    const accessToken = signAccessToken(user.id, user.email)
    const refreshToken = signRefreshToken(user.id, user.email)
    const newJti = (jwt.decode(refreshToken) as { jti?: string } | null)?.jti
    // Hashed before the lock below, which nothing slow may run under.
    const tokenHash = await hashRefreshToken(refreshToken)

    /*
     * Store the new one and retire the old one pointing at it — so a replay of
     * the old token inside the grace window can find and revoke the successor
     * the client never received — in one transaction that holds the user row
     * `FOR SHARE`.
     *
     * Without the lock this raced "sign out everywhere", the feature that exists
     * to end other phones' sessions: that revoked the rows live at its
     * `updateMany`, a refresh in flight stored its new row just after, and the
     * phone kept a live session (and an access token issued after the stamp)
     * the person had just ended. `endPhoneSessions` takes the same row
     * `FOR NO KEY UPDATE` first and reads its stamp after it, so one of two
     * things holds: this committed first, and its new row is revoked by
     * theirs; or theirs committed first, and the checks below see it. The
     * suspension and deletion are checked again under the lock for the same reason.
     */
    const outcome = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "User" WHERE id = ${user.id} FOR SHARE`
      const current = await tx.user.findUnique({
        where: { id: user.id },
        select: {
          id: true,
          deletedAt: true,
          suspended_at: true,
          suspension_reason: true,
          role: true,
          mobile_sessions_revoked_at: true,
          profile: { select: { under_18_since: true } },
        },
      })
      const blockedNow = accountBlockReason(current)
      if (blockedNow) return { kind: "blocked", reason: blockedNow, owner: current } as const
      /*
       * Ended since the check above, or before it by a path that left this row
       * alone? Two ways to know, both under the lock:
       *
       * - the row says so: gone (erasure), or carrying a reason;
       * - the account's stamp is **at or after the row's `created_at`**: the
       *   session was opened before the sign-out or reset. A token already
       *   rotated out (revoked, no reason, still inside the reuse grace) is the
       *   case this exists for: `endPhoneSessions` only revoked rows that were
       *   live, so replaying it would otherwise mint a new live session after
       *   "sign out everywhere". Compared on the row's millisecond `created_at`,
       *   never the token's `iat`: that is second-grained, and refused a token
       *   signed in the same second after the stamp for its whole life. A token
       *   issued after the sign-out has a later `created_at` and refreshes.
       */
      // The token's own row, locked: `FOR SHARE` on the user does not conflict with another refresh, so without
      // this two requests with one token both read it unrotated and each stored a live successor (SCRUM-950).
      await tx.$queryRaw`SELECT 1 FROM mobile_refresh_tokens WHERE id = ${decoded.jti} FOR UPDATE`
      const own = await tx.mobile_refresh_tokens.findUnique({
        where: { id: decoded.jti },
        select: { created_at: true, revoked_reason: true, replaced_by: true, device_info: true },
      })
      const stamp = current?.mobile_sessions_revoked_at
      if (!own || own.revoked_reason || (stamp && stamp.getTime() >= own.created_at.getTime())) {
        return { kind: "ended" } as const
      }

      // Rotated while we waited for the lock: the winner's successor is live and nobody else holds it. Retire it,
      // as the grace replay does, so one live token per device holds; its holder trips reuse detection next time.
      if (own.replaced_by) {
        await tx.mobile_refresh_tokens.updateMany({
          where: { id: own.replaced_by, revoked_at: null },
          data: { revoked_at: new Date() },
        })
      }
      // The device the session came from goes with it, so the next refresh still knows its installation (A-18 (2)).
      await storeRefreshToken(user.id, refreshToken, own.device_info ?? undefined, { client: tx, tokenHash })
      await tx.mobile_refresh_tokens.updateMany({
        where: { id: decoded.jti },
        data: { revoked_at: new Date(), ...(newJti ? { replaced_by: newJti } : {}) },
      })
      return { kind: "ok" } as const
    })
    if (outcome.kind === "blocked") return accountBlockedResponse(outcome.reason, outcome.owner)
    if (outcome.kind === "ended") return await refusedRefresh(oldRefreshToken)

    return successResponse({
      accessToken,
      refreshToken,
    })
  } catch (error) {
    logger.error("Token refresh error", {
      userId: accountId,
      error: error instanceof Error ? error.message : String(error),
    })
    return serverErrorResponse("Failed to refresh token")
  }
}
