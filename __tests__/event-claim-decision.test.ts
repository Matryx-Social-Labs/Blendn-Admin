/*
 * `decideEventClaim`, invoked — the source scans in event-claims.test.ts pin
 * shapes, and the coverage pass showed a mutation they cannot see: select
 * `id` instead of `org_id` from the onboarding request and every regex still
 * matches while no no-account claim can ever be approved again.
 *
 * And the security pass's finding on the same change: the organisation was
 * resolved from whatever `onboarding_id` the claim carried, and filing is
 * public. Anyone who knew an approved request's uuid could have had an event
 * handed to that organisation. The request's contact address must be the
 * claim's, at filing and again here.
 */
const mockDb = {
  $queryRaw: jest.fn((): Promise<Record<string, unknown>[]> => mockSessionRows(mockDb.user.findUnique())),
  // requireAdmin reads the role from the database (lib/current-user.ts): an admin's row.
  user: {
    findUnique: jest.fn().mockResolvedValue({ role: "app_admin", suspended_at: null, deletedAt: null, password_changed_at: null, sessions_revoked_at: null }),
    // The person who filed while signed in, by their account.
    // `erased` deleted their account since: the row stays, under an address nobody reads.
    findMany: jest.fn(async ({ where }: { where: { id: { in: string[] }; deletedAt?: null } }) =>
      [
        { id: "host2", email: "host@toit.in", name: "Test Host", deletedAt: null },
        { id: "erased", email: "deleted-erased@deleted.blendn.invalid", name: null, deletedAt: CONFIRMED },
      ].filter((u) => where.id.in.includes(u.id) && !(where.deletedAt === null && u.deletedAt))
    ),
  },
  event_claims: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  organiser_onboarding_requests: {
    findUnique: jest.fn(),
    // Read by the confirmed-address rule: only the applications whose link was clicked.
    findMany: jest.fn(async ({ where }: { where: { id: { in: string[] }; email_verified_at: unknown } }): Promise<{ id: string }[]> => {
      expect(where.email_verified_at).toEqual({ not: null })
      const request = await mockDb.organiser_onboarding_requests.findUnique({})
      return request?.email_verified_at ? where.id.in.map((id) => ({ id })) : []
    }),
  },
  events: { update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  $transaction: jest.fn(),
}
mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => Promise<void>) => fn(mockDb))
const auditLog = jest.fn()
jest.mock("@/lib/db", () => ({ db: mockDb }))
jest.mock("@/lib/audit-log", () => ({ auditLog, auditInTx: (_tx: unknown, entry: unknown) => auditLog(entry) }))
jest.mock("@/lib/auth", () => ({ getAuth: jest.fn().mockResolvedValue({ user: { id: "admin", role: "app_admin", signedInAt: Date.now() } }) }))
jest.mock("next/headers", () => ({ headers: jest.fn().mockResolvedValue({ get: () => "203.0.113.9" }) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/rate-limit-store", () => ({ hit: jest.fn().mockResolvedValue({ count: 1 }) }))
jest.mock("@/lib/event-ownership", () => ({ ...jest.requireActual("@/lib/event-ownership"), owningOrgFor: jest.fn() }))
const sent: { to: string; subject: string; text: string }[] = []
jest.mock("@/lib/email", () => {
  const actual = jest.requireActual("@/lib/email")
  return {
    ...actual,
    emailConfigured: () => true,
    sendEmail: jest.fn(async (m: { to: string; subject: string; text: string }) => {
      sent.push(m)
      return { sent: true }
    }),
  }
})

import { decideEventClaim, fileEventClaim } from "@/lib/event-claim-actions"
import { getAuth } from "@/lib/auth"
import { owningOrgFor, StaffMayNotCreate } from "@/lib/event-ownership"
import { mockSessionRows } from "./support/session-account"

/*
 * A mock that honours `select`, so a wrong column list is a wrong answer here
 * too. With a mock that returns the whole row, the coverage pass's mutation —
 * select `id` instead of `org_id` — stays green while the hand-over is dead.
 */
function selecting(row: Record<string, unknown>) {
  return ({ select }: { select?: Record<string, boolean> }) =>
    Promise.resolve(
      select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row
    )
}

const DAY = 24 * 60 * 60 * 1000
/** When the applicant clicked the link we sent. */
const CONFIRMED = new Date("2026-09-02")
const claimable = {
  id: "e1",
  title: "Indie Sundowner",
  curated_at: new Date("2026-09-01"),
  claimed_at: null,
  start_time: new Date(Date.now() + 2 * DAY),
  end_time: new Date(Date.now() + 2 * DAY + 3 * 60 * 60 * 1000),
}

beforeEach(() => {
  jest.clearAllMocks()
  sent.length = 0
  mockDb.$transaction.mockImplementation(async (fn: (tx: typeof mockDb) => Promise<void>) => fn(mockDb))
})

function noAccountClaim(overrides: Partial<{ contact_email: string }> = {}) {
  mockDb.event_claims.findUnique.mockResolvedValue({
    id: "c1",
    status: "pending",
    org_id: null,
    onboarding_id: "req1",
    contact_email: "events@toit.in",
    event: claimable,
    ...overrides,
  })
}

describe("handing over a claim filed without an account", () => {
  it("takes the organisation from the approved application and records it on the claim", async () => {
    noAccountClaim()
    mockDb.organiser_onboarding_requests.findUnique.mockImplementation(
      selecting({ id: "req1", org_id: "org9", contact_email: "events@toit.in", status: "approved", email_verified_at: CONFIRMED })
    )

    await decideEventClaim("c1", "approve")

    expect(mockDb.event_claims.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "approved", org_id: "org9", onboarding_id: null }),
      })
    )
    expect(mockDb.events.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "e1", claimed_at: null }, data: expect.objectContaining({ organizer_org_id: "org9" }) })
    )
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "event_claim.approved", details: expect.objectContaining({ orgId: "org9" }) }))
    expect(sent.map((m) => m.to)).toEqual(["events@toit.in"])
  })

  it("still refuses while the application is not approved", async () => {
    noAccountClaim()
    mockDb.organiser_onboarding_requests.findUnique.mockResolvedValue({ org_id: null, contact_email: "events@toit.in", email_verified_at: CONFIRMED })
    await expect(decideEventClaim("c1", "approve")).rejects.toThrow("Approve their application first")
    expect(mockDb.$transaction).not.toHaveBeenCalled()
  })

  it("refuses an application that belongs to a different email address", async () => {
    // The hijack: a claim under evil@x carrying somebody else's approved request id.
    noAccountClaim({ contact_email: "evil@example.com" })
    mockDb.organiser_onboarding_requests.findUnique.mockResolvedValue({ org_id: "org9", contact_email: "events@toit.in" })
    await expect(decideEventClaim("c1", "approve")).rejects.toThrow("different email address")
    expect(mockDb.events.updateMany).not.toHaveBeenCalled()
  })

  it("refuses while the application's address is not confirmed, approved or not", async () => {
    // SCRUM-1375. As the venue queue does: an application can be approved before its link is clicked.
    noAccountClaim()
    mockDb.organiser_onboarding_requests.findUnique.mockImplementation(
      selecting({ id: "req1", org_id: "org9", contact_email: "events@toit.in", status: "approved", email_verified_at: null })
    )
    await expect(decideEventClaim("c1", "approve")).rejects.toThrow("not confirmed yet")
    expect(mockDb.$transaction).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it("matches the email case-insensitively", async () => {
    noAccountClaim({ contact_email: "Events@Toit.in" })
    mockDb.organiser_onboarding_requests.findUnique.mockResolvedValue({ org_id: "org9", contact_email: "events@toit.in", email_verified_at: CONFIRMED })
    await decideEventClaim("c1", "approve")
    expect(mockDb.events.updateMany).toHaveBeenCalled()
  })
})

