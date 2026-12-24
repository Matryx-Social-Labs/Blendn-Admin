const mockDb = {
  $transaction: jest.fn(),
  organisation_members: { findFirst: jest.fn(), count: jest.fn() },
}
const mockAuth = jest.fn()
const mockEvict = jest.fn()
const mockEnd = jest.fn()

jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/auth", () => ({ getAuth: () => mockAuth() }))
jest.mock("@/lib/audit-log", () => ({ auditLog: jest.fn() }))
jest.mock("@/lib/membership-end", () => ({ endMembership: (...args: unknown[]) => mockEnd(...args) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/socket-server", () => ({ evictUserSockets: (...args: unknown[]) => mockEvict(...args) }))

import { removeMember } from "@/lib/org-actions"

/*
 * `join:eventOps` authorises once and the 5 s live tick emits to the room
 * without asking again, so a member removed from the organisation kept
 * receiving its events' sentiment, flag counts and check-in rate until they
 * closed the tab (SCRUM-939). Their dashboard sockets must go with the row;
 * the reconnect re-runs the handshake and the rejoin re-authorises.
 *
 * After the commit, never inside the transaction (SCRUM-1576): a reconnect
 * before it would be let in again on the membership still there.
 */
const ORG = "11111111-1111-4111-8111-111111111111"
const MEMBER_ROW = "22222222-2222-4222-8222-222222222222"
const MEMBER = { id: MEMBER_ROW, org_id: ORG, role: "staff", user_id: "u2" }
let committed = false

beforeEach(() => {
  jest.resetAllMocks()
  committed = false
  mockAuth.mockResolvedValue({ user: { id: "u1", role: "organizer" } })
  mockDb.organisation_members.findFirst.mockResolvedValueOnce({ id: "caller", role: "owner", user_id: "u1" })
  mockDb.organisation_members.count.mockResolvedValue(2)
  mockEnd.mockResolvedValue(undefined)
  mockDb.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
    await work("tx")
    committed = true
  })
})

describe("removeMember", () => {
  it("disconnects the removed person's dashboard sockets once the removal is committed", async () => {
    mockDb.organisation_members.findFirst.mockResolvedValueOnce(MEMBER)
    mockEvict.mockImplementation(() => expect(committed).toBe(true))

    await removeMember(ORG, MEMBER_ROW)

    expect(mockEnd).toHaveBeenCalledWith("tx", MEMBER, "u1")
    expect(mockEvict).toHaveBeenCalledWith("u2", "dashboard")
  })

  it("evicts nobody when the removal is rolled back", async () => {
    mockDb.organisation_members.findFirst.mockResolvedValueOnce(MEMBER)
    mockEnd.mockRejectedValue(new Error("rolled back"))

    await expect(removeMember(ORG, MEMBER_ROW)).rejects.toThrow("rolled back")
    expect(mockEvict).not.toHaveBeenCalled()
  })

  it("evicts nobody when the member is not in this organisation", async () => {
    mockDb.organisation_members.findFirst.mockResolvedValueOnce(null)

    await expect(removeMember(ORG, MEMBER_ROW)).rejects.toThrow("Not a member")
    expect(mockEnd).not.toHaveBeenCalled()
    expect(mockEvict).not.toHaveBeenCalled()
  })
})
