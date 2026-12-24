import { readFileSync, readdirSync } from "fs"
import { join } from "path"

/**
 * Who can be reached is one rule, in lib/room-people.ts: not deleted, not
 * suspended, not locked as known to be under 18 (`REACHABLE`, its raw-SQL twin
 * `reachableSql`, and `isReachable` for a row already read). Every list that
 * shows one person to another reads it, and so does the count beside the list.
 *
 * Two halves. The scan fails on an account filter written by hand in lib/ or
 * app/ (the dashboard's pages are staff's and hosts' own views) unless KEPT says
 * which other question it asks. The list fails when a people surface stops using
 * the rule. Each half has its control here (recorded in negative-controls.json).
 */
const ROOT = join(__dirname, "..")
const code = (source: string) => source.split("\n").filter((line) => !/^\s*(\/\/|\/?\*|--)/.test(line))
const read = (rel: string) => code(readFileSync(join(ROOT, rel), "utf8"))

const HAND_WRITTEN =
  /suspended_at(: *null|"? +IS +NULL)|! *[A-Za-z_.?!]*\.suspended_at|\.suspended_at *(\|\||&&|===? *null|!==? *null|\)|\?)/
const USES_THE_RULE = /\.\.\.REACHABLE\b|: REACHABLE\b|\breachableSql\(|\bisReachable\(/

/** The filters that ask something else: the file, how many lines, and what they ask. */
const KEPT: [file: string, lines: number, asks: string][] = [
  // Signing in, and whether a session goes on.
  ["lib/account-blocklist.ts", 1, "which accounts were closed in the last minutes, each reason by its own time"],
  ["lib/auth.ts", 2, "who may sign in to the dashboard"],
  ["lib/mobile-auth.ts", 1, "why an account may not sign in on the phone (`accountBlockReason`)"],
  ["lib/session-revocation.ts", 1, "whether a dashboard session goes on"],
  ["lib/suspension.ts", 1, "writes the end of a suspension"],
  // The caller's own standing.
  ["lib/crews/crews.ts", 3, "the caller's own door: joining a crew, inviting to it, ending it"],
  ["lib/crews/views.ts", 1, "the caller's own door: opening their crew"],
  ["lib/ticket-holds.ts", 1, "the buyer's own standing"],
  ["lib/legal-acceptance.ts", 1, "whether the signer may bind the organisation"],
  // A crew's life, and who a push or a signal is sent to.
  ["lib/crews/plans.ts", 2, "the caller's own door to a plan; who a push is sent to"],
  ["lib/crews/presence.ts", 2, "the caller's own door to \"We're here\"; who a push is sent to"],
  ["lib/crews/signals.ts", 1, "a crew's own badge, which names and counts nobody"],
  ["lib/crews/sweep.ts", 4, "a permanent act: what keeps a crew standing, and who inherits it"],
  ["lib/room-friends.ts", 2, "who hears that Friends here changed: somebody just locked was on it, and leaves it by this signal"],
  ["lib/services/event-notifications.service.ts", 1, "who a push is sent to"],
  // Hosts, staff, organisations and billing.
  ["app/api/organisation/accept-invite/route.ts", 1, "whether the colleague who sent an invite still may"],
  ["lib/billing-actions.ts", 1, "who staff may give Blendn+ to"],
  ["lib/next-night-nudge.ts", 1, "an organisation's suspension, not a person's"],
  ["lib/offers/venue.ts", 1, "a venue's own regulars, for the venue"],
  ["lib/onboarding-actions.ts", 2, "an applicant's account; an organisation's status, written"],
  ["lib/org-membership.ts", 1, "what the caller may do as a host"],
  ["lib/organiser-overview.ts", 1, "an organisation's colleagues, for staff"],
  ["lib/payout-account.ts", 1, "who may manage an organisation's payouts"],
  ["lib/plus.ts", 1, "which invited accounts a referral is paid for"],
  ["lib/regulars.ts", 1, "who a venue's offer is sent to"],
  ["lib/results-mail.ts", 1, "which owners get the results mail"],
  ["lib/share-public.ts", 1, "whether an event's host still stands"],
]

/** Where one person is shown, counted or answered to another. */
const PEOPLE_SURFACES = [
  // A room.
  "lib/matches.ts",
  "lib/night-people.ts",
  "lib/room-preview.ts",
  "lib/attendee-counts.ts",
  "lib/friends-here.ts",
  "lib/waves.ts",
  "lib/room-kind.ts",
  "app/api/mobile/events/[eventId]/checkins/route.ts",
  "app/api/mobile/events/[eventId]/matches/likes/route.ts",
  "app/api/mobile/events/[eventId]/waves/route.ts",
  "app/api/mobile/chat/groups/[chatGroupId]/participants/route.ts",
  // Crews and Blends.
  "lib/crews/blends.ts",
  "lib/crews/crews.ts",
  "lib/crews/here.ts",
  "lib/crews/like.ts",
  "lib/crews/links.ts",
  "lib/crews/plans.ts",
  "lib/crews/presence.ts",
  "lib/crews/views.ts",
  // The Lobby, and who its rooms are with.
  "lib/chat-list.ts",
  "lib/board-access.ts",
  "lib/lobby.ts",
  "lib/lobby-news.ts",
  "app/api/mobile/board/requests/route.ts",
  "app/api/mobile/board/requests/[requestId]/route.ts",
  "app/api/mobile/events/[eventId]/board/[postId]/requests/route.ts",
  "app/api/mobile/events/[eventId]/board/summary/route.ts",
  // One person, friends, and messages.
  "lib/badge-count.ts",
  "lib/friend-offer.ts",
  "lib/friends.ts",
  "lib/notification-display.ts",
  "lib/trust.ts",
  "app/api/mobile/profiles/[userId]/route.ts",
  "app/api/mobile/profiles/[userId]/interests/route.ts",
  "app/api/mobile/users/[userId]/route.ts",
  "lib/shared-events.ts",
  "app/api/mobile/friends/route.ts",
  "app/api/mobile/friends/requests/route.ts",
  "app/api/mobile/friends/[userId]/route.ts",
  "app/api/mobile/friends/[userId]/conversation/route.ts",
  "app/api/mobile/friends/invite/[token]/preview/route.ts",
  "app/api/mobile/conversations/route.ts",
  "app/api/mobile/conversations/[conversationId]/route.ts",
  "app/api/mobile/conversations/[conversationId]/messages/route.ts",
  "app/api/mobile/conversations/[conversationId]/reveal/route.ts",
  "app/api/mobile/message-requests/route.ts",
  "app/api/mobile/message-requests/[requestId]/respond/route.ts",
]

const sources = ["lib", "app"]
  .flatMap((dir) => readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" }).map((file) => `${dir}/${file}`))
  .filter((file) => /\.tsx?$/.test(file) && !file.startsWith("app/dashboard/") && file !== "lib/room-people.ts")

describe("no list writes its own filter for who can be reached", () => {
  it.each([
    "where: { user: { suspended_at: null, deletedAt: null } },",
    'AND u."suspended_at" IS NULL',
    "AND u.suspended_at IS NULL",
    "people.filter((p) => !p.user.suspended_at)",
    "if (them.suspended_at || them.deletedAt) return null",
    "if (them.suspended_at !== null) return null",
  ])("sees one however it is spelled (the control): %s", (line) => {
    expect(HAND_WRITTEN.test(line)).toBe(true)
  })

  it("finds only the filters that ask something else", () => {
    expect(sources.length).toBeGreaterThan(300)
    const found = sources.map((file) => [file, read(file).filter((line) => HAND_WRITTEN.test(line)).length] as const).filter(([, lines]) => lines > 0)
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(KEPT.map(([file, lines]) => [file, lines])))
  })
})

describe("every people surface uses the rule", () => {
  it("does not take an import or a comment for a use (the control)", () => {
    const uses = (source: string) => code(source).some((line) => USES_THE_RULE.test(line))
    expect(uses('import { REACHABLE, reachableSql } from "@/lib/room-people"')).toBe(false)
    expect(uses("  // user: REACHABLE,")).toBe(false)
    expect(uses("  user: { ...REACHABLE, ...named },")).toBe(true)
    expect(uses("      AND ${reachableSql(\"c.user_id\")}")).toBe(true)
  })

  it("in each file", () => {
    expect(PEOPLE_SURFACES.filter((file) => !read(file).some((line) => USES_THE_RULE.test(line)))).toEqual([])
  })
})
