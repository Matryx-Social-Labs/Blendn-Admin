// Relative imports: reached from server.ts through lib/reminder-sweeper.ts, and build:server emits `@/` verbatim.
import type { Prisma } from "@prisma/client"

import { distinctAttendees } from "./counting"
import { db } from "./db"
import { discloseHeadcount, discloseStars, spreadsByEventId } from "./disclosure"
import { canonicalEmail, dashboardUrl, noCheckInsEmail, resultsEmail, sendEmail } from "./email"
import { emailReplyTo } from "./env"
import { eventInsights, type Stage } from "./event-insights"
import { buildFeedbackDigest } from "./feedback-digest"
import { realEventsWhere } from "./event-kind"
import { nextLocalTime } from "./event-wall-clock"
import { logger } from "./logger"
import { publishedRatingGroups } from "./rating-batches"
import { RATING_REQUEST_ENDED_WITHIN_MS, RATING_REQUEST_HOUR } from "./services/event-notifications.service"
import { unsubscribeUrl } from "./unsubscribe"

/**
 * The host's results mail (SCRUM-1282, launch gate 14): once per org event, to the organization's owners and admins,
 * at 10:00 on the event's clock the morning after it ends — the same morning and the same lookback as the rating
 * request, so the first pass after a deploy mails only the nights that ended in the last 34 h, never the archive.
 */
const BATCH = 50

type MailedEvent = { id: string; title: string; end_time: Date; timezone: string; organizer_org_id: string | null }

/** A night an organization held: published or completed, not deleted. Spread with `realEventsWhere` (04b, 04c). */
export const HELD = { status: { in: ["published", "completed"] }, deleted_at: null } satisfies Prisma.eventsWhereInput

/** The Overview's "Checked in" for an ended event: people, not rows, staff left out (`distinctAttendees`). */
export async function nightHeadcount(eventId: string): Promise<number> {
  return distinctAttendees(
    await db.event_check_ins.findMany({ where: { event_id: eventId, check_in_time: { not: null } }, select: { user_id: true, kind: true } })
  )
}

/**
 * Rides the reminder loop's pass. Never throws: it runs on a timer in the server process. Returns mails sent.
 *
 * Once per event across passes and replicas: a conditional update on `results_mailed_at` before the send, like
 * `rating_requested_at`.
 */
export async function sendResultsMails(now: Date = new Date()): Promise<number> {
  let sent = 0
  try {
    const events: MailedEvent[] = await db.events.findMany({
      where: {
        ...realEventsWhere,
        organizer_org_id: { not: null },
        ...HELD,
        results_mailed_at: null,
        end_time: { lte: now, gt: new Date(now.getTime() - RATING_REQUEST_ENDED_WITHIN_MS) },
      },
      select: { id: true, title: true, end_time: true, timezone: true, organizer_org_id: true },
      orderBy: { end_time: "asc" },
      take: BATCH,
    })
    for (const event of events) {
      if (nextLocalTime(event.end_time, event.timezone, RATING_REQUEST_HOUR) > now) continue
      const { count: claimed } = await db.events.updateMany({
        where: { id: event.id, results_mailed_at: null },
        data: { results_mailed_at: now },
      })
      if (claimed === 0) continue
      // ponytail: claimed before the send, so a crash between the two loses this night's mail rather than sending it
      // twice; an outbox would recover it, add one if a lost morning mail is ever seen.
      const result = await mailResults(event).catch((error: unknown) => {
        logger.error("Results mail failed", { eventId: event.id, error: error instanceof Error ? error.message : String(error) })
        return { sent: 0, failed: 1 }
      })
      sent += result.sent
      // Nothing reached anybody and the provider (or our side) failed: give the night back, so a later pass inside the
      // 34 h retries it. Not after a partial send, which would mail the ones who got it twice.
      if (result.sent === 0 && result.failed > 0) {
        await db.events.updateMany({ where: { id: event.id, results_mailed_at: now }, data: { results_mailed_at: null } })
      }
    }
  } catch (error) {
    logger.error("Results mail sweep failed", { error: error instanceof Error ? error.message : String(error) })
  }
  return sent
}

