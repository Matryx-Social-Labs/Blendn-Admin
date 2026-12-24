/*
 * Removing somebody from an organisation (SCRUM-1576).
 *
 * The role a membership gave ends with the person's last membership, in the same transaction, and they are an app account
 * again. Driven through the real removal action, the real invite route, the app's sign-in and its account deletion; the
 * races are held on real row locks, never on a timer.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))
jest.mock("next/server", () => ({ ...jest.requireActual("next/server"), after: jest.fn() }))
jest.mock("@/lib/tigris", () => ({ ...jest.requireActual("@/lib/tigris"), deletePrefix: jest.fn().mockResolvedValue(0), withdrawFromPublic: jest.fn() }))
jest.mock("@/lib/socket-server", () => ({ ...jest.requireActual("@/lib/socket-server"), evictUserSockets: jest.fn() }))
// Two people act at once in the races: the host who removes, and the person who accepts.
let host: unknown = null
let invitee: unknown = null
jest.mock("@/lib/auth", () => ({ getAuth: () => Promise.resolve(host), getInviteAuth: () => Promise.resolve(invitee) }))
// The real writer, with a place to stop or to fail before one row is written.
let beforeAudit: (action: string) => Promise<void> = async () => {}
jest.mock("@/lib/audit-log", () => {
  const actual = jest.requireActual("@/lib/audit-log")
  return {
    ...actual,
    auditInTx: async (tx: unknown, entry: { action: string }) => {
      await beforeAudit(entry.action)
      return actual.auditInTx(tx, entry)
    },
  }
})

import type { org_role, Prisma, user_role } from "@prisma/client"
import bcrypt from "bcryptjs"
import { NextRequest } from "next/server"

import { endMembership } from "@/lib/membership-end"
import { signRefreshToken, STAFF_MESSAGE, storeRefreshToken } from "@/lib/mobile-auth"
import { removeMember } from "@/lib/org-actions"
import { hashInviteToken } from "@/lib/org-invites"
import { evictUserSockets } from "@/lib/socket-server"
import { cleanup, closeDb, db, makeUser, onboard, testId } from "./helpers"
import { untilQueuedOnARow } from "./pair-lock"

/* eslint-disable @typescript-eslint/no-require-imports */
const accept = require("@/app/api/organisation/accept-invite/route") as typeof import("@/app/api/organisation/accept-invite/route")
const signin = require("@/app/api/mobile/auth/signin/route") as typeof import("@/app/api/mobile/auth/signin/route")
const refresh = require("@/app/api/mobile/auth/refresh/route") as typeof import("@/app/api/mobile/auth/refresh/route")
const account = require("@/app/api/mobile/account/route") as typeof import("@/app/api/mobile/account/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const PASSWORD = "orchard-lantern-quiet-42"
const users: string[] = []
const orgs: string[] = []

beforeEach(() => {
  beforeAudit = async () => {}
  jest.mocked(evictUserSockets).mockClear()
})

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { OR: [{ user_id: { in: users } }, { resource_id: { in: [...users, ...orgs] } }] } })
  await db.organisation_invites.deleteMany({ where: { org_id: { in: orgs } } })
  await db.sponsors.deleteMany({ where: { org_id: { in: orgs } } })
  await db.venues.deleteMany({ where: { owner_org_id: { in: orgs } } })
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgs } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await db.deleted_account_records.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, [])
  await closeDb()
})

const signedIn = (id: string, email = `${id}@itest.invalid`) => ({ user: { id, role: "organizer", email, signedInAt: Date.now() } })

/** An organisation of one kind and its owner, who is the one signed in to the dashboard. */
async function organisation(kind: "events" | "venue" | "brand" = "events") {
  const owner = await makeUser("me-owner", "organizer")
  users.push(owner)
  const { id } = await db.organisations.create({ data: { display_name: testId("Me Org"), kind: "company", status: "verified" } })
  orgs.push(id)
  if (kind === "venue") {
    await db.venues.create({ data: { name: testId("me-venue"), city: "Bengaluru", latitude: 12.97, longitude: 77.6, owner_org_id: id, claimed_at: new Date() } })
  }
  if (kind === "brand") await db.sponsors.create({ data: { name: testId("me-brand"), name_key: testId("mebrand"), org_id: id } })
  await db.organisation_members.create({ data: { org_id: id, user_id: owner, role: "owner" } })
  host = signedIn(owner)
  return { id, owner }
}

async function person(role: user_role = "attendee") {
  const id = await makeUser("me-person")
  users.push(id)
  const { email } = await db.user.update({ where: { id }, data: { role, password: await bcrypt.hash(PASSWORD, 4) }, select: { email: true } })
  return { id, email }
}

