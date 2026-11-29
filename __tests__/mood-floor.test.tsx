// A db the digest cases fill in.
const mockDb: Record<string, Record<string, jest.Mock>> = {}
jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/rating-batches", () => ({ publishedRatingGroups: async () => [] }))

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { mutualWavesShown, NightMoodPanel } from "@/components/dashboard/event-insights-panels"
import { VenueNightsTable } from "@/app/dashboard/venues/[id]/venue-nights-table"
import type { VenueNightRow } from "@/lib/venue-nights"
import { discloseCategories, discloseNegatives } from "@/lib/disclosure"
import { buildFeedbackDigest, MOOD_MIN_MESSAGES, MOOD_MIN_PEOPLE, tallyFeedback, type FeedbackDigest, type TallyRow } from "@/lib/feedback-digest"
import { deriveAlerts, forVenue, type LiveFigures, type LiveSnapshot } from "@/lib/live-metrics"

/*
 * D-066 (SCRUM-1546): under 20 labelled messages from 5 people a mood cannot be read, and no surface draws a bar,
 * names a mood or fires a mood alert. The pilot's night was ten short lines; the screen drew a full neutral bar. A
 * safety alert is not a mood alert: it still fires.
 */

/** `n` messages of `sentiment` in `category`, from `people` people in turn. */
const lines = (n: number, people: number, sentiment: TallyRow["sentiment"] = "neutral", category: TallyRow["category"] = "other"): TallyRow[] =>
  Array.from({ length: n }, (_, i) => ({ sentiment, category, topic: null, userId: `p${i % people}` }))

/** The ticket's two nights. */
const tenShortNeutral = lines(10, 10)
const thirtyFromSix = [...lines(14, 6, "positive"), ...lines(8, 6, "neutral"), ...lines(8, 6, "negative", "entry_queue")]

describe("the floor (MOOD_MIN_MESSAGES, MOOD_MIN_PEOPLE)", () => {
  it("is 20 labelled messages from 5 people", () => {
    expect([MOOD_MIN_MESSAGES, MOOD_MIN_PEOPLE]).toEqual([20, 5])
  })

  it.each([
    ["10 short neutral lines from 10 people", tenShortNeutral, false],
    ["30 opinionated lines from 6 people", thirtyFromSix, true],
    ["25 messages from 3 people (the people half)", lines(25, 3, "positive"), false],
    ["20 messages from 5 people", lines(20, 5, "positive"), true],
    ["19 messages from 5 people", lines(19, 5, "positive"), false],
    ["20 messages from 4 people", lines(20, 4, "positive"), false],
  ])("%s", (_name, rows, readable) => {
    expect(tallyFeedback(rows).moodRead).toBe(readable)
  })

  it("after the purge, a row with no author counts as one more person", () => {
    const purged = lines(20, 1, "positive").map((r) => ({ ...r, userId: null }))
    expect(tallyFeedback(purged).moodRead).toBe(true)
    expect(tallyFeedback(purged.slice(0, 19)).moodRead).toBe(false)
  })
})

describe("the Feedback digest", () => {
  const event = { id: "evt", title: "night", end_time: new Date("2026-05-01T22:00:00Z"), timezone: "UTC" }
  const digestOf = async (rows: TallyRow[], view: "host" | "venue" = "host", votes = 0) => {
    Object.assign(mockDb, {
      event_ratings: { count: jest.fn().mockResolvedValue(0) },
      event_feedback: { findMany: jest.fn().mockResolvedValue(rows.map((r) => ({ ...r, message: r.userId ? { user_id: r.userId } : null }))) },
      chat_group_members: { count: jest.fn().mockResolvedValue(40) },
      event_feedback_tallies: { findUnique: jest.fn().mockResolvedValue(null) },
      chat_poll_votes: { count: jest.fn().mockResolvedValue(votes) },
    })
    return buildFeedbackDigest(event, view, null)
  }

  it("ten short neutral lines: not readable, with the count and people writing", async () => {
    const d = await digestOf(tenShortNeutral)
    expect(d.moodRead).toBe(false)
    expect(d.total).toBe(10)
    expect(d.activity).toEqual({ writers: 10, pollVotes: null })
  })

  it("thirty lines from six people: readable", async () => {
    expect((await digestOf(thirtyFromSix)).moodRead).toBe(true)
  })

  it("people writing under five is a few, never the figure", async () => {
    expect((await digestOf(lines(25, 3, "positive"))).activity?.writers).toBe("few")
  })

  it("people writing is left out once the purge has taken an author", async () => {
    const rows = [...lines(10, 5, "positive"), { sentiment: "neutral" as const, category: "other" as const, topic: null, userId: null }]
    expect((await digestOf(rows)).activity?.writers).toBeNull()
  })

  it("poll votes on revealed polls, a few under five, left out with none", async () => {
    expect((await digestOf(tenShortNeutral, "host", 5)).activity?.pollVotes).toBe(5)
    expect((await digestOf(tenShortNeutral, "host", 4)).activity?.pollVotes).toBe("few")
    expect((await digestOf(tenShortNeutral, "host", 0)).activity?.pollVotes).toBeNull()
    const where = mockDb.chat_poll_votes.count.mock.calls[0][0].where
    expect(where).toEqual({ poll: { message: { chat_group: { event_id: "evt" } }, OR: [{ results_visible: true }, { closes_at: { lte: expect.any(Date) } }] } })
  })

  it("people writing at five is the figure, at four a few", async () => {
    expect((await digestOf(lines(20, 5, "positive"))).activity?.writers).toBe(5)
    expect((await digestOf(lines(20, 4, "positive"))).activity?.writers).toBe("few")
  })

  it("a venue gets no activity: nothing more than it sees today", async () => {
    const d = await digestOf(tenShortNeutral, "venue", 9)
    expect(d.moodRead).toBe(false)
    expect(d.activity).toBeNull()
    expect(mockDb.chat_poll_votes.count).not.toHaveBeenCalled()
  })
})

