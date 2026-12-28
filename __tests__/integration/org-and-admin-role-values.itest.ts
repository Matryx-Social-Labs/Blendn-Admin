/*
 * Roles and statuses are checked against their lists before use, asking to join
 * takes a confirmed address, and domain verification emails are counted.
 *
 * Real actions and the real route against a `db:migrate` database, rows read back.
 */
let session: { user: { id: string; email: string; role: string } } | null = null
const mockSend = jest.fn(async (..._args: unknown[]) => ({ sent: true }))
jest.mock("@/lib/auth", () => ({ getAuth: async () => (session ? { ...session, user: { signedInAt: Date.now(), ...session.user } } : null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("@/lib/socket-server", () => ({ evictUserSockets: jest.fn() }))
jest.mock("@/lib/email", () => ({
  ...jest.requireActual("@/lib/email"),
  emailConfigured: () => true,
  sendEmail: (...args: unknown[]) => mockSend(...args),
}))

import { NextRequest } from "next/server"
import { GET, POST } from "@/app/api/organisation/join-request/route"
import { updateUserRole } from "@/app/dashboard/users/actions"
import { updateEventStatus } from "@/lib/admin-role-actions"
import { decideJoinRequest, inviteMember, sendDomainVerifyEmail, setMemberRole } from "@/lib/org-actions"
import { db, closeDb, testId } from "./helpers"

const users: string[] = []
const orgs: string[] = []

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { OR: [{ user_id: { in: users } }, { resource_id: { in: [...users, ...orgs] } }] } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await db.user.deleteMany({ where: { id: { in: users } } })
  await closeDb()
})

async function person(over: { role?: "attendee" | "app_admin"; emailVerified?: Date | null; domain?: string } = {}) {
  const id = testId("rv")
  const email = `${id}@${over.domain ?? "example.com"}`.toLowerCase()
  await db.user.create({ data: { id, email, name: "Role values", role: over.role ?? "attendee", emailVerified: over.emailVerified ?? null } })
  users.push(id)
  return { id, email, role: over.role ?? "attendee" }
}

async function org() {
  const { id } = await db.organisations.create({ data: { display_name: testId("Role values"), status: "verified" }, select: { id: true } })
  orgs.push(id)
  return id
}

const join = (orgId: string, userId: string, role: "owner" | "admin" | "staff") =>
  db.organisation_members.create({ data: { org_id: orgId, user_id: userId, role }, select: { id: true } })
const as = (user: { id: string; email: string; role: string }) => void (session = { user })

/** Values that are in no list: none of the actions may compare or write one. */
const NOT_LISTED = [{} as never, ["owner"] as never, "boss" as never, "toString" as never, undefined as never]

describe("a role that is not one of the roles is refused, and nothing is written", () => {
  it("setMemberRole and inviteMember", async () => {
    const orgId = await org()
    await join(orgId, (await person()).id, "owner")
    const admin = await person()
    const { id: memberId } = await join(orgId, admin.id, "admin")
    as(admin)
    const roleNow = async () => (await db.organisation_members.findUniqueOrThrow({ where: { id: memberId } })).role

    for (const role of NOT_LISTED) {
      await expect(setMemberRole(orgId, memberId, role)).rejects.toThrow("Choose owner, admin or staff.")
      await expect(inviteMember(orgId, "new@example.com", role, "a contractor for the season")).rejects.toThrow("Choose owner, admin or staff.")
    }
    expect(await roleNow()).toBe("admin")
    expect(await db.organisation_invites.count({ where: { org_id: orgId } })).toBe(0)

    await setMemberRole(orgId, memberId, "staff")
    expect(await roleNow()).toBe("staff")
  })

  it("updateUserRole", async () => {
    as(await person({ role: "app_admin", emailVerified: new Date() }))
    const target = await person()
    for (const role of NOT_LISTED) await expect(updateUserRole(target.id, role)).rejects.toThrow("Choose a role from the list.")
    expect((await db.user.findUniqueOrThrow({ where: { id: target.id } })).role).toBe("attendee")
  })

  it("updateEventStatus", async () => {
    as(await person({ role: "app_admin", emailVerified: new Date() }))
    for (const status of NOT_LISTED) {
      await expect(updateEventStatus("11111111-1111-4111-8111-111111111111", status)).rejects.toThrow("Choose a status from the list.")
    }
  })
})

describe("asking to join takes a confirmed address", () => {
  const ask = (orgId: string) =>
    POST(new NextRequest("http://localhost/api/organisation/join-request", { method: "POST", body: JSON.stringify({ orgId }) }))
  const requests = (orgId: string) => db.organisation_join_requests.count({ where: { org_id: orgId } })

  async function orgWithDomain() {
    const orgId = await org()
    const domain = `${testId("rv").toLowerCase().replace(/[^a-z0-9]/g, "")}.example`
    await db.organisation_domains.create({ data: { org_id: orgId, domain, method: "dns_txt", verification_token: testId("t"), verified_at: new Date() } })
    return { orgId, domain }
  }

  it("an unconfirmed one is shown no organisation and files nothing", async () => {
    const { orgId, domain } = await orgWithDomain()
    as(await person({ domain }))
    expect(await (await GET()).json()).toEqual({ matches: [], domain, unconfirmed: true })
    const res = await ask(orgId)
    expect(res.status).toBe(403)
    expect(await requests(orgId)).toBe(0)
  })

  it("a confirmed one files a request", async () => {
    const { orgId, domain } = await orgWithDomain()
    as(await person({ domain, emailVerified: new Date() }))
    expect((await (await GET()).json()).matches).toMatchObject([{ id: orgId }])
    expect((await ask(orgId)).status).toBe(200)
    expect(await requests(orgId)).toBe(1)
  })

  it("a request filed before the rule cannot be approved, and can be declined", async () => {
    const { orgId, domain } = await orgWithDomain()
    const owner = await person()
    await join(orgId, owner.id, "owner")
    const asker = await person({ domain })
    const { id } = await db.organisation_join_requests.create({ data: { org_id: orgId, user_id: asker.id, status: "pending" }, select: { id: true } })
    as(owner)
    await expect(decideJoinRequest(orgId, id, true)).rejects.toThrow("haven’t confirmed")
    expect(await db.organisation_members.count({ where: { org_id: orgId, user_id: asker.id } })).toBe(0)
    await decideJoinRequest(orgId, id, false)
    expect((await db.organisation_join_requests.findUniqueOrThrow({ where: { id } })).status).toBe("declined")
  })
})

it("a domain is sent five verification emails a day, and claiming it again starts no new window", async () => {
  const orgId = await org()
  const owner = await person()
  await join(orgId, owner.id, "owner")
  as(owner)
  const domain = `${testId("rv").toLowerCase().replace(/[^a-z0-9]/g, "")}.example`
  const claim = () => db.organisation_domains.create({ data: { org_id: orgId, domain, method: "dns_txt", verification_token: testId("t") }, select: { id: true } })
  const first = await claim()
  mockSend.mockClear()
  for (let i = 0; i < 5; i++) expect((await sendDomainVerifyEmail(orgId, first.id, `postmaster@${domain}`)).ok).toBe(true)
  await db.organisation_domains.delete({ where: { id: first.id } })
  const again = await claim()
  expect(await sendDomainVerifyEmail(orgId, again.id, `postmaster@${domain}`)).toMatchObject({ ok: false, message: expect.stringContaining("tomorrow") })
  expect(mockSend).toHaveBeenCalledTimes(5)
})