const join = async (org: string, user: string, role: org_role = "staff") =>
  (await db.organisation_members.create({ data: { org_id: org, user_id: user, role }, select: { id: true } })).id

/** Accepts an invite to `org` through the real route: the way an app user becomes a host. */
async function acceptInvite(org: { id: string; owner: string }, who: { id: string; email: string }) {
  const token = testId("tok")
  await db.organisation_invites.create({
    data: { org_id: org.id, email: who.email, role: "staff", token_hash: hashInviteToken(token), expires_at: new Date(Date.now() + 86_400_000), invited_by: org.owner },
  })
  invitee = { user: { id: who.id, role: "attendee", email: who.email, signedInAt: Date.now(), inviteOnly: true } }
  return accept.POST(new NextRequest("http://localhost/api/organisation/accept-invite", { method: "POST", body: JSON.stringify({ token }) }))
}

const memberRow = async (org: string, user: string) =>
  (await db.organisation_members.findUniqueOrThrow({ where: { org_id_user_id: { org_id: org, user_id: user } }, select: { id: true } })).id

const standing = async (user: string) => ({
  role: (await db.user.findUniqueOrThrow({ where: { id: user }, select: { role: true } })).role,
  orgs: (await db.organisation_members.findMany({ where: { user_id: user }, select: { org_id: true } })).map((m) => m.org_id),
})

/** What the log holds about this person: the removal, as their organisation reads it, and the role, as only the platform does. */
const records = async (user: string) =>
  db.audit_logs.findMany({
    where: {
      OR: [
        { action: "org.member.removed", details: { path: ["userId"], equals: user } },
        { action: "user.role_changed", resource_id: user },
      ],
    },
    orderBy: { action: "asc" },
    select: { action: true, user_id: true, org_id: true, details: true },
  })

let address = 0
const appPost = (path: string, body: unknown) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    // A fresh address per call keeps the per-network limiter out of the way.
    headers: { "content-type": "application/json", "x-real-ip": `10.31.76.${++address}` },
    body: JSON.stringify(body),
  })
const appSignin = (email: string) => signin.POST(appPost("/api/mobile/auth/signin", { email, password: PASSWORD }))

describe("the last membership goes, and the role it gave goes with it", () => {
  it.each([
    ["an app user", true],
    ["somebody with no profile, who never used the app", false],
  ])("%s, a host by invite and then removed, signs in to the app and can delete their account there", async (_who, usedTheApp) => {
    const org = await organisation()
    const who = await person()
    if (usedTheApp) await onboard(who.id)
    expect((await acceptInvite(org, who)).status).toBe(200)
    expect(await standing(who.id)).toEqual({ role: "organizer", orgs: [org.id] })
    const asHost = await appSignin(who.email)
    expect([asHost.status, (await asHost.json()).error]).toEqual([403, STAFF_MESSAGE])

    await removeMember(org.id, await memberRow(org.id, who.id))

    expect(await standing(who.id)).toEqual({ role: "attendee", orgs: [] })
    expect(await records(who.id)).toEqual([
      { action: "org.member.removed", user_id: org.owner, org_id: org.id, details: { userId: who.id, role: "staff" } },
      { action: "user.role_changed", user_id: org.owner, org_id: null, details: { from: "organizer", to: "attendee", orgId: org.id } },
    ])
    expect(evictUserSockets).toHaveBeenCalledWith(who.id, "dashboard")

    const again = await appSignin(who.email)
    expect(again.status).toBe(200)
    const { accessToken, user } = (await again.json()).data as { accessToken: string; user: { profile: unknown } }
    expect(user.profile === null).toBe(!usedTheApp)
    const gone = await account.DELETE(
      new NextRequest("http://localhost/api/mobile/account", {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      })
    )
    expect(gone.status).toBe(200)
    expect(await db.user.findUniqueOrThrow({ where: { id: who.id } })).toMatchObject({
      role: "attendee",
      name: null,
      email: `deleted-${who.id}@deleted.blendn.invalid`,
      password: null,
      deletedAt: expect.any(Date),
    })
    // A profile is scrubbed where there was one, and none is made where there was not.
    expect(await db.profiles.findMany({ where: { id: who.id }, select: { name: true, onboarded: true } })).toEqual(
      usedTheApp ? [{ name: null, onboarded: false }] : []
    )
    expect(await db.deleted_account_records.findMany({ where: { user_id: who.id }, select: { email: true } })).toEqual([{ email: who.email }])
  })

  it.each([
    ["venue", "venue_owner"],
    ["brand", "sponsor"],
  ] as const)("staff of a %s's organisation, who came out of the invite %s", async (kind, role) => {
    const org = await organisation(kind)
    const who = await person()
    expect((await acceptInvite(org, who)).status).toBe(200)
    expect((await standing(who.id)).role).toBe(role)

    await removeMember(org.id, await memberRow(org.id, who.id))

    expect(await standing(who.id)).toEqual({ role: "attendee", orgs: [] })
    expect((await records(who.id))[1]).toMatchObject({ action: "user.role_changed", details: { from: role, to: "attendee" } })
  })

  it("an admin who removes themselves: the same, and the organisation's log keeps the row", async () => {
    const org = await organisation()
    const who = await person("organizer")
    const row = await join(org.id, who.id, "admin")
    host = signedIn(who.id)

    await removeMember(org.id, row)

    expect(await standing(who.id)).toEqual({ role: "attendee", orgs: [] })
    expect((await records(who.id)).map((r) => [r.action, r.user_id, r.org_id])).toEqual([
      ["org.member.removed", who.id, org.id],
      ["user.role_changed", who.id, null],
    ])
  })

  it("a phone signed in before the invite is refused while they are a host, and works again after", async () => {
    const org = await organisation()
    const who = await person()
    const refreshToken = signRefreshToken(who.id, who.email)
    await storeRefreshToken(who.id, refreshToken)
    expect((await acceptInvite(org, who)).status).toBe(200)
    expect((await refresh.POST(appPost("/api/mobile/auth/refresh", { refreshToken }))).status).toBe(403)

    await removeMember(org.id, await memberRow(org.id, who.id))

    expect((await refresh.POST(appPost("/api/mobile/auth/refresh", { refreshToken }))).status).toBe(200)
  })
})

