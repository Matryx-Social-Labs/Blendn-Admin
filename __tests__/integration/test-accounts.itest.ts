import bcrypt from "bcryptjs"

import { actorFor, sessionAccount } from "@/lib/org-membership"
import { eventPermissionSelect, eventPermissions } from "@/lib/rbac"
import { isRevoked } from "@/lib/session-revocation"
import {
  ensureTestAccounts,
  environmentRefusal,
  skipReason,
  STANDING_QA_ATTENDEES,
  TEST_ACCOUNTS,
  type TestAccountsWorld,
} from "@/scripts/test-accounts"

import { cleanup, closeDb, db, makeEvent, makeUser, testId } from "./helpers"

/*
 * The accounts people sign in as to look at the dashboard, written on every
 * staging deploy by its pre-deploy step.
 *
 * Every case runs against its own namespaced world rather than the real
 * addresses: jest shares one database here, and locally that is the same
 * database `seed:qa` fills — a suite that upserted and then deleted
 * `admin@blendn.app` would sign the developer out of their own fixture.
 */

const PASSWORD = "correct-horse-battery-2026"
const tags: string[] = []
const eventIds: string[] = []

function worldFor(label: string): TestAccountsWorld & { staff: string[] } {
  const tag = testId(label)
  tags.push(tag)
  return {
    accounts: TEST_ACCOUNTS.map((a) => ({
      ...a,
      email: `${tag}-${a.key}@itest.invalid`,
      formerly: `${tag}-old-${a.key}@itest.invalid`,
    })),
    orgNames: { events: `${tag} events`, venues: `${tag} venues`, brands: `${tag} brands` },
    retired: [`${tag}-retired@itest.invalid`],
    personas: [`${tag}-attendee@itest.invalid`, `${tag}-absent@itest.invalid`],
    standingAttendees: { startsWith: `${tag}-qa.auditfx.`, endsWith: "@itest.invalid" },
    staff: ["shared", "again", "own", "signedup", "absent"].map((who) => `${tag}-staff-${who}@itest.invalid`),
  }
}

const byKey = (world: TestAccountsWorld, key: string) => {
  const account = world.accounts.find((a) => a.key === key)
  if (!account) throw new Error(`no ${key} in world`)
  return account
}

afterAll(async () => {
  const users = await db.user.findMany({
    where: { OR: tags.map((t) => ({ email: { startsWith: t } })) },
    select: { id: true },
  })
  const orgs = await db.organisations.findMany({
    where: { OR: tags.map((t) => ({ display_name: { startsWith: t } })) },
    select: { id: true },
  })
  const orgIds = orgs.map((o) => o.id)
  await cleanup(
    users.map((u) => u.id),
    eventIds
  )
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgIds } } })
  await db.organisations.deleteMany({ where: { id: { in: orgIds } } })
  await closeDb()
})

const LOCAL_DB = "postgresql://postgres:postgres@localhost:55433/blendn_test"
const REMOTE_DB = "postgresql://postgres:x@shuttle.proxy.rlwy.net:41234/railway"
/** As a deploy names it. By hand it is the saved address: `seed-names-its-database.test.ts`. */
const STAGING_DB = "postgresql://postgres:x@postgres.railway.internal:5432/railway"

describe("environmentRefusal — an allow-list, not a deny-list", () => {
  it("allows staging, and a database on this machine", () => {
    expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME: "staging", DATABASE_URL: STAGING_DB })).toBeNull()
    expect(environmentRefusal({ DATABASE_URL: LOCAL_DB })).toBeNull()
    expect(environmentRefusal({ DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/db" })).toBeNull()
  })

  it("refuses production — a shared-password admin there reads real people's data", () => {
    expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME: "production", DATABASE_URL: REMOTE_DB })).toMatch(/production/)
    expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME: "production", DATABASE_URL: LOCAL_DB })).not.toBeNull()
  })

  it("refuses what a deny-list let through: a renamed environment, and a remote URL in a laptop shell", () => {
    expect(environmentRefusal({ RAILWAY_ENVIRONMENT_NAME: "prod", DATABASE_URL: REMOTE_DB })).toMatch(/prod/)
    expect(environmentRefusal({ DATABASE_URL: REMOTE_DB })).toMatch(/shuttle\.proxy\.rlwy\.net/)
  })
})

