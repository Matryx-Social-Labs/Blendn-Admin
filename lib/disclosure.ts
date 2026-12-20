// Relative: the live tick reaches this from server.ts, which `build:server`
// compiles with plain tsc (see __tests__/server-import-boundary.test.ts).
import { SPONSORSHIP } from "./constants"
import { ESCALATING_CATEGORIES, ISSUE_CATEGORIES } from "./sentiment/taxonomy"

/**
 * When an aggregate stops being an aggregate.
 *
 * ## This module did not exist
 *
 * The audit register cites `lib/disclosure.ts` in six places — as "a correct
 * four-part suppression rule" with "one caller", to be extended to four more.
 * There was no such file, and no `discloseFigure`, and no poll suppression.
 * The only small-number rule in the codebase was `MIN_ATTENDEES = 8`,
 * hand-rolled in `lib/connection-metrics.ts`. So W19 was costed as wiring and is
 * actually building.
 *
 * That matters beyond bookkeeping: every finding that said "the rule exists and
 * is not applied here" was really "there is no rule".
 *
 * ## The four parts
 *
 * A count is safe to publish when all four hold. They are the standard
 * statistical-disclosure checks, and each one exists because the others do not
 * catch its case.
 *
 * 1. **Minimum cell.** Fewer than `floor` contributors and the figure is about
 *    named individuals. "One safety_conduct message" in a room of six is a
 *    sentence with an author.
 *
 * 2. **Dominance.** One contributor responsible for most of a cell is
 *    identifying even when the cell is large. Forty complaints in a room of
 *    two hundred looks safe until thirty-eight came from one person, and the
 *    organiser can see who was upset.
 *
 * 3. **Completeness.** A cell equal to the population identifies *everyone* in
 *    it. "All 6 attendees reported a safety concern" names six people as surely
 *    as listing them.
 *
 * 4. **Residual.** A cell one short of the population is the same fact
 *    inverted — it identifies the one person who is not in it.
 *
 * ## Why a floor of 5, and why 8 stays
 *
 * Five is the conventional minimum cell and it is what the register names.
 * `connection-metrics` keeps 8, because its figure is about *pairs* and pairs
 * are more identifying than individuals — at eight attendees "3 connections" is
 * 28 possible pairs. Per ER5 that is a **declared parameter**, passed in, not a
 * second rule living somewhere else.
 *
 * ## What this does not do
 *
 * It does not decide what to show instead. A suppressed count is `null` and the
 * caller writes the copy, because "fewer than 5" reads differently on a
 * dashboard tile and in a post-event digest.
 */

/** The conventional minimum cell. Override only with a reason. */
export const MIN_CELL = 5

/**
 * The share of a cell one contributor may hold before the cell identifies them.
 *
 * 0.5 rather than something stricter: a contributor holding exactly half of a
 * five-person cell is two of four others, which is not yet a name. Above half
 * they are the majority of the thing being reported.
 */
export const MAX_DOMINANCE = 0.5

export interface DiscloseInput {
  /** The figure being published. */
  count: number
  /** How many distinct people contributed to it. */
  contributors: number
  /** How many people could have. The denominator the cell sits in. */
  population: number
  /** The largest share held by any single contributor, if known. */
  topContributorShare?: number
  /** Defaults to `MIN_CELL`. Declare a different one, do not hand-roll. */
  floor?: number
}

export type SuppressionReason =
  | "min_cell"
  | "dominance"
  | "completeness"
  | "residual"

export interface Disclosure {
  /** The figure, or null when it must not be published. */
  value: number | null
  suppressed: boolean
  /** Why, so a caller can explain it and a test can assert which rule fired. */
  reason: SuppressionReason | null
}

/**
 * May this figure be shown?
 *
 * Checks in order of how obviously they identify somebody, so `reason` names
 * the strongest objection rather than whichever ran first.
 */
export function discloseFigure(input: DiscloseInput): Disclosure {
  const floor = input.floor ?? MIN_CELL

  const suppress = (reason: SuppressionReason): Disclosure => ({
    value: null,
    suppressed: true,
    reason,
  })

  // 1. Minimum cell.
  if (input.contributors < floor) return suppress("min_cell")

  /*
   * 3 and 4 before 2: a cell that covers the whole population identifies
   * everybody in it regardless of how evenly they contributed, so dominance is
   * the weaker objection and should not be the one reported.
   *
   * Both need a population to reason about. `population === 0` means nobody
   * could have contributed, so there is nothing to identify.
   */
  if (input.population > 0) {
    if (input.contributors >= input.population) return suppress("completeness")
    if (input.contributors === input.population - 1) return suppress("residual")
  }

  // 2. Dominance.
  if (
    input.topContributorShare !== undefined &&
    input.topContributorShare > MAX_DOMINANCE
  ) {
    return suppress("dominance")
  }

  return { value: input.count, suppressed: false, reason: null }
}

