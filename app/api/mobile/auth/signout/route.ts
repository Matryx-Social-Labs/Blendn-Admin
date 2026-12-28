import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"
import { getAuthenticatedUser, revokeRefreshToken } from "@/lib/mobile-auth"
import { endPhoneSessions, phoneSessionsEnded } from "@/lib/session-end"
import { db } from "@/lib/db"
import { performCheckout } from "@/lib/checkout"
import { auditLog, getRequestIp } from "@/lib/audit-log"
import {
  successResponse,
  unauthorizedResponse,
  serverErrorResponse,
} from "@/lib/api-response"
import { readOptionalJson } from "@/lib/api-input"

/**
 * Signing out has to take the push token with it.
 *
 * It did not, and the consequence was the worst defect in the product: a phone
 * kept receiving the previous account's notifications, and those bodies carry
 * verbatim message text. Three things had to fail together and all three did.
 * The client cleared its access token before firing the authenticated DELETE,
 * so that request 401'd. The Settings sign-out never attempted it. And this
 * route revoked refresh tokens and never touched `push_tokens`.
 *
 * The row then simply co-existed with the next user's, because the unique is
 * `(user_id, token)` and not `(token)`. Only uninstalling the app cleared it.
 *
 * Fixing it here rather than only on the client is deliberate: the server is the
 * half that cannot be raced. Whatever the client does with its own storage, by
 * the time this handler returns the row is gone.
 *
 * ```
 *   POST /auth/signout { refreshToken?, pushToken? }
 *          │
 *          ├─ refreshToken given ─> revoke that session  ─> delete THIS device's push token
 *          └─ absent             ─> revoke every session ─> delete EVERY push token
 *                    either way, no session left ─> check out of the room they are in
 * ```
 *
 * 500 means the session was not confirmed ended. One device's push token goes
 * all the same; signing out everywhere ends all of it or none.
 *
 * Signing out everywhere means everywhere. A device still holding a token after
 * "signed out from all devices" is the same bug with a longer name.
 *
 * The check-in goes with the LAST phone and not before (SCRUM-1330): a person
 * signed in on two phones is still in the room when one of them signs out, and
 * with none left nothing pings for them, so they would stay in the count until
 * the day is over.
 */
export async function POST(request: NextRequest) {
  try {
    // Get authenticated user
    const authUser = await getAuthenticatedUser(request)
    if (!authUser) {
      return unauthorizedResponse("Invalid or expired token")
    }

    // Read the body once. A malformed or absent body is not an error here —
    // it means "sign me out of everything", which is the safe reading. So is a
    // field of the wrong type, or one carrying a NUL: that reached the push-token
    // delete after the refresh token was already revoked, and 500'd (SCRUM-434).
    const raw = ((await readOptionalJson(request)) ?? {}) as { refreshToken?: unknown; pushToken?: unknown }
    const body = {
      refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken : undefined,
      pushToken: typeof raw.pushToken === "string" ? raw.pushToken : undefined,
    }

    let revokedAll = false
    let sessionEnded = true
    if (body.refreshToken) {
      try {
        await revokeRefreshToken(body.refreshToken, undefined, authUser.userId)
      } catch {
        // Logged there. The push token still goes before the answer.
        sessionEnded = false
      }
    } else {
      // The same end every other "all phones" caller gives (lib/session-end.ts):
      // the other phones are told why, their old access tokens stop, their
      // sockets close.
      const ended = await db.$transaction((tx) => endPhoneSessions(tx, authUser.userId, "signout_all"))
      phoneSessionsEnded(authUser.userId, ended.at)
      revokedAll = true
    }

    /*
     * Scope to one device only when we can actually identify it. Everything
     * else clears every token this user holds.
     *
     * That fallback is deliberate rather than incidental. If the client did not
     * tell us which device it is — an older build, or a request that lost its
     * body — we cannot delete the right row, and the two ways to be wrong are
     * not symmetric. Clearing too much costs somebody a re-registration on
     * their other phone. Clearing too little leaves a stranger receiving their
     * DMs. Fail toward the annoyance.
     *
     * Always scoped by `user_id`, so a device two people share loses only the
     * row belonging to the one leaving. `deleteMany` is idempotent: a second
     * sign-out, or a client that managed its own DELETE first, removes nothing
     * and does not throw.
     */
    const scopeToOneDevice = !revokedAll && Boolean(body.pushToken)
    const { count: pushTokensCleared } = await db.push_tokens.deleteMany({
      where: {
        user_id: authUser.userId,
        ...(scopeToOneDevice ? { token: body.pushToken } : {}),
      },
    })
    logger.info("Push tokens cleared on signout", {
      userId: authUser.userId,
      pushTokensCleared,
      scope: scopeToOneDevice ? "device" : "all",
    })
    if (!sessionEnded) return serverErrorResponse("Failed to sign out")

    await checkOutWithTheLastPhone(authUser.userId)

    auditLog({
      userId: authUser.userId,
      action: revokedAll ? "signout_all" : "signout",
      resource: "auth",
      ipAddress: getRequestIp(request),
    })

    return successResponse({
      message: revokedAll
        ? "Signed out from all devices"
        : "Signed out successfully",
    })
  } catch (error) {
    logger.error("Signout error", { error: error instanceof Error ? error.message : String(error) })
    return serverErrorResponse("Failed to sign out")
  }
}

/**
 * Ends the open check-in when no phone session is left. An ordinary refresh
 * stores the new token and revokes the old one in one transaction, so it does
 * not read as none. A failure here is logged and the sign-out stands: the
 * session is already over, and answering 500 would tell the app it is not.
 */
async function checkOutWithTheLastPhone(userId: string): Promise<void> {
  try {
    const now = new Date()
    const live = await db.mobile_refresh_tokens.count({ where: { user_id: userId, revoked_at: null, expires_at: { gt: now } } })
    if (live > 0) return
    // At most one (`event_check_ins_one_open_per_user`).
    const open = await db.event_check_ins.findFirst({ where: { user_id: userId, status: "checked_in" }, select: { id: true } })
    if (open) await performCheckout(open.id, "manual", now)
  } catch (error) {
    logger.error("Check-out at sign-out failed", { userId, error: error instanceof Error ? error.message : String(error) })
  }
}