describe("the Overview's mood panel", () => {
  const panel = (mood: Partial<FeedbackDigest>) =>
    renderToStaticMarkup(
      createElement(NightMoodPanel, {
        mood: { counts: { positive: 0, neutral: 10, negative: 0 }, total: 10, categories: [], topics: [], moodRead: false, windowOpen: false, activity: { writers: "few", pollVotes: null }, ...mood },
        live: false,
        eventId: "evt",
      })
    )

  it("under the floor: says so, with the counts, and draws no bar and names no mood", () => {
    const html = panel({})
    expect(html).toContain("Too few messages to read the mood")
    expect(html).not.toContain("the mood yet")
    expect(html).toContain("10 messages from fewer than 5 people. A mood needs 20 messages from 5 people.")
    expect(html).not.toMatch(/bg-success|bg-destructive|bg-border-strong/)
    expect(html).not.toMatch(/positive|neutral|negative/)
  })

  it("says 'yet' while the window is open", () => {
    expect(panel({ windowOpen: true })).toContain("Too few messages to read the mood yet")
  })

  it("shows people writing and poll votes beside it", () => {
    const html = panel({ activity: { writers: 12, pollVotes: "few" } })
    expect(html).toContain("People writing")
    expect(html).toContain("Poll votes")
    expect(html).toContain("a few")
  })

  it("over the floor: the bar and the split, as today", () => {
    const html = panel({ moodRead: true, counts: { positive: 14, neutral: 8, negative: 8 }, total: 30, activity: { writers: 6, pollVotes: null } })
    expect(html).toMatch(/bg-success/)
    expect(html).toContain("14 positive")
    expect(html).not.toContain("Too few")
    expect(html).not.toContain("Poll votes")
  })
})

const figures = (rows: TallyRow[], over: Partial<LiveFigures> = {}): LiveFigures => {
  const t = tallyFeedback(rows)
  const categories = discloseCategories(t.categoryCounts, t.contributors, 40, t.topMessages)
  return {
    eventId: "evt",
    at: "2026-05-01T21:30:00.000Z",
    inside: 12,
    guestsInside: 12,
    staffInside: 0,
    checkedInTotal: 12,
    checkedOutTotal: 0,
    unconfirmed: 0,
    capacity: 80,
    fillPct: 15,
    overCapacity: false,
    checkInRate10m: 1,
    medianRate10m: 0,
    messagesPerMinute: 1,
    activeChatters30m: 4,
    openFlags: 0,
    sentiment: { ...t.counts, negative: discloseNegatives(t.counts.negative, categories, t.negatives) },
    moodRead: t.moodRead,
    categories: [...t.categoryCounts].map(([category, count]) => ({ category, count })),
    ...over,
  }
}
const kinds = (f: LiveFigures) => deriveAlerts(f, { scheduledEnd: new Date("2026-05-01T23:00:00Z"), now: new Date("2026-05-01T21:30:00Z") }).map((a) => a.kind)

describe("the mood alert", () => {
  // 15 negative of 18, from four people: the share would fire it, the floor holds it.
  const sliding = [...lines(15, 4, "negative", "entry_queue"), ...lines(3, 3, "positive")]

  it("does not fire under the floor", () => {
    expect(kinds(figures(sliding))).not.toContain("mood_sliding")
  })

  it("fires over it", () => {
    expect(kinds(figures([...lines(16, 6, "negative", "entry_queue"), ...lines(8, 6, "positive")]))).toContain("mood_sliding")
  })

  it("a safety line under the floor still alerts", () => {
    const rows = [...lines(1, 1, "negative", "safety_conduct"), ...lines(3, 3)]
    const f = figures(rows)
    expect(f.moodRead).toBe(false)
    expect(kinds(f)).toContain("safety")
  })

  it("nor for a venue, decided on the exact negatives", () => {
    const f = figures(sliding)
    const snapshot: LiveSnapshot = { ...f, view: "host", social: null, topics: [], categories: [], alerts: [] }
    const venue = forVenue(snapshot, 15)
    expect(venue.moodRead).toBe(false)
    expect(venue.alerts.map((a) => a.kind)).not.toContain("mood_sliding")
  })
})

describe("mutual waves beside the mood, as the Overview's funnel tells them", () => {
  it("held under the funnel's floor, the count over it, left out when the night did not record them", () => {
    expect(mutualWavesShown({ held: true, floor: 8 })).toBe("held back")
    const shown = { held: false as const, reachedOut: null, met: { count: 6, pct: 50 }, keptTalking: null, connections: 3, perAttendee: 0.5 }
    expect(mutualWavesShown({ ...shown, byWay: { waves: 3, lobby: 0, requests: 0 } })).toBe("3")
    expect(mutualWavesShown({ ...shown, byWay: { waves: "few", lobby: 0, requests: 0 } })).toBe("a few")
    expect(mutualWavesShown({ ...shown, byWay: null })).toBeUndefined()
  })
})

describe("Nights here under the floor", () => {
  it("reads too few to read: no bar and no word", () => {
    const row: VenueNightRow = { id: "n1", startAt: "2026-11-28T14:00:00.000Z", night: "Sat 28 Nov", venueDay: false, host: "Host", status: "published", came: "10–19", met: "hosts", mood: "too_few", rating: null, offers: null }
    const html = renderToStaticMarkup(createElement(VenueNightsTable, { rows: [row] }))
    expect(html).toContain("too few to read")
    expect(html).not.toMatch(/bg-success|bg-destructive|mostly|mixed/)
  })
})
