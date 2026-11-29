// Relative imports, like the rest of lib/.
import type { Prisma, feedback_sentiment, feedback_topic, issue_category } from "@prisma/client"

import { chatClosesAt } from "./chat-window"
import { db } from "./db"
import { discloseCategories, discloseGroup, discloseHeadcount, discloseStars, discloseTopics, publishedRaters, spreadsByEventId, discloseNegatives, fewCount, plus, raisedCategories, relabelKeepsHeld, type CountRange, type DisclosedCategory, type DisclosedTopic, type FewCount, type HeldTotal, type StarSpread } from "./disclosure"
import { publishedRatingGroups } from "./rating-batches"
import { escalates } from "./sentiment/taxonomy"

/*
 * The post-event feedback digest, built for whoever operates the event —
 * moved here from the page's server actions (step 15) so the page builds it
 * from the event its loader already read, rather than reading it twice, and
 * so no exported builder becomes a callable server action that skips the
 * permission check.
 */

/** Quotes per page of "What people said" (G8: the list was unbounded). */
export const QUOTES_PER_PAGE = 20

export interface FeedbackMessage {
  id: string
  /**
   * The start of the hour it was said in, in the event's own zone (owner
   * approval 7, 2026-11-12). No pseudonym and no minute: a room-stable name
   * and the exact time beside a sentence was the one place a host read
   * individual words against a person.
   */
  hour: string
  text: string
  sentiment: feedback_sentiment
  category: issue_category
  confidence: number
  corrected: boolean
}

export interface FeedbackDigest {
  /**
   * `venue` for the owner of the building watching another host's night:
   * every count of people (the split, the total, the raters, a category)
   * held back under the floor, as on every other venue surface (step 15).
   */
  view: "host" | "venue"
  eventTitle: string
  endedAt: string
  /** The event's own zone: its times are told in it (SCRUM-421). */
  timezone: string
  /** False while the room is still live — the tab is reachable before the end. */
  ended: boolean
  windowClosesAt: string
  windowOpen: boolean
  /** Exact for a host, but a band of negatives beside one held category (D-012); for a venue, a few under five (`moodSplit`). */
  counts: { positive: FewCount; neutral: FewCount; negative: FewCount | CountRange }
  /** Messages classified; a band with the negatives' (D-012); for a venue, a floor once any mood is a few. */
  total: number | HeldTotal | CountRange
  /** A host's, with their counts. None for a venue, which reads `raised` (SCRUM-1500). */
  categories: DisclosedCategory[]
  /** A venue's: the categories raised, named without a count, in a fixed order (`raisedCategories`). None for a host. */
  raised: string[]
  /** Whether a mood can be read at all (`moodReadable`, D-066): when false no surface draws `counts` or names a mood. */
  moodRead: boolean
  /**
   * What was true at the night beside its mood, a host's only (a venue sees nothing it did not before): people who wrote
   * (null once the purge has taken an author), and votes on polls whose results are out (null with no such poll).
   */
  activity: { writers: FewCount | null; pollVotes: FewCount | null } | null
  /** What the room liked, by people (`discloseTopics`). None for a venue, whose screens do not carry it. */
  topics: DisclosedTopic[]
  /** All zero, and the average null, until `MIN_CELL` people have rated. */
  ratings: [number, number, number, number, number]
  averageRating: number | null
  /** How many rated, so a screen can say "not enough yet" — null under the floor for a venue. */
  ratingCount: number | null
  /**
   * New ratings not in the bars yet, of the `RATING_BATCH` that move them (SCRUM-472): 0, 1 or 2 from the floor up, for
   * a host. Null under the floor and for a venue, whose count stays at the published figure.
   */
  ratingsTowardNextUpdate: number | null
  /**
   * Only what can be quoted: a row held back would still say its mood and
   * category, in feed order (SCRUM-890). One page, earliest first.
   */
  messages: FeedbackMessage[]
  /** Quotable rows on every page together (0 for a venue). */
  messagesTotal: number
  /** The page `messages` is, clamped to the ones that exist. */
  messagesPage: number
}

