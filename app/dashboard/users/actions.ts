"use server"

import { Refusal } from "@/lib/refusal"
import { logger } from "@/lib/logger"
import { db } from "@/lib/db"
import { locationToStore, storedCity } from "@/lib/location"
import { revalidatePath } from "next/cache"
import { requireAdmin } from "@/lib/current-user"
import { auditInTx } from "@/lib/audit-log"
import { COMPANY, isStaffEmail } from "@/lib/company"
import { ageFrom } from "@/lib/age"
import { user_role } from "@prisma/client"
import { enumFrom } from "@/lib/decision"
import { SYSTEM_USER_ID } from "@/lib/event-kind"
import { activeMembership } from "@/lib/org-membership"

export interface UserWithProfile {
  id: string
  name: string | null
  email: string
  emailVerified: Date | null
  image: string | null
  role: user_role
  createdAt: Date
  updatedAt: Date
  /** Set by the mobile account route's scrub-and-keep erasure; never unset. */
  deletedAt: Date | null
  suspended_at: Date | null
  profile: {
    id: string
    phone: string | null
    /**
     * Derived — `ageFrom(profile)`, the number the product enforces — never
     * the stored column. `profiles.age` is what was typed at sign-up; once a
     * birth date exists it is ignored everywhere else, and this screen showed
     * it anyway: an admin set it to 17, the list said "17 years old", and the
     * product still admitted her to an 18+ event (SCRUM-131).
     */
    age: number | null
    /** True when a birth date decides the age — the Age field is then read-only. */
    ageFromBirthDate: boolean
    location: string | null
    onboarded: boolean
    created_at: Date
  } | null
  /**
   * The structured graph, not `profiles.interests`.
   *
   * Two columns have carried this name. `profiles.interests` is free text and
   * is read by nothing the product does — matching ranks on `user_interests`,
   * and the app has written only that since the edit-profile screen was fixed.
   * So the free-text column froze at whatever a pre-change client last wrote.
   *
   * Measured on staging the day this changed: 37 profiles had a non-empty
   * free-text column, 30 had a real graph, and **one** had both. This screen
   * was rendering a dash for 29 people who have interests and a list for 36
   * whose list matching cannot see.
   *
   * Top-level rather than under `profile`, matching the mobile payload, where
   * the same split exists and the same naming caused the same bug in the
   * client (`edit-profile.tsx` used to write the wrong one).
   */
  interests: string[]
  _count: {
    organized_events: number
    event_check_ins: number
    event_favorites: number
  }
}

