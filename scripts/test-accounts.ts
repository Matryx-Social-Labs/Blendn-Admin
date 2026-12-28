import { PrismaClient, type Prisma, type organisations, type user_role } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import bcrypt from "bcryptjs"
import { z } from "zod"
import { checkPassword } from "../lib/password"
import { realEventsWhere } from "../lib/event-kind"
import { savedStagingUrl } from "./qa"
import { CROWD_DOMAIN } from "./seed-blr-crowd"

/**
 * The four accounts people sign in as to look at the dashboard.
 *
 *   admin@blendn.app  organizer@blendn.app  venue.owner@blendn.app  sponsor@blendn.app
 *
 * One per role, all with one password: `SEED_PASSWORD` on Railway staging.
 *
 * ## Written on every staging deploy
 *
 * staging's pre-deploy step (`.railway/railway.ts`) runs this after the migrations. It runs
 * inside Railway's network, so it never meets the internal hostname that
 * `railway run` hands a laptop, and changing the variable is the whole of a
 * password rotation — Railway redeploys and this re-asserts it: on these four,
 * on `seed-qa`'s other people (`SEED_PERSONAS`) and on the standing QA
 * attendees that exist (`STANDING_QA_ATTENDEES`), the password only on those two.
 *
 * Before this, the password existed only on the command line of whoever last
 * ran `seed-qa`. On 2026-09-22 a run without it gave every account a random
 * one, and testers were locked out for ~27 hours before anyone noticed.
 *
 * A role is not access — see the header of `seed-qa.ts` — so this seeds the
 * memberships too: an organiser without one signs in to an empty dashboard that
 * looks exactly like a bug.
 *
 * ## Staging, or a database on this machine — nothing else
 *
 * `environmentRefusal` is an allow-list, checked inside `ensureTestAccounts`
 * so every caller gets it — the deploy step, `seed-qa` and `prisma/seed.ts`.
 * Staging is Railway's private host in a deploy, and by hand the address
 * `npm run -s qa bootstrap` saved on this machine.
 * A shared-password app_admin on production reads every real user's data, and
 * a deny-list of the name "production" let through both an environment renamed
 * out from under it and a production URL pasted into a laptop shell.
 *
 * ## What a run puts back, and what it does not
 *
 * Access: the role, a suspension, a deletion, the membership, the password.
 * Not names or profile fields — a tester editing those is testing the editor.
 * And the accounts are found by address, so an account whose email is changed
 * in the dashboard is left where it is and a fresh one is made at the address.
 * Access is organisation-shaped, so the fresh one sees the same events.
 *
 * ## The personas were renamed, not recreated
 *
 * These are the people `seed-qa` has always seeded, under role addresses
 * instead of their own. `formerly` renames the row in place, so the id — and
 * every event, venue, claim and audit row pointing at it — stays where it was.
 */

type AccountKey = "admin" | "organiser" | "venue" | "sponsor" | "organiserPro" | "venuePro"
type OrgKey = "events" | "venues" | "brands"

export interface TestAccount {
  key: AccountKey
  email: string
  /** The persona's address before it moved to a role address. */
  formerly: string
  name: string
  role: user_role
  org: OrgKey | null
  note: string
}

export const TEST_ACCOUNTS: readonly TestAccount[] = [
  {
    key: "admin",
    email: "admin@blendn.app",
    formerly: "priya.menon@blendn.app",
    name: "Priya Menon",
    role: "app_admin",
    org: null,
    note: "Sees everything. eventPermissions short-circuits before org checks.",
  },
  {
    key: "organiser",
    email: "organizer@blendn.app",
    formerly: "arjun.rao@blendn.app",
    name: "Arjun Rao",
    role: "organizer",
    org: "events",
    note: "Member of the org that RUNS the events. May edit and operate them.",
  },
  {
    key: "venue",
    email: "venue.owner@blendn.app",
    formerly: "fatima.sheikh@blendn.app",
    name: "Fatima Sheikh",
    role: "venue_owner",
    org: "venues",
    note: "Member of the org that OWNS the buildings. May operate, must NOT edit.",
  },
  {
    key: "sponsor",
    email: "sponsor@blendn.app",
    formerly: "meera.iyer@blendn.app",
    name: "Meera Iyer",
    role: "sponsor",
    org: "brands",
    note: "Member of the org that BUYS placements. Brand, placements, charges.",
  },
]

