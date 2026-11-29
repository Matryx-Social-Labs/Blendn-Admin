import { renderToStaticMarkup } from "react-dom/server"

/*
 * Who gets through which door under one event (step 15 review).
 *
 * The overview, Room chat and Feedback load through one loader: a missing
 * event is a 404 and an event the viewer may not operate sends them to the
 * events list. Then each tab asks its own question again, because a URL is not
 * a tab list: the QR & link tab is the host's, for a published event that is
 * not a venue day; Feedback exists once the night is over, never on a venue
 * day.
 */

const mockSession = { user: { id: "u1", role: "organizer" } }
type MockEvent = {
  status: string
  kind: string
  start_time: Date
  end_time: Date
  organizer_org_id: string
} | null
let mockEvent: MockEvent = null
jest.mock("@/lib/auth", () => ({ getAuth: () => Promise.resolve(mockSession) }))
jest.mock("@/lib/org-membership", () => ({
  actorFor: (user: { id: string; role: string }) => Promise.resolve({ ...user, orgIds: ["org-a"], editOrgIds: ["org-a"] }),
  resolveSponsorGrant: () => Promise.resolve(null),
}))
jest.mock("@/lib/db", () => ({
  db: {
    events: {
      findFirst: () =>
        Promise.resolve(
          mockEvent && {
            id: "e1",
            title: "Founders & Filter Coffee",
            created_at: new Date("2026-09-01T10:00:00Z"),
            timezone: "Asia/Kolkata",
            venue_name: null,
            city: "Bengaluru",
            organizer_id: "someone-else",
            venue: { name: "The Humming Tree", owner_org_id: "org-a", claimed_at: new Date("2026-01-01T00:00:00Z") },
            curated_at: null,
            claimed_at: null,
            ...mockEvent,
          }
        ),
    },
  },
}))
jest.mock("@/lib/feedback-digest", () => ({ ...jest.requireActual("@/lib/feedback-digest"), buildFeedbackDigest: jest.fn() }))
// The page imports these at module level; none of these doors reaches them.
jest.mock("@/lib/attendee-roster", () => ({ eventAttendees: jest.fn() }))
jest.mock("@/lib/event-issues", () => ({ issuesFor: jest.fn() }))
jest.mock("@/lib/attendance", () => ({ getEventAttendance: jest.fn() }))
jest.mock("@/lib/event-insights", () => ({ eventInsights: jest.fn() }))
jest.mock("@/lib/event-overview", () => ({ getEventOverview: jest.fn() }))
jest.mock("@/lib/check-in-refusals", () => ({ eventRefusals: jest.fn(), refusalSummary: jest.fn() }))
jest.mock("@/components/dashboard/live-tab", () => ({ LiveTab: () => null }))
jest.mock("@/components/event-messaging", () => ({ EventMessaging: () => null }))
jest.mock("@/components/event-sponsors", () => ({ EventSponsors: () => null }))
jest.mock("@/app/dashboard/events/[id]/venue-link", () => ({ EventVenueLink: () => null }))
jest.mock("@/app/dashboard/events/[id]/feedback/feedback-feed", () => ({ FeedbackFeed: () => null }))

import EventDetailPage from "@/app/dashboard/events/[id]/page"
import FeedbackPage from "@/app/dashboard/events/[id]/feedback/page"

const DAY = 86_400_000
const ahead = { start_time: new Date(Date.now() + 2 * DAY), end_time: new Date(Date.now() + 2 * DAY + 3_600_000) }
const over = { start_time: new Date(Date.now() - 2 * DAY), end_time: new Date(Date.now() - 2 * DAY + 3_600_000) }

/** The thrown digest of `redirect()` / `notFound()`, or "rendered". */
async function door(page: Promise<React.ReactElement>): Promise<string> {
  try {
    renderToStaticMarkup(await page)
    return "rendered"
  } catch (err) {
    const digest = (err as { digest?: string }).digest ?? String(err)
    if (digest.startsWith("NEXT_REDIRECT")) return `redirect ${digest.split(";")[2]}`
    if (/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/.test(digest)) return "404"
    throw err
  }
}

const share = () => EventDetailPage({ params: Promise.resolve({ id: "e1" }), searchParams: Promise.resolve({ tab: "share" }) })
const feedback = () => FeedbackPage({ params: Promise.resolve({ id: "e1" }) })

beforeEach(() => {
  mockSession.user.role = "organizer"
  mockEvent = null
})

describe("the loader's doors", () => {
  it("is a 404 for an event that is not there, on the overview and on Feedback", async () => {
    expect(await door(share())).toBe("404")
    expect(await door(feedback())).toBe("404")
  })

  it("sends somebody who may not operate the event to the events list", async () => {
    // Another organisation's night, at a venue this organiser does not own.
    mockSession.user.role = "organizer"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-z" }
    jest.requireMock("@/lib/db").db.events.findFirst = () =>
      Promise.resolve({ ...baseRow(), ...mockEvent, venue: null })
    expect(await door(feedback())).toBe("redirect /dashboard/events")
    expect(await door(share())).toBe("redirect /dashboard/events")
    restoreFindFirst()
  })
})