export async function getUsers(
  search?: string,
  status?: string,
  limit: number = 50,
  offset: number = 0
): Promise<{ users: UserWithProfile[]; total: number }> {
  try {
    await requireAdmin()

    /*
     * ANDed clauses, because two of them are ORs. `search` and `not-onboarded`
     * each used to assign `where.OR`, so the second silently replaced the
     * first and a search combined with that filter searched nothing.
     */
    const clauses: Record<string, unknown>[] = []

    if (search) {
      clauses.push({
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { email: { contains: search, mode: "insensitive" } },
          {
            profile: {
              phone: { contains: search, mode: "insensitive" },
            },
          },
        ],
      })
    }

    /*
     * Deleted accounts are out of the list unless asked for. Erasure keeps the
     * row (see the note above `updateUser`), so without this an admin looking
     * for "who is on the platform" sees a person who is not, and could open the
     * edit dialog on them.
     */
    if (status === "deleted") {
      clauses.push({ deletedAt: { not: null } })
    } else {
      clauses.push({ deletedAt: null })
    }
    // The owner of every venue day is not somebody on the platform.
    clauses.push({ id: { not: SYSTEM_USER_ID } })

    if (status === "onboarded") {
      clauses.push({ profile: { onboarded: true } })
    } else if (status === "not-onboarded") {
      clauses.push({
        OR: [{ profile: { is: null } }, { profile: { onboarded: false } }],
      })
    } else if (status === "verified") {
      clauses.push({ emailVerified: { not: null } })
    } else if (status === "unverified") {
      clauses.push({ emailVerified: null })
    } else if (status === "suspended") {
      clauses.push({ suspended_at: { not: null } })
    }

    const where = { AND: clauses }

    const [users, total] = await Promise.all([
      db.user.findMany({
        where,
        take: limit,
        skip: offset,
        orderBy: { createdAt: "desc" },
        /*
         * Exactly `UserWithProfile`, by `select`. An `include` returned every
         * scalar on User -- `password`, `suspension_reason` -- into the RSC
         * payload of a page that renders neither (audit 2026-10-24, WEB M2).
         */
        select: {
          id: true,
          name: true,
          email: true,
          emailVerified: true,
          image: true,
          role: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
          suspended_at: true,
          profile: {
            select: {
              id: true,
              phone: true,
              age: true,
              date_of_birth: true,
              location: true,
              onboarded: true,
              created_at: true,
            },
          },
          user_interests: { select: { category: { select: { name: true } } } },
        },
      }),
      db.user.count({ where }),
    ])

    /*
     * The three tallies the table shows, grouped over this page's people. As a
     * relation `_count` each was a join over the whole child table (and
     * `chat_messages`, which nothing rendered, the biggest table there is).
     */
    const ids = users.map((user) => user.id)
    const [organized, checkIns, favourites] = await Promise.all([
      // any-kind: an account's organised events as the old relation `_count` counted them, venue days included
      db.events.groupBy({ by: ["organizer_id"], where: { organizer_id: { in: ids } }, _count: { _all: true } }),
      db.event_check_ins.groupBy({ by: ["user_id"], where: { user_id: { in: ids } }, _count: { _all: true } }),
      db.event_favorites.groupBy({ by: ["user_id"], where: { user_id: { in: ids } }, _count: { _all: true } }),
    ])
    const organizedBy = new Map(organized.map((r) => [r.organizer_id, r._count._all]))
    const checkInsBy = new Map(checkIns.map((r) => [r.user_id, r._count._all]))
    const favouritesBy = new Map(favourites.map((r) => [r.user_id, r._count._all]))

    const shaped = users.map((user) => ({
      ...user,
      _count: {
        organized_events: organizedBy.get(user.id) ?? 0,
        event_check_ins: checkInsBy.get(user.id) ?? 0,
        event_favorites: favouritesBy.get(user.id) ?? 0,
      },
      // The birth date itself never leaves the server (lib/age.ts); the
      // browser gets the derived number and whether a date decided it.
      profile: user.profile
        ? {
            ...user.profile,
            // The stored city, or none while it is still coordinates: a list never geocodes (SCRUM-1229).
            location: storedCity(user.profile.location),
            date_of_birth: undefined,
            age: ageFrom(user.profile),
            ageFromBirthDate: user.profile.date_of_birth != null,
          }
        : null,
      interests: user.user_interests.map((ui) => ui.category.name),
    }))

    return { users: shaped as unknown as UserWithProfile[], total }
  } catch (error) {
    logger.error("Error fetching users", { error: error instanceof Error ? error.message : String(error) })
    throw new Refusal("Failed to fetch users")
  }
}