export async function buildFeedbackDigest(
  event: { id: string; title: string; end_time: Date; timezone: string },
  view: "host" | "venue",
  /** Null: no quotes at all (the Overview's mood panel reads the split and the categories only). */
  page: number | null = 1
): Promise<FeedbackDigest> {
  const eventId = event.id
  // A host's only; started now, read where the digest is put together.
  const pollVotes = view === "host" ? revealedPollVotes(eventId) : null
  const [ratingGroups, raters] = await Promise.all([
    publishedRatingGroups({ id: eventId }),
    db.event_ratings.count({ where: { event_id: eventId } }),
  ])
  // What the tally needs, and nothing it does not: the words are read below, one page of them.
  const feedback = await db.event_feedback.findMany({
    where: { event_id: eventId },
    select: { sentiment: true, category: true, topic: true, message: { select: { user_id: true } } },
  })

  /*
   * The room's size, asked by the event (one room per event): after the
   * 180-day purge a feedback row has no message to reach it through. No
   * pseudonym is read at all: a quote carries none (approval 7).
   */
  const [members, frozen] = await Promise.all([
    db.chat_group_members.count({ where: { chat_group: { event_id: eventId } } }),
    db.event_feedback_tallies.findUnique({ where: { event_id: eventId }, select: { population: true, contributors: true, topics: true, top_messages: true } }),
  ])

  const tally = tallyFeedback(feedback.map((row) => ({ sentiment: row.sentiment, category: row.category, topic: row.topic, userId: row.message?.user_id ?? null })))
  const { counts } = tally
  /*
   * How many people are in the room, and how many said something in each
   * category: the denominators every suppression rule below needs. Once the
   * purge has frozen them (it does so before the first message goes, while
   * every author is still known), they are read from there, so the figures
   * after the purge are the figures before it.
   */
  const population = frozen?.population ?? members
  const topicPeople = frozen ? new Map(Object.entries((frozen.topics ?? {}) as Record<string, number>)) : tally.topics
  const categories = nightCategories(tally, members, frozen)

  /*
   * The categories a quote may come from: those whose count is shown. A held-back category's quotes would give its
   * count back (`messagesTotal`), and one person's twenty messages would be most of the list.
   */
  const quotable = categories.filter((c) => !c.suppressed).map((c) => c.category as issue_category)

  const ratings: StarSpread = spreadsByEventId(ratingGroups).get(eventId) ?? [0, 0, 0, 0, 0]

  const closesAt = chatClosesAt({ end_time: event.end_time })

  const venue = view === "venue"
  const stars = discloseStars(ratings)
  const split = moodSplit(counts, view, discloseNegatives(counts.negative, categories, tally.negatives))

  return {
    view,
    eventTitle: event.title,
    endedAt: event.end_time.toISOString(),
    timezone: event.timezone,
    windowClosesAt: closesAt.toISOString(),
    windowOpen: Date.now() < closesAt.getTime(),
    ended: Date.now() >= event.end_time.getTime(),
    ...split,
    /*
     * Counts, suppressed below the disclosure floor.
     *
     * A category is still LISTED when suppressed -- an organiser needs to know
     * a safety concern was raised -- but the number is null, because "1
     * safety_conduct" in a room of six is a sentence with an author.
     */
    moodRead: tally.moodRead,
    activity: venue ? null : { writers: tally.writers === null ? null : fewCount(tally.writers), pollVotes: await pollVotes },
    categories: venue ? [] : categories,
    raised: venue && typeof split.counts.negative !== "object" ? raisedCategories(categories, split.counts.negative) : [],
    topics: venue ? [] : discloseTopics(topicPeople, population),
    // The stars too: under five raters they are individual scores (SCRUM-437).
    ...stars,
    ratingCount: venue ? discloseHeadcount(stars.ratingCount) : raters,
    ratingsTowardNextUpdate: !venue && stars.averageRating !== null ? raters - publishedRaters(raters) : null,
    /*
     * The sharpest finding in the audit, and the one this module was written
     * for.
     *
     * This handed an organiser verbatim message text with a **room-stable**
     * pseudonym and an exact timestamp, with no minimum cell at all. In a
     * six-person room, one `safety_conduct` message names its author to
     * somebody who has seen that pseudonym all night -- and a safety concern is
     * the one thing an attendee most needs not to be identified for raising.
     *
     * A quote cannot be partially suppressed, so its whole row goes: its mood in
     * feed order ties each message to a place in the room's feed (SCRUM-890). The
     * organiser still learns it was raised, from the category's total above.
     */
    /*
     * None for a venue. Each row carries its mood and its category even when
     * the quote is held back, so a list of them is the split again, row by
     * row. The venue reads what was said where it was said: the Room chat it
     * moderates.
     */
    ...(venue || page === null ? { messages: [], messagesTotal: 0, messagesPage: 1 } : await quotePage(eventId, event.timezone, quotable, page)),
  }
}