export const TEST_ORG_NAMES: Record<OrgKey, string> = {
  events: "Nightshift Collective",
  venues: "Indiranagar Hospitality Group",
  brands: "Blue Tokai Coffee Roasters",
}

/**
 * Test accounts from earlier seeds that the role accounts replace. Suspended,
 * not deleted — deleting a user cascades through other people's history — and
 * any live event they still own moves to the organiser.
 *
 * Disposable, like `RETIRED_SLUGS` in `seed-qa.ts`: once no environment has
 * these rows, the list can go.
 */
export const RETIRED_TEST_ACCOUNTS: readonly string[] = [
  "qa-admin@blendn.app",
  "qa-organiser@blendn.app",
  "qa-venue@blendn.app",
  "qa-outsider@blendn.app",
  "john@test.com",
  "jane@test.com",
  "mike@test.com",
  "sarah@test.com",
  "alex@test.com",
  "roomseed-organiser@blendn.invalid",
]

/**
 * `seed-qa`'s other people, who share the role accounts' password: the no-org
 * organiser (the negative control), the shell's personas and the attendees.
 *
 * #402 re-asserted only the four role accounts on deploy, so once
 * SEED_PASSWORD moved to Railway these kept whatever the last `seed:qa` run
 * gave them — every attendee sign-in in the testing programme answered 401
 * (2026-09-24). Kept in step with `seed-qa.ts` by
 * `__tests__/seed-personas-listed.test.ts`. `appreview@` is not here on
 * purpose: the App Store reviewer's password is its own.
 */
export const SEED_PERSONAS: readonly string[] = [
  "daniel.weber@blendn.app",
  "ananya.b@blendn.app",
  "rohan.d@blendn.app",
  "kavya.n@blendn.app",
  "imran.q@blendn.app",
  "sneha.p@blendn.app",
  "vikram.s@blendn.app",
  "teen.tester@blendn.app",
  "rhea.kapoor@blendn.app",
  // The dashboard shell's personas (step 14): several orgs, a suspended one, a
  // second venue owner.
  "ishaan.multi@blendn.app",
  "tara.suspended@blendn.app",
  "omar.suspended@blendn.app",
  "kabir.venue@blendn.app",
]

/** Why `piece` of the staff list is not a staff account's address, or null when it is. */
function pieceProblem(piece: string): string | null {
  if (!piece) return "is empty"
  if (!z.string().email().safeParse(piece).success) return "is not an address"
  const keepsPassword =
    TEST_ACCOUNTS.some((a) => a.email === piece) ||
    SEED_PERSONAS.includes(piece) ||
    (piece.startsWith(STANDING_QA_ATTENDEES.startsWith) && piece.endsWith(STANDING_QA_ATTENDEES.endsWith))
  return keepsPassword ? "is an account that keeps the shared password" : null
}

let staffUnknownReported = false

/**
 * Staff members' own accounts, which `seed-qa` made until SCRUM-1415, from `STAFF_ACCOUNT_EMAILS` (addresses
 * separated by commas). No seed writes them now: the deploy step takes the shared password off them, and they set
 * their own through "Forgot password". Still in the QA set below, so a night the seeds once put them on does not
 * read as a real guest's.
 *
 * A list that is missing or does not read whole is never "nobody". It throws, saying which piece and never what it
 * holds; on a local database it is `null`, not known, and one line. Every entry point asks before its first query.
 *
 * Disposable, like `RETIRED_TEST_ACCOUNTS`.
 */
