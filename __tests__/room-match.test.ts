process.env.MOBILE_JWT_SECRET = "test-secret-at-least-32-characters-long!!"
process.env.NEXTAUTH_SECRET = "room-match-test-secret-at-least-32-chars"

/*
 * `room:match` names each person as the OTHER one is entitled to see them.
 *
 * The failure this guards is quiet: the match lands live on both phones, and
 * one of them carries a real name the recipient has not earned — the same
 * one-tap-deep anonymity `lib/conversation-identity.ts` was written to end.
 * Nothing crashes when it regresses; a name simply appears.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

const mockDb = {
  private_conversations: { findUnique: jest.fn() },
  user: { findMany: jest.fn() },
}
jest.mock("@/lib/db", () => ({ db: mockDb }))

const mockEmitRoomMatch = jest.fn()
jest.mock("@/lib/socket-server", () => ({ emitRoomMatch: (...a: unknown[]) => mockEmitRoomMatch(...a) }))

import { announceRoomMatch } from "@/lib/room-match"

const EVENT = "22222222-2222-2222-2222-222222222222"
const A = "user-a"
const B = "user-b"

const conversation = (over: Record<string, unknown>) => ({
  user1_id: A,
  user2_id: B,
  user1_pseudonym: "Cosmic Panda",
  user2_pseudonym: "Quiet Otter",
  user1_revealed: false,
  user2_revealed: false,
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockDb.user.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map((id) => ({ id, name: id === A ? "Arjun Rao" : "Priya Iyer" }))
  )
})

describe("announceRoomMatch", () => {
  it("sends pseudonyms both ways when neither has revealed, and loads no real name", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue(conversation({}))
    await announceRoomMatch(EVENT, "conv-1")

    expect(mockEmitRoomMatch).toHaveBeenCalledWith({
      eventId: EVENT,
      conversationId: "conv-1",
      a: { userId: A, name: "Cosmic Panda" },
      b: { userId: B, name: "Quiet Otter" },
    })
    expect(mockDb.user.findMany).not.toHaveBeenCalled()
  })

  it("names nobody on a one-sided tap", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue(conversation({ user2_revealed: true }))
    await announceRoomMatch(EVENT, "conv-1")
    const sent = mockEmitRoomMatch.mock.calls[0]![0]
    expect(sent.a).toEqual({ userId: A, name: "Cosmic Panda" })
    expect(sent.b).toEqual({ userId: B, name: "Quiet Otter" })
    expect(mockDb.user.findMany).not.toHaveBeenCalled()
  })

  it("names both by first name once both have swapped", async () => {
    mockDb.private_conversations.findUnique.mockResolvedValue(conversation({ user1_revealed: true, user2_revealed: true }))
    await announceRoomMatch(EVENT, "conv-1")
    const sent = mockEmitRoomMatch.mock.calls[0]![0]
    expect(sent.a).toEqual({ userId: A, name: "Arjun" })
    expect(sent.b).toEqual({ userId: B, name: "Priya" })
  })

  it("never rejects, so it cannot fail the wave", async () => {
    mockDb.private_conversations.findUnique.mockRejectedValue(new Error("db down"))
    await expect(announceRoomMatch(EVENT, "conv-1")).resolves.toBeUndefined()
    expect(mockEmitRoomMatch).not.toHaveBeenCalled()
  })
})