/** The purge's frozen people, the part a category's disclosure reads. */
type FrozenTally = { population: number; contributors: Prisma.JsonValue; top_messages: Prisma.JsonValue } | null

/** The night's complaint categories as a host reads them: once the purge has frozen the people, from there. */
function nightCategories(tally: ReturnType<typeof tallyFeedback>, members: number, frozen: FrozenTally): DisclosedCategory[] {
  const contributors = frozen ? new Map(Object.entries(frozen.contributors as Record<string, number>)) : tally.contributors
  // A tally frozen before the largest share was recorded has none: dominance is not applied to it, as before (SCRUM-1285).
  const top = frozen ? (frozen.top_messages ? new Map(Object.entries(frozen.top_messages as Record<string, number>)) : undefined) : tally.topMessages
  return discloseCategories(tally.categoryCounts, contributors, frozen?.population ?? members, top)
}

/** The Live tab's window: what `readLiveSnapshot` tallies. */
export const LIVE_WINDOW_MS = 30 * 60_000

/**
 * Whether correcting one row's label leaves every held-back complaint category as the host reads it (`relabelKeepsHeld`,
 * SCRUM-1494): on the Feedback tab (the night), and on the Live tab (its last 30 minutes) when the row is in them. The
 * same reads and rules as the two tabs, in the caller's transaction after its lock, so two corrections at once are
 * judged one after the other.
 */
export async function relabelKeepsHeldBack(
  tx: Prisma.TransactionClient,
  eventId: string,
  feedbackId: string,
  label: { sentiment: feedback_sentiment; category: issue_category }
): Promise<boolean> {
  // One after another: a transaction is one connection.
  const rows = await tx.event_feedback.findMany({ where: { event_id: eventId }, select: { id: true, created_at: true, sentiment: true, category: true, topic: true, message: { select: { user_id: true } } } })
  const members = await tx.chat_group_members.count({ where: { chat_group: { event_id: eventId } } })
  const frozen = await tx.event_feedback_tallies.findUnique({ where: { event_id: eventId }, select: { population: true, contributors: true, top_messages: true } })
  const row = rows.find((r) => r.id === feedbackId)
  if (!row) return false
  const tallied = (list: typeof rows) => tallyFeedback(list.map((r) => ({ sentiment: r.sentiment, category: r.category, topic: r.topic, userId: r.message?.user_id ?? null })))
  const moved = rows.map((r) => (r.id === feedbackId ? { ...r, ...label } : r))
  const touched = [row.category, label.category]
  if (!relabelKeepsHeld(nightCategories(tallied(rows), members, frozen), nightCategories(tallied(moved), members, frozen), touched)) return false
  const since = Date.now() - LIVE_WINDOW_MS
  if (row.created_at.getTime() < since) return true
  const live = (list: typeof rows) => {
    const t = tallied(list.filter((r) => r.created_at.getTime() >= since))
    return discloseCategories(t.categoryCounts, t.contributors, members, t.topMessages)
  }
  return relabelKeepsHeld(live(rows), live(moved), touched)
}