export function staffAccounts(env: Env = process.env): string[] | null {
  const pieces = (env.STAFF_ACCOUNT_EMAILS ?? "").split(",").map((piece) => piece.trim().toLowerCase())
  const at = pieces.findIndex((piece) => pieceProblem(piece) !== null)
  if (at === -1) return pieces

  const problem = env.STAFF_ACCOUNT_EMAILS?.trim() ? `piece ${at + 1} ${pieceProblem(pieces[at])}` : "it is not set"
  const message = `STAFF_ACCOUNT_EMAILS does not list the staff accounts: ${problem}.`
  if (env.RAILWAY_ENVIRONMENT_NAME || environmentRefusal(env)) {
    throw new Error(`REFUSING: ${message} Set every address, separated by commas; staging's value is on its Railway service.`)
  }
  if (!staffUnknownReported) {
    staffUnknownReported = true
    // Out of the QA set they count as real people, so a reset spares more than it would with the list, never less.
    console.log(`  ${message} Staff accounts are left alone and count as real people.`)
  }
  return null
}

/**
 * The standing QA attendees: `seed-audit-fixtures.ts` writes `qa.auditfx.N@blendn.app` once, with the seed
 * password of that day, and the device lanes sign in as them. Re-asserted here like the personas, by prefix so a
 * fixture added later is covered too, or the first rotation locks it out (SCRUM-1547: .11 and .12 answered 401 on
 * 2026-11-29). Not every `qa.*`: sign-up throwaways carry their own passwords.
 */
export const STANDING_QA_ATTENDEES = { startsWith: "qa.auditfx.", endsWith: "@blendn.app" } as const

/** The QA set: the accounts above and the seeds' crowd (`*crowd.blendn.invalid`, every city's). The only rows a seed resets. */
export const qaAccountWhere = () =>
  ({
    OR: [
      { email: { in: [...TEST_ACCOUNTS.map((a) => a.email), ...SEED_PERSONAS, ...(staffAccounts() ?? []), ...RETIRED_TEST_ACCOUNTS] } },
      { email: { endsWith: CROWD_DOMAIN } },
      { AND: [{ email: { startsWith: STANDING_QA_ATTENDEES.startsWith } }, { email: { endsWith: STANDING_QA_ATTENDEES.endsWith } }] },
    ],
  }) satisfies Prisma.UserWhereInput

/**
 * A real person: any account outside the QA set. What a seed must never soft-delete a night under, push to, or reset
 * (D-063, D-077). A sign-up throwaway or the App Store reviewer counts as real, so the seed errs towards keeping.
 */
export const realPersonWhere = () => ({ NOT: qaAccountWhere() }) satisfies Prisma.UserWhereInput

export interface TestAccountsWorld {
  accounts: readonly TestAccount[]
  orgNames: Record<OrgKey, string>
  retired: readonly string[]
  personas: readonly string[]
  standingAttendees: { startsWith: string; endsWith: string }
  /** `null`: not known (`staffAccounts`), so nothing is asked about them. */
  staff: readonly string[] | null
}

export const WORLD: TestAccountsWorld = {
  accounts: TEST_ACCOUNTS,
  orgNames: TEST_ORG_NAMES,
  retired: RETIRED_TEST_ACCOUNTS,
  personas: SEED_PERSONAS,
  standingAttendees: STANDING_QA_ATTENDEES,
  // Read when it is asked for: a script that only imports this file needs no list.
  get staff() {
    return staffAccounts()
  },
}

/** Same cost as `create-dashboard-user.ts` and `seed-qa.ts`. */
const HASH_COST = 12

type Env = Record<string, string | undefined>

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"])
/** One host on Railway's private network. Each environment has its own, so under the name `staging` it is staging's. */
const RAILWAY_PRIVATE_HOST = /^[\w-]+\.railway\.internal$/

