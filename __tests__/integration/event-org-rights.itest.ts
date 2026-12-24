/*
 * Who may edit, announce to and delete an event is the organisation's to say,
 * never the row's creator's (SCRUM-166, SCRUM-663): a colleague at the
 * organising org who did not create the event gets in, a member who left does
 * not, a stranger does not, and its staff and the owner of the venue it is held
 * at operate the night without editing it or speaking into its room. The dashboard's real
 * routes, real rows; the session and the pushes are faked.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
const mockGetAuth = jest.fn()
jest.mock("@/lib/auth", () => ({ getAuth: () => mockGetAuth() }))
jest.mock("@/lib/push-notifications", () => ({
  ...jest.requireActual("@/lib/push-notifications"),
  notifyAnnouncement: jest.fn().mockResolvedValue({ sent: 0, failed: 0 }),
  notifyEventUpdate: jest.fn().mockResolvedValue({ sent: 0, failed: 0 }),
}))

import { actorFor } from "@/lib/org-membership"
import { eventPermissions, eventPermissionSelect } from "@/lib/rbac"
import { cleanup, closeDb, db, makeEvent, makeUser, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const eventRoute = require("@/app/api/events/[id]/route") as typeof import("@/app/api/events/[id]/route")
const announceRoute = require("@/app/api/events/[id]/announcements/route") as typeof import("@/app/api/events/[id]/announcements/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const users: string[] = []
const events: string[] = []
const orgs: string[] = []
const venues: string[] = []

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await db.event_announcements.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await db.venues.deleteMany({ where: { id: { in: venues } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

async function host(label: string) {
  const id = await makeUser(testId(label), "organizer")
  users.push(id)
  return id
}

async function orgOf(...members: string[]) {
  const org = await db.organisations.create({ data: { display_name: testId("eor-org"), status: "verified" } })
  orgs.push(org.id)
  await db.organisation_members.createMany({ data: members.map((user_id, i) => ({ org_id: org.id, user_id, role: i === 0 ? ("owner" as const) : ("admin" as const) })) })
  return org.id
}

it("a colleague may edit, announce and delete; an ex-member, a stranger, staff and the venue's owner may not", async () => {
  const [creator, colleague, left, stranger, staff, venueOwner] = [await host("eor-creator"), await host("eor-colleague"), await host("eor-left"), await host("eor-stranger"), await host("eor-staff"), await host("eor-venue")]
  const org = await orgOf(creator, colleague)
  await db.organisation_members.create({ data: { org_id: org, user_id: staff, role: "staff" } })
  await orgOf(stranger)
  const venue = await db.venues.create({ data: { name: testId("eor-venue"), city: "Bengaluru", owner_org_id: await orgOf(venueOwner), claimed_at: new Date(0) } })
  venues.push(venue.id)
  const eventId = await makeEvent(creator)
  events.push(eventId)
  await db.events.update({ where: { id: eventId }, data: { organizer_org_id: org, venue_id: venue.id, venue_link_status: "auto_linked" } })
  await db.chat_groups.create({ data: { event_id: eventId, name: "room", status: "active" } })

  const as = (id: string) => mockGetAuth.mockResolvedValue({ user: { id, role: "organizer" } })
  const ctx = () => ({ params: Promise.resolve({ id: eventId }) })
  const send = (method: string, body?: unknown) =>
    new Request(`http://localhost/api/events/${eventId}`, { method, headers: { "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) })
  const patch = async (id: string) => (as(id), (await eventRoute.PATCH(send("PATCH", { description: `edited by ${id}` }), ctx())).status)
  const announce = async (id: string) => (as(id), (await announceRoute.POST(send("POST", { content: "Doors at nine." }), ctx())).status)
  const remove = async (id: string) => (as(id), (await eventRoute.DELETE(send("DELETE"), ctx())).status)
  const description = async () => (await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { description: true } })).description
  const lines = () => db.chat_messages.count({ where: { chat_group: { event_id: eventId }, type: "announcement" } })

  // The colleague never created the row and gets everything: organisation-shaped.
  expect(await patch(colleague)).toBe(200)
  expect(await description()).toBe(`edited by ${colleague}`)
  expect(await announce(colleague)).toBe(201)
  expect(await lines()).toBe(1)

  // A member who left is a stranger from that moment.
  await db.organisation_members.create({ data: { org_id: org, user_id: left, role: "admin" } })
  expect(await patch(left)).toBe(200)
  await db.organisation_members.deleteMany({ where: { org_id: org, user_id: left } })

  // These two do work the night, so what refuses them below is not "nobody we know".
  const event = await db.events.findUniqueOrThrow({ where: { id: eventId }, select: eventPermissionSelect })
  for (const id of [staff, venueOwner]) {
    expect(eventPermissions(await actorFor({ id, role: "organizer" }), event)).toMatchObject({ canOperate: true, canEdit: false })
  }
  for (const refused of [left, stranger, staff, venueOwner]) {
    expect([await patch(refused), await announce(refused), await remove(refused)]).toEqual([403, 403, 403])
  }
  expect(await description()).toBe(`edited by ${left}`)
  expect(await lines()).toBe(1)
  expect((await db.events.findUniqueOrThrow({ where: { id: eventId } })).deleted_at).toBeNull()

  expect(await remove(colleague)).toBe(204)
  expect((await db.events.findUniqueOrThrow({ where: { id: eventId } })).deleted_at).not.toBeNull()
})