describe("the QR & link tab", () => {
  it("opens for the host of a published event", async () => {
    mockEvent = { status: "published", kind: "event", ...ahead, organizer_org_id: "org-a" }
    expect(await door(share())).toBe("rendered")
  })

  it.each(["draft", "cancelled", "completed"])("sends a %s event back to its overview", async (status) => {
    mockEvent = { status, kind: "event", ...ahead, organizer_org_id: "org-a" }
    expect(await door(share())).toBe("redirect /dashboard/events/e1")
  })

  it("sends a venue day back to its overview", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "venue_day", ...ahead, organizer_org_id: "org-sys" }
    expect(await door(share())).toBe("redirect /dashboard/events/e1")
  })

  it("is not the venue owner's on another host's night", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...ahead, organizer_org_id: "org-b" }
    expect(await door(share())).toBe("redirect /dashboard/events/e1")
  })
})

describe("the Feedback tab's page", () => {
  it("renders once the night is over", async () => {
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue(emptyDigest())
    expect(await door(feedback())).toBe("rendered")
  })

  it("sends a night still ahead back to its overview", async () => {
    mockEvent = { status: "published", kind: "event", ...ahead, organizer_org_id: "org-a" }
    expect(await door(feedback())).toBe("redirect /dashboard/events/e1")
  })

  it("opens a venue day's Feedback once the day is over, and not before (Venue C, G12)", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "venue_day", ...over, organizer_org_id: "org-sys" }
    expect(await door(feedback())).toBe("rendered")
    mockEvent = { status: "published", kind: "venue_day", ...ahead, organizer_org_id: "org-sys" }
    expect(await door(feedback())).toBe("redirect /dashboard/events/e1")
  })

  // SCRUM-993: ten ratings in the DB, no classified message, and the page said
  // only "No feedback was captured" — the stars sat behind the message count.
  it("shows the stars when people rated but no message was classified", async () => {
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      ratings: [0, 1, 1, 4, 4],
      averageRating: 4.1,
      ratingCount: 10,
      ratingsTowardNextUpdate: null,
    })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("No messages were classified")
    expect(html).not.toContain("No feedback was captured")
    expect(html).toContain("Stars")
    expect(html).toContain("4.1 · 10 ratings")
  })

  it("shows the count without an average under five raters, with nothing classified", async () => {
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({ ...emptyDigest(), ratingCount: 3 })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("No messages were classified")
    expect(html).toContain("3 ratings")
    expect(html).toContain("Not enough ratings yet.")
  })

  it("keeps the stars, once, beside the messages when some were classified", async () => {
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      counts: { positive: 6, neutral: 2, negative: 0 },
      total: 8,
      ratings: [0, 1, 1, 4, 4],
      averageRating: 4.1,
      ratingCount: 10,
      ratingsTowardNextUpdate: null,
    })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("4.1 · 10 ratings")
    expect(html.match(/>Stars</g)).toHaveLength(1)
    expect(html).not.toContain("No messages were classified")
  })

  it("keeps a venue's held-back stars in the split view (a floor for the total, not zero)", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-b" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      view: "venue",
      counts: { positive: "few", neutral: "few", negative: 0 },
      total: { atLeast: 2 },
      ratingCount: null,
      averageRating: null,
    })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("· 2+ messages")
    expect(html).toContain("a few</b> positive")
    // Every mood a few: no bar, as the Nights row draws none (`splitShares`).
    expect(html).not.toContain("bg-success")
    expect(html).toContain("fewer than five ratings")
    expect(html.match(/>Stars</g)).toHaveLength(1)
  })

  it("prints a venue's split in the Nights row's words: 8 positive, a few, a few, 10+ messages", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-b" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      view: "venue",
      counts: { positive: 8, neutral: "few", negative: "few" },
      total: { atLeast: 10 },
    })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("· 10+ messages")
    expect(html).toMatch(/>8<\/b> positive/)
    expect(html).toMatch(/>a few<\/b> neutral/)
    expect(html).toMatch(/>a few<\/b>\s*negative/)
    expect(html).toContain("Fewer than five messages were negative")
    expect(html).toContain("bg-success")
    expect(html).not.toContain("held back</b>")
  })

  it("names a venue's complaint categories without a count, safety first, and no \"N of M\" (SCRUM-1500)", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-b" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      view: "venue",
      counts: { positive: 25, neutral: 9, negative: 27 },
      total: 61,
      raised: ["safety_conduct", "entry_queue", "crowding"],
    })
    const html = renderToStaticMarkup(await feedback())
    const panel = html.slice(html.indexOf("What went wrong"))
    expect(panel).toMatch(/safety conduct → mod[\s\S]*entry queue[\s\S]*crowding/)
    // No count, no "<5" and no bar beside a name: any of them minus the exact 27 gives a held one back.
    expect(panel.replace(/<[^>]*>/g, " ")).not.toMatch(/\d|&lt;5/)
    expect(html).not.toContain("of 27")
    expect(html).toContain("What they were about is listed; read them where they were said, in the Room chat you moderate.")
  })

  it("under the mood floor, a venue reads too few: no split, no bar, and nothing it did not see before (D-066)", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-b" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      view: "venue",
      counts: { positive: "few", neutral: 8, negative: 0 },
      total: { atLeast: 9 },
      moodRead: false,
    })
    jest.requireMock("@/lib/event-insights").eventInsights.mockClear()
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("Too few messages to read the mood<")
    expect(html).toContain("9+ messages. A mood needs 20 messages from 5 people.")
    expect(html).not.toMatch(/bg-success|bg-destructive|<\/b> positive|<\/b> neutral|People writing|Mutual waves|Poll votes/)
    expect(jest.requireMock("@/lib/event-insights").eventInsights).not.toHaveBeenCalled()
  })

  it("under the mood floor, a host reads too few beside people writing, mutual waves as the funnel holds them, and poll votes (D-066)", async () => {
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    jest.requireMock("@/lib/event-insights").eventInsights.mockResolvedValue({ funnel: { held: true, floor: 8 } })
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      counts: { positive: 0, neutral: 10, negative: 0 },
      total: 10,
      moodRead: false,
      activity: { writers: "few", pollVotes: 6 },
    })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("10 messages from fewer than 5 people. A mood needs 20 messages from 5 people.")
    expect(html).not.toMatch(/bg-success|<\/b> neutral/)
    expect(html).toMatch(/People writing[\s\S]*a few[\s\S]*Mutual waves[\s\S]*held back[\s\S]*Poll votes[\s\S]*>6</)
  })

  it("names none and points to the Room chat when the venue's list is withheld (SCRUM-1500)", async () => {
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-b" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue({
      ...emptyDigest(),
      view: "venue",
      counts: { positive: 0, neutral: 0, negative: 12 },
      total: 12,
      raised: [],
    })
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("The negatives are the takeaway. Read them where they were said, in the Room chat you moderate.")
    expect(html).not.toContain("What went wrong")
    expect(html).not.toContain("is listed")
  })

  it("shows no stars panel when nobody rated and nothing was classified", async () => {
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest.mockResolvedValue(emptyDigest())
    const html = renderToStaticMarkup(await feedback())
    expect(html).toContain("No feedback was captured")
    expect(html).not.toContain("Stars")
  })

  it("builds a venue's digest as the venue's, and the host's as the host's", async () => {
    const build = jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest as jest.Mock
    build.mockResolvedValue(emptyDigest())
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    await door(feedback())
    expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ id: "e1" }), "host", 1)
    mockSession.user.role = "venue_owner"
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-b" }
    await door(feedback())
    expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ id: "e1" }), "venue", 1)
  })

  it("asks for the page of quotes the URL names (SCRUM-1051)", async () => {
    const build = jest.requireMock("@/lib/feedback-digest").buildFeedbackDigest as jest.Mock
    build.mockResolvedValue(emptyDigest())
    mockEvent = { status: "published", kind: "event", ...over, organizer_org_id: "org-a" }
    await door(FeedbackPage({ params: Promise.resolve({ id: "e1" }), searchParams: Promise.resolve({ quotes: "3" }) }))
    expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ id: "e1" }), "host", 3)
  })
})