/**
 * Guests at one event, or one day of it, as a venue sees them (SCRUM-501):
 * the minimum cell, and nothing else.
 *
 * Not the completeness and residual rules against the going RSVPs. Those
 * identify somebody only to a reader who knows who RSVP'd, and the venue does
 * not — "everyone who said yes came" names nobody it can see. Applied anyway,
 * they held back every night walk-ins outnumbered RSVPs, which is the venue's
 * busiest kind (orchestrator's decision, 2026-10-01; the owner may reverse it).
 * An organiser reading their own event is a different reader and keeps exact
 * counts.
 */
export function discloseGuests(guests: number): number | null {
  return discloseFigure({ count: guests, contributors: guests, population: 0 }).value
}

/**
 * One event's counts for a host who reached it through the building rather
 * than by running it: a venue owner at another host's event (SCRUM-501).
 *
 * The same rule wherever those counts appear — the Events list, the venue
 * page, the Events export — so no surface prints what another blanks. Fill is
 * Going over capacity, so it goes when Going does.
 *
 * `arriving` (`stillArriving`): who came is held back altogether while people
 * can still be coming in. Reloading a list or re-downloading an export is
 * watching the number, and it moves by one with each arrival; the Live tab
 * gives the venue the night as ranges instead (SCRUM-516).
 */
export function discloseVenueCounts(c: {
  going: number
  attended: number
  capacity: number | null
  arriving?: boolean
}): { going: number | null; attended: number | null; fillPct: number | null } {
  const going = discloseFigure({ count: c.going, contributors: c.going, population: 0 }).value
  return {
    going,
    attended: c.arriving ? null : discloseGuests(c.attended),
    fillPct: going !== null && c.capacity ? Math.round((going / c.capacity) * 100) : null,
  }
}

/**
 * Any other count of people a venue is shown -- maybe, saved, inside now,
 * turned away -- or null under the floor. Who came and who is going go through
 * `discloseVenueCounts`, the rule every venue surface shares.
 *
 * Zero is shown: it identifies nobody, and "held back" over an empty room
 * would read as a secret where there is none.
 */
export function discloseHeadcount(count: number): number | null {
  if (count === 0) return 0
  return discloseFigure({ count, contributors: count, population: 0 }).value
}

/**
 * How many people are live -- at a venue, or in a room a venue watches but
 * does not run -- as a bucket (D-19, F14, D-x2).
 *
 * Never a number. The floor alone is not enough for a figure that updates
 * while you watch: a count that goes from "a few" to 5 the moment one person
 * walks in tells the watcher that person is there (cf. SCRUM-472). Buckets
 * move only at their edges, and under the floor (`MIN_CELL`) there is no
 * number at all.
 *
 * Zero is `quiet` too, unlike `discloseHeadcount`'s 0 (D-x2). An empty room
 * names nobody, but the step from empty to "a few" is the one arrival that
 * names somebody, and from "a few" to empty the one departure.
 */
export type LiveCountBucket = "quiet" | "5-9" | "10-19" | "20+"

export function liveCountBucket(count: number): LiveCountBucket {
  if (count < MIN_CELL) return "quiet"
  if (count < 10) return "5-9"
  if (count < 20) return "10-19"
  return "20+"
}

/**
 * A night's star rating, its average or its spread, or null below the
 * minimum cell (SCRUM-437).
 *
 * The app tells everyone who rates the night that it is "only ever seen by
 * us". An average of one rating is that person's score, printed beside a head
 * count of who came; an average of two lets either rater subtract their own
 * and read the other's. So every surface outside the database reads a rating
 * through here, and shows nothing until `MIN_CELL` people have rated.
 *
 * ponytail: the floor only. Five ratings in one bar still say what each of the
 * five gave; hold that back too if an event's raters are ever its whole room.
 */
export function discloseRating<T>(figure: T, raters: number): T | null {
  return raters < MIN_CELL ? null : figure
}

/** Ratings of 1 to 5 stars, counted per star. */
export type StarSpread = [number, number, number, number, number]

