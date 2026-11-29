let session: { user: { id: string; role: string } } | null = null
jest.mock("@/lib/auth", () => ({ getAuth: async () => { const s = await session; return s?.user ? { ...s, user: { signedInAt: Date.now(), ...s.user } } : s } }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { to })
  },
}))

import { GET as roomFeed } from "@/app/api/events/[id]/chat/messages/route"
import { loadEventPage } from "@/lib/event-page"
import { actorFor, resolveSponsorGrant } from "@/lib/org-membership"
import { eventPermissions } from "@/lib/rbac"
import { eventOpsView } from "@/lib/socket-ops-auth"
import { cleanup, closeDb, db, makeEvent, makeUser, testId } from "./helpers"

/*
 * A sponsor never sees the room (PRD §7.3; insights/10, SCRUM-1453).
 *
 * A sponsor-only organisation -- `may_sponsor`, a brand, an APPROVED placement
 * at the event, and neither the host nor the venue's owner -- may put its
 * sponsored message into the room (`canBroadcast(..., "sponsored", grant)`) and
 * reads reach as a floored aggregate (`lib/sponsor-reach.ts`). It gets nothing
 * else: no event page (so no Live tab, Room chat, Feedback or Door), no ops
 * socket view, no room feed and no pseudonym. `eventPermissions` never reads a
 * placement, and this pins that it stays that way at all four entry points.
 *
 * The host's reads are asserted beside it, so a broken fixture (no room, no
 * pseudonym) cannot pass as a denial.
 */
const PSEUDONYM = "Quiet Otter"

const users: string[] = []
const events: string[] = []
const orgs: string[] = []
let host = ""
let sponsorUser = ""
let eventId = ""
let sponsorId = ""

async function org(label: string, member: string, maySponsor = false) {
  const o = await db.organisations.create({ data: { kind: "company", display_name: testId(label), status: "verified", may_sponsor: maySponsor } })
  orgs.push(o.id)
  await db.organisation_members.create({ data: { org_id: o.id, user_id: member, role: "owner" } })
  return o.id
}

const as = (id: string, role: string) => {
  session = { user: { id, role } }
}

beforeAll(async () => {
  host = await makeUser(testId("snsr-host"), "organizer")
  sponsorUser = await makeUser(testId("snsr-sponsor"))
  const guest = await makeUser(testId("snsr-guest"))
  users.push(host, sponsorUser, guest)
  await db.user.update({ where: { id: sponsorUser }, data: { role: "sponsor" } })

  const hostOrg = await org("snsr-host-org", host)
  const sponsorOrg = await org("snsr-sponsor-org", sponsorUser, true)

  eventId = await makeEvent(host)
  events.push(eventId)
  await db.events.update({ where: { id: eventId }, data: { organizer_org_id: hostOrg } })

  const brand = await db.sponsors.create({ data: { name: testId("snsr-brand"), name_key: testId("snsrbrand"), org_id: sponsorOrg }, select: { id: true } })
  sponsorId = brand.id
  await db.event_sponsors.create({ data: { event_id: eventId, sponsor_id: sponsorId, status: "approved", created_by: host } })

  const group = await db.chat_groups.create({ data: { event_id: eventId, name: "Room" }, select: { id: true } })
  await db.chat_group_members.create({ data: { chat_group_id: group.id, user_id: guest, anonymous_name: PSEUDONYM } })
  await db.chat_messages.create({ data: { chat_group_id: group.id, user_id: guest, content: "the queue is long" } })
})

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, events)
  await db.sponsors.deleteMany({ where: { id: sponsorId } })
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgs } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

async function feed() {
  const res = await roomFeed(new Request(`http://localhost/api/events/${eventId}/chat/messages`), {
    params: Promise.resolve({ id: eventId }),
  })
  return { status: res.status, wire: await res.text() }
}

async function permissionsOf(id: string) {
  const event = await db.events.findUniqueOrThrow({
    where: { id: eventId },
    select: { kind: true, organizer_org_id: true, start_time: true, venue: { select: { owner_org_id: true, claimed_at: true } } },
  })
  return eventPermissions(await actorFor({ id, role: id === host ? "organizer" : "sponsor" }), event)
}

describe("a sponsor-only organisation with an approved placement", () => {
  it("really holds the placement: the sponsored-message grant resolves for this event", async () => {
    const grant = await resolveSponsorGrant(await actorFor({ id: sponsorUser, role: "sponsor" }), eventId)
    expect(grant).toMatchObject({ maySponsor: true, placesAtEvent: true })
  })

  it("is denied by eventPermissions", async () => {
    expect(await permissionsOf(sponsorUser)).toEqual({ canEdit: false, canOperate: false, canViewAttendees: false })
    expect(await permissionsOf(host)).toEqual({ canEdit: true, canOperate: true, canViewAttendees: true })
  })

  it("is sent away from the event page, so it never reaches the Live, Room chat, Feedback or Door tabs", async () => {
    as(sponsorUser, "sponsor")
    await expect(loadEventPage(eventId)).rejects.toMatchObject({ message: "NEXT_REDIRECT", to: "/dashboard/events" })
    as(host, "organizer")
    await expect(loadEventPage(eventId)).resolves.toMatchObject({ permissions: { canOperate: true } })
  })

  it("gets no ops socket view", async () => {
    expect(await eventOpsView({ userId: sponsorUser, email: "", role: "sponsor" }, eventId)).toBeNull()
    expect(await eventOpsView({ userId: host, email: "", role: "organizer" }, eventId)).toBe("host")
  })

  it("is refused the room feed and never receives a pseudonym", async () => {
    as(sponsorUser, "sponsor")
    const denied = await feed()
    expect(denied.status).toBe(403)
    expect(denied.wire).not.toContain(PSEUDONYM)

    as(host, "organizer")
    const allowed = await feed()
    expect(allowed.status).toBe(200)
    expect(allowed.wire).toContain(PSEUDONYM)
  })
})