/** Every host the URL names: its own and each `?host=`. */
export function hostOf(url: string | undefined): string {
  try {
    const { hostname, searchParams } = new URL(url ?? "")
    return [hostname, ...searchParams.getAll("host")].join(", ")
  } catch {
    return "(unparseable DATABASE_URL)"
  }
}

/** Why this is not a database URL to ask about, or null when it is. */
export function urlRefusal(url: string | undefined): string | null {
  return /^postgres(ql)?:\/\//.test(url ?? "") ? null : "DATABASE_URL must be a postgres:// or postgresql:// URL."
}

/** Why this database must not get the accounts, or null when it may. */
export function environmentRefusal(env: Env): string | null {
  const badUrl = urlRefusal(env.DATABASE_URL)
  if (badUrl) return badUrl
  const name = env.RAILWAY_ENVIRONMENT_NAME
  const host = hostOf(env.DATABASE_URL)
  if ((!name || name === "staging") && LOCAL_HOSTS.has(host)) return null
  if (name === "staging") {
    if (RAILWAY_PRIVATE_HOST.test(host) || env.DATABASE_URL === savedStagingUrl()) return null
    return `${host} is not the staging database saved on this machine. Run \`npm run -s qa bootstrap\` again and take DATABASE_URL from the file it writes.`
  }
  return (
    `${name ? `Railway environment "${name}"` : host} is neither staging nor a local database. ` +
    "For staging, set RAILWAY_ENVIRONMENT_NAME=staging and the DATABASE_URL that `npm run -s qa bootstrap` saved. For a local database, leave RAILWAY_ENVIRONMENT_NAME unset and set a DATABASE_URL that names this machine and no other host."
  )
}

/**
 * Why the pre-deploy step should write nothing, or null to go ahead. In this order: an environment that is not its own
 * is skipped without reading the staff list; staging without that list throws, whatever the password; then the password.
 */
export function skipReason(env: Env): string | null {
  const refusal = environmentRefusal(env)
  if (refusal) return refusal
  staffAccounts(env)
  return env.SEED_PASSWORD?.trim() ? null : "SEED_PASSWORD is not set"
}

/**
 * Create or repair the role accounts. Idempotent; the password is rehashed
 * only when it changed.
 *
 * Throws on a password the product's own rule would refuse, before writing
 * anything. On Railway that fails the deploy, which is louder and better than
 * an account nobody can sign in to.
 */
export async function ensureTestAccounts(
  db: PrismaClient,
  password: string,
  world: TestAccountsWorld = WORLD
): Promise<{ users: Record<AccountKey, string>; orgs: Record<OrgKey, organisations> }> {
  const refusal = environmentRefusal(process.env)
  if (refusal) throw new Error(`REFUSING to write test accounts: ${refusal}`)
  // Asked here, before the first write: it throws when the list is missing.
  const { staff } = world

  for (const account of world.accounts) {
    const check = checkPassword(password, account.email)
    if (!check.ok) throw new Error(`SEED_PASSWORD refused for ${account.email}: ${check.message}`)
  }

  const orgs = {
    events: await upsertOrg(db, world.orgNames.events),
    venues: await upsertOrg(db, world.orgNames.venues),
    brands: await upsertOrg(db, world.orgNames.brands),
  }

  const users = {} as Record<AccountKey, string>
  for (const account of world.accounts) {
    await renameFormer(db, account)
    users[account.key] = await upsertAccount(db, account, password)

    await db.profiles.upsert({
      where: { id: users[account.key] },
      update: {},
      /*
       * An age, because the mobile side needs one and age gating cannot be
       * tested without a viewer whose age is known. 30 clears every `min_age`
       * the seed uses.
       */
      create: { id: users[account.key], name: account.name, age: 30 },
    })

    if (account.org) {
      const orgId = orgs[account.org].id
      await db.organisation_members.upsert({
        where: { org_id_user_id: { org_id: orgId, user_id: users[account.key] } },
        update: { role: "owner" },
        create: { org_id: orgId, user_id: users[account.key], role: "owner", is_primary_contact: true },
      })
    }
  }

  await retire(db, world.retired, users.organiser, orgs.events.id)
  await reassertPersonaPasswords(db, world, password)
  if (staff) await clearSharedStaffPasswords(db, staff, password)

  return { users, orgs }
}