/**
 * A star spread as a host sees it: the bars, the average to one place, and how
 * many rated. Under `MIN_CELL` raters the bars are all zero and the average is
 * null, but the count stays, so a screen can say "not enough ratings yet"
 * rather than "nobody rated" (SCRUM-437).
 */
export function discloseStars(spread: StarSpread): {
  ratings: StarSpread
  averageRating: number | null
  ratingCount: number
} {
  const ratingCount = spread.reduce((a, b) => a + b, 0)
  const average = discloseRating(
    Math.round((spread.reduce((sum, n, i) => sum + n * (i + 1), 0) / ratingCount) * 10) / 10,
    ratingCount
  )
  return average === null
    ? { ratings: [0, 0, 0, 0, 0], averageRating: null, ratingCount }
    : { ratings: spread, averageRating: average, ratingCount }
}

/**
 * Stars across several events (an organisation's, a venue's), pooled only from
 * events that could show their own. Pool them all and a host subtracts an event
 * they can see from the total to read one they can't: the organisation's bars
 * minus a six-rater event's bars are a one-rater event's score (SCRUM-437).
 */
export function poolStars(perEvent: Iterable<StarSpread>): StarSpread {
  const pooled: StarSpread = [0, 0, 0, 0, 0]
  for (const spread of perEvent) {
    if (discloseStars(spread).averageRating === null) continue
    spread.forEach((n, i) => (pooled[i] += n))
  }
  return pooled
}

/**
 * Several events' stars as a host sees them: pooled from the events that pass
 * alone, and when none do, the count of every rating, so the screen says "not
 * enough ratings yet" rather than "nobody rated".
 */
export function discloseStarsAcross(perEvent: StarSpread[]): ReturnType<typeof discloseStars> {
  const stars = discloseStars(poolStars(perEvent))
  if (stars.averageRating !== null) return stars
  return { ...stars, ratingCount: perEvent.flat().reduce((a, b) => a + b, 0) }
}

export type RatingGroupRow = { event_id: string; rating: number; _count: { _all: number } }

/** Bars move every this many new raters past the floor (SCRUM-472, owner row A-7). */
export const RATING_BATCH = 3

/** How many of a night's raters a host's figures include: all under the floor, then the floor plus whole batches. */
export function publishedRaters(raters: number): number {
  return raters < MIN_CELL ? raters : MIN_CELL + Math.floor((raters - MIN_CELL) / RATING_BATCH) * RATING_BATCH
}

/**
 * No reason: a host is never told why a count is held back. "Everyone raised this" (completeness) or "mostly one
 * person" (dominance) singles people out as surely as the number would (SCRUM-1285). The reason stays on
 * `discloseFigure`, for tests and logs.
 */
export interface DisclosedCategory {
  category: string
  /** Null when held back. The category is still listed. */
  count: number | null
  suppressed: boolean
}

/**
 * Complaint categories as a host may read them. A category stays listed so a host knows it was raised; its number goes
 * below the floor, because "1 safety_conduct" in a room of six is a sentence with an author. Shared by the digest and
 * the live snapshot (SCRUM-890).
 *
 * Categories count messages but floor on people, so five people clear the floor while one of them wrote 20 of 25.
 * `topMessages` holds that back too (`MAX_DOMINANCE`, SCRUM-1285), and it then reads exactly as a category under the
 * floor. Without it (a tally frozen before it was recorded) dominance is not applied, as before.
 */
export function discloseCategories(
  counts: ReadonlyMap<string, number>,
  /** Distinct people per category (`tallyFeedback`). */
  contributors: ReadonlyMap<string, number>,
  population: number,
  /**
   * The largest single person's messages per category (`tallyFeedback`). Required, so no caller drops the rule by
   * leaving it out: `undefined` only for a tally frozen before it was recorded.
   */
  topMessages: ReadonlyMap<string, number> | undefined
): DisclosedCategory[] {
  return Array.from(counts.entries())
    .map(([category, count]) => {
      const top = topMessages?.get(category)
      const disclosure = discloseFigure({ count, contributors: contributors.get(category) ?? 0, population, topContributorShare: top === undefined ? undefined : top / count / 2 })
      return { category, count: disclosure.value, suppressed: disclosure.suppressed }
    })
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
}

