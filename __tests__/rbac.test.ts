import {
  canAccessDashboard,
  mayManageBilling,
  mayManageVenueBilling,
  maySendVenueOffers,
} from "@/lib/rbac"

/**
 * Role-only predicates — the ones that genuinely depend on nothing but the
 * role. Per-event authorization moved to `eventPermissions` and is asserted as
 * a full matrix in __tests__/event-permissions.test.ts.
 *
 * `canManageEvent` and `canModerateChat` used to live here and contradicted
 * each other about venue owners; splitting role-only from relationship-shaped
 * is what made that contradiction impossible to express.
 */

describe("canAccessDashboard", () => {
  it("admits staff roles", () => {
    expect(canAccessDashboard("app_admin")).toBe(true)
    expect(canAccessDashboard("organizer")).toBe(true)
    expect(canAccessDashboard("venue_owner")).toBe(true)
  })

  it("keeps attendees out — they are mobile-only", () => {
    expect(canAccessDashboard("attendee")).toBe(false)
  })
})

/*
 * Billing and offers read the organisation's facts, never the
 * person's User.role (SCRUM-1246): the caller already holds the membership in
 * the org that pays or owns the venue, and passes its role.
 */
describe("billing and offers: the member's org role decides", () => {
  it("lets an owner or admin buy the org's plan and the venue's Venue Pro, and send its offers", () => {
    for (const may of [mayManageBilling, mayManageVenueBilling, maySendVenueOffers]) {
      expect(may("owner")).toBe(true)
      expect(may("admin")).toBe(true)
    }
  })

  it("refuses staff all three", () => {
    for (const may of [mayManageBilling, mayManageVenueBilling, maySendVenueOffers]) {
      expect(may("staff")).toBe(false)
    }
  })
})
