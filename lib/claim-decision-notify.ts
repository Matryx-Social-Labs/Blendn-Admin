import { db } from "@/lib/db"
import { claimDecisionEmail, emailConfigured, sendEmail } from "@/lib/email"
import { logger } from "@/lib/logger"

/**
 * Telling a claimant what was decided.
 *
 * Every decide form said the reason "is sent to the claimant" and nothing sent
 * it (SCRUM-117): reviewers wrote a paragraph to nobody, and the one thing that
 * stops an identical re-file never left the row. Email is the channel — the
 * claimant is a dashboard user (or, for an event claim, an address with no
 * account yet), and the app's notification bell is not theirs.
 *
 * Unconfigured is a first-class state, as everywhere else: the decision has
 * already committed, and the caller shows the reviewer that nothing went out.
 */
export interface ClaimDecision {
  to: string
  name: string | null
  /** The thing claimed, already phrased: "the venue Church Street Social". */
  what: string
  outcome: "approved" | "declined"
  reason: string | null
  link: string | null
}

export async function notifyClaimant(d: ClaimDecision): Promise<boolean> {
  if (!emailConfigured()) {
    logger.info("Claim decision not emailed — email unconfigured", { what: d.what })
    return false
  }
  const result = await sendEmail({ to: d.to, ...claimDecisionEmail(d.name ?? "there", d.what, d.outcome, d.reason, d.link) })
  if (!result.sent && result.reason !== "suppressed") logger.error("Claim decision email failed", { what: d.what, reason: result.reason })
  return result.sent
}

/** Who filed it, for the claims that carry a user id rather than an address. A deleted account has no address to write to. */
export async function claimants(userIds: string[]): Promise<Map<string, { email: string; name: string | null }>> {
  const rows = await db.user.findMany({
    where: { id: { in: [...new Set(userIds)] }, deletedAt: null },
    select: { id: true, email: true, name: true },
  })
  return new Map(rows.map((r) => [r.id, { email: r.email, name: r.name }]))
}

/**
 * Where each claim's decision may be mailed, in the order given; null for nowhere.
 *
 * An account holder is reached through their user. Somebody with no account
 * only through the address they filed with, and only once they have proved
 * it is theirs: an unconfirmed address is whatever a stranger typed, and a
 * decision mail to it would be ours, sent to somebody else.
 */
export async function claimantAddresses(
  claims: { filed_by: string | null; contact_email: string | null; onboarding_id: string | null }[]
): Promise<({ email: string; name: string | null } | null)[]> {
  const who = await claimants(claims.flatMap((c) => (c.filed_by ? [c.filed_by] : [])))
  const applications = claims.flatMap((c) => (c.onboarding_id ? [c.onboarding_id] : []))
  const confirmed = applications.length
    ? await db.organiser_onboarding_requests.findMany({
        where: { id: { in: applications }, email_verified_at: { not: null } },
        select: { id: true },
      })
    : []
  return claims.map((c) => {
    const account = c.filed_by ? who.get(c.filed_by) : undefined
    if (account) return account
    return c.contact_email && confirmed.some((r) => r.id === c.onboarding_id) ? { email: c.contact_email, name: null } : null
  })
}