describe("skipReason — when the pre-deploy step writes nothing", () => {
  // Without it staging fails rather than skips: `staff-accounts-variable.test.ts` runs the step in every such state.
  const STAFF_ACCOUNT_EMAILS = "one@example.com"

  it("skips without a password, so an environment that never set one is untouched", () => {
    expect(skipReason({ RAILWAY_ENVIRONMENT_NAME: "staging", DATABASE_URL: STAGING_DB, STAFF_ACCOUNT_EMAILS })).toMatch(/SEED_PASSWORD/)
    expect(skipReason({ DATABASE_URL: LOCAL_DB, SEED_PASSWORD: "   " })).toMatch(/SEED_PASSWORD/)
  })

  it("skips any environment that is not staging — production and PR environments deploy untouched", () => {
    expect(skipReason({ RAILWAY_ENVIRONMENT_NAME: "production", DATABASE_URL: REMOTE_DB, SEED_PASSWORD: PASSWORD })).toMatch(/production/)
    expect(skipReason({ RAILWAY_ENVIRONMENT_NAME: "blendn-pr-42", DATABASE_URL: REMOTE_DB, SEED_PASSWORD: PASSWORD })).toMatch(/pr-42/)
  })

  it("runs on staging with a password and the staff list", () => {
    expect(skipReason({ RAILWAY_ENVIRONMENT_NAME: "staging", DATABASE_URL: STAGING_DB, SEED_PASSWORD: PASSWORD, STAFF_ACCOUNT_EMAILS })).toBeNull()
  })

  it("skips staging with a password and no database URL, and says which is missing", () => {
    expect(skipReason({ RAILWAY_ENVIRONMENT_NAME: "staging", SEED_PASSWORD: PASSWORD })).toMatch(/DATABASE_URL/)
  })
})

describe("STANDING_QA_ATTENDEES — the addresses staging's deploy actually matches", () => {
  // The itest worlds bring their own, so a typo here would pass every case below and fix nothing on staging.
  const standing = (email: string) =>
    email.startsWith(STANDING_QA_ATTENDEES.startsWith) && email.endsWith(STANDING_QA_ATTENDEES.endsWith)

  it("covers the device lanes' fixtures and nobody else", () => {
    expect(standing("qa.auditfx.11@blendn.app")).toBe(true)
    expect(standing("qa.auditfx.802@blendn.app")).toBe(true)
    expect(standing("qa.rc.1@blendn.app")).toBe(false)
    expect(standing("qa.auditfxx.1@blendn.app")).toBe(false)
    expect(standing("qa.auditfx.1@gmail.com")).toBe(false)
  })
})

