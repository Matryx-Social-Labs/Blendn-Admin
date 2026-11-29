import { blockCounterparties } from "@/lib/conversations"
import { notStrangersTo, REACHABLE } from "@/lib/room-people"
import { cameFromMatch } from "@/lib/conversation-identity"
import { idInConversation } from "@/lib/conversation-handle"
import { db } from "@/lib/db"

/**
 * Whether meeting this person went well, for the people who actually met them.
 *
 * The product asks strangers to meet strangers. Attendance says a night
 * happened and connections say people paired up; neither says whether the
 * meeting was a good experience, which is the risk being asked of everyone and
 * the one thing currently taken on faith.
 *
 * ## Who this is for
 *
 * **Moderation, not attendees. This is a safety constraint, not a preference.**
 *
 * The person most likely to rate someone badly is the person who felt least safe
 * with them. Make that rating visible and you have told the man that the woman
 * who met him rated him down — at an event where he knows who she is, has her
 * pseudonym, and may still be in the room. The feature intended to protect her
 * becomes the thing that exposes her.
 *
 * That is the reason. The secondary ones are real but would not on their own
 * justify the constraint: a visible number turns a safety mechanism into a
 * status game, gives people a reason to trade ratings, and makes one bad night
 * follow someone permanently.
 *
 * **No endpoint returns a trust signal to another user, and none may be added.**
 * `__tests__/trust-not-exposed.test.ts` enforces it, because this is exactly the
 * kind of rule that erodes when someone wants a "verified" badge.
 *
 * A known limit worth stating rather than hiding: at a small event with one
 * connection, acting visibly on a report can identify the reporter by
 * elimination. Moderation has to weigh that; the schema cannot.
 *
 * ## Derived, never stored
 *
 * No `trust_score` column. `events.current_capacity` was a stored number every
 * write path had to maintain, it drifted, and two bugs shipped from it in one
 * day. A reputation column would be the same shape with worse consequences.
 *
 * ## Harassment never averages away
 *
 * A harassment report is carried separately and is never folded into the mean.
 * Four glowing ratings and one harassment report is not a 4.2 — it is a
 * harassment report, and any design where volume dilutes it is wrong.
 */

/**
 * Below this many ratings there is no signal, only opinions.
 *
 * Two people can dislike anyone. The band stays `unrated` until there is enough
 * to distinguish a pattern from a bad night, and the raw counts are still
 * available to a human who wants to look.
 */
export const MIN_RATINGS = 4

export type TrustBand = "unrated" | "good" | "mixed" | "poor"

export interface TrustSignal {
  ratings: number
  /** Mean of the 1–5 scores. Null until `MIN_RATINGS`. */
  average: number | null
  band: TrustBand
  /**
   * Reports by kind, harassment included. Always present regardless of volume —
   * a single report is worth surfacing on its own.
   */
  issues: Record<string, number>
  /** Any harassment report at all. Never diluted by good ratings. */
  hasHarassmentReport: boolean
}

/** The band, given enough ratings to have one. */
export function trustBand(count: number, average: number | null): TrustBand {
  if (count < MIN_RATINGS || average === null) return "unrated"
  if (average >= 4) return "good"
  if (average >= 3) return "mixed"
  return "poor"
}

/**
 * Trust signals for a page of people, in one query.
 *
 * Plural, and that is not a convenience. The only production reader is the
 * moderation queue, which shows up to a hundred flagged messages at a time — a
 * singular lookup there is a hundred round trips, and the singular version is
 * what invites the loop whose every iteration looks correct in review. Same
 * argument as `present(subjects[], viewer)` for identity.
 *
 * It replaces a `getTrustSignal(userId)` that had **no caller at all**, while
 * `trust-not-exposed.test.ts` stated in prose that "moderation reads it through
 * the dashboard". Peer ratings are the early-warning signal — somebody rated
 * badly by several people who actually met them, before anybody files a formal
 * report — and they were written to a table nobody queried.
 *
 * Grouped in the database rather than folded in JS, so the rows crossing the
 * wire are one per (person, issue) instead of one per rating.
 */