export async function updateUser(
  id: string,
  data: {
    name?: string
    email?: string
    profile?: {
      phone?: string | null
      age?: number | null
      location?: string | null
      interests?: string[]
      onboarded?: boolean
    }
  }
) {
  try {
    const admin = await requireAdmin()

    // Read before the write, so the audit row carries what changed rather
    // than only what was sent.
    const before = await db.user.findUnique({
      where: { id, deletedAt: null },
      select: {
        name: true,
        email: true,
        role: true,
        profile: { select: { phone: true, age: true, date_of_birth: true, location: true, onboarded: true } },
      },
    })
    // Its address is the one thing that keeps anybody from signing in as it.
    if (!before || id === SYSTEM_USER_ID) throw new Refusal("User not found")

    /*
     * Undefined leaves the column alone: when nothing was sent, when the
     * coordinates could not be geocoded, and when what was sent is what the
     * list showed. The dialog sends every field back, and a location still
     * stored as coordinates lists as empty (`storedCity`), so without the last
     * case editing only the phone erased it (SCRUM-1229 review).
     */
    const sentLocation = data.profile?.location
    const normalizedLocation =
      sentLocation !== undefined && (sentLocation?.trim() || null) === storedCity(before.profile?.location)
        ? undefined
        : await locationToStore(sentLocation)

    // Stored the way sign-in looks it up (lib/auth.ts): a capital letter typed here locked the person out.
    const email = data.email?.trim().toLowerCase()
    /*
     * An email change followed by a password reset is a takeover of the
     * account (SCRUM-1235). An admin's address is never changed here, and no
     * address is moved onto the company domain, which is what makes an account
     * eligible for admin (`updateUserRole`). Compared with the stored address
     * normalised too, so a legacy row with a capital is re-saved lowercase, not refused.
     */
    if (email !== undefined && email !== before.email.trim().toLowerCase()) {
      if (before.role === "app_admin") {
        throw new Refusal("An admin's email can't be changed from the dashboard. Create a new account for the new address.")
      }
      if (isStaffEmail(email)) {
        throw new Refusal(`A @${COMPANY.staffEmailDomain} address can't be set from the dashboard. Create the company account instead.`)
      }
    }

    /*
     * Age is typed at sign-up and superseded by the birth date the moment one
     * exists (`ageFrom`, lib/age.ts). Writing the column then would change a
     * number nothing reads while the screen showed it as if it mattered —
     * exactly what SCRUM-131 found. Refuse it rather than pretend.
     */
    if (
      data.profile?.age !== undefined &&
      before.profile?.date_of_birth &&
      data.profile.age !== before.profile.age
    ) {
      throw new Refusal("Their age comes from their birth date and cannot be edited here.")
    }

    const updateData: Record<string, unknown> = {}
    if (data.name !== undefined) updateData.name = data.name
    if (email !== undefined) updateData.email = email

    if (data.profile) {
      updateData.profile = {
        upsert: {
          /*
           * Every optional field is a conditional spread. The dialog sends
           * them all, but a caller that sends a partial edit — the age is now
           * omitted when a birth date decides it, and a test drove exactly
           * that — made this an explicit `undefined`, which is a runtime
           * error under strictUndefinedChecks: the seventh instance of the
           * class in this codebase, on the line below a comment about the
           * sixth.
           */
          create: {
            ...(data.profile.phone !== undefined && { phone: data.profile.phone }),
            ...(data.profile.age !== undefined && { age: data.profile.age }),
            ...(normalizedLocation !== undefined && { location: normalizedLocation }),
            interests: data.profile.interests || [],
            onboarded: data.profile.onboarded ?? false,
          },
          update: {
            ...(data.profile.phone !== undefined && { phone: data.profile.phone }),
            ...(data.profile.age !== undefined && { age: data.profile.age }),
            ...(normalizedLocation !== undefined && { location: normalizedLocation }),
            /*
             * Conditional, because the only caller never sends it.
             *
             * The Edit User dialog collects name, email, phone, age, location
             * and onboarded — not interests — so this expression was always
             * `undefined`, and under `strictUndefinedChecks` that is a runtime
             * error rather than "leave the column alone". Every admin edit of
             * a user with an existing profile row returned 500 and the toast
             * read "Failed to update user".
             *
             * Sixth instance of this class, and the first the shorthand
             * ratchet could not see: it scans literal `data: {` blocks and
             * this write is assembled in `updateData` first.
             */
            ...(data.profile.interests !== undefined && { interests: data.profile.interests }),
            ...(data.profile.onboarded !== undefined && { onboarded: data.profile.onboarded }),
          },
        },
      }
    }

    const changed: Record<string, { from: unknown; to: unknown }> = {}
    const note = (field: string, from: unknown, to: unknown) => {
      if (to !== undefined && from !== to) changed[field] = { from: from ?? null, to: to ?? null }
    }
    note("name", before.name, data.name)
    note("email", before.email, email)
    note("phone", before.profile?.phone, data.profile?.phone)
    note("age", before.profile?.age, data.profile?.age)
    note("location", before.profile?.location, normalizedLocation)
    note("onboarded", before.profile?.onboarded, data.profile?.onboarded)

    // The edit and its audit row commit together or not at all (SCRUM-1235).
    await db.$transaction(async (tx) => {
      // `deletedAt: null` in the where: an erased account cannot be edited back
      // into existence. The row menu is hidden for those rows, but a server
      // action is callable without a menu. P2025 surfaces as the generic error.
      // Role and email as checked above, so a promotion that raced this edit fails closed.
      await tx.user.update({
        where: { id, deletedAt: null, role: before.role, email: before.email },
        data: updateData,
        // Nothing is read back: the row carries the password hash and the birth date.
        select: { id: true },
      })
      // Nothing changed, no row: the dialog sends every field it shows and then the
      // role, so a role-only save used to leave "user.updated {}" beside the real
      // `user.role_changed` (SCRUM-614).
      if (Object.keys(changed).length > 0) {
        await auditInTx(tx, {
          userId: admin.id,
          action: "user.updated",
          resource: "user",
          resourceId: id,
          details: { changed } as never,
        })
      }
    })

    revalidatePath("/dashboard/users")
    return { success: true }
  } catch (error) {
    if (error instanceof Refusal) throw error
    logger.error("Error updating user", { error: error instanceof Error ? error.message : String(error) })
    throw new Refusal("Failed to update user")
  }
}

