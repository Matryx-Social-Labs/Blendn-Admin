/*
 * A wave that was returned and one that was not do the same work (third review
 * M1). The linked check — under the pair's lock — runs BEFORE the lookup of the
 * wave (or old like) back, so how long a wave takes says nothing about whether
 * the other person had waved. Pinned by the order and the count of the queries, not by timing.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

const log: string[] = []
const record = <T,>(name: string, result: T): jest.Mock => jest.fn(async () => (log.push(name), result))

const mockDb: Record<string, unknown> & { $transaction: jest.Mock; event_likes: Record<string, jest.Mock>; event_waves: Record<string, jest.Mock>; friendships: Record<string, jest.Mock>; private_conversations: Record<string, jest.Mock>; friend_requests: Record<string, jest.Mock>; user_reports: Record<string, jest.Mock> } = {
  event_likes: { findUnique: record<unknown>("event_likes.findUnique", null) },
  // An old like answers a wave as a wave does (SCRUM-1042): looked up beside it, always.
  event_waves: { findUnique: record<unknown>("event_waves.findUnique", null) },
  friendships: { findUnique: record<unknown>("friendships.findUnique", null) },
  ended_friendships: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
  private_conversations: { findUnique: record<unknown>("private_conversations.findUnique", null) },
  friend_requests: { findFirst: record<unknown>("friend_requests.findFirst", null) },
  user_reports: { findMany: record<unknown>("user_reports.findMany", []) },
  chat_group_members: { findMany: record("chat_group_members.findMany", []) },
  event_match_preferences: { findMany: record("event_match_preferences.findMany", []) },
  $executeRaw: record("lock", 0),
  $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(mockDb)),
}
jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/push-notifications", () => ({ notifyMatch: jest.fn(async () => true) }))
jest.mock("@/lib/conversations", () => ({
  ...jest.requireActual("@/lib/conversations"),
  openConversation: jest.fn(async () => ({ id: "conv" })),
}))

import { openIfMutual } from "@/lib/matches"

const sequence = async (setup: () => void) => {
  jest.clearAllMocks()
  log.length = 0
  mockDb.event_likes.findUnique.mockImplementation(async () => (log.push("event_likes.findUnique"), null))
  mockDb.event_waves.findUnique.mockImplementation(async () => (log.push("event_waves.findUnique"), null))
  mockDb.friendships.findUnique.mockImplementation(async () => (log.push("friendships.findUnique"), null))
  mockDb.private_conversations.findUnique.mockImplementation(async () => (log.push("private_conversations.findUnique"), null))
  mockDb.friend_requests.findFirst.mockImplementation(async () => (log.push("friend_requests.findFirst"), null))
  mockDb.user_reports.findMany.mockImplementation(async () => (log.push("user_reports.findMany"), []))
  setup()
  await openIfMutual("e", "ana", "ben")
  return [...log]
}

const BACK = () => mockDb.event_likes.findUnique.mockImplementation(async () => (log.push("event_likes.findUnique"), { id: "x" }))
const WAVED_BACK = () => mockDb.event_waves.findUnique.mockImplementation(async () => (log.push("event_waves.findUnique"), { id: "w" }))
const LINKED = () => mockDb.friendships.findUnique.mockImplementation(async () => (log.push("friendships.findUnique"), { id: "f" }))

describe("openIfMutual does the same work whether or not the other person had waved or liked", () => {
  it("takes the lock and asks the four linked questions, then looks for the gesture back", async () => {
    const notReturned = await sequence(() => undefined)
    const linkedAndReturned = await sequence(() => {
      BACK()
      LINKED()
    })
    const upToTheLookup = (s: string[]) => s.slice(0, s.indexOf("event_likes.findUnique") + 1)

    expect(upToTheLookup(notReturned)).toEqual(upToTheLookup(linkedAndReturned))
    const before = upToTheLookup(notReturned)
    expect(before[0]).toBe("lock")
    expect(before.slice(1, 5).sort()).toEqual(["friend_requests.findFirst", "friendships.findUnique", "private_conversations.findUnique", "user_reports.findMany"])
    expect(before[before.length - 1]).toBe("event_likes.findUnique")
    // And the whole of it is the same for one nobody returned and a returned one with a link: nothing more happens.
    expect(notReturned).toEqual(linkedAndReturned)
  })

  it("still opens the conversation for a gesture returned between people with no link", async () => {
    const open = await sequence(() => BACK())
    expect(open).toContain("chat_group_members.findMany")
    expect(open.indexOf("event_likes.findUnique")).toBeGreaterThan(open.indexOf("friend_requests.findFirst"))
  })
})

describe("an old like is a hidden wave (SCRUM-1042)", () => {
  it("opens the conversation for their earlier wave with the same work as for their old like", async () => {
    const byLike = await sequence(() => BACK())
    const byWave = await sequence(() => WAVED_BACK())
    expect(byWave).toContain("chat_group_members.findMany")
    expect(byWave).toEqual(byLike)
  })

  it("control: neither back, nothing opens", async () => {
    expect(await sequence(() => undefined)).not.toContain("chat_group_members.findMany")
  })
})
