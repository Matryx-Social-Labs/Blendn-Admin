"use server"

import { refundAllOnCancel } from "./ticket-refunds"
import { Refusal } from "./refusal"
import crypto from "crypto"
import { sharePct } from "@/lib/dashboard-format"
import { distinctAttendeeCounts } from "@/lib/attendee-counts"
import bcrypt from "bcryptjs"
import { revalidatePath } from "next/cache"
import { db } from "@/lib/db"
import { requireAdmin } from "@/lib/current-user"
import { auditInTx, auditLog } from "@/lib/audit-log"
import {
  cancelEventCheckIns,
  eventWriteAction,
  isCancellingEvent,
  isUncancellingEvent,
  UNCANCEL_REFUSAL,
} from "@/lib/event-cancellation"
import { canPublish } from "@/lib/geofence-input"
import { updateEventTracked } from "@/lib/event-change"
import { notifyEventCancelled } from "@/lib/services/event-notifications.service"
import { event_status, type user_role } from "@prisma/client"
import { enumFrom } from "@/lib/decision"
import { realEventsWhere } from "./event-kind"

export interface RoleUser {
  id: string
  name: string | null
  email: string
  image: string | null
  createdAt: Date
  role: user_role
  /** Every event row they created, whatever its status. Kept for the detail page. */
  _count: {
    organized_events: number
  }
  /** Live supply. This is the number a list of hosts is about. */
  published: number
  /** A suspended account is listed but is not supply (SCRUM-310). */
  suspended: boolean
  /** Intent, not supply — see `getRoleUsers`. */
  drafts: number
  /** Most recent PUBLISHED event, ISO. Null when they have never shipped one. */
  lastEventAt: string | null
  /** Share of the platform's published supply. The host-liquidity risk figure. */
  sharePct: number
}

export interface RoleUserWithEvents {
  id: string
  name: string | null
  email: string
  image: string | null
  createdAt: Date
  role: user_role
  organized_events: {
    id: string
    title: string
    status: event_status
    start_time: Date
    end_time: Date
    venue_name: string | null
    city: string | null
    /**
     * Distinct people who actually attended.
     *
     * This was `current_capacity` — a stored counter with **no writer
     * anywhere**, rendered on this screen as "N / capacity". It said whatever
     * it was seeded as, for ever, beside a number that was real.
     */
    attendeeCount: number
    max_capacity: number | null
    cover_image_url: string | null
    created_at: Date
  }[]
}

function generatePassword(length = 12): string {
  return crypto.randomBytes(length).toString("base64url").slice(0, length)
}

/**
 * The people holding a supply-side role, and what they have actually supplied.
 *
 * ## `organized_events` was the wrong number under the right label
 *
 * This counted `_count.organized_events` — every row, whatever its status — and
 * both the per-row `Events` column and the page's `Total Events` card rendered
 * it. So a host with ten drafts and nothing published outranked one with three
 * live events, on a screen whose own description is *"who publishes, and how
 * concentrated it is"*.
 *
 * Published and drafts are separated here for the same reason
 * `hostSupply()` separates them on the overview: a draft is intent, and a
 * published event is supply. `lastEventAt` is published-only on the same
 * argument — a draft nobody shipped is not a sign of life.
 *
 * Curated rows are excluded from neither, and do not need to be: `role` filters
 * this list to organisers, and a curated event's `organizer_id` is the ADMIN
 * who curated it, so it can never land on an organiser's row here.
 */
export async function getRoleUsers(role: user_role): Promise<RoleUser[]> {
  await requireAdmin()

  // A deleted account is not a host, whatever role it kept (SCRUM-310).
  const users = await db.user.findMany({
    where: { role, deletedAt: null },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      createdAt: true,
      role: true,
      suspended_at: true,
      _count: { select: { organized_events: true } },
    },
  })

  if (users.length === 0) return []

  const ids = users.map((u) => u.id)
  const [byStatus, lastPublished] = await Promise.all([
    db.events.groupBy({
      by: ["organizer_id", "status"],
      where: { organizer_id: { in: ids }, deleted_at: null, ...realEventsWhere },
      _count: { _all: true },
    }),
    db.events.groupBy({
      by: ["organizer_id"],
      where: { organizer_id: { in: ids }, deleted_at: null, ...realEventsWhere, status: "published" },
      _max: { start_time: true },
    }),
  ])

  const published = new Map<string, number>()
  const drafts = new Map<string, number>()
  for (const row of byStatus) {
    const target = row.status === "published" ? published : drafts
    target.set(row.organizer_id, (target.get(row.organizer_id) ?? 0) + row._count._all)
  }
  const last = new Map(lastPublished.map((r) => [r.organizer_id, r._max.start_time]))

  const totalPublished = [...published.values()].reduce((n, v) => n + v, 0)

  return users.map(({ suspended_at, ...user }) => ({
    ...user,
    suspended: suspended_at !== null,
    published: published.get(user.id) ?? 0,
    drafts: drafts.get(user.id) ?? 0,
    lastEventAt: last.get(user.id)?.toISOString() ?? null,
    // Share of PUBLISHED supply; see `sharePct` for the zero-divisor rule.
    sharePct: sharePct(published.get(user.id) ?? 0, totalPublished),
  }))
}

