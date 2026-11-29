"use server"

import { Refusal } from "@/lib/refusal"
import { revalidatePath } from "next/cache"
import type { feedback_sentiment, issue_category } from "@prisma/client"

import { isUuid } from "@/lib/api-input"
import { auditInTx } from "@/lib/audit-log"
import { getAuth } from "@/lib/auth"
import { db } from "@/lib/db"
import { relabelKeepsHeldBack } from "@/lib/feedback-digest"
import { isIssueCategory, isSentiment } from "@/lib/sentiment/taxonomy"
import { eventPermissions, eventPermissionSelect } from "@/lib/rbac"
import { actorFor } from "@/lib/org-membership"

/** The client's own fallback words for a failed correction (`feedback-feed.tsx`): a refusal says no more. */
const REFUSED = "Could not correct the label"

/**
 * Correct a label.
 *
 * A designed affordance rather than an escape hatch: the classifier is wrong
 * about sarcasm often enough that "great, only queued 40 minutes" is a routine
 * case, not an edge one. The correction becomes the record — `source: human`,
 * highest confidence — and is kept for future tuning.
 *
 * Not a way to count what is held back (SCRUM-1494): a correction that would change which complaint categories read
 * "<5", or touch one that does, is refused with the words of any refused correction (`relabelKeepsHeldBack`). Judged,
 * written and audited in one transaction under the event's lock, refusals too, so two at once cannot each pass alone.
 */
export async function correctFeedbackLabel(
  feedbackId: string,
  sentiment: feedback_sentiment,
  category: issue_category
) {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Not authenticated")
  // A server action is a public endpoint: the label is checked before it is judged or written.
  if (!isSentiment(sentiment) || !isIssueCategory(category)) throw new Refusal(REFUSED)
  if (!isUuid(feedbackId)) throw new Refusal("Feedback not found")

  const row = await db.event_feedback.findUnique({
    where: { id: feedbackId },
    select: {
      event_id: true,
      event: { select: eventPermissionSelect },
    },
  })
  if (!row) throw new Refusal("Feedback not found")
  // Whoever is shown the quotes: the Feedback tab gives everyone without `canEdit` (a venue, the host's staff) the
  // venue's view, with no quote to correct, and the check below judges the host's view only (SCRUM-1494).
  if (!eventPermissions(await actorFor(session.user), row.event).canEdit) {
    throw new Refusal("Not authorised to correct this label")
  }

  /*
   * Read committed, on purpose: each read after the lock sees the correction that held it. Under repeatable read the
   * snapshot is the lock statement's, taken before the wait, and two corrections each allowed alone both went through
   * (relabel-held-back.itest.ts). The sentiment sweeper's labels can still land mid-check; they are the room's, not
   * the host's. Time for a big night's read.
   */
  const allowed = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`feedback-label:${row.event_id}`}, 0))`
    const keeps = await relabelKeepsHeldBack(tx, row.event_id, feedbackId, { sentiment, category })
    if (keeps) {
      await tx.event_feedback.update({
        where: { id: feedbackId },
        data: { sentiment, category, source: "human", confidence: 1, corrected_by: session.user.id, corrected_at: new Date() },
      })
    }
    await auditInTx(tx, {
      userId: session.user.id,
      action: keeps ? "feedback.label_corrected" : "feedback.label_correction_refused",
      resource: "event_feedback",
      resourceId: feedbackId,
      details: { sentiment, category },
    })
    return keeps
  }, { timeout: 15_000 })
  if (!allowed) throw new Refusal(REFUSED)

  revalidatePath(`/dashboard/events/${row.event_id}/feedback`)
}
