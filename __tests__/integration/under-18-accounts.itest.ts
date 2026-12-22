/**
 * Accounts known to be under 18 (SCRUM-1169, D-026), on a real database:
 * `--apply` stamps each one once, the 14-day list reads the stamp, and a
 * staff correction sets the birth date, clears the stamp and leaves an audit
 * row. `--apply` then erases each account due through `eraseAccount`, the
 * erasure DELETE /api/mobile/account runs. Ids only: the script prints nothing else.
 */
// Storage answers here as it does when configured; one test makes it fail.
jest.mock("@/lib/tigris", () => ({
  ...jest.requireActual("@/lib/tigris"),
  deleteFile: jest.fn(async () => undefined),
  deletePrefix: jest.fn(async () => 0),
  withdrawFromPublic: jest.fn(async () => undefined),
}))

import type { EraseAccountOptions } from "@/lib/account-erasure"
import * as checkout from "@/lib/checkout"
import { deletePrefix } from "@/lib/tigris"
import {
  applyRun,
  correctBirthDate,
  DELETE_AFTER_DAYS,
  deleteDue,
  dueForDeletion,
  knownMinorsUnstamped,
  stampKnownMinors,
} from "@/scripts/under-18-accounts"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, testId } from "./helpers"

const DAY_MS = 86_400_000
const users: string[] = []
const events: string[] = []
const orgs: string[] = []
let ADMIN = ""
let ADMIN_ID = ""
beforeAll(async () => {
  ADMIN_ID = await makeUser("u18-admin", "app_admin")
  users.push(ADMIN_ID)
  ADMIN = `${ADMIN_ID}@matrixsociallabs.com`
  await db.user.update({ where: { id: ADMIN_ID }, data: { email: ADMIN } })
})
afterAll(async () => {
  await db.deleted_account_records.deleteMany({ where: { user_id: { in: users } } })
  await db.audit_logs.deleteMany({ where: { OR: [{ resource_id: { in: users } }, { user_id: { in: users } }] } })
  await db.profiles.deleteMany({ where: { id: { in: users } } })
  await cleanup(users, events)
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

const yearsAgo = (n: number) => {
  const d = new Date()
  d.setUTCFullYear(d.getUTCFullYear() - n)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
}

type Profile = { onboarded?: boolean; age?: number | null; date_of_birth?: Date | null; under_18_since?: Date | null }
async function person(label: string, profile: Profile) {
  const id = await makeUser(label)
  users.push(id)
  await db.profiles.create({ data: { id, name: label, onboarded: true, ...profile } })
  return id
}
const stampOf = async (id: string) => (await db.profiles.findUniqueOrThrow({ where: { id }, select: { under_18_since: true } })).under_18_since

describe("stamping", () => {
  it("stamps a known age under 18, by birth date or by stored age, and nobody else", async () => {
    const byDob = await person("u18-dob16", { date_of_birth: yearsAgo(16) })
    const byAge = await person("u18-age17", { age: 17 })
    const adult = await person("u18-adult", { date_of_birth: yearsAgo(30) })
    const noAge = await person("u18-noage", {})
    // A stored 17 that a birth date of 25 years ago contradicts is an adult (`ageFrom` reads the date first).
    const grownUp = await person("u18-grown", { age: 17, date_of_birth: yearsAgo(25) })
    const deleted = await person("u18-deleted", { age: 16 })
    await db.user.update({ where: { id: deleted }, data: { deletedAt: new Date() } })

    const now = new Date()
    const ids = await stampKnownMinors(db, now)
    expect(ids).toEqual(expect.arrayContaining([byDob, byAge]))
    for (const id of [adult, noAge, grownUp, deleted]) expect(ids).not.toContain(id)
    expect(await stampOf(byDob)).toEqual(now)
    expect(await stampOf(byAge)).toEqual(now)
    for (const id of [adult, noAge, grownUp, deleted]) expect(await stampOf(id)).toBeNull()
  })

  it.each([
    ["is listed until it begins anywhere", "2026-06-15T09:59:59Z", true],
    ["is not listed from its first hour anywhere", "2026-06-15T10:00:00Z", false],
  ])("somebody whose 18th birthday is 16 June %s (SCRUM-1648)", async (_, at, listed) => {
    const id = await person("u18-birthday", { date_of_birth: new Date("2008-06-16") })
    expect((await knownMinorsUnstamped(db, new Date(at))).includes(id)).toBe(listed)
  })

  it("is idempotent: a second run stamps nobody it stamped, and the first time stands", async () => {
    const teen = await person("u18-twice", { age: 15 })
    const earlier = new Date(Date.now() - 9 * DAY_MS)
    const preStamped = await person("u18-prestamped", { age: 15, under_18_since: earlier })
    const first = new Date(Date.now() - 3 * DAY_MS)
    await stampKnownMinors(db, first)
    const again = await stampKnownMinors(db, new Date())
    expect(again).not.toContain(teen)
    expect(await stampOf(teen)).toEqual(first)
    expect(await stampOf(preStamped)).toEqual(earlier)
    expect(await knownMinorsUnstamped(db, new Date())).not.toContain(teen)
  })

  it("keeps no birth date, orientation or push token for an account it stamps, as the profile PUT does", async () => {
    const teen = await person("u18-clears", { date_of_birth: yearsAgo(16) })
    await db.profiles.update({ where: { id: teen }, data: { orientations: ["queer"], interested_in: ["woman"], show_orientation: true } })
    await db.push_tokens.create({ data: { user_id: teen, token: `ExponentPushToken[${teen}]`, platform: "android" } })
    const adult = await person("u18-clears-adult", { date_of_birth: yearsAgo(30) })
    await db.push_tokens.create({ data: { user_id: adult, token: `ExponentPushToken[${adult}]`, platform: "ios" } })

    expect(await stampKnownMinors(db, new Date())).toContain(teen)

    const row = await db.profiles.findUniqueOrThrow({ where: { id: teen } })
    expect(row.under_18_since).not.toBeNull()
    expect([row.date_of_birth, row.age]).toEqual([null, null])
    expect([row.orientations, row.interested_in, row.show_orientation]).toEqual([[], [], false])
    // Still known to be under 18 by its stamp, so still due 14 days on.
    expect(await dueForDeletion(db, new Date(Date.now() + 15 * DAY_MS))).toContain(teen)
    expect(await db.push_tokens.count({ where: { user_id: teen } })).toBe(0)
    expect((await db.profiles.findUniqueOrThrow({ where: { id: adult } })).date_of_birth).not.toBeNull()
    expect(await db.push_tokens.count({ where: { user_id: adult } })).toBe(1)
    await db.push_tokens.deleteMany({ where: { user_id: adult } })
  })
})

describe("--apply", () => {
  const never = async () => {
    throw new Error("nothing is due in this test")
  }

  it("ends the open check-ins of every stamped account through performCheckout, and nobody else's", async () => {
    const host = await makeUser("u18-host", "organizer")
    users.push(host)
    const eventId = await makeEvent(host)
    events.push(eventId)
    const occurrence = await occurrenceOf(eventId)
    const teen = await person("u18-here", { age: 16 })
    const adult = await person("u18-here-adult", { age: 30 })
    for (const user_id of [teen, adult]) {
      await db.event_check_ins.create({ data: { user_id, event_id: eventId, occurrence_id: occurrence, check_in_time: new Date(), status: "checked_in" } })
    }

    const run = await applyRun(db, new Date(), 1000, never)
    expect(run.stamped).toContain(teen)
    expect(run.checkIns.checkedOut).toContain(teen)
    expect(run.checkIns.checkedOut).not.toContain(adult)
    const status = async (user_id: string) =>
      (await db.event_check_ins.findFirstOrThrow({ where: { user_id, event_id: eventId }, select: { status: true } })).status
    expect(await status(teen)).toBe("checked_out")
    expect(await status(adult)).toBe("checked_in")
    // performCheckout closes the presence session with the check-in: nobody is shown as here.
    expect(await db.presence_sessions.count({ where: { user_id: teen, departed_at: null } })).toBe(0)
  })

  it("a check-out that fails is named and the others still end; a failure after the stamp names what this run stamped", async () => {
    const host = await makeUser("u18-host-fail", "organizer")
    users.push(host)
    const eventId = await makeEvent(host)
    events.push(eventId)
    const occurrence = await occurrenceOf(eventId)
    const [stuck, fine] = [await person("u18-stuck", { age: 16 }), await person("u18-fine", { age: 16 })]
    const rows: { id: string }[] = []
    for (const user_id of [stuck, fine]) {
      rows.push(await db.event_check_ins.create({ data: { user_id, event_id: eventId, occurrence_id: occurrence, check_in_time: new Date(), status: "checked_in" } }))
    }
    const real = checkout.performCheckout
    const spy = jest.spyOn(checkout, "performCheckout").mockImplementation(async (id, ...rest) => {
      if (id === rows[0].id) throw new Error("presence write failed")
      return real(id, ...rest)
    })
    try {
      const run = await applyRun(db, new Date(), 1000, never)
      expect(run.checkIns.failed).toEqual([`${rows[0].id}: presence write failed`])
      expect(run.checkIns.checkedOut).toContain(fine)
      expect(run.stamped).toEqual(expect.arrayContaining([stuck, fine]))
    } finally {
      spy.mockRestore()
    }

    const now = new Date()
    const due = await person("u18-fail-due", { age: 16, under_18_since: new Date(now.getTime() - 20 * DAY_MS) })
    const late = await person("u18-fail-late", { age: 16 })
    try {
      await expect(applyRun(db, now, 1000, async () => Promise.reject(new Error("storage down")))).rejects.toThrow(
        new RegExp(`storage down.*this run stamped: [^;]*${late}`)
      )
    } finally {
      await db.user.update({ where: { id: due }, data: { deletedAt: new Date() } })
    }
  })

  it("never stamps or erases an account with a staff role or an organisation membership, and lists it apart", async () => {
    const organizer = await person("u18-staff-role", { age: 16 })
    await db.user.update({ where: { id: organizer }, data: { role: "organizer" } })
    const member = await person("u18-staff-member", { age: 16 })
    const org = await db.organisations.create({ data: { display_name: testId("u18 org") } })
    orgs.push(org.id)
    await db.organisation_members.create({ data: { org_id: org.id, user_id: member, role: "staff" } })
    const teen = await person("u18-not-staff", { age: 16 })
    // Stamped before it held the role, and due: still not erased here.
    const stampedHost = await person("u18-staff-due", { age: 16, under_18_since: new Date(Date.now() - 20 * DAY_MS) })
    await db.user.update({ where: { id: stampedHost }, data: { role: "venue_owner" } })

    expect(await knownMinorsUnstamped(db, new Date())).not.toEqual(expect.arrayContaining([organizer]))
    expect(await dueForDeletion(db, new Date())).not.toContain(stampedHost)
    const run = await applyRun(db, new Date(), 1000, never)
    expect(run.stamped).toContain(teen)
    expect(run.stamped).not.toContain(organizer)
    expect(run.stamped).not.toContain(member)
    expect(run.notStamped).toEqual(expect.arrayContaining([organizer, member, stampedHost]))
    expect(await stampOf(organizer)).toBeNull()
    expect(await stampOf(member)).toBeNull()
  })

  it("refuses, writing nothing, when it would stamp or erase more than --limit, and runs at exactly the limit", async () => {
    const now = new Date()
    const teen = await person("u18-limit", { age: 16 })
    const atLimit = async () => Math.max((await knownMinorsUnstamped(db, now)).length, (await dueForDeletion(db, now)).length)
    await expect(applyRun(db, now, (await atLimit()) - 1, never)).rejects.toThrow(/over --limit/)
    expect(await stampOf(teen)).toBeNull()

    const due = await person("u18-limit-due", { age: 16, under_18_since: new Date(now.getTime() - 20 * DAY_MS) })
    try {
      await db.profiles.update({ where: { id: teen }, data: { under_18_since: now } })
      const erase = jest.fn(never)
      await expect(applyRun(db, now, 0, erase)).rejects.toThrow(/--limit 0/)
      expect(erase).not.toHaveBeenCalled()
      expect((await db.user.findUniqueOrThrow({ where: { id: due }, select: { deletedAt: true } })).deletedAt).toBeNull()
    } finally {
      await db.user.update({ where: { id: due }, data: { deletedAt: new Date() } })
    }

    const another = await person("u18-limit-again", { age: 16 })
    expect((await applyRun(db, now, await atLimit(), never)).stamped).toContain(another)
  })
})

describe("the deletion list", () => {
  it(`lists an account stamped ${DELETE_AFTER_DAYS} or more days ago, and not one stamped since or deleted`, async () => {
    const now = new Date()
    const due = await person("u18-due", { age: 16, under_18_since: new Date(now.getTime() - DELETE_AFTER_DAYS * DAY_MS) })
    const longDue = await person("u18-longdue", { age: 16, under_18_since: new Date(now.getTime() - 40 * DAY_MS) })
    const notYet = await person("u18-notyet", { age: 16, under_18_since: new Date(now.getTime() - (DELETE_AFTER_DAYS - 1) * DAY_MS) })
    const gone = await person("u18-gone", { under_18_since: new Date(now.getTime() - 40 * DAY_MS) })
    await db.user.update({ where: { id: gone }, data: { deletedAt: now } })

    const ids = await dueForDeletion(db, now)
    expect(ids).toEqual(expect.arrayContaining([due, longDue]))
    expect(ids).not.toContain(notYet)
    expect(ids).not.toContain(gone)
  })
})

describe("a staff correction", () => {
  it("sets the birth date and its age, clears the stamp, and writes an audit row naming who", async () => {
    const stampedAt = new Date(Date.now() - 3 * DAY_MS)
    const id = await person("u18-wrong", { age: 16, under_18_since: stampedAt })
    await correctBirthDate(db, { userId: id, dateOfBirth: "1995-06-15", by: ADMIN.toUpperCase() }, new Date())

    const row = await db.profiles.findUniqueOrThrow({ where: { id }, select: { date_of_birth: true, age: true, under_18_since: true } })
    expect(row.date_of_birth?.toISOString().slice(0, 10)).toBe("1995-06-15")
    expect(row.age).toBeGreaterThanOrEqual(30)
    expect(row.under_18_since).toBeNull()
    expect(await knownMinorsUnstamped(db, new Date())).not.toContain(id)

    const audit = await db.audit_logs.findFirstOrThrow({ where: { resource_id: id, action: "profile.under_18_corrected" } })
    expect(audit.user_id).toBe(ADMIN_ID)
    expect(audit.details).toMatchObject({ stampedAt: stampedAt.toISOString() })
    // The audit row names who and what changed, never the birth date itself.
    expect(JSON.stringify(audit.details)).not.toContain("1995")
  })

  it("refuses a birth date under 18, or not a date, and changes nothing", async () => {
    const stampedAt = new Date()
    const id = await person("u18-still", { age: 16, under_18_since: stampedAt })
    await expect(
      correctBirthDate(db, { userId: id, dateOfBirth: yearsAgo(17).toISOString().slice(0, 10), by: ADMIN }, new Date())
    ).rejects.toThrow(/18 and over/)
    await expect(correctBirthDate(db, { userId: id, dateOfBirth: "1995-02-30", by: ADMIN }, new Date())).rejects.toThrow(
      /real date/
    )
    expect(await stampOf(id)).toEqual(stampedAt)
    expect(await db.audit_logs.count({ where: { resource_id: id } })).toBe(0)
  })

  it("refuses an actor who is not a live app_admin, and changes nothing", async () => {
    const stampedAt = new Date()
    const id = await person("u18-actor", { age: 16, under_18_since: stampedAt })
    await expect(correctBirthDate(db, { userId: id, dateOfBirth: "1995-06-15", by: "nobody@matrixsociallabs.com" }, new Date())).rejects.toThrow(/app_admin/)
    expect(await stampOf(id)).toEqual(stampedAt)
  })

  it("refuses a deleted or unknown account", async () => {
    const id = await person("u18-erased", { under_18_since: new Date() })
    await db.user.update({ where: { id }, data: { deletedAt: new Date() } })
    await expect(correctBirthDate(db, { userId: id, dateOfBirth: "1995-06-15", by: ADMIN }, new Date())).rejects.toThrow(
      /No live account/
    )
    await expect(
      correctBirthDate(db, { userId: "00000000-0000-4000-8000-000000001169", dateOfBirth: "1995-06-15", by: ADMIN }, new Date())
    ).rejects.toThrow(/No live account/)
  })
})

describe("deleting the accounts due", () => {
  // A fake `erase` erases nothing: what a test left due must not be due in the next one.
  afterEach(async () => {
    await db.user.updateMany({ where: { id: { in: users.filter((id) => id !== ADMIN_ID) }, deletedAt: null }, data: { deletedAt: new Date() } })
  })

  it(`erases an account stamped ${DELETE_AFTER_DAYS} or more days ago, as the account deletion does, and not one stamped yesterday`, async () => {
    const now = new Date()
    const due = await person("u18-erase-due", { age: 16, under_18_since: new Date(now.getTime() - 15 * DAY_MS) })
    const recent = await person("u18-erase-recent", { age: 16, under_18_since: new Date(now.getTime() - DAY_MS) })

    const { erased } = await deleteDue(db, now)
    expect(erased).toContain(due)
    expect(erased).not.toContain(recent)

    const deletedAt = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } })).deletedAt
    expect(await deletedAt(due)).not.toBeNull()
    expect(await deletedAt(recent)).toBeNull()
    // The IT Rules r.3(1)(h) record the account deletion writes, and no age fact left on the erased row.
    expect(await db.deleted_account_records.count({ where: { user_id: due } })).toBe(1)
    expect(await db.deleted_account_records.count({ where: { user_id: recent } })).toBe(0)
    expect(await stampOf(due)).toBeNull()
    expect(await stampOf(recent)).not.toBeNull()
    expect(await dueForDeletion(db, now)).not.toContain(due)
  })

  it("an Apple-linked account's revoke is recorded by the time the run returns (no code in a script: not revoked)", async () => {
    const now = new Date()
    const id = await person("u18-apple", { age: 16, under_18_since: new Date(now.getTime() - 15 * DAY_MS) })
    await db.user_oauth_accounts.create({ data: { user_id: id, provider: "apple", provider_id: `apple-${id}` } })

    expect((await deleteDue(db, now)).erased).toContain(id)
    const audit = await db.audit_logs.findFirst({ where: { resource_id: id, action: "account.apple_revoke" } })
    expect(audit?.details).toMatchObject({ outcome: "skipped", reason: "no_code" })
  })

  it("erases oldest stamp first, skips a deleted account, awaits each one's deferred work, and stops at the first failure with the count", async () => {
    const now = new Date()
    const older = await person("u18-order-old", { age: 16, under_18_since: new Date(now.getTime() - 30 * DAY_MS) })
    const newer = await person("u18-order-new", { age: 16, under_18_since: new Date(now.getTime() - 20 * DAY_MS) })
    const gone = await person("u18-order-gone", { age: 16, under_18_since: new Date(now.getTime() - 40 * DAY_MS) })
    await db.user.update({ where: { id: gone }, data: { deletedAt: now } })
    const calls: string[] = []
    let deferredDone = false
    let deferredDoneWhenNewerStarted: boolean | null = null
    const erase = async (id: string, { defer }: EraseAccountOptions) => {
      calls.push(id)
      if (id === newer) {
        deferredDoneWhenNewerStarted = deferredDone
        throw new Error("database down")
      }
      if (id === older) {
        defer(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10))
          deferredDone = true
        })
      }
      return []
    }

    const failure = deleteDue(db, now, erase)
    await expect(failure).rejects.toThrow("database down")
    expect(calls).not.toContain(gone)
    expect(calls.indexOf(older)).toBeLessThan(calls.indexOf(newer))
    expect(deferredDoneWhenNewerStarted).toBe(true)
    // Nothing after the failure ran, and the message says how far the run got.
    expect(calls[calls.length - 1]).toBe(newer)
    await expect(failure).rejects.toThrow(`Erasing ${newer} failed (erased before it: ${calls.slice(0, -1).join(", ")}`)
  })

  it("skips an account whose stamp a staff correction cleared after the run listed it", async () => {
    const now = new Date()
    const first = await person("u18-mid-first", { age: 16, under_18_since: new Date(now.getTime() - 60 * DAY_MS) })
    const corrected = await person("u18-mid-corrected", { age: 16, under_18_since: new Date(now.getTime() - 59 * DAY_MS) })
    const calls: string[] = []
    const erase = async (id: string) => {
      calls.push(id)
      // While the first is erased, staff correct the second's birth date.
      if (id === first) await correctBirthDate(db, { userId: corrected, dateOfBirth: "1995-06-15", by: ADMIN }, new Date())
      return []
    }

    const { erased, skipped } = await deleteDue(db, now, erase)
    expect(calls).toContain(first)
    expect(calls).not.toContain(corrected)
    expect(erased).not.toContain(corrected)
    expect(skipped).toEqual([corrected])
  })

  it("stops when a part of the person's data was not erased, naming the id and the part, and that the account row is erased", async () => {
    const now = new Date()
    const id = await person("u18-storage-fails", { age: 16, under_18_since: new Date(now.getTime() - 70 * DAY_MS) })
    jest.mocked(deletePrefix).mockRejectedValueOnce(new Error("storage down"))

    const failure = deleteDue(db, now)
    await expect(failure).rejects.toThrow(`Erasing ${id} failed`)
    await expect(failure).rejects.toThrow("the account row is erased")
    await expect(failure).rejects.toThrow("not erased: storage profile/")
    expect((await db.user.findUniqueOrThrow({ where: { id }, select: { deletedAt: true } })).deletedAt).not.toBeNull()
  })

  it("stops when an erasure's deferred work fails, naming that id", async () => {
    const now = new Date()
    const id = await person("u18-defer-fails", { age: 16, under_18_since: new Date(now.getTime() - 50 * DAY_MS) })
    const calls: string[] = []
    const erase = async (each: string, { defer }: EraseAccountOptions) => {
      calls.push(each)
      defer(async () => {
        throw new Error("revoke failed")
      })
      return []
    }

    // This fake erases nothing, so the row is not erased and a run after retries it.
    await expect(deleteDue(db, now, erase)).rejects.toThrow(
      `Erasing ${id} failed (erased before it: none; the account row is not erased, a run after retries it): revoke failed`
    )
    expect(calls).toEqual([id])
  })
})
