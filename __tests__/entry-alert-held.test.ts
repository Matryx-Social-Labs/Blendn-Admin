import { discloseCategories, discloseNegatives } from "@/lib/disclosure"
import { tallyFeedback, type TallyRow } from "@/lib/feedback-digest"
import { alertsForVenue, deriveAlerts, forVenue, type LiveFigures, type LiveSnapshot } from "@/lib/live-metrics"

/*
 * The entry alert never gives a held-back entry_queue count away (SCRUM-1494, SCRUM-1441 item 2).
 *
 * It fired at three or more exact entry-queue complaints. Beside a category the host reads as "<5", whether it fired
 * said "3 or more" or "1 or 2"; a venue, beside the exact negatives it reads, got N 7 with two names → 3–6. Now it is
 * decided on what each viewer already sees: for the host, entry_queue raised at all (a raised category is always
 * listed); for a venue, entry_queue among the names it is given (`raised`). Firing says nothing more than the screen.
 */

const ROOM = 40
const NOW = new Date("2026-05-01T21:30:00.000Z")
const END = new Date("2026-05-01T23:59:00.000Z")

/** `messages[i]` messages of `sentiment` in `category` from person i. */
const rows = (category: string, messages: number[], sentiment: TallyRow["sentiment"] = "negative"): TallyRow[] =>
  messages.flatMap((n, i) => Array.from({ length: n }, () => ({ sentiment, category: category as TallyRow["category"], topic: null, userId: `${category}-${i}` })))

/** The host's live snapshot of these rows with the door at three times its usual pace, as `readLiveSnapshot` builds it. */
function door(feedback: TallyRow[]): { snapshot: LiveSnapshot; negatives: number } {
  const t = tallyFeedback(feedback)
  const categories = discloseCategories(t.categoryCounts, t.contributors, ROOM, t.topMessages)
  const figures: LiveFigures = {
    eventId: "evt",
    at: NOW.toISOString(),
    inside: 30,
    guestsInside: 28,
    staffInside: 2,
    checkedInTotal: 36,
    checkedOutTotal: 2,
    unconfirmed: 0,
    capacity: 200,
    fillPct: 14,
    overCapacity: false,
    checkInRate10m: 24,
    medianRate10m: 8,
    messagesPerMinute: 2,
    activeChatters30m: 12,
    openFlags: 0,
    sentiment: { ...t.counts, negative: discloseNegatives(t.counts.negative, categories, t.negatives) },
    moodRead: t.moodRead,
    categories: [...t.categoryCounts].map(([category, count]) => ({ category, count })),
  }
  const alerts = deriveAlerts(figures, { scheduledEnd: END, now: NOW })
  return { snapshot: { ...figures, view: "host", social: null, topics: [], categories, alerts }, negatives: t.counts.negative }
}

const entry = <T extends { kind: string }>(alerts: T[]) => alerts.filter((a) => a.kind === "entry_backing_up")

describe("the host's entry alert beside a held entry_queue", () => {
  // From two people, so held at every count; crowding beside it is shown (2 each from 5 people).
  const night = (h: number) => door([...rows("entry_queue", [h - Math.floor(h / 2), Math.floor(h / 2)].filter((n) => n > 0)), ...rows("crowding", [2, 2, 2, 2, 2])])

  it("reads the same at every held count, from one complaint up", () => {
    const seen = Array.from({ length: 12 }, (_, i) => night(i + 1))
    for (const { snapshot } of seen) expect(snapshot.categories.find((c) => c.category === "entry_queue")).toEqual({ category: "entry_queue", count: null, suppressed: true })
    const told = seen.map(({ snapshot }) => entry(snapshot.alerts))
    expect(told[0]).toHaveLength(1)
    for (const t of told) expect(t).toEqual(told[0])
    // No count of complaints in it, only the door's own rate the host already reads.
    expect(told[0][0].body).toBe("Check-in rate 24/10min (×3.0 median) and entry-queue messages. Neither signal alone fires this.")
  })

  it("still needs the door: no entry_queue raised, no alert", () => {
    expect(entry(door(rows("crowding", [2, 2, 2, 2, 2])).snapshot.alerts)).toEqual([])
  })

  it("leaves the safety alert and the mood floor as they were", () => {
    const { snapshot } = door([...rows("entry_queue", [1]), ...rows("safety_conduct", [1])])
    // Two messages: under the mood floor (D-066), so no mood alert; safety on one message, as ever.
    expect(snapshot.moodRead).toBe(false)
    expect(snapshot.alerts.map((a) => a.kind)).toEqual(["safety", "entry_backing_up"])
  })
})

describe("a venue's entry alert", () => {
  it("comes only with entry_queue among the names the venue is given, live and in the issue log", () => {
    // Named: negative 12, crowding 10 shown, entry_queue 2 held: two names over 12 leave each eleven values.
    const named = door([...rows("entry_queue", [1, 1]), ...rows("crowding", [2, 2, 2, 2, 2])])
    const venue = forVenue(named.snapshot, named.negatives)
    expect(venue.raised).toEqual(["entry_queue", "crowding"])
    expect(entry(venue.alerts)).toEqual([expect.objectContaining({ body: "Arrivals well above tonight’s usual pace, with entry-queue complaints in chat." })])
    expect(entry(alertsForVenue(named.snapshot.alerts, venue.raised))).toHaveLength(1)

    // Not named: entry_queue held and raised alone, so the venue is given no name, and no alert that would name it.
    const alone = door(rows("entry_queue", [4, 3]))
    expect(entry(alone.snapshot.alerts)).toHaveLength(1)
    const unnamed = forVenue(alone.snapshot, alone.negatives)
    expect(unnamed.raised).toEqual([])
    expect(entry(unnamed.alerts)).toEqual([])
    expect(entry(alertsForVenue(alone.snapshot.alerts, unnamed.raised))).toEqual([])
  })

  it("reads the same at every held count beside the venue's exact negatives (N 7, two names)", () => {
    // N 7 with crowding and entry_queue named; entry_queue held from two people at 1–6, crowding the rest.
    const told = [1, 2, 3, 4, 5, 6].map((h) => {
      const d = door([...rows("entry_queue", [h - Math.floor(h / 2), Math.floor(h / 2)].filter((n) => n > 0)), ...rows("crowding", Array.from({ length: 7 - h }, () => 1))])
      const v = forVenue(d.snapshot, d.negatives)
      return { raised: v.raised, entry: entry(v.alerts) }
    })
    for (const t of told) expect(t).toEqual(told[0])
  })
})