/**
 * The mood split as `view` reads it. A host's is exact (owner, 2026-11-13), except beside exactly one held-back
 * complaint category: then `negative` is a band (`discloseNegatives`, D-012) and the total is the same band moved up by
 * the positive and neutral, which stay exact. A
 * venue's goes through `discloseGroup`, the rule its "Nights here" row uses,
 * so the two pages never disagree about one night (owner, 2026-11-14): each
 * mood under five is a few, and once any is, the total is a floor.
 *
 * The floor is what keeps the leak shut. Flooring each mood alone was not
 * enough: the total minus the shown moods gave the held-back one back, which
 * the staging drive of step 15 read off the page ("20 messages", "19
 * neutral", "0 negative": one positive). Now that night reads "20+", and the
 * positive is any of one to four (brute-forced in feedback-mood-split.test.ts).
 */
export function moodSplit(
  counts: { positive: number; neutral: number; negative: number },
  view: FeedbackDigest["view"],
  /** The host's negatives as `discloseNegatives` tells them. */
  negative: number | CountRange = counts.negative
): Pick<FeedbackDigest, "counts" | "total"> {
  if (view === "host") return { counts: { ...counts, negative }, total: plus(negative, counts.positive + counts.neutral) }
  const { parts, total } = discloseGroup([counts.positive, counts.neutral, counts.negative])
  return { counts: { positive: parts[0], neutral: parts[1], negative: parts[2] }, total }
}

/**
 * Under this many labelled messages, or from fewer than `MOOD_MIN_PEOPLE` people, no surface reads a mood: no bar, no
 * mood named, no mood alert (D-066). A "can we read it" rule, not a disclosure floor: a count shown beside it still
 * goes through lib/disclosure.ts. Ten short lines drew a full neutral bar at the pilot.
 */
export const MOOD_MIN_MESSAGES = 20
/** One talkative guest is not a room's mood. */
export const MOOD_MIN_PEOPLE = 5

/** Whether a mood can be read from `messages` labelled messages written by `people` people (D-066). */
export const moodReadable = (messages: number, people: number): boolean => messages >= MOOD_MIN_MESSAGES && people >= MOOD_MIN_PEOPLE

/**
 * Votes on the room's polls whose results are out (closed, or open with results shown: the polls' own reveal rule,
 * lib/polls.ts), a few under five; null with none. A running total of a hidden poll would show each vote land.
 */
async function revealedPollVotes(eventId: string): Promise<FewCount | null> {
  const votes = await db.chat_poll_votes.count({
    where: { poll: { message: { chat_group: { event_id: eventId } }, OR: [{ results_visible: true }, { closes_at: { lte: new Date() } }] } },
  })
  return votes === 0 ? null : fewCount(votes)
}

/** A feedback row as the tally reads it: `userId` is null once the purge has detached its message. */
export interface TallyRow {
  sentiment: feedback_sentiment
  category: issue_category
  topic: feedback_topic | null
  userId: string | null
}

/**
 * Moods, and the categories that need attention with how many distinct
 * **people** raised each — not messages: a category is identifying when few
 * people contributed to it, and one person posting six complaints is one
 * person, so counting messages would let a single upset attendee unlock their
 * own quotes. Only negatives and the escalating set are broken down (a
 * breakdown of the compliments is not a to-do list), asked for by name so the
 * live screen and this digest cannot drift apart. One rule for the digest, the
 * live screen and the purge's frozen tally.
 *
 * `topics` is the other half: distinct people per topic over the positive
 * messages. A row a host corrected to another mood stops counting, whatever
 * topic it was given.
 */