export async function trustSignalsFor(
  userIds: readonly string[]
): Promise<Map<string, TrustSignal>> {
  const ids = [...new Set(userIds)]
  if (ids.length === 0) return new Map()

  const rows = await db.peer_ratings.groupBy({
    by: ["rated_id", "issue"],
    where: { rated_id: { in: ids } },
    _count: { _all: true },
    _sum: { rating: true },
  })

  const acc = new Map<string, { ratings: number; total: number; issues: Record<string, number> }>()
  for (const r of rows) {
    const entry = acc.get(r.rated_id) ?? { ratings: 0, total: 0, issues: {} }
    entry.ratings += r._count._all
    entry.total += r._sum.rating ?? 0
    if (r.issue !== "none") entry.issues[r.issue] = (entry.issues[r.issue] ?? 0) + r._count._all
    acc.set(r.rated_id, entry)
  }

  /*
   * Every id asked about gets an answer, including the ones with no ratings.
   * A missing key would make the caller decide what absence means, and it means
   * `unrated` — which is not the same as `poor` and must never render as it.
   */
  return new Map(
    ids.map((id) => {
      const entry = acc.get(id)
      const ratings = entry?.ratings ?? 0
      const average =
        entry && ratings >= MIN_RATINGS ? Math.round((entry.total / ratings) * 10) / 10 : null
      return [
        id,
        {
          ratings,
          average,
          band: trustBand(ratings, average),
          issues: entry?.issues ?? {},
          hasHarassmentReport: (entry?.issues.harassment ?? 0) > 0,
        },
      ]
    })
  )
}

/**
 * The people you may rate for an event, and have not yet.
 *
 * Only those you **matched** with there — a conversation born of a mutual like
 * at this event (`origin_event_id`, a match not a board post), meaning both
 * people opted in. Rating anyone who merely shared a room is a review-bombing
 * surface and a way to punish someone for declining.
 *
 * Each is named by the id the conversation shows you for them
 * (`idInConversation`): a handle while they are still a pseudonym to you, their
 * id once they revealed. A raw id here would be the join key that undoes the
 * pseudonym (SCRUM-752). The inbox names the same person the same way, so the
 * app can still join the two.
 *
 * Returns an empty list before the event ends: asked during the night, a rating
 * is leverage; asked afterwards, it is reflection.
 *
 * A block, either way, takes each person off the other's list (SCRUM-304), as
 * it does on the profile, in matches and in the room roster. The blocked
 * person's rating would be retaliation; the one who blocked still has the
 * report route. A rating given before the block stands. The POST rates only
 * from this list, so the list and the write cannot disagree.
 */
export async function ratablePeers(
  eventId: string,
  raterId: string,
  now: Date = new Date()
): Promise<{ ref: string; userId: string }[]> {
  const event = await db.events.findUnique({
    where: { id: eventId },
    select: { end_time: true },
  })
  if (!event || event.end_time > now) return []

  const [conversations, already, blocks, friends] = await Promise.all([
    db.private_conversations.findMany({
      // Both parties can be reached (`REACHABLE`): a deleted, suspended or locked account is nobody to rate (SCRUM-989); the rater can, by being signed in.
      where: {
        origin_event_id: eventId,
        OR: [{ user1_id: raterId }, { user2_id: raterId }],
        user1: REACHABLE,
        user2: REACHABLE,
      },
      select: {
        id: true,
        user1_id: true,
        user2_id: true,
        user1_pseudonym: true,
        user2_pseudonym: true,
        user1_revealed: true,
        user2_revealed: true,
        origin_board_request_id: true,
      },
    }),
    db.peer_ratings.findMany({
      where: { event_id: eventId, rater_id: raterId },
      select: { rated_id: true },
    }),
    blockCounterparties(raterId),
    // Friends are never rated as strangers (legacy friend-to-friend matches would otherwise ask for it).
    notStrangersTo(raterId),
  ])

  const rated = new Set(already.map((r) => r.rated_id))
  const blocked = new Set(blocks)

  return conversations
    .filter(cameFromMatch)
    .map((c) => {
      const userId = c.user1_id === raterId ? c.user2_id : c.user1_id
      return { ref: idInConversation(c, raterId, userId), userId }
    })
    .filter((p) => !rated.has(p.userId) && !blocked.has(p.userId) && !friends.has(p.userId))
}