describe("the role stays", () => {
  it.each(["verified", "suspended"] as const)("with a membership of another organisation that is %s, and the app still refuses them", async (status) => {
    const org = await organisation()
    const other = await db.organisations.create({ data: { display_name: testId("Me Other"), kind: "company", status } })
    orgs.push(other.id)
    const who = await person("organizer")
    const row = await join(org.id, who.id)
    await join(other.id, who.id)
    const refreshToken = signRefreshToken(who.id, who.email)
    await storeRefreshToken(who.id, refreshToken)

    await removeMember(org.id, row)

    expect(await standing(who.id)).toEqual({ role: "organizer", orgs: [other.id] })
    expect((await records(who.id)).map((r) => r.action)).toEqual(["org.member.removed"])
    expect((await appSignin(who.email)).status).toBe(403)
    expect((await refresh.POST(appPost("/api/mobile/auth/refresh", { refreshToken }))).status).toBe(403)
  })

  it("an app_admin's, whatever organisation they leave", async () => {
    const org = await organisation()
    const who = await person("app_admin")

    await removeMember(org.id, await join(org.id, who.id))

    expect(await standing(who.id)).toEqual({ role: "app_admin", orgs: [] })
    expect((await records(who.id)).map((r) => r.action)).toEqual(["org.member.removed"])
  })

  it("an attendee's who joined by a request to join: nothing to change, and no row says it did", async () => {
    const org = await organisation()
    const who = await person()

    await removeMember(org.id, await join(org.id, who.id))

    expect(await standing(who.id)).toEqual({ role: "attendee", orgs: [] })
    expect((await records(who.id)).map((r) => r.action)).toEqual(["org.member.removed"])
  })
})

describe("the removal, the role and both records are one write", () => {
  it.each(["org.member.removed", "user.role_changed"])("nothing changes when the %s row cannot be written", async (refused) => {
    const org = await organisation()
    const who = await person("organizer")
    const row = await join(org.id, who.id)
    beforeAudit = async (action) => {
      if (action === refused) throw new Error("audit write failed")
    }

    await expect(removeMember(org.id, row)).rejects.toThrow("audit write failed")

    expect(await standing(who.id)).toEqual({ role: "organizer", orgs: [org.id] })
    expect(await records(who.id)).toEqual([])
    expect(evictUserSockets).not.toHaveBeenCalled()
  })

  it("the last owner is refused before any of it", async () => {
    const org = await organisation()

    await expect(removeMember(org.id, await memberRow(org.id, org.owner))).rejects.toThrow("This is the last owner. Promote someone else first.")

    expect(await standing(org.owner)).toEqual({ role: "organizer", orgs: [org.id] })
    expect(await records(org.owner)).toEqual([])
  })
})

/** A place to stop: `reached` resolves when the work gets there, and it waits until `open()`. */
function gate() {
  let open!: () => void
  let arrive!: () => void
  const opened = new Promise<void>((r) => (open = r))
  const reached = new Promise<void>((r) => (arrive = r))
  return { open, reached, stop: () => (arrive(), opened) }
}