async function mailResults(event: MailedEvent): Promise<{ sent: number; failed: number }> {
  const orgId = event.organizer_org_id
  if (!orgId) return { sent: 0, failed: 0 }
  const [attended, ratingGroups, mood] = await Promise.all([
    nightHeadcount(event.id),
    publishedRatingGroups({ id: event.id }),
    // The Overview's "Mood — whole night" panel, built by the same call the event page makes (host view, no quotes),
    // so the mail's count is the panel's "classified msgs" and can never show what the panel holds back.
    buildFeedbackDigest(event, "host", null),
  ])

  // The org's first mailed night only (Fable advisor, 2026-11-26); this event is already claimed, so it is excluded.
  // ponytail: two zero nights of one org claimed in the same instant by two replicas each see the other and both stay
  // silent; the help mail is a nicety, so the race is accepted.
  if (attended === 0 && (await db.events.count({ where: { organizer_org_id: orgId, id: { not: event.id }, results_mailed_at: { not: null } } })) > 0) {
    return { sent: 0, failed: 0 }
  }

  const met = attended === 0 ? null : await metSomeone(event.id)
  const stars = discloseStars(spreadsByEventId(ratingGroups).get(event.id) ?? [0, 0, 0, 0, 0])
  const base = dashboardUrl()
  const nextUrl = `${base}/dashboard/events/new`
  const result = await mailOwnersAndAdmins(orgId, "results", (unsubscribe) =>
    attended === 0
      ? noCheckInsEmail({ title: event.title, nextUrl, unsubscribeUrl: unsubscribe })
      : resultsEmail({
          title: event.title,
          checkedIn: discloseHeadcount(attended),
          averageRating: stars.averageRating,
          ratingCount: stars.ratingCount,
          met,
          // No mood line under the floor (D-066): the panel it points to reads no mood either.
          moodMessages: mood.moodRead && typeof mood.total === "number" ? mood.total : 0,
          overviewUrl: `${base}/dashboard/events/${event.id}`,
          nextUrl,
          unsubscribeUrl: unsubscribe,
        })
  )
  logger[result.failed ? "warn" : "info"]("Results mail sent", { eventId: event.id, ...result })
  return result
}

/**
 * The Overview's "Met someone" for the night (SCRUM-1526), through the Overview's own read (`eventInsights`: the frozen
 * tally once there is one, the rows until then, its 8-person floor applied); null when the panel holds it back. After
 * the reads above rather than beside them, so the pass holds at most one Overview load's connections. A read that fails
 * (a huge night past the statement timeout) costs the line, logged, never the mail: retrying would rerun it every pass
 * for 34 h and then send nothing.
 */
async function metSomeone(eventId: string): Promise<Stage | null> {
  try {
    const { funnel } = await eventInsights(eventId)
    return funnel.held ? null : funnel.met
  } catch (error) {
    logger.error("Results mail: met line left out", { eventId, error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

type LifecycleMail = { subject: string; text: string; html: string }

/**
 * One mail to an organization's owners and admins. Lifecycle (04b results, 04c next night, 09a first event): each with
 * their own unsubscribe link. `live_alert` (09) is transactional: no List-Unsubscribe and no stream, so only a bounce or
 * a complaint stops it, and `build` is handed "". Organization membership, never `events.organizer_id`: a member who
 * left gets nothing (CLAUDE.md RBAC). Counts a provider failure apart from a suppression, so a caller can give its
 * claim back.
 */
export async function mailOwnersAndAdmins(
  orgId: string,
  kind: "results" | "next_night" | "first_night" | "live_alert",
  build: (unsubscribeUrl: string) => LifecycleMail
): Promise<{ recipients: number; sent: number; failed: number }> {
  const members = await db.organisation_members.findMany({
    where: { org_id: orgId, role: { in: ["owner", "admin"] }, user: { deletedAt: null, suspended_at: null } },
    select: { user: { select: { id: true, email: true } } },
  })
  const replyTo = emailReplyTo()
  let sent = 0
  let failed = 0
  const lifecycle = kind !== "live_alert"
  for (const { user } of members) {
    const unsubscribe = lifecycle ? unsubscribeUrl(user) : ""
    // sendEmail never throws, checks the suppression list (an unsubscribe stops `lifecycle`), and logs its own failure.
    const result = await sendEmail({
      to: canonicalEmail(user.email),
      ...build(unsubscribe),
      tags: [{ name: "kind", value: kind }],
      ...(lifecycle
        ? {
            stream: "lifecycle" as const,
            headers: {
              "List-Unsubscribe": `<${unsubscribe}>${replyTo ? `, <mailto:${replyTo}?subject=unsubscribe>` : ""}`,
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          }
        : {}),
    })
    if (result.sent) sent++
    else if (result.reason === "provider_error") failed++
  }
  return { recipients: members.length, sent, failed }
}