function baseRow() {
  return {
    id: "e1",
    title: "Founders & Filter Coffee",
    created_at: new Date("2026-09-01T10:00:00Z"),
    timezone: "Asia/Kolkata",
    venue_name: null,
    city: "Bengaluru",
    organizer_id: "someone-else",
    curated_at: null,
    claimed_at: null,
  }
}

const originalFindFirst = jest.requireMock("@/lib/db").db.events.findFirst
function restoreFindFirst() {
  jest.requireMock("@/lib/db").db.events.findFirst = originalFindFirst
}

function emptyDigest() {
  return {
    view: "host",
    eventTitle: "Founders & Filter Coffee",
    endedAt: over.end_time.toISOString(),
    timezone: "Asia/Kolkata",
    ended: true,
    windowClosesAt: over.end_time.toISOString(),
    windowOpen: false,
    counts: { positive: 0, neutral: 0, negative: 0 },
    total: 0,
    // Over the mood floor unless a case says otherwise: these cases are the split's rendering (D-066 has its own).
    moodRead: true,
    activity: null,
    categories: [],
    raised: [],
    ratings: [0, 0, 0, 0, 0],
    averageRating: null,
    ratingCount: 0,
    messages: [],
    messagesTotal: 0,
    messagesPage: 1,
  }
}