/** How long a request to make someone an admin waits for a second admin (SCRUM-1240). Exactly 24 h old has lapsed. */
const ADMIN_REQUEST_MS = 24 * 60 * 60 * 1000

export async function updateUserRole(id: string, roleArg: user_role): Promise<{ success: true; pending?: true }> {
  const admin = await requireAdmin()
  const role = enumFrom(user_role, roleArg, "Choose a role from the list.")
  const before =
    id === SYSTEM_USER_ID
      ? null
      : await db.user.findUnique({
          where: { id, deletedAt: null },
          select: { role: true, email: true, emailVerified: true, suspended_at: true, admin_requested_by: true, admin_requested_at: true },
        })
  if (!before) throw new Refusal("User not found")
  const promoting = role === "app_admin"
  // Admins are company staff only (launch gate 10, SCRUM-1235). Verified, because
  // app sign-up takes any address unproven (lib/mobile-auth.ts) and a company one
  // nobody has claimed yet would otherwise be promotable by whoever registered it.
  if (promoting && !(isStaffEmail(before.email) && before.emailVerified)) {
    throw new Refusal(
      `Only a verified @${COMPANY.staffEmailDomain} account can be an admin. Set up the person's company account and make that one an admin.`
    )
  }
  if (promoting && before.suspended_at) throw new Refusal("A suspended account can't be made an admin.")
  if (promoting && before.role === "app_admin") throw new Refusal("They're already an admin.")
  // A host's dashboard is their membership, not this row (SCRUM-1247): `attendee` here would change nothing they can do.
  if (role === "attendee" && (await db.organisation_members.count({ where: { user_id: id, ...activeMembership } })) > 0) {
    throw new Refusal(
      "They're a member of an organisation, and that is what gives them the dashboard. Remove them from it, or suspend the account or the organisation."
    )
  }

  const pending = await db.$transaction(async (tx) => {
    let approvedBy: string | null = null
    if (promoting || before.role === "app_admin") {
      // Locks every live, unsuspended admin row, so two admins demoting each other, or confirming
      // one promotion, at once queue here and the second sees what the first did.
      const admins = (
        await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "User" WHERE role = 'app_admin' AND "deletedAt" IS NULL AND suspended_at IS NULL ORDER BY id FOR UPDATE`
      ).map((a) => a.id)
      if (!promoting && !admins.some((a) => a !== id)) throw new Refusal("This is the last admin. Make someone else an admin first.")
      // Promotion needs two admins (launch gate 10, SCRUM-1240): a request from a different admin who is
      // still a live one, made within the window, is confirmed by this one; anything else is a request.
      if (promoting) {
        if (!admins.includes(admin.id)) throw new Refusal("Forbidden")
        const requester = before.admin_requested_by
        const fresh = before.admin_requested_at !== null && Date.now() - before.admin_requested_at.getTime() < ADMIN_REQUEST_MS
        if (fresh && requester !== null && requester !== admin.id && admins.includes(requester)) approvedBy = admin.id
      }
    }
    const isRequest = promoting && approvedBy === null
    // The row as checked above, or nothing: a role, address, suspension or request changed since then fails closed (P2025).
    await tx.user.update({
      where: {
        id,
        deletedAt: null,
        role: before.role,
        email: before.email,
        ...(promoting && { suspended_at: null }),
        admin_requested_by: before.admin_requested_by,
        admin_requested_at: before.admin_requested_at,
      },
      // Any role write clears a request, so a stale one never rides along.
      data: isRequest
        ? { admin_requested_by: admin.id, admin_requested_at: new Date() }
        : { role, admin_requested_by: null, admin_requested_at: null },
      select: { id: true },
    })
    // A role change is the canonical audited admin action (CLAUDE.md): its row
    // commits with it, so a failed audit write changes nothing (SCRUM-131, SCRUM-1235).
    await auditInTx(tx, {
      userId: admin.id,
      action: isRequest ? "user.admin_promotion_requested" : "user.role_changed",
      resource: "user",
      resourceId: id,
      details: isRequest
        ? { to: role }
        : { from: before.role, to: role, ...(approvedBy && { requestedBy: before.admin_requested_by, approvedBy }) },
    })
    return isRequest
  })
  revalidatePath("/dashboard/users")
  return pending ? { success: true, pending: true } : { success: true }
}

/*
 * `deleteUser` is deliberately absent.
 *
 * It used to be `db.user.delete({ where: { id } })`, one click behind a
 * dropdown. The schema forbids that in writing (`prisma/schema.prisma:28-32`):
 * deleting a host cascades their events, every check-in and every chat message,
 * destroying other people's history to punish one person. It also orphaned the
 * `message_reports` rows *about* that person, which carry no foreign key.
 *
 * The two supported paths, both of which keep the row:
 *
 *   suspension  reversible, writes audit_logs, `suspended_at`/`suspended_by`
 *               — app/dashboard/moderation/reports/actions.ts
 *   erasure     the scrub-and-keep transaction the mobile account route uses,
 *               which nulls PII and sets `deletedAt` while preserving FKs
 *
 * If a GDPR erasure request arrives, use the second. Do not reintroduce a hard
 * delete: there is no undo and it takes other users' data with it.
 */

/**
 * The four numbers worth putting above a list of people.
 *
 * ## What went, and why
 *
 * This screen had four bordered KPI cards at identical visual weight — the
 * exact "eleven things, nothing primary" arrangement `DESIGN_SYSTEM.md` records
 * as the failure the redesign existed to fix, still standing on one page. Three
 * of the four also answered questions this screen is not for:
 *
 *   - **Onboarding rate** is stage two of the loop, drawn properly on the
 *     overview with the six stages either side of it that give it meaning.
 *   - **"N new this month"** sat under a total that was mostly the same number.
 *   - **Growth, "% vs last month"**, computed `usersLastMonth > 0 ? … : 0`, so a
 *     month with no prior signups rendered **0%** — and on staging that is
 *     exactly what it showed: *"Growth 0%"* beside *"35 new this month"*. An
 *     invented +500% would at least look wrong. An invented 0% looks plausible
 *     and says the opposite of the truth. `lib/metric-delta.ts` returns null for
 *     this case and the overview's tiles have honoured it for months.
 *
 * Both month queries also used `new Date().setDate(1)`, which keeps the current
 * time of day — so "this month" began on the 1st at whatever o'clock it happens
 * to be, and the counts moved as the afternoon wore on.
 *
 * ## What replaced them
 *
 * `suspended`, which none of the four carried. It is the only figure on a list
 * of accounts that means somebody should look at something.
 */
export async function getUserStats() {
  try {
    await requireAdmin()

    // "Accounts" means people on the platform; an erased row is not one.
    const live = { deletedAt: null, id: { not: SYSTEM_USER_ID } }
    const [total, onboarded, verified, suspended, deleted] = await Promise.all([
      db.user.count({ where: live }),
      db.profiles.count({ where: { onboarded: true, user: live } }),
      db.user.count({ where: { ...live, emailVerified: { not: null } } }),
      db.user.count({ where: { ...live, suspended_at: { not: null } } }),
      db.user.count({ where: { deletedAt: { not: null } } }),
    ])

    return { total, onboarded, verified, suspended, deleted }
  } catch (error) {
    logger.error("Error fetching user stats", {
      error: error instanceof Error ? error.message : String(error),
    })
    throw new Refusal("Failed to fetch user stats")
  }
}