/**
 * The complaint categories a venue is shown for another host's night: their names, no count (SCRUM-1500, register
 * D-012). Beside the negatives the venue reads exactly from five up (its split, the "Nights here" row), any one
 * category's count, or bucket, gives a held one back by subtraction; the names alone hold only their sum.
 *
 * In one fixed order, the escalating ones first, then the taxonomy's: an order by count would rank the counts and
 * name the held one (it sorts last). A category the taxonomy does not know goes last, by name.
 *
 * A listed category is at least one message, so with `negative` known exactly the names still pin a held count when
 * the held one is the only one raised (it is all of them), or when the others leave it fewer than five values (each
 * of k names is 1 to negative − k + 1). Then none is named (advisor pick, 2026-11-27). A held category raised alone is
 * then not named to the venue, safety included: the venue still has the safety alert, and the room it moderates.
 * Accepted: an empty list beside negatives tells the venue they sit in categories it is not told, not which or how many.
 */
export function raisedCategories(
  categories: readonly DisclosedCategory[],
  /** The negatives as the venue can know them: "few" when it reads only "a few", so it has nothing to subtract from. */
  negative: FewCount
): string[] {
  const k = categories.length
  if (negative !== "few" && categories.some((c) => c.suppressed) && (k === 1 || negative - k + 1 < MIN_CELL)) return []
  const order: readonly string[] = [...ESCALATING_CATEGORIES, ...ISSUE_CATEGORIES.filter((c) => !ESCALATING_CATEGORIES.includes(c))]
  const rank = (c: string) => (order.includes(c) ? order.indexOf(c) : order.length)
  return categories.map((c) => c.category).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
}

/** A count told only as a band of `MIN_CELL` values (D-012): what it hides is never fewer than five possibilities. */
export type CountRange = { min: number; max: number }

/**
 * The negative messages as a host may read them beside the complaint categories (SCRUM-1441, register D-012).
 *
 * Every negative message is in one category. With exactly one category held back, the exact negative count minus the
 * shown ones is the held one (negative 27, crowding 7, entry_queue "<5" → 20): a floor that can be subtracted around is
 * not a floor. So in that state the count is a band of five aligned on the shown negatives: the held count is only known
 * to be one of five values, and the band moves in fives, never one-for-one with it. The total it is part of is a band
 * too (`moodSplit`); the bar and the mood alert read its midpoint (`midpoint`), so they give nothing back either.
 *
 * Zero held: exact, as before. Two or more: exact too, since only their sum can be worked out. A held category with no
 * negatives in it (an escalating one raised in another mood) leaves nothing to subtract, so exact too.
 *
 * Per figure as shown, not over time, accepted (SCRUM-1494, advisor pick): somebody watching the band as messages land
 * learns the held count at the step where it moves, and again where two held categories become one (exact to band).
 * What they learn is the classifier's label on one message they have already read in the room, never who wrote what;
 * `liveCountBucket` accepted the same for live buckets, and holding a figure still would only move the step. A host's
 * own corrections cannot step it (`relabelKeepsHeld`).
 */
export function discloseNegatives(
  negative: number,
  categories: readonly DisclosedCategory[],
  /** Negative messages per category (`tallyFeedback`). */
  negativesIn: ReadonlyMap<string, number>
): number | CountRange {
  const held = categories.filter((c) => c.suppressed)
  const h = held.length === 1 ? (negativesIn.get(held[0].category) ?? 0) : 0
  if (h === 0) return negative
  const min = negative - h + MIN_CELL * Math.floor((h - 1) / MIN_CELL) + 1
  return { min, max: min + MIN_CELL - 1 }
}

/**
 * Whether a host's label correction leaves the held-back complaint categories as the host reads them (SCRUM-1494):
 * the same ones held before and after, and neither the category the row leaves nor the one it joins among them. What
 * changes then is a shown count by one, which the host made, and the band beside one held category moves only with it.
 * Anything else counts a held category with rows moved one at a time (the moves it takes to flip "<5" to a number, or
 * the band's step at a multiple of five), or makes a second held one, beside which the negatives are exact again.
 */
export function relabelKeepsHeld(before: readonly DisclosedCategory[], after: readonly DisclosedCategory[], touched: readonly string[]): boolean {
  const held = (list: readonly DisclosedCategory[]) => list.filter((c) => c.suppressed).map((c) => c.category).sort().join()
  return held(before) === held(after) && !before.some((c) => c.suppressed && touched.includes(c.category))
}

/** A count as a share bar or an alert threshold reads it: a band at its middle, so nothing drawn is finer than the band. */
export const midpoint = (c: number | CountRange): number => (typeof c === "number" ? c : (c.min + c.max) / 2)