export async function getRoleUserById(id: string): Promise<RoleUserWithEvents | null> {
  await requireAdmin()

  const user = await db.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      image: true,
      createdAt: true,
      role: true,
      organized_events: {
        where: { deleted_at: null },
        orderBy: { created_at: "desc" },
        select: {
          id: true,
          title: true,
          status: true,
          start_time: true,
          end_time: true,
          venue_name: true,
          city: true,
          max_capacity: true,
          cover_image_url: true,
          created_at: true,
        },
      },
    },
  })

  if (!user) return null

  /*
   * Counted, never stored. `lib/attendee-counts.ts` owns "how many people",
   * and it folds distinct users per occurrence — so a three-day event does not
   * read three times high, which a stored counter could never get right anyway
   * because nothing maintained it.
   */
  const counts = await distinctAttendeeCounts(user.organized_events.map((e) => e.id))

  return {
    ...user,
    organized_events: user.organized_events.map((e) => ({
      ...e,
      attendeeCount: counts.get(e.id) ?? 0,
    })),
  }
}

export async function createRoleUser(
  name: string,
  email: string,
  role: user_role
): Promise<{ name: string; email: string; password: string }> {
  const admin = await requireAdmin()

  // Stored lowercase (SCRUM-328): one address is one account whatever its case.
  const address = email.trim().toLowerCase()
  const existing = await db.user.findUnique({ where: { email: address } })
  if (existing) throw new Refusal("Email already in use")

  const plainPassword = generatePassword(12)
  const hashedPassword = await bcrypt.hash(plainPassword, 12)

  // One transaction: an account that can be an app_admin never exists without its record
  // (audit 2026-10-24, WEB L8). The password is the one thing the row must not hold.
  await db.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { name, email: address, password: hashedPassword, role },
      select: { id: true },
    })
    await auditInTx(tx, {
      userId: admin.id,
      action: "user.created",
      resource: "user",
      resourceId: created.id,
      details: { role, email: address },
    })
  })

  revalidatePath(`/dashboard/organisers`)
  revalidatePath(`/dashboard/venue-owners`)

  return { name, email: address, password: plainPassword }
}

export async function updateEventStatus(eventId: string, statusArg: event_status) {
  const admin = await requireAdmin()
  const status = enumFrom(event_status, statusArg, "Choose a status from the list.")

  const before = await db.events.findUnique({
    where: { id: eventId },
    select: { status: true, title: true, latitude: true, longitude: true, geofence: true },
  })
  if (!before) throw new Refusal("Event not found")

  /*
   * The same rules the dashboard PATCH route keeps (SCRUM-318).
   * This dropdown wrote the status and nothing else: Publish revived a
   * cancelled event and published one with no pin, and Cancel left check-ins
   * live and told nobody.
   */
  if (isUncancellingEvent(status, before.status)) throw new Refusal(UNCANCEL_REFUSAL)
  if (status === "published" && before.status !== "published") {
    const gate = canPublish(before)
    if (!gate.ok) throw new Refusal(gate.reason ?? "This event cannot be published yet")
  }

  await updateEventTracked({
    where: { id: eventId },
    data: { status },
  })

  // A fourth door onto the same transitions, audited like the others (SCRUM-89).
  auditLog({
    userId: admin.id,
    action: eventWriteAction(status, before.status),
    resource: "event",
    resourceId: eventId,
    details: { title: before.title, from: before.status, to: status, via: "admin" },
  })

  if (isCancellingEvent(status, before.status)) {
    const { inside } = await cancelEventCheckIns(eventId)
    // Every ticket refunded in full, booking fee included (organizer terms 5.2).
    await refundAllOnCancel(eventId, admin)
    await notifyEventCancelled(eventId, before.title, inside)
  }

  revalidatePath("/dashboard/organisers")
  revalidatePath("/dashboard/venue-owners")
  revalidatePath("/dashboard/events")
  return { success: true }
}