/**
 * The password, and nothing else, on the personas and the standing QA
 * attendees. Never created here — that is `seed-qa`'s and
 * `seed-audit-fixtures`' job, with the profile and interests that make an
 * attendee usable — and never unsuspended or un-banned: a tester may be
 * halfway through doing that to one on purpose. A standing attendee somebody
 * deleted gets no password back.
 */
async function reassertPersonaPasswords(db: PrismaClient, world: TestAccountsWorld, password: string) {
  const people = await db.user.findMany({
    where: {
      OR: [
        { email: { in: [...world.personas] } },
        { email: world.standingAttendees, role: "attendee", deletedAt: null },
      ],
    },
    select: { id: true, password: true },
  })
  const stale: string[] = []
  for (const person of people) {
    if (!person.password || !(await bcrypt.compare(password, person.password))) stale.push(person.id)
  }
  if (stale.length === 0) return
  await db.user.updateMany({
    where: { id: { in: stale } },
    data: { password: await bcrypt.hash(password, HASH_COST) },
  })
  console.log(`  password re-asserted on ${stale.length} seed persona(s) and standing QA attendee(s)`)
}

/**
 * The shared password, taken off a staff account that still has it, and the
 * sessions it opened ended (a live socket goes with the server this deploy
 * replaces). Matched on the stored hash alone, so one they set themselves stays,
 * and a second run finds nothing. It must have run on one deploy before
 * SEED_PASSWORD next changes, or it matches nothing.
 */
async function clearSharedStaffPasswords(db: PrismaClient, emails: readonly string[], password: string) {
  const staff = await db.user.findMany({
    where: { email: { in: [...emails] }, password: { not: null } },
    select: { id: true, password: true },
  })
  let cleared = 0
  for (const { id, password: hash } of staff) {
    if (!hash || !(await bcrypt.compare(password, hash))) continue
    // Loaded only when there is one to clear: it brings the socket server's modules with it.
    const { endPhoneSessions } = await import("../lib/session-end")
    const claimed = await db.$transaction(async (tx) => {
      // By the hash again, and first: a password they set since the read above stays, and so do its sessions.
      const { count } = await tx.user.updateMany({ where: { id, password: hash }, data: { password: null } })
      if (count === 0) return false
      const { at } = await endPhoneSessions(tx, id, "password_reset")
      // What ends the dashboard sessions.
      await tx.user.update({ where: { id }, data: { password_changed_at: at } })
      return true
    })
    if (claimed) cleared++
  }
  if (staff.length === 0) return
  console.log(`  shared password cleared on ${cleared} staff account(s); ${staff.length - cleared} keep a password that does not match it`)
}

async function renameFormer(db: PrismaClient, account: TestAccount) {
  const [former, current] = await Promise.all([
    db.user.findUnique({ where: { email: account.formerly }, select: { id: true } }),
    db.user.findUnique({ where: { email: account.email }, select: { id: true } }),
  ])
  if (!former) return
  if (current) {
    console.log(`  !  ${account.formerly} and ${account.email} both exist — left both alone`)
    return
  }
  await db.user.update({ where: { id: former.id }, data: { email: account.email } })
  console.log(`  renamed ${account.formerly} → ${account.email}`)
}

