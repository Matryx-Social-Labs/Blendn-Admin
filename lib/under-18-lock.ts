// Relative imports: scripts/under-18-accounts.ts runs this under tsx.
import type { PrismaClient } from "@prisma/client"

import { performCheckout } from "./checkout"

/**
 * Locking accounts known to be under 18 (D-026, D-027), one way for both
 * writers: the profile PUT, when a person enters an age or birth date under
 * `ACCOUNT_MIN_AGE`, and `scripts/under-18-accounts.ts --apply`, for the ones
 * already on file. The stamp is what `accountBlockReason` (lib/mobile-auth.ts)
 * reads.
 *
 * In one transaction: `under_18_since` is set to `now` where it is not set (a
 * stamp is never moved, so the 14 days run from the first), the birth date and
 * the stored age are cleared (a child's birth date is not kept, and the stamp is
 * what says how old), so are the orientation, "interested in" and the consent to
 * show them (18+ only, SCRUM-200), and the push tokens go (a locked phone can no
 * longer remove its own). Refresh tokens stay as they are: the
 * refresh answers the lock with its sentence (`accountRefusal`), where a
 * revoked token would get a bare 401.
 */
export async function stampUnder18(db: PrismaClient, ids: string[], now: Date): Promise<void> {
  await db.$transaction([
    // An account with no profile row yet gets one carrying the stamp: the lock reads the row.
    db.profiles.createMany({ data: ids.map((id) => ({ id, under_18_since: now })), skipDuplicates: true }),
    db.profiles.updateMany({ where: { id: { in: ids }, under_18_since: null }, data: { under_18_since: now } }),
    db.profiles.updateMany({
      where: { id: { in: ids } },
      data: { date_of_birth: null, age: null, orientations: [], interested_in: [], show_orientation: false },
    }),
    db.push_tokens.deleteMany({ where: { user_id: { in: ids } } }),
  ])
}

/**
 * End every open check-in of a live stamped account (only `userIds`' when
 * given), the way a check-out does. One that fails is named
 * (`<check-in id>: <error>`) and the rest still end; one another writer closed
 * first is `unchanged`.
 */
export async function endStampedCheckIns(
  db: PrismaClient,
  now: Date,
  userIds?: string[]
): Promise<{ checkedOut: string[]; unchanged: string[]; failed: string[] }> {
  const open = await db.event_check_ins.findMany({
    where: {
      status: "checked_in",
      ...(userIds && { user_id: { in: userIds } }),
      user: { deletedAt: null, profile: { is: { under_18_since: { not: null } } } },
    },
    select: { id: true },
  })
  const run = { checkedOut: [] as string[], unchanged: [] as string[], failed: [] as string[] }
  for (const { id } of open) {
    try {
      const result = await performCheckout(id, "manual", now)
      if (result?.changed) run.checkedOut.push(result.userId)
      else run.unchanged.push(id)
    } catch (error) {
      run.failed.push(`${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return run
}
