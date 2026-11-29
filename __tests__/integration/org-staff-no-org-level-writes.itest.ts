import type { org_role, user_role } from "@prisma/client"

/*
 * SCRUM-1428: an organisation's `staff` member operates its nights (SCRUM-1244)
 * and writes nothing for the organisation itself. Every org-level writer — the
 * brand, a placement's decision, a campaign, a brand or venue claim, a new
 * venue, a venue's details, hours and retirement, the venue's word on an event
 * linked to it — refuses staff and writes no row;
 * the same organisation's owner and admin still write theirs. Real actions,
 * real rows, read back.
 */
let session: { user: { id: string; role: user_role } } | null = null
jest.mock("@/lib/auth", () => ({ getAuth: async () => (session ? { ...session, user: { signedInAt: Date.now(), ...session.user } } : null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
// `jose` is ESM-only; the campaign routes reach it through lib/mobile-auth.
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { decidePlacement, saveMyBrand } from "@/lib/sponsor-actions"
import { fileSponsorClaim } from "@/lib/sponsor-claim-actions"
import { normaliseSponsorName } from "@/lib/sponsor-name"
import { createVenue, retireVenue, setVenueAmenities, setVenueHours, setVenueOpenOnBlendn, updateVenue } from "@/lib/venue-actions"
import { fileVenueClaim } from "@/lib/venue-claim-actions"
import { confirmVenueLink, disputeVenueLink } from "@/lib/venue-link-actions"
import { cleanup, closeDb, db, makeEvent, makeUser, testId } from "./helpers"
/* eslint-disable @typescript-eslint/no-require-imports */
const campaigns = require("@/app/api/events/[id]/sponsored-messages/route") as typeof import("@/app/api/events/[id]/sponsored-messages/route")
const campaignRoute = require("@/app/api/events/[id]/sponsored-messages/[msgId]/route") as typeof import("@/app/api/events/[id]/sponsored-messages/[msgId]/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const users: string[] = []
const orgs: string[] = []
const brands: string[] = []
const venues: string[] = []
const events: string[] = []

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await db.sponsor_claims.deleteMany({ where: { sponsor_id: { in: brands } } })
  await db.venue_claims.deleteMany({ where: { venue_id: { in: venues } } })
  await db.sponsored_creatives.deleteMany({ where: { message: { sponsor_id: { in: brands } } } })
  await db.event_sponsored_messages.deleteMany({ where: { sponsor_id: { in: brands } } })
  await db.event_sponsors.deleteMany({ where: { sponsor_id: { in: brands } } })
  await db.sponsors.deleteMany({ where: { id: { in: brands } } })
  await cleanup([], events)
  await db.venues.deleteMany({ where: { OR: [{ id: { in: venues } }, { created_by: { in: users } }] } })
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgs } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await cleanup(users, [])
  await closeDb()
})

type Team = { org: string } & Record<org_role, string>

/** An organisation with one member of each role, every one of them `userRole` — the session a brand's or a venue's org gives. */
async function team(label: string, userRole: user_role): Promise<Team> {
  const org = (await db.organisations.create({ data: { display_name: testId(label), status: "verified", kind: "company" } })).id
  orgs.push(org)
  const t = { org } as Team
  for (const role of ["owner", "admin", "staff"] as const) {
    const id = await makeUser(`${label}-${role}`)
    await db.user.update({ where: { id }, data: { role: userRole } })
    await db.organisation_members.create({ data: { org_id: org, user_id: id, role } })
    users.push(id)
    t[role] = id
  }
  return t
}
const as = (id: string, role: user_role) => { session = { user: { id, role } } }
/** Make this member owner of another, unrelated organisation too: an edit right somewhere must not reach the org they are staff of. */
async function alsoOwnerElsewhere(userId: string, label: string) {
  const other = (await db.organisations.create({ data: { display_name: testId(label), status: "verified", kind: "company", may_sponsor: true } })).id
  orgs.push(other)
  await db.organisation_members.create({ data: { org_id: other, user_id: userId, role: "owner" } })
}

async function brand(org: string | null, name = `Zq${Math.random().toString(36).slice(2, 8)}`) {
  const b = await db.sponsors.create({ data: { name, name_key: normaliseSponsorName(name), org_id: org, claimed_at: org ? new Date() : null }, select: { id: true } })
  brands.push(b.id)
  return b.id
}
async function venue(over: { owner_org_id?: string; created_by_org_id?: string } = {}) {
  const v = await db.venues.create({
    data: { name: testId("Venue"), city: "Bengaluru", latitude: 12.97, longitude: 77.64, ...over, ...(over.owner_org_id ? { claimed_at: new Date(Date.now() - 2 * 86_400_000) } : {}) },
    select: { id: true },
  })
  venues.push(v.id)
  return v.id
}

const STAFF = /owners? (or|and) admins?/i
const brandEvidence = { authorisation: "https://example.com/letter.pdf" }
const venueEvidence = { tradeLicence: "https://example.com/licence.pdf" }
const WEEK = [{ day: 1, open: "18:00", close: "23:00" }]

let host = ""
beforeAll(async () => {
  host = await makeUser("host", "organizer")
  users.push(host)
})

describe("a brand's organisation", () => {
  let t: Team
  beforeAll(async () => { t = await team("brand", "sponsor") })

  async function proposed() {
    const event = await makeEvent(host)
    events.push(event)
    const b = (await db.sponsors.findFirstOrThrow({ where: { org_id: t.org }, select: { id: true } })).id
    return (await db.event_sponsors.create({ data: { event_id: event, sponsor_id: b, status: "proposed", created_by: host }, select: { id: true } })).id
  }

  it("its staff may not rename the brand; its owner and admin may", async () => {
    const id = await brand(t.org)
    const before = await db.sponsors.findUniqueOrThrow({ where: { id }, select: { name: true, updated_at: true } })

    as(t.staff, "sponsor")
    await expect(saveMyBrand({ name: `${before.name} Staff` })).rejects.toThrow(STAFF)
    expect(await db.sponsors.findUniqueOrThrow({ where: { id }, select: { name: true, updated_at: true } })).toEqual(before)
    expect(await db.sponsors.count({ where: { org_id: t.org } })).toBe(1)

    for (const role of ["owner", "admin"] as const) {
      as(t[role], "sponsor")
      const name = `${before.name} ${role}`
      await saveMyBrand({ name })
      expect(await db.sponsors.findUniqueOrThrow({ where: { id }, select: { name: true } })).toEqual({ name })
    }
  })

  it("its staff may not accept or decline a placement; its owner accepts and its admin declines", async () => {
    const placement = await proposed()
    as(t.staff, "sponsor")
    for (const accept of [true, false]) await expect(decidePlacement(placement, accept)).rejects.toThrow(STAFF)
    expect(await db.event_sponsors.findUniqueOrThrow({ where: { id: placement }, select: { status: true, decided_by: true } })).toEqual({
      status: "proposed",
      decided_by: null,
    })

    as(t.owner, "sponsor")
    await decidePlacement(placement, true)
    expect(await db.event_sponsors.findUniqueOrThrow({ where: { id: placement }, select: { status: true, decided_by: true } })).toEqual({
      status: "approved",
      decided_by: t.owner,
    })

    // Staff here and owner of another organisation: that edit right reaches none of this brand's placements.
    const third = await proposed()
    const twoHats = await makeUser("brand-two-hats")
    users.push(twoHats)
    await db.user.update({ where: { id: twoHats }, data: { role: "sponsor" } })
    await db.organisation_members.create({ data: { org_id: t.org, user_id: twoHats, role: "staff" } })
    await alsoOwnerElsewhere(twoHats, "two-hats-elsewhere")
    as(twoHats, "sponsor")
    await expect(decidePlacement(third, true)).rejects.toThrow()
    expect((await db.event_sponsors.findUniqueOrThrow({ where: { id: third }, select: { status: true } })).status).toBe("proposed")

    const second = await proposed()
    as(t.admin, "sponsor")
    await decidePlacement(second, false)
    expect(await db.event_sponsors.findUniqueOrThrow({ where: { id: second }, select: { status: true, decided_by: true } })).toEqual({
      status: "cancelled",
      decided_by: t.admin,
    })
  })
})

describe("a brand's campaign", () => {
  let t: Team
  let eventId = ""
  let sponsorId = ""
  let campaign = ""
  beforeAll(async () => {
    t = await team("campaign", "sponsor")
    await db.organisations.update({ where: { id: t.org }, data: { may_sponsor: true } })
    eventId = await makeEvent(host)
    events.push(eventId)
    sponsorId = await brand(t.org)
    await db.event_sponsors.create({ data: { event_id: eventId, sponsor_id: sponsorId, status: "approved", created_by: host } })
    campaign = (await db.event_sponsored_messages.create({ data: { event_id: eventId, sponsor_id: sponsorId, content: "Our words", interval_minutes: 30 }, select: { id: true } })).id
  })

  const create = () =>
    campaigns.POST(
      new Request(`http://localhost/api/events/${eventId}/sponsored-messages`, {
        method: "POST",
        body: JSON.stringify({ sponsor_id: sponsorId, content: "A new campaign", interval_minutes: 30 }),
      }),
      { params: Promise.resolve({ id: eventId }) }
    )
  const patch = (body: object) =>
    campaignRoute.PATCH(
      new Request(`http://localhost/api/events/${eventId}/sponsored-messages/${campaign}`, { method: "PATCH", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: eventId, msgId: campaign }) }
    )
  const read = () => db.event_sponsored_messages.findUniqueOrThrow({ where: { id: campaign }, select: { content: true, interval_minutes: true, updated_at: true } })
  const count = () => db.event_sponsored_messages.count({ where: { event_id: eventId } })

  it("its staff may not create or change one; its owner creates one and its admin changes one", async () => {
    const before = await read()
    as(t.staff, "sponsor")
    expect((await create()).status).toBe(403)
    expect((await patch({ interval_minutes: 60 })).status).toBe(403)
    expect(await count()).toBe(1)
    expect(await read()).toEqual(before)

    // Staff here and owner of another sponsoring organisation: no grant for this brand's event.
    await alsoOwnerElsewhere(t.staff, "campaign-elsewhere")
    expect((await create()).status).toBe(403)
    expect(await count()).toBe(1)

    as(t.owner, "sponsor")
    expect((await create()).status).toBe(201)
    expect(await count()).toBe(2)

    as(t.admin, "sponsor")
    expect((await patch({ interval_minutes: 60 })).status).toBe(200)
    expect((await read()).interval_minutes).toBe(60)
  })
})

describe("a brand claim", () => {
  it("is refused to staff, for their organisation, and filed by its owner and admin", async () => {
    const t = await team("claimer", "sponsor")
    const target = await brand(null)

    as(t.staff, "sponsor")
    await expect(fileSponsorClaim({ sponsorId: target, evidence: brandEvidence })).rejects.toThrow(STAFF)
    expect(await db.sponsor_claims.count({ where: { sponsor_id: target } })).toBe(0)

    for (const role of ["owner", "admin"] as const) {
      as(t[role], "sponsor")
      await fileSponsorClaim({ sponsorId: target, evidence: brandEvidence })
      expect(await db.sponsor_claims.findMany({ where: { sponsor_id: target }, select: { org_id: true, filed_by: true, status: true } })).toEqual([
        { org_id: t.org, filed_by: t[role], status: "pending" },
      ])
    }
  })

  it("is filed for the home organisation, not whichever membership comes first, and refused when that one is staff", async () => {
    // Staff at the older (home) org, owner of a newer one: the home org decides, as it does for event creation.
    const home = await team("home", "sponsor")
    const other = await team("other", "sponsor")
    await db.organisation_members.create({ data: { org_id: other.org, user_id: home.staff, role: "owner", created_at: new Date(Date.now() + 60_000) } })
    const target = await brand(null)

    as(home.staff, "sponsor")
    await expect(fileSponsorClaim({ sponsorId: target, evidence: brandEvidence })).rejects.toThrow(STAFF)
    await expect(saveMyBrand({ name: `Zq${Math.random().toString(36).slice(2, 8)}` })).rejects.toThrow(STAFF)
    expect(await db.sponsor_claims.count({ where: { sponsor_id: target } })).toBe(0)
    expect(await db.sponsors.count({ where: { org_id: { in: [home.org, other.org] } } })).toBe(0)
  })
})

describe("a venue's organisation", () => {
  let t: Team
  let owned = ""
  beforeAll(async () => {
    t = await team("venue", "venue_owner")
    owned = await venue({ owner_org_id: t.org })
  })

  it("its staff may not claim a venue; its owner and admin may", async () => {
    const target = await venue()
    as(t.staff, "venue_owner")
    await expect(fileVenueClaim({ venueId: target, evidence: venueEvidence })).rejects.toThrow(STAFF)
    expect(await db.venue_claims.count({ where: { venue_id: target } })).toBe(0)

    for (const role of ["owner", "admin"] as const) {
      as(t[role], "venue_owner")
      await fileVenueClaim({ venueId: target, evidence: venueEvidence })
      expect(await db.venue_claims.findMany({ where: { venue_id: target }, select: { org_id: true, filed_by: true } })).toEqual([
        { org_id: t.org, filed_by: t[role] },
      ])
    }
  })

  it("its staff may not add a venue; its owner and admin add one their organisation owns", async () => {
    const add = (name: string) => createVenue({ name, venueType: null, lat: 12.97, lng: 77.64, acknowledgedDuplicates: true })
    const staffName = testId("StaffAdds")
    as(t.staff, "venue_owner")
    await expect(add(staffName)).rejects.toThrow(STAFF)
    expect(await db.venues.count({ where: { name: staffName } })).toBe(0)

    for (const role of ["owner", "admin"] as const) {
      as(t[role], "venue_owner")
      const { id } = await add(testId(`${role}Adds`))
      venues.push(id)
      expect(await db.venues.findUniqueOrThrow({ where: { id }, select: { owner_org_id: true, created_by: true } })).toEqual({
        owner_org_id: t.org,
        created_by: t[role],
      })
    }
  })

  it("its staff may not edit, re-hour, re-equip, close or retire its venue; its owner and admin edit it", async () => {
    const read = () =>
      db.venues.findUniqueOrThrow({ where: { id: owned }, select: { name: true, hours: true, deleted_at: true, open_on_blendn: true, updated_at: true, _count: { select: { amenity_links: true } } } })
    const before = await read()

    as(t.staff, "venue_owner")
    await expect(updateVenue(owned, { name: "Staff renamed it" })).rejects.toThrow(STAFF)
    await expect(setVenueHours(owned, WEEK)).rejects.toThrow(STAFF)
    await expect(retireVenue(owned)).rejects.toThrow(STAFF)
    await expect(setVenueAmenities(owned, [])).rejects.toThrow(STAFF)
    await expect(setVenueOpenOnBlendn(owned, false)).rejects.toThrow(STAFF)
    expect(await read()).toEqual(before)

    for (const role of ["owner", "admin"] as const) {
      as(t[role], "venue_owner")
      const name = testId(`${role}Renamed`)
      await updateVenue(owned, { name })
      expect((await read()).name).toBe(name)
    }
  })

  it("its staff may not confirm or dispute an event linked to its venue; its owner confirms and its admin disputes", async () => {
    const hosts = await team("linker", "organizer")
    const linked = await makeEvent(hosts.owner)
    events.push(linked)
    await db.events.update({ where: { id: linked }, data: { venue_id: owned, organizer_org_id: hosts.org, venue_link_status: "auto_linked" } })
    const status = async () => (await db.events.findUniqueOrThrow({ where: { id: linked }, select: { venue_link_status: true } })).venue_link_status

    as(t.staff, "venue_owner")
    await expect(confirmVenueLink(linked)).rejects.toThrow(STAFF)
    await expect(disputeVenueLink(linked, "Not held here, we were closed that night")).rejects.toThrow(STAFF)
    expect(await status()).toBe("auto_linked")

    as(t.owner, "venue_owner")
    await confirmVenueLink(linked)
    expect(await status()).toBe("confirmed")

    as(t.admin, "venue_owner")
    await disputeVenueLink(linked, "Not held here, we were closed that night")
    expect(await status()).toBe("disputed")
  })

  it("an events organisation's staff may not edit an unclaimed venue their organisation added; its owner may", async () => {
    const hosts = await team("adder", "organizer")
    const added = await venue({ created_by_org_id: hosts.org })
    const before = await db.venues.findUniqueOrThrow({ where: { id: added }, select: { name: true } })

    as(hosts.staff, "organizer")
    await expect(updateVenue(added, { name: "Staff renamed it" })).rejects.toThrow(STAFF)
    expect(await db.venues.findUniqueOrThrow({ where: { id: added }, select: { name: true } })).toEqual(before)

    as(hosts.owner, "organizer")
    const name = testId("OwnerRenamed")
    await updateVenue(added, { name })
    expect((await db.venues.findUniqueOrThrow({ where: { id: added }, select: { name: true } })).name).toBe(name)
  })
})