export async function upsertAccount(db: PrismaClient, account: TestAccount, password: string) {
  const existing = await db.user.findUnique({
    where: { email: account.email },
    select: { id: true, password: true, emailVerified: true },
  })

  /*
   * Verified, or `linkVerifiedOAuthIdentity` treats the password account as a
   * squatter: a Google sign-in with the same address takes it over and nulls
   * the password. See `seed-review-account.ts`.
   */
  if (!existing) {
    const created = await db.user.create({
      data: {
        email: account.email,
        name: account.name,
        password: await bcrypt.hash(password, HASH_COST),
        role: account.role,
        emailVerified: new Date(),
      },
      select: { id: true },
    })
    return created.id
  }

  const unchanged = existing.password ? await bcrypt.compare(password, existing.password) : false
  await db.user.update({
    where: { id: existing.id },
    data: {
      role: account.role,
      deletedAt: null,
      suspended_at: null,
      suspended_by: null,
      suspension_reason: null,
      ...(!unchanged && { password: await bcrypt.hash(password, HASH_COST) }),
      ...(!existing.emailVerified && { emailVerified: new Date() }),
    },
  })
  return existing.id
}

async function retire(db: PrismaClient, emails: readonly string[], organiserId: string, orgId: string) {
  const retired = await db.user.findMany({ where: { email: { in: [...emails] } }, select: { id: true } })
  if (retired.length === 0) return
  const ids = retired.map((u) => u.id)

  const suspended = await db.user.updateMany({
    where: { id: { in: ids }, suspended_at: null },
    data: {
      suspended_at: new Date(),
      suspension_reason: "Retired test account, replaced by the role accounts in scripts/test-accounts.ts",
    },
  })
  const adopted = await db.events.updateMany({
    where: { organizer_id: { in: ids }, deleted_at: null, ...realEventsWhere },
    // The suspension memory belonged to the old organisation. Carried over, a
    // later reinstate of this one would republish an event it never had.
    data: { organizer_id: organiserId, organizer_org_id: orgId, pre_suspension_status: null, updated_at: new Date() },
  })
  if (suspended.count || adopted.count) {
    console.log(`  retired ${suspended.count} old test account(s), moved ${adopted.count} live event(s) to the organiser`)
  }
}

/**
 * Created verified; an existing one is left as it is. Flipping a suspended org
 * back to verified here would leave its events in the drafts the suspension
 * parked them in — `setOrganisationStatus` is the path that restores both.
 */
export async function upsertOrg(db: PrismaClient, displayName: string) {
  const existing = await db.organisations.findFirst({ where: { display_name: displayName } })
  if (existing) return existing
  return db.organisations.create({
    data: { display_name: displayName, kind: "company", status: "verified", verified_at: new Date() },
  })
}

/* -------------------------------------------------------------------------- */

async function main() {
  console.log(
    `test accounts → ${hostOf(process.env.DATABASE_URL)} (${process.env.RAILWAY_ENVIRONMENT_NAME ?? "no Railway environment"})`
  )

  const skip = skipReason(process.env)
  if (skip) {
    console.log(`  skipped: ${skip}`)
    return
  }

  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) })
  try {
    await ensureTestAccounts(db, process.env.SEED_PASSWORD?.trim() ?? "")
    // The addresses, never the password: this prints into Railway's deploy log.
    for (const a of TEST_ACCOUNTS) console.log(`  ${a.role.padEnd(12)} ${a.email}`)
    /*
     * The paid-plan personas (SCRUM-561). After the role accounts, and loud but
     * not fatal: a history seed that fails must not stop a deploy the way a
     * password nobody can sign in with should.
     */
    try {
      const { ensureProPersonas, PRO_ACCOUNTS } = await import("./seed-pro-personas")
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out after 60 s")), 60_000).unref())
      await Promise.race([ensureProPersonas(db, process.env.SEED_PASSWORD?.trim() ?? ""), timeout])
      for (const a of PRO_ACCOUNTS) console.log(`  ${a.role.padEnd(12)} ${a.email}`)
    } catch (error) {
      // The name and code only: a Prisma message can echo the arguments, and a create carries a password hash.
      const code = (error as { code?: string }).code
      console.error(`PRO PERSONAS FAILED (deploy continues): ${error instanceof Error ? error.name : "error"}${code ? ` ${code}` : ""}`)
    }
  } finally {
    await db.$disconnect()
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error("FAILED:", error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