/** Runs `work` in a transaction and holds the commit until `commit()`. */
async function uncommitted(work: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  const g = gate()
  const done = db.$transaction(async (tx) => {
    await work(tx)
    await g.stop()
  }, { timeout: 20_000 })
  // A failure inside `work` never reaches the gate: say so instead of waiting for it.
  await Promise.race([g.reached, done])
  return { commit: () => (g.open(), done) }
}

/** Starts `operation`, waits until it is queued behind another transaction's row (or is done), then lets that one go. */
async function behind<T>(operation: () => Promise<T>, release: () => Promise<unknown>) {
  let finished = false
  const pending = operation().finally(() => {
    finished = true
  })
  // Handled here too, so a failure while the release runs is reported by the await below and not as unhandled.
  pending.catch(() => {})
  let waited = false
  try {
    waited = await untilQueuedOnARow(() => finished)
  } finally {
    await release()
  }
  return { waited, result: await pending }
}

describe("two things at once", () => {
  it("another organisation's invite accepted first, not committed yet: the removal waits for it, and the role stays", async () => {
    const left = await organisation()
    const joined = await organisation()
    const who = await person("organizer")
    const row = await join(left.id, who.id)
    const g = gate()
    beforeAudit = async (action) => {
      if (action === "org.invite.accepted") await g.stop()
    }
    // The real accept, stopped inside its transaction: the new membership is written and nobody else sees it.
    const accepting = acceptInvite(joined, who)
    // An accept that fails early never gets there: its status says so below.
    await Promise.race([g.reached, accepting])

    host = signedIn(left.owner)
    const { waited } = await behind(() => removeMember(left.id, row), async () => g.open())

    expect(waited).toBe(true)
    expect((await accepting).status).toBe(200)
    expect(await standing(who.id)).toEqual({ role: "organizer", orgs: [joined.id] })
    expect((await records(who.id)).map((r) => r.action)).toEqual(["org.member.removed"])
  })

  it("the removal first, not committed yet: the accept waits for it, and gives the role again", async () => {
    const left = await organisation()
    const joined = await organisation("venue")
    const who = await person("organizer")
    const member = { id: await join(left.id, who.id), org_id: left.id, user_id: who.id, role: "staff" as const }
    const removal = await uncommitted((tx) => endMembership(tx, member, left.owner))
    // Neither record is there for anybody else yet: both are written inside the transaction.
    const seenBeforeTheCommit = await records(who.id)

    const { waited, result } = await behind(() => acceptInvite(joined, who), removal.commit)

    expect(seenBeforeTheCommit).toEqual([])
    expect(waited).toBe(true)
    expect(result.status).toBe(200)
    expect(await standing(who.id)).toEqual({ role: "venue_owner", orgs: [joined.id] })
  })

  it("a removal that queues between an accept's new membership and its role: no deadlock, and the role the accept gave stays", async () => {
    const left = await organisation()
    const joined = await organisation()
    const who = await person()
    const row = await join(left.id, who.id)
    const g = gate()
    // The accept's two writes, in its order, with the removal arriving between them.
    const accepting = db.$transaction(async (tx) => {
      await tx.organisation_members.create({ data: { org_id: joined.id, user_id: who.id, role: "staff" } })
      await g.stop()
      return tx.$executeRaw`UPDATE "User" SET role = 'organizer' WHERE id = ${who.id} AND role = 'attendee'`
    }, { timeout: 20_000 })
    await Promise.race([g.reached, accepting])

    host = signedIn(left.owner)
    const { waited } = await behind(() => removeMember(left.id, row), async () => (g.open(), accepting))

    expect(waited).toBe(true)
    expect(await accepting).toBe(1)
    expect(await standing(who.id)).toEqual({ role: "organizer", orgs: [joined.id] })
  })

  it("removed from both of their organisations at once: the second waits, and finds it was the last", async () => {
    const a = await organisation()
    const b = await organisation()
    const who = await person("organizer")
    const member = { id: await join(a.id, who.id), org_id: a.id, user_id: who.id, role: "staff" as const }
    const row = await join(b.id, who.id)
    const first = await uncommitted((tx) => endMembership(tx, member, a.owner))

    host = signedIn(b.owner)
    const { waited } = await behind(() => removeMember(b.id, row), first.commit)

    expect(waited).toBe(true)
    expect(await standing(who.id)).toEqual({ role: "attendee", orgs: [] })
    expect((await records(who.id)).map((r) => r.action)).toEqual(["org.member.removed", "org.member.removed", "user.role_changed"])
  })
})