/** `c` plus `n`: a total from a band and the exact parts beside it is the same band moved up. */
export const plus = (c: number | CountRange, n: number): number | CountRange => (typeof c === "number" ? c + n : { min: c.min + n, max: c.max + n })

/** A count as plain text (an alert body): a band as "23–27". */
export const countText = (c: number | CountRange): string => (typeof c === "number" ? String(c) : `${c.min}–${c.max}`)

/** A topic a host may read, and how many people are behind it. */
export interface DisclosedTopic {
  topic: string
  people: number
}

/**
 * What the room liked (SCRUM-1101): topics by how many distinct people named
 * them (`tallyFeedback`), most first. Unlike a complaint, a topic under the
 * floor is left out altogether: nobody has to act on it, and listing it would
 * say that one to four people said so.
 */
export function discloseTopics(people: ReadonlyMap<string, number>, population: number): DisclosedTopic[] {
  return Array.from(people, ([topic, n]) => ({ topic, people: discloseFigure({ count: n, contributors: n, population }).value }))
    .filter((t): t is DisclosedTopic => t.people !== null)
    .sort((a, b) => b.people - a.people || a.topic.localeCompare(b.topic))
}

/** `groupBy(["event_id", "rating"])` rows as one star spread per event. */
export function spreadsByEvent(rows: RatingGroupRow[]): StarSpread[] {
  return [...spreadsByEventId(rows).values()]
}

/** The same, keyed by event, for a screen that names the event it shows. */
export function spreadsByEventId(rows: RatingGroupRow[]): Map<string, StarSpread> {
  const byEvent = new Map<string, StarSpread>()
  for (const row of rows) {
    const spread = byEvent.get(row.event_id) ?? [0, 0, 0, 0, 0]
    if (row.rating >= 1 && row.rating <= 5) spread[row.rating - 1] = row._count._all
    byEvent.set(row.event_id, spread)
  }
  return byEvent
}

/* -------------------------------------------------------------------------- */
/* Breakdowns — a different question from a single figure                     */
/* -------------------------------------------------------------------------- */

/**
 * Merged here from the sponsors branch, rather than left as a second module.
 *
 * Both branches independently wrote a `lib/disclosure.ts` — #264 for
 * sponsor-facing breakdowns, #279 for the four-part rule the register said
 * already existed and did not. Two homes for one answer is the exact shape of
 * bug this whole audit is about, so they are one file.
 *
 * What survived from each: the four-part `discloseFigure` above, because
 * `connection-metrics.ts` and the feedback digest already call that signature
 * and it carries a `reason`; and the breakdown half below, because a set of
 * cells with a shared total leaks by subtraction in ways a single figure
 * cannot, and `poll-actions.ts` needs it. #264's two-argument `discloseFigure`
 * is gone — it was rules 1 and 4 of the four, and had no caller after the
 * merge.
 *
 * ER5 is satisfied: one module, floor 5 by default, per-metric override where
 * justified (`MIN_ATTENDEES = 8` is passed as `floor`, not hand-rolled).
 */
export type Disclosed<T> = T | null

export interface DisclosedBreakdown {
  /** Per-cell values in the caller's order. `null` where suppressed. */
  cells: Disclosed<number>[]
  /** `null` when any cell was suppressed. */
  total: Disclosed<number>
  /** True when anything at all was withheld — the UI copy depends on it. */
  suppressed: boolean
}

const FLOOR = SPONSORSHIP.MIN_REPORTABLE

/**
 * Apply the full rule to one group of counts.
 *
 * `alreadySuppressed` carries rule 4: pass the previous answer's `suppressed`
 * flag and the group stays hidden even if the numbers have since grown.
 */
export function discloseBreakdown(
  counts: number[],
  alreadySuppressed = false
): DisclosedBreakdown {
  const total = counts.reduce((a, b) => a + b, 0)

  // Rule 1.
  const visible = counts.map((n) => n >= FLOOR)

  // Rule 3: a lone survivor is the total minus the suppressed cells.
  if (visible.filter(Boolean).length === 1 && visible.length > 1) {
    const only = visible.indexOf(true)
    visible[only] = false
  }

  const anySuppressed = alreadySuppressed || visible.some((v) => !v)

  return {
    cells: counts.map((n, i) => (visible[i] && !alreadySuppressed ? n : null)),
    // Rule 2.
    total: anySuppressed ? null : total,
    suppressed: anySuppressed,
  }
}

