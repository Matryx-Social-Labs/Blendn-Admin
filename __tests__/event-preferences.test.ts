/*
 * One answer per person per event, on an event with more than one day.
 *
 * `intent` and `revealed` lived on `event_check_ins`, which was right while a
 * check-in was one row per event. Occurrences changed the key to
 * `(occurrence_id, user_id)`, so a five-day conference gives one person five
 * rows — and both readers used `findFirst({ event_id, user_id })` with no
 * ordering. Postgres may return any matching row for an unordered LIMIT 1, so
 * which day's answer you got could change with a vacuum or a plan change.
 *
 * These tests use a three-day event throughout, because on a single-day event
 * every version of this code agrees and the bug is invisible.
 */
process.env.NEXTAUTH_SECRET = "event-preferences-test-secret-32-characters"
const mockDb = {
  // The room's host side (`roomIdentity`, SCRUM-887): nobody here hosts.
  organisation_members: { findMany: jest.fn(async () => []) },
  // `matchesForEvent` runs the co-attendance count as one raw query for the
  // whole room rather than a query per candidate. Returns nothing here: these
  // tests are about day-folding and preferences, and a pair with no shared
  // history is the case that must keep ranking exactly as it did.
  $queryRaw: jest.fn().mockResolvedValue([]),
  event_check_ins: { findFirst: jest.fn(), findMany: jest.fn() },
  event_match_preferences: { findMany: jest.fn() },
  profiles: { findUnique: jest.fn() },
  user_interests: { findMany: jest.fn() },
  blocked_users: { findMany: jest.fn() },
  user_reports: { findMany: jest.fn() },
  // `groupBy` counts likes received, which feeds the exposure damping. A later
  // duplicate key would silently win, so it is extended here rather than added
  // again above.
  event_likes: { findMany: jest.fn(), groupBy: jest.fn() },
  event_waves: { findMany: jest.fn(async () => []) },
  chat_group_members: { findMany: jest.fn() },
  categories: { findMany: jest.fn() },
  // Matching v2's display traits and badges (lib/overlaps.ts): none here.
  this_or_that_answers: { findMany: jest.fn().mockResolvedValue([]) },
  events: { findUnique: jest.fn().mockResolvedValue({ venue_id: null }) },
  // The room identity rule (`visibleInRoom`) also reads closed pairs and
  // friendships. None here: these fixtures are about multi-day check-ins.
  private_conversations: { findMany: jest.fn() },
  friendships: { findMany: jest.fn() },
  ended_friendships: { findMany: jest.fn().mockResolvedValue([]) },
}

jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/conversations", () => ({
  openConversation: jest.fn(),
  // `matchesForEvent` excludes pairs who left each other. Empty here: these
  // fixtures are about multi-day check-ins, not about leaving.
  closedPairKeys: jest.fn().mockResolvedValue(new Set<string>()),
  // …and blocks, through `hiddenInRooms` (lib/room-people.ts). None here either.
  blockCounterparties: jest.fn().mockResolvedValue([]),
  ConversationClosedError: class ConversationClosedError extends Error {},
}))
// Friends are left out of the pool. None here: these fixtures are about
// multi-day check-ins, not about who knows whom.
jest.mock("@/lib/friends", () => ({ friendIdsOf: jest.fn().mockResolvedValue([]) }))
// The deck asks whether the viewer runs the event for every page now (its cards' `checkInTime`, SCRUM-1042): an attendee here.
jest.mock("@/lib/tonight", () => ({ ...jest.requireActual("@/lib/tonight"), operatesEvent: jest.fn().mockResolvedValue(false) }))

import { matchesForEvent } from "@/lib/matches"
import { resolveUserRef } from "@/lib/room-handle"

const EVENT = "11111111-1111-1111-1111-111111111111"
const VIEWER = "viewer"
const DAY1 = new Date("2026-08-10T18:00:00.000Z")
const DAY2 = new Date("2026-08-11T18:00:00.000Z")
const DAY3 = new Date("2026-08-12T18:00:00.000Z")

/** One check-in row — a person who came on three days has three of these. */
const checkIn = (userId: string, at: Date, status = "checked_in") => ({
  user_id: userId,
  status,
  check_in_time: at,
  // Seen just now, as every door stamps it (here now is a ping in 30 minutes, D-065); no Go Live window.
  last_seen_at: new Date(),
  expires_at: null,
  user: {
    name: "Real Name",
    image: null,
    profile: {
      intent_default: [],
      photos: [],
      work_field: null,
      gender: null,
      interested_in: [],
    },
    user_interests: [],
  },
})

beforeEach(() => {
  jest.clearAllMocks()
  mockDb.event_check_ins.findFirst.mockResolvedValue({ id: "viewer-checkin" })
  mockDb.profiles.findUnique.mockResolvedValue({
    intent_default: [],
    work_field: null,
    gender: null,
    interested_in: [],
  })
  mockDb.user_interests.findMany.mockResolvedValue([])
  mockDb.event_match_preferences.findMany.mockResolvedValue([])
  mockDb.blocked_users.findMany.mockResolvedValue([])
  mockDb.user_reports.findMany.mockResolvedValue([])
  mockDb.event_likes.findMany.mockResolvedValue([])
  mockDb.event_likes.groupBy.mockResolvedValue([])
  mockDb.chat_group_members.findMany.mockResolvedValue([])
  mockDb.categories.findMany.mockResolvedValue([])
  mockDb.private_conversations.findMany.mockResolvedValue([])
  mockDb.friendships.findMany.mockResolvedValue([])
})