describe("ensureTestAccounts", () => {
  it("refuses from every caller on production, not only the deploy step", async () => {
    const world = worldFor("prod")
    const standingEmail = `${world.standingAttendees.startsWith}1${world.standingAttendees.endsWith}`
    await db.user.create({
      data: { email: standingEmail, role: "attendee", password: await bcrypt.hash("the-fixture-days-password", 4) },
    })
    const saved = process.env.RAILWAY_ENVIRONMENT_NAME
    process.env.RAILWAY_ENVIRONMENT_NAME = "production"
    try {
      await expect(ensureTestAccounts(db, PASSWORD, world)).rejects.toThrow(/REFUSING/)
    } finally {
      if (saved === undefined) delete process.env.RAILWAY_ENVIRONMENT_NAME
      else process.env.RAILWAY_ENVIRONMENT_NAME = saved
    }

    const written = await db.user.count({ where: { email: { in: world.accounts.map((a) => a.email) } } })
    expect(written).toBe(0)
    const standing = await db.user.findUniqueOrThrow({ where: { email: standingEmail } })
    expect(await bcrypt.compare(PASSWORD, standing.password ?? "")).toBe(false)
  })

  it("refuses a password the product would refuse, before writing anything", async () => {
    const world = worldFor("weak")

    await expect(ensureTestAccounts(db, "short", world)).rejects.toThrow(/SEED_PASSWORD/)
    await expect(ensureTestAccounts(db, "password12345!", world)).rejects.toThrow(/SEED_PASSWORD/)

    const written = await db.user.count({ where: { email: { in: world.accounts.map((a) => a.email) } } })
    expect(written).toBe(0)
  })

  it("builds each account with the access its role needs — a role without an org is an empty dashboard", async () => {
    const world = worldFor("fresh")

    const { users, orgs } = await ensureTestAccounts(db, PASSWORD, world)

    for (const account of world.accounts) {
      const user = await db.user.findUniqueOrThrow({
        where: { email: account.email },
        include: { profile: true, org_memberships: { include: { org: true } } },
      })
      expect(user.id).toBe(users[account.key])
      expect(user.role).toBe(account.role)
      expect(user.emailVerified).not.toBeNull()
      expect(await bcrypt.compare(PASSWORD, user.password ?? "")).toBe(true)
      expect(user.profile?.name).toBe(account.name)

      if (account.org) {
        expect(user.org_memberships).toHaveLength(1)
        expect(user.org_memberships[0].role).toBe("owner")
        expect(user.org_memberships[0].org.display_name).toBe(world.orgNames[account.org])
        expect(user.org_memberships[0].org.status).toBe("verified")
      } else {
        expect(user.org_memberships).toHaveLength(0)
      }
    }
    expect(orgs.events.display_name).toBe(world.orgNames.events)
  })

  it("renames the old persona in place, so everything it owned comes with it", async () => {
    const world = worldFor("rename")
    const organiser = byKey(world, "organiser")
    const oldId = await makeUser("old-organiser", "organizer")
    await db.user.update({ where: { id: oldId }, data: { email: organiser.formerly } })
    const eventId = await makeEvent(oldId)
    eventIds.push(eventId)

    const { users } = await ensureTestAccounts(db, PASSWORD, world)

    expect(users.organiser).toBe(oldId)
    expect(await db.user.findUnique({ where: { email: organiser.formerly } })).toBeNull()
    const event = await db.events.findUniqueOrThrow({ where: { id: eventId } })
    expect(event.organizer_id).toBe(oldId)
  })

  it("leaves both rows alone when the new address already exists, rather than guessing which to keep", async () => {
    const world = worldFor("clash")
    const admin = byKey(world, "admin")
    const oldId = await makeUser("clash-old", "app_admin")
    await db.user.update({ where: { id: oldId }, data: { email: admin.formerly } })
    const newId = await makeUser("clash-new", "app_admin")
    await db.user.update({ where: { id: newId }, data: { email: admin.email } })

    const { users } = await ensureTestAccounts(db, PASSWORD, world)

    expect(users.admin).toBe(newId)
    const old = await db.user.findUniqueOrThrow({ where: { id: oldId } })
    expect(old.email).toBe(admin.formerly)
    expect(old.suspended_at).toBeNull()
  })

  it("retires the old accounts and hands their live events to the organiser, who can then edit them", async () => {
    const world = worldFor("retire")
    const retiredId = await makeUser("retired", "organizer")
    await db.user.update({ where: { id: retiredId }, data: { email: world.retired[0] } })
    const live = await makeEvent(retiredId)
    const gone = await makeEvent(retiredId, { deleted_at: new Date() })
    eventIds.push(live, gone)
    // Remembered by a suspension of the OLD organisation.
    await db.events.update({ where: { id: live }, data: { pre_suspension_status: "published" } })

    const { users, orgs } = await ensureTestAccounts(db, PASSWORD, world)

    const retired = await db.user.findUniqueOrThrow({ where: { id: retiredId } })
    expect(retired.suspended_at).not.toBeNull()
    expect(retired.suspension_reason).toMatch(/test-accounts/)

    const adopted = await db.events.findUniqueOrThrow({
      where: { id: live },
      select: { organizer_id: true, ...eventPermissionSelect },
    })
    expect(adopted.organizer_id).toBe(users.organiser)
    expect(adopted.organizer_org_id).toBe(orgs.events.id)
    const memory = await db.events.findUniqueOrThrow({ where: { id: live }, select: { pre_suspension_status: true } })
    expect(memory.pre_suspension_status).toBeNull()

    // Through the real resolver: moving the row is only half of it if the
    // organiser still cannot touch the event.
    const actor = await actorFor({ id: users.organiser, role: "organizer" })
    expect(eventPermissions(actor, adopted).canEdit).toBe(true)

    const untouched = await db.events.findUniqueOrThrow({ where: { id: gone } })
    expect(untouched.organizer_id).toBe(retiredId)
  })

  it("puts back the access a tester broke — role, suspension, membership — and leaves an unchanged password's hash alone", async () => {
    const world = worldFor("repair")
    const { users } = await ensureTestAccounts(db, PASSWORD, world)
    const before = await db.user.findUniqueOrThrow({ where: { id: users.venue } })
    await db.user.update({
      where: { id: users.venue },
      data: { role: "attendee", suspended_at: new Date() },
    })
    await db.organisation_members.deleteMany({ where: { user_id: users.venue } })
    await db.organisation_members.updateMany({ where: { user_id: users.organiser }, data: { role: "staff" } })

    await ensureTestAccounts(db, PASSWORD, world)

    const after = await db.user.findUniqueOrThrow({
      where: { id: users.venue },
      include: { org_memberships: true },
    })
    expect(after.role).toBe("venue_owner")
    expect(after.suspended_at).toBeNull()
    expect(after.org_memberships).toHaveLength(1)
    expect(after.password).toBe(before.password)
    const organiserMembership = await db.organisation_members.findFirstOrThrow({
      where: { user_id: users.organiser },
    })
    expect(organiserMembership.role).toBe("owner")
  })

  it("leaves a suspended organisation suspended — reinstating is the admin screen's job, and it restores the events", async () => {
    const world = worldFor("orgsusp")
    const { orgs } = await ensureTestAccounts(db, PASSWORD, world)
    await db.organisations.update({ where: { id: orgs.events.id }, data: { status: "suspended" } })

    await ensureTestAccounts(db, PASSWORD, world)

    const org = await db.organisations.findUniqueOrThrow({ where: { id: orgs.events.id } })
    expect(org.status).toBe("suspended")
  })

  it("gives seed-qa's other people the same password, without creating or reinstating them", async () => {
    // 2026-09-24: the role accounts moved to Railway's SEED_PASSWORD and the
    // attendees kept the last seed run's — every attendee sign-in was a 401.
    const world = worldFor("personas")
    const [present, absent] = world.personas
    const suspendedAt = new Date("2026-09-20T12:00:00Z")
    await db.user.create({
      data: {
        email: present,
        name: "Seeded attendee",
        role: "attendee",
        password: await bcrypt.hash("the-last-seed-runs-password", 4),
        suspended_at: suspendedAt,
      },
    })

    await ensureTestAccounts(db, PASSWORD, world)

    const after = await db.user.findUniqueOrThrow({ where: { email: present } })
    expect(await bcrypt.compare(PASSWORD, after.password ?? "")).toBe(true)
    // A tester may be mid-way through suspending one on purpose.
    expect(after.suspended_at).toEqual(suspendedAt)
    expect(after.role).toBe("attendee")
    // Making people is seed-qa's job, with the profile that makes them usable.
    expect(await db.user.count({ where: { email: absent } })).toBe(0)
  })

  it("puts the password back on the standing QA attendees that exist, and on nobody else", async () => {
    // 2026-11-29: qa.auditfx.11/.12, written once by seed-audit-fixtures, kept that day's password through a
    // rotation and answered 401 on every device lane.
    const world = worldFor("standing")
    const { startsWith, endsWith } = world.standingAttendees
    const old = await bcrypt.hash("the-fixture-days-password", 4)
    const suspendedAt = new Date("2026-11-20T12:00:00Z")
    const deletedAt = new Date("2026-11-21T12:00:00Z")
    const row = (email: string, extra: Record<string, unknown> = {}) =>
      db.user.create({ data: { email, role: "attendee", password: old, ...extra } })
    const stale = `${startsWith}11${endsWith}`
    const suspended = `${startsWith}12${endsWith}`
    const deleted = `${startsWith}13${endsWith}`
    // Negative controls: a sign-up throwaway with its own password, the namespace on another domain, a non-attendee.
    const throwaway = `${world.standingAttendees.startsWith.replace("qa.auditfx.", "qa.rc.")}1${endsWith}`
    const otherDomain = `${startsWith}14@other.invalid`
    const organiser = `${startsWith}15${endsWith}`
    await row(stale)
    await row(suspended, { suspended_at: suspendedAt })
    await row(deleted, { deletedAt, password: null })
    await row(throwaway)
    await row(otherDomain)
    await row(organiser, { role: "organizer" })
    const before = await db.user.count({ where: { email: { startsWith } } })

    await ensureTestAccounts(db, PASSWORD, world)

    const read = (email: string) => db.user.findUniqueOrThrow({ where: { email } })
    expect(await bcrypt.compare(PASSWORD, (await read(stale)).password ?? "")).toBe(true)
    const afterSuspended = await read(suspended)
    expect(await bcrypt.compare(PASSWORD, afterSuspended.password ?? "")).toBe(true)
    expect(afterSuspended.suspended_at).toEqual(suspendedAt)
    // Deleted on purpose: no credential comes back to it.
    const afterDeleted = await read(deleted)
    expect(afterDeleted.deletedAt).toEqual(deletedAt)
    expect(afterDeleted.password).toBeNull()
    for (const email of [throwaway, otherDomain, organiser]) expect((await read(email)).password).toBe(old)
    // Creates nobody: fixtures are seed-audit-fixtures' to make.
    expect(await db.user.count({ where: { email: { startsWith } } })).toBe(before)
  })

  describe("a staff account that still has the shared password (SCRUM-1415)", () => {
    const chosenAt = new Date("2026-12-01T12:00:00Z")
    const read = (email: string) =>
      db.user.findUniqueOrThrow({
        where: { email },
        select: {
          id: true,
          role: true,
          suspended_at: true,
          deletedAt: true,
          password: true,
          password_changed_at: true,
          mobile_sessions_revoked_at: true,
          mobile_refresh_tokens: { select: { revoked_at: true, revoked_reason: true } },
          push_tokens: { select: { platform: true } },
        },
      })
    /** Somebody signed in on a phone and on the dashboard. */
    const signedIn = async (email: string, password: string, extra: { role?: "app_admin" | "attendee"; password_changed_at?: Date } = {}) => {
      const { id } = await db.user.create({
        data: { email, role: "app_admin", emailVerified: new Date(), password: await bcrypt.hash(password, 4), ...extra },
      })
      await db.push_tokens.create({ data: { user_id: id, token: `ExponentPushToken[${id}]`, platform: "ios" } })
      await db.mobile_refresh_tokens.create({
        data: { user_id: id, token_hash: `hash-${id}`, expires_at: new Date(Date.now() + 86_400_000) },
      })
      return { sub: id, signedInAt: Date.now() }
    }

    it("loses it once, with every session it opened, and is told apart by the password alone", async () => {
      const world = worldFor("staff")
      const [shared, again, own, signedUp, absent] = world.staff
      const [persona] = world.personas
      const guest = `${persona}-guest`
      const { users } = await ensureTestAccounts(db, PASSWORD, world)
      const dashboard = {
        [shared]: await signedIn(shared, PASSWORD),
        // Chose one once; a later deploy put the shared one back over it.
        [again]: await signedIn(again, PASSWORD, { password_changed_at: chosenAt }),
      }
      const kept = [own, signedUp, persona, guest]
      await signedIn(own, "a-password-of-their-own", { password_changed_at: chosenAt })
      // A sign-up stamps nothing, so a missing stamp must not read as "never chose one".
      await signedIn(signedUp, "chosen-when-they-signed-up")
      // Not staff: one keeps the shared password on purpose, the other picked the same words.
      await signedIn(persona, PASSWORD, { role: "attendee" })
      await signedIn(guest, PASSWORD, { role: "attendee" })
      const roleAccounts = () => db.user.findMany({ where: { id: { in: Object.values(users) } }, orderBy: { id: "asc" }, select: { password: true, password_changed_at: true, mobile_sessions_revoked_at: true } })
      const before = { kept: await Promise.all(kept.map(read)), roles: await roleAccounts() }
      const log = jest.spyOn(console, "log").mockImplementation(() => {})

      await ensureTestAccounts(db, PASSWORD, world)

      const printed = log.mock.calls.flat().join("\n")
      log.mockRestore()
      for (const email of [shared, again]) {
        const after = await read(email)
        // Still an admin, neither suspended nor deleted: they come back through a reset mail.
        expect(after).toMatchObject({ role: "app_admin", suspended_at: null, deletedAt: null, password: null, push_tokens: [] })
        expect(after.mobile_refresh_tokens).toEqual([{ revoked_at: after.mobile_sessions_revoked_at, revoked_reason: "password_reset" }])
        expect(after.mobile_sessions_revoked_at).not.toBeNull()
        // The rule every dashboard request goes through, on the row as it now is.
        expect(isRevoked(dashboard[email], await sessionAccount(after.id))).toBe(true)
      }
      expect(await Promise.all(kept.map(read))).toEqual(before.kept)
      expect(await roleAccounts()).toEqual(before.roles)
      expect(await db.user.count({ where: { email: absent } })).toBe(0)
      expect(printed).toContain("cleared on 2 staff account(s); 2 keep a password that does not match it")
      expect(world.staff.filter((email) => printed.includes(email))).toEqual([])

      // The next deploy: one row as it was left, stamp and all; the other with the password they set since.
      await db.user.update({ where: { email: again }, data: { password: await bcrypt.hash("chosen-since", 4), password_changed_at: new Date() } })
      const settled = await Promise.all([shared, again].map(read))
      await ensureTestAccounts(db, PASSWORD, world)
      expect(await Promise.all([shared, again].map(read))).toEqual(settled)
    })

    it("keeps a password set while the step runs, and the sessions opened with it", async () => {
      const world = worldFor("staffrace")
      const [shared] = world.staff
      await signedIn(shared, PASSWORD)
      const { id } = await read(shared)
      const chosen = await bcrypt.hash("chosen-while-it-ran", 4)
      // Between the step's read and its write: they reset it and are signed in on their phone.
      const racing = new Proxy(db, {
        get(target, key) {
          if (key !== "$transaction") return Reflect.get(target, key)
          return async (work: Parameters<typeof db.$transaction>[0]) => {
            await db.user.update({ where: { id }, data: { password: chosen, password_changed_at: chosenAt } })
            return target.$transaction(work)
          }
        },
      })

      await ensureTestAccounts(racing, PASSWORD, world)

      const after = await read(shared)
      expect(after).toMatchObject({ password: chosen, password_changed_at: chosenAt, mobile_sessions_revoked_at: null })
      expect(after.mobile_refresh_tokens).toEqual([{ revoked_at: null, revoked_reason: null }])
      expect(after.push_tokens).toHaveLength(1)
    })

    it("is left alone where the shared password is not set, and on production", async () => {
      const world = worldFor("staffskip")
      const [shared] = world.staff
      await signedIn(shared, PASSWORD)
      const before = await read(shared)

      await expect(ensureTestAccounts(db, "", world)).rejects.toThrow(/SEED_PASSWORD/)
      const saved = process.env.RAILWAY_ENVIRONMENT_NAME
      process.env.RAILWAY_ENVIRONMENT_NAME = "production"
      try {
        await expect(ensureTestAccounts(db, PASSWORD, world)).rejects.toThrow(/REFUSING/)
      } finally {
        if (saved === undefined) delete process.env.RAILWAY_ENVIRONMENT_NAME
        else process.env.RAILWAY_ENVIRONMENT_NAME = saved
      }

      expect(await read(shared)).toEqual(before)
    })

    it("is left alone when a local database has no staff list", async () => {
      const world = worldFor("staffunnamed")
      const [shared] = world.staff
      await signedIn(shared, PASSWORD)
      const before = await read(shared)

      await ensureTestAccounts(db, PASSWORD, { ...world, staff: null })

      expect(await read(shared)).toEqual(before)
    })
  })

  it("moves every account to a new password when the variable changes", async () => {
    const world = worldFor("rotate")
    const { users } = await ensureTestAccounts(db, PASSWORD, world)

    await ensureTestAccounts(db, "a-different-secret-2026", world)

    const user = await db.user.findUniqueOrThrow({ where: { id: users.sponsor } })
    expect(await bcrypt.compare("a-different-secret-2026", user.password ?? "")).toBe(true)
    expect(await bcrypt.compare(PASSWORD, user.password ?? "")).toBe(false)
  })
})