describe("a claim that already has an organisation", () => {
  it("does not consult the onboarding table and leaves the claim's org alone", async () => {
    mockDb.event_claims.findUnique.mockResolvedValue({
      id: "c2", status: "pending", org_id: "org2", onboarding_id: null, contact_email: "x@y.z", event: claimable,
    })
    await decideEventClaim("c2", "approve")
    expect(mockDb.organiser_onboarding_requests.findUnique).not.toHaveBeenCalled()
    expect(mockDb.event_claims.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.not.objectContaining({ org_id: expect.anything() }) })
    )
    expect(mockDb.events.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ organizer_org_id: "org2" }) })
    )
  })
})

describe("the claimant hears the decision (SCRUM-117)", () => {
  it("a decline reaches the confirmed address on the claim with the reason, even with no account", async () => {
    noAccountClaim()
    mockDb.organiser_onboarding_requests.findUnique.mockResolvedValue({ org_id: null, contact_email: "events@toit.in", email_verified_at: CONFIRMED })
    const { notified } = await decideEventClaim("c1", "decline", "The listing is not yours to run.")
    expect(notified).toBe(true)
    expect(sent).toEqual([
      expect.objectContaining({ to: "events@toit.in", subject: "About your claim on the event Indie Sundowner" }),
    ])
    expect(sent[0].text).toContain("The listing is not yours to run.")
    // The record is the decision, written with it; whether the email went is what `notified` says.
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "event_claim.declined" }))
  })

  it("an approval reaches them with a link to the event", async () => {
    signedInClaim({ filed_by: "host2" })
    await decideEventClaim("c2", "approve")
    expect(sent[0]).toMatchObject({ to: "host@toit.in", subject: "Your claim on the event Indie Sundowner was approved" })
    expect(sent[0].text).toContain("/dashboard/events/e1")
  })
})

