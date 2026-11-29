/**
 * A creative is approved together with the brand name its reviewer was shown
 * (SCRUM-1540): the scheduler names the brand in a room only while the brand
 * is still called that (`lib/sponsored-scheduler.ts`).
 */
const tx = {
  sponsored_creatives: { updateMany: jest.fn() },
  event_sponsored_messages: { update: jest.fn() },
}
const mockDb = {
  sponsored_creatives: { findUnique: jest.fn() },
  $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
}
const auditInTx = jest.fn()

jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/current-user", () => ({ requireAdmin: jest.fn(async () => ({ id: "admin-1", role: "app_admin" })) }))
jest.mock("@/lib/audit-log", () => ({ auditInTx: (...a: unknown[]) => auditInTx(...a) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { decideCreative } from "@/lib/creative-review-actions"

const CREATIVE = "creative-1"
const RENAMED = "The brand was renamed while you were reviewing. Reload the page and review it again."

function creativeOf(sponsor: { name: string } | null) {
  mockDb.sponsored_creatives.findUnique.mockResolvedValue({
    id: CREATIVE,
    moderation_status: "pending",
    message: { id: "campaign-1", event_id: "event-1", sponsor_id: sponsor ? "sponsor-1" : null, sponsor, creatives: [{ id: CREATIVE }] },
  })
}

const written = () => tx.sponsored_creatives.updateMany.mock.calls[0][0]

beforeEach(() => {
  jest.clearAllMocks()
  tx.sponsored_creatives.updateMany.mockResolvedValue({ count: 1 })
  creativeOf({ name: "Bira 91" })
})

describe("approving a creative", () => {
  it("records the brand name in the same conditional write that records the approver", async () => {
    await decideCreative(CREATIVE, "approve", undefined, "Bira 91")

    // The name compared is the brand's own, read with the creative.
    expect(mockDb.sponsored_creatives.findUnique.mock.calls[0][0].select.message.select.sponsor).toEqual({ select: { name: true } })
    expect(tx.sponsored_creatives.updateMany).toHaveBeenCalledTimes(1)
    expect(written().where).toEqual({ id: CREATIVE, moderation_status: "pending" })
    expect(written().data).toMatchObject({ moderation_status: "approved", approved_by: "admin-1", approved_sponsor_name: "Bira 91" })
  })

  it("puts the approved name in the approval's audit details", async () => {
    await decideCreative(CREATIVE, "approve", undefined, "Bira 91")

    expect(auditInTx.mock.calls[0][1]).toMatchObject({ action: "creative.approved", details: { sponsorName: "Bira 91" } })
  })

  it.each([
    ["renamed under the reviewer", "Bira 91 Taproom"],
    ["differing only by a trailing space", "Bira 91 "],
    ["differing only in case", "bira 91"],
    ["with no name sent at all", undefined],
    ["with no brand sent", null],
  ])("is refused, and writes nothing, when the card's name was %s", async (_label, shown) => {
    await expect(decideCreative(CREATIVE, "approve", undefined, shown)).rejects.toThrow(RENAMED)

    expect(mockDb.$transaction).not.toHaveBeenCalled()
    expect(tx.sponsored_creatives.updateMany).not.toHaveBeenCalled()
    expect(auditInTx).not.toHaveBeenCalled()
  })

  it("is refused when the card showed a name and the campaign no longer has a brand", async () => {
    creativeOf(null)

    await expect(decideCreative(CREATIVE, "approve", undefined, "Bira 91")).rejects.toThrow(RENAMED)
    expect(tx.sponsored_creatives.updateMany).not.toHaveBeenCalled()
  })

  it("records no name for a campaign with no brand, which the card showed as none", async () => {
    creativeOf(null)

    await decideCreative(CREATIVE, "approve", undefined, null)

    expect(written().data).toMatchObject({ moderation_status: "approved", approved_sponsor_name: null })
  })
})

describe("rejecting a creative", () => {
  it("needs no name, and records none", async () => {
    await decideCreative(CREATIVE, "reject", "Not this wording, it promises a free drink.", "Something else entirely")

    expect(written().data).toMatchObject({ moderation_status: "rejected", approved_by: null, approved_sponsor_name: null })
  })
})