/**
 * A part of a known group, shown only when the part and the rest both reach
 * the floor. The rest is never shown beside it, so neither can be subtracted
 * from a total to recover the other.
 */
export const heldPart = (part: number, whole: number): number | null =>
  whole < MIN_CELL ? null : discloseBreakdown([part, whole - part]).cells[0]

/**
 * A count a host is shown on a live panel: exact from `MIN_CELL`, `"few"` from
 * one to four, and zero as itself (an empty Lobby names nobody).
 */
export type FewCount = number | "few"

/** A total that sits beside a hidden part: a floor, never the figure. */
export type HeldTotal = { atLeast: number }

/**
 * A total and the parts it is made of, as one disclosure (SCRUM-1051 review).
 *
 * Each part under `MIN_CELL` is a few. The moment any part is, the total stops
 * being exact: total minus the parts shown is the hidden part (or the hidden
 * parts' sum). It becomes a floor instead, the parts shown plus one for each
 * hidden part, which says nothing the labels do not. Every grouped figure goes
 * through here, so a new panel cannot print a total that undoes its own floors
 * (brute-forced in live-social.test.ts).
 */
export function discloseGroup(parts: readonly number[]): { total: number | HeldTotal; parts: FewCount[] } {
  const shown = parts.map((n): FewCount => (n > 0 && n < MIN_CELL ? "few" : n))
  const hidden = shown.filter((p) => p === "few").length
  const visible = shown.reduce<number>((sum, p) => sum + (p === "few" ? 0 : p), 0)
  return { total: hidden === 0 ? visible : { atLeast: visible + hidden }, parts: shown }
}

/** A count a host is shown: exact from `MIN_CELL`, a few from one to four, zero as itself. */
export const fewCount = (count: number): FewCount => (count > 0 && count < MIN_CELL ? "few" : count)

/**
 * Guests who answered Tonight's question, of `attendees`: a few under five, and
 * "nearly all" when the guests who did not are a few, which would name them.
 */
export function discloseAnswered(answered: number, attendees: number): FewCount | "nearly_all" {
  const shown = Math.min(answered, attendees)
  return shown >= MIN_CELL && attendees - shown > 0 && attendees - shown < MIN_CELL ? "nearly_all" : fewCount(shown)
}

/** Crews and the people in them: both a few while the people are, since two crews already say four people. */
export function discloseCrews(crews: number, people: number): { crews: FewCount; people: FewCount } {
  return people > 0 && people < MIN_CELL ? { crews: "few", people: "few" } : { crews, people }
}

/** A crew peak: its crews a few while the people in them then were, and its time held with them. */
export function disclosePeak(peak: { crews: number; people: number; at: string } | null): { crews: FewCount; at: string | null } | null {
  if (!peak) return null
  const { crews } = discloseCrews(peak.crews, peak.people)
  return { crews, at: crews === "few" ? null : peak.at }
}

/**
 * What to render in place of a withheld number.
 *
 * Centralised so two surfaces cannot describe the same suppression differently,
 * and so the copy never implies zero — "0 people" and "fewer than 5 people" are
 * different claims, and only one of them is true.
 */
export function suppressedLabel(kind: "figure" | "poll"): string {
  return kind === "poll"
    ? "Results appear once more people vote"
    : `Fewer than ${FLOOR} people — not reported`
}

/**
 * The buckets in order, smallest first, and each as the dashboard prints it.
 *
 * On the dashboard they are what a venue is told of a night it does not run,
 * or its own venue day, while it is still moving (SCRUM-516): in the room,
 * arrived, left, the last ten minutes. "20+" is a bucket too: an exact count
 * of a big room still says who just came in. Whether a room is over its
 * event's capacity is a separate flag, decided on the exact figure: the venue
 * does not set that capacity. The building's flag is decided on what is shown
 * (lib/building-occupancy.ts), because the owner edits the building's capacity
 * and could walk it until an exact-figure flag flipped (step 17 review).
 */
export const LIVE_COUNT_BUCKETS: readonly LiveCountBucket[] = ["quiet", "5-9", "10-19", "20+"]

/** A count as printed: an exact one as itself, a bucket as words. */
export function liveCountLabel(count: number | LiveCountBucket): string {
  if (typeof count === "number") return String(count)
  if (count === "quiet") return `Under ${MIN_CELL}`
  return count.replace("-", "–")
}