describe("a three-day event", () => {
  it("lists someone who came on all three days exactly once", async () => {
    /*
     * The bug this replaces, and it was visible on screen: the map over
     * check-in rows produced one card per *day attended*, so a regular at a
     * five-day conference appeared five times in the same list.
     */
    mockDb.event_check_ins.findMany.mockResolvedValue([
      checkIn("regular", DAY1),
      checkIn("regular", DAY2),
      checkIn("regular", DAY3),
    ])

    const matches = await matchesForEvent(EVENT, VIEWER)
    expect(matches).toHaveLength(1)
    // A card names its person by their handle in this room (SCRUM-371).
    expect(resolveUserRef(matches![0].userId)).toEqual({ userId: "regular", eventId: EVENT })
  })

  it("takes presence from their most recent day, not an arbitrary one", async () => {
    // They were here on Monday and left; on Wednesday they are inside. Reading
    // whichever row came back first made "in the room now" a coin toss.
    mockDb.event_check_ins.findMany.mockResolvedValue([
      checkIn("regular", DAY3, "checked_in"),
      checkIn("regular", DAY1, "checked_out"),
    ])

    const matches = await matchesForEvent(EVENT, VIEWER)
    expect(matches![0].insideNow).toBe(true)
  })

  it("is unaffected by the order the rows come back in", async () => {
    // The property that matters: Postgres is entitled to return these in any
    // order, and the answer must not depend on which.
    const rows = [checkIn("regular", DAY1), checkIn("regular", DAY3), checkIn("regular", DAY2)]

    mockDb.event_check_ins.findMany.mockResolvedValue(rows)
    const forward = await matchesForEvent(EVENT, VIEWER)

    mockDb.event_check_ins.findMany.mockResolvedValue([...rows].reverse())
    const backward = await matchesForEvent(EVENT, VIEWER)

    expect(forward).toEqual(backward)
  })
})

describe("preferences are read per event, not per check-in", () => {
  it("uses the one stored answer whichever day they came", async () => {
    mockDb.event_check_ins.findMany.mockResolvedValue([
      checkIn("regular", DAY1),
      checkIn("regular", DAY3),
    ])
    mockDb.event_match_preferences.findMany.mockResolvedValue([
      { user_id: "regular", intent: ["networking"], revealed: false },
    ])
    mockDb.profiles.findUnique.mockResolvedValue({
      intent_default: ["networking"],
      work_field: null,
      gender: null,
      interested_in: [],
    })
    mockDb.event_match_preferences.findMany.mockResolvedValue([
      { user_id: "regular", intent: ["networking"], revealed: false },
      { user_id: VIEWER, intent: ["networking"], revealed: false },
    ])

    const matches = await matchesForEvent(EVENT, VIEWER)
    expect(matches![0].sharedIntents).toEqual(["networking"])
  })

  it("queries the preferences table once for the whole room", async () => {
    // Not once per candidate: a hundred-person room is one query, not a
    // hundred, and the row count does not depend on how many days each came.
    mockDb.event_check_ins.findMany.mockResolvedValue([
      checkIn("a", DAY1),
      checkIn("b", DAY1),
      checkIn("b", DAY2),
    ])

    await matchesForEvent(EVENT, VIEWER)
    // Two reads, each for the whole room: the answers themselves, and who
    // revealed here (`visibleInRoom`, the roster's rule for naming a card).
    const wheres = mockDb.event_match_preferences.findMany.mock.calls.map(([a]) => a.where)
    expect(wheres).toHaveLength(2)
    expect(wheres).toContainEqual({ event_id: EVENT })
    expect(wheres).toContainEqual({ event_id: EVENT, revealed: true, user_id: { in: expect.arrayContaining(["a", "b"]) } })
  })

  it("keeps someone anonymous when they have no preferences row at all", async () => {
    // Everyone checked in before this table existed is in exactly this state
    // until the backfill runs, and the answer has to be "anonymous".
    mockDb.event_check_ins.findMany.mockResolvedValue([checkIn("legacy", DAY1)])
    mockDb.event_match_preferences.findMany.mockResolvedValue([])
    mockDb.chat_group_members.findMany.mockResolvedValue([
      { user_id: "legacy", anonymous_name: "Cosmic Panda" },
    ])

    const matches = await matchesForEvent(EVENT, VIEWER)
    expect(matches![0].displayName).toBe("Cosmic Panda")
    expect(JSON.stringify(matches)).not.toContain("Real Name")
  })

  it("still refuses someone who was never in the room", async () => {
    mockDb.event_check_ins.findFirst.mockResolvedValue(null)
    expect(await matchesForEvent(EVENT, VIEWER)).toBeNull()
    expect(mockDb.event_check_ins.findMany).not.toHaveBeenCalled()
  })
})

describe("badges are read for the page returned, never the whole room (step 10 review M6)", () => {
  it("asks for the nights of the returned cards only", async () => {
    // A room of ten inside now: big enough for badges.
    mockDb.event_check_ins.findMany.mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => checkIn(`p${i}`, new Date(DAY1.getTime() + i * 60_000)))
    )
    mockDb.event_check_ins.findFirst.mockResolvedValue({ id: "viewer-checkin", check_in_time: DAY1 })
    await matchesForEvent(EVENT, VIEWER, 2)

    const nights = mockDb.$queryRaw.mock.calls.find(([strings]) =>
      (strings as readonly string[]).join("?").includes("nights_out")
    )
    expect(nights).toBeDefined()
    const ids = nights!.slice(1).find((v: unknown) => Array.isArray(v)) as string[]
    expect(ids).toHaveLength(2)
  })
})