function signedInClaim(overrides: { filed_by: string | null }) {
  mockDb.event_claims.findUnique.mockResolvedValue({
    id: "c2", status: "pending", org_id: "org2", onboarding_id: null, contact_email: "x@y.z", event: claimable, ...overrides,
  })
}

describe("a decision is mailed only to an address somebody proved (SCRUM-1638)", () => {
  const REASON = "The listing is not yours to run."
  /** Decided all the same, nothing sent, and the record says so. */
  function expectDeclinedInSilence() {
    expect(sent).toEqual([])
    expect(mockDb.event_claims.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "declined" }) }))
    expect(auditLog).toHaveBeenCalledTimes(1)
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "event_claim.declined", details: expect.objectContaining({ emailSent: false, emailSkipped: "address_unconfirmed" }) })
    )
  }

  it("declines a claim whose application's address was never confirmed, and writes to nobody", async () => {
    noAccountClaim()
    mockDb.organiser_onboarding_requests.findUnique.mockResolvedValue({ org_id: null, contact_email: "events@toit.in", email_verified_at: null })
    expect(await decideEventClaim("c1", "decline", REASON)).toEqual({ notified: false })
    expectDeclinedInSilence()
  })

  it("writes to the account of whoever filed it signed in, never to the address they typed", async () => {
    signedInClaim({ filed_by: "host2" })
    expect(await decideEventClaim("c2", "decline", REASON)).toEqual({ notified: true })
    expect(sent.map((m) => m.to)).toEqual(["host@toit.in"])
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({ details: expect.not.objectContaining({ emailSkipped: expect.anything() }) }))
  })

  it.each([
    ["does not say who filed it", null],
    ["was filed from an account deleted since", "erased"],
  ])("writes to nobody when a signed-in claim %s", async (_label, filed_by) => {
    signedInClaim({ filed_by })
    expect(await decideEventClaim("c2", "decline", REASON)).toEqual({ notified: false })
    expectDeclinedInSilence()
  })

  it("hands the event over all the same when nobody can be told", async () => {
    signedInClaim({ filed_by: null })
    expect(await decideEventClaim("c2", "approve")).toEqual({ notified: false })
    expect(sent).toEqual([])
    expect(mockDb.events.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ organizer_org_id: "org2" }) }))
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "event_claim.approved", details: expect.objectContaining({ emailSkipped: "address_unconfirmed" }) })
    )
  })
})

describe("filing with somebody else's application", () => {
  it("is refused before anything is written", async () => {
    // Anonymous caller: no session, no org.
    ;(getAuth as jest.Mock).mockResolvedValueOnce(null)
    mockDb.organiser_onboarding_requests.findUnique.mockImplementation(
      selecting({ id: "req1", contact_email: "events@toit.in", org_id: "org9" })
    )
    const result = await fileEventClaim({
      // A well-formed id: a malformed one is refused before the application is read (SCRUM-464).
      eventId: "0b6f3a52-6a7e-4c3e-9d0e-5f2d7c1a9b41",
      contactEmail: "evil@example.com",
      onboardingId: "req1",
    })
    expect(result).toEqual({ ok: false, error: "That application does not match this email address" })
    // No `create` on the mock at all — a write would have thrown, not returned.
  })
})

describe("filing as an organisation's staff member (SCRUM-1244)", () => {
  it("is told to ask an owner or admin, not sent down the no-organisation path", async () => {
    ;(getAuth as jest.Mock).mockResolvedValueOnce({ user: { id: "volunteer", role: "organizer" } })
    ;(owningOrgFor as jest.Mock).mockRejectedValueOnce(new StaffMayNotCreate())
    const result = await fileEventClaim({ eventId: "0b6f3a52-6a7e-4c3e-9d0e-5f2d7c1a9b41", contactEmail: "door@toit.in" })
    expect(result).toEqual({ ok: false, error: "Ask an owner or admin of your organization to claim this event." })
    expect(mockDb.organiser_onboarding_requests.findUnique).not.toHaveBeenCalled()
  })
})