export function tallyFeedback(rows: readonly TallyRow[]) {
  const counts = { positive: 0, neutral: 0, negative: 0 }
  const categoryCounts = new Map<string, number>()
  // Negative messages per category: what `discloseNegatives` subtracts (D-012).
  const negatives = new Map<string, number>()
  // Per category, each person's messages in it.
  const people = new Map<string, Map<string, number>>()
  const liked = new Map<string, Set<string>>()
  const authors = new Set<string>()
  let authorless = 0
  for (const row of rows) {
    counts[row.sentiment] += 1
    if (row.userId) authors.add(row.userId)
    else authorless += 1
    if (row.sentiment === "positive" && row.topic && row.userId) liked.set(row.topic, (liked.get(row.topic) ?? new Set<string>()).add(row.userId))
    if (row.sentiment !== "negative" && !escalates(row.category)) continue
    categoryCounts.set(row.category, (categoryCounts.get(row.category) ?? 0) + 1)
    if (row.sentiment === "negative") negatives.set(row.category, (negatives.get(row.category) ?? 0) + 1)
    const who = people.get(row.category) ?? new Map<string, number>()
    if (row.userId) who.set(row.userId, (who.get(row.userId) ?? 0) + 1)
    people.set(row.category, who)
  }
  const contributors = new Map([...people].map(([category, who]) => [category, who.size]))
  // The largest single person's messages per category: the dominance rule's numerator (SCRUM-1285).
  const topMessages = new Map([...people].map(([category, who]) => [category, Math.max(0, ...who.values())]))
  const topics = new Map([...liked].map(([topic, who]) => [topic, who.size]))
  /*
   * ponytail: the purge takes a row's author, so each authorless row counts as one more person: an old busy night keeps
   * its mood, and a night of 20+ lines from under five people reads as one from day 180. A writer count frozen with the
   * tally is the upgrade (ROADMAP § Backend), before the first real purge.
   */
  const moodRead = moodReadable(rows.length, authors.size + authorless)
  // Who wrote, for "People writing": none once an author is gone, rather than a count the purge has inflated.
  const writers = authorless > 0 ? null : authors.size
  return { counts, categoryCounts, negatives, contributors, topMessages, topics, moodRead, writers }
}

/**
 * One page of quotes, earliest first, from the categories that may be quoted.
 * A purged row has no words and no author, so it is never a quote. Bounded:
 * at most `QUOTES_PER_PAGE` rows of text are ever read.
 */
async function quotePage(eventId: string, timezone: string, quotable: issue_category[], page: number) {
  const where = { event_id: eventId, category: { in: quotable }, message_id: { not: null } }
  const messagesTotal = quotable.length ? await db.event_feedback.count({ where }) : 0
  const last = Math.max(1, Math.ceil(messagesTotal / QUOTES_PER_PAGE))
  const messagesPage = Number.isFinite(page) ? Math.min(Math.max(1, Math.floor(page)), last) : 1
  if (messagesTotal === 0) return { messages: [], messagesTotal, messagesPage }
  const rows = await db.event_feedback.findMany({
    where,
    orderBy: [{ created_at: "asc" }, { id: "asc" }],
    skip: (messagesPage - 1) * QUOTES_PER_PAGE,
    take: QUOTES_PER_PAGE,
    select: { id: true, sentiment: true, category: true, confidence: true, corrected_at: true, message: { select: { content: true, created_at: true } } },
  })
  const messages: FeedbackMessage[] = rows.flatMap((row) =>
    row.message
      ? [{
          id: row.id,
          hour: hourOf(row.message.created_at, timezone).toISOString(),
          text: row.message.content,
          sentiment: row.sentiment,
          category: row.category,
          confidence: row.confidence,
          corrected: row.corrected_at !== null,
        }]
      : []
  )
  return { messages, messagesTotal, messagesPage }
}

/** The start of the hour `at` falls in, on the clock of `timeZone` (whose offset may be a half or quarter hour). */
export function hourOf(at: Date, timeZone: string): Date {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat("en-GB", { timeZone, minute: "numeric", second: "numeric" }).formatToParts(at)
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", minute: "numeric", second: "numeric" }).formatToParts(at)
  }
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return new Date(at.getTime() - (part("minute") * 60 + part("second")) * 1000 - at.getMilliseconds())
}
