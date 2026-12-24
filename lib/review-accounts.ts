import { auditLog } from "./audit-log"
import { db } from "./db"
import { reviewAccountIds } from "./env"
import { logger } from "./logger"

/**
 * App Review accounts (DEPLOYMENT.md § 7). OFF unless `REVIEW_ACCOUNT_IDS`
 * names somebody; the owner decides whether to set it. For those accounts only,
 * check-in (and the presence ping that keeps them in) at an event marked
 * `review_demo` skips the geofence, so a reviewer in Cupertino can reach the
 * Room of an event in Bengaluru. Everything else is what everybody gets.
 *
 * Every bypass is logged and audited (`review.bypass`). With the list empty no
 * query runs and nothing changes for anybody.
 */

/**
 * Is this a listed review account that exists and is not deleted? Bound to the
 * user id the operator put in `REVIEW_ACCOUNT_IDS`, never to an email: an
 * address is whatever somebody typed at sign-up, an id is ours. False, with no
 * query, while the list is empty. Never said to the app.
 */
export async function isReviewAccount(userId: string): Promise<boolean> {
  if (!reviewAccountIds().has(userId)) return false
  const user = await db.user.findUnique({ where: { id: userId }, select: { deletedAt: true } })
  return !!user && user.deletedAt === null
}

/** One audit row per account and event per window; a log line every time. */
const AUDIT_WINDOW_MS = 10 * 60_000
const lastAudited = new Map<string, number>()

/**
 * Record a bypass. Logged every time; audited at most once per account and
 * event every ten minutes, because the presence ping asks every few minutes
 * for as long as a review runs.
 * ponytail: per-process Map; a second replica audits its own first one too.
 */
export function recordReviewBypass(userId: string, bypass: "geofence", details: { eventId: string; at: "checkin" | "presence" }): void {
  logger.info("App Review account: bypass applied", { userId, bypass, ...details })
  const key = `${userId}|${details.eventId}`
  const now = Date.now()
  if ((lastAudited.get(key) ?? 0) > now - AUDIT_WINDOW_MS) return
  lastAudited.set(key, now)
  auditLog({ userId, action: "review.bypass", resource: "user", resourceId: userId, details: { bypass, ...details } })
}
