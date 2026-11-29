"use server"

import { Refusal } from "./refusal"
import { revalidatePath } from "next/cache"

import { db } from "@/lib/db"
import { getAuth } from "@/lib/auth"
import { auditLog } from "@/lib/audit-log"
import { actorFor } from "@/lib/org-membership"
import { realEventsWhere } from "@/lib/event-kind"
import { eventPermissions, type PermissionActor } from "@/lib/rbac"
import { claimedVenueEventsWhere, startsAfterClaim } from "@/lib/event-visibility"

/**
 * Disputing and unlinking an event's venue.
 *
 * This is **layer 4** of the four safeguards in `lib/venue-actions.ts`, and the
 * reason the other three do not have to be bulletproof: an auto-link is
 * reversible, from both ends, with a reason, audited.
 *
 * Until now `venue_link_status: "disputed"` was written by nothing. The enum
 * existed, `resolveVenueLink` preserved it across re-saves, and no screen could
 * set it — so the reversibility the venue-claim design leans on was a promise
 * with no implementation.
 *
 * Two directions, deliberately different:
 *
 *   - **The venue owner disputes.** "This event is not at my venue." They can
 *     say so but cannot silently detach it, because an owner who unlinked
 *     freely could hide events they would rather not answer for. It becomes
 *     `disputed`, which an admin resolves.
 *   - **The organiser unlinks.** It is their event. They detach it outright,
 *     and the venue owner loses access immediately — nobody should have to wait
 *     on review to stop a stranger seeing their attendee list.
 */

const MIN_REASON = 10

/**
 * The actor's organisation owns this event's venue, and the event starts at or
 * after the claim — the line `eventPermissions` draws for operating it.
 */
function ownsFromClaim(
  orgIds: readonly string[],
  event: { start_time: Date; venue: { owner_org_id: string | null; claimed_at: Date | null } | null }
): boolean {
  return (
    event.venue?.owner_org_id != null &&
    orgIds.includes(event.venue.owner_org_id) &&
    startsAfterClaim(event.venue, event.start_time)
  )
}

type ClaimedVenueEvent = Parameters<typeof ownsFromClaim>[1]

/**
 * Confirming or disputing a link is the venue's word about another org's event:
 * its owners' and admins', never its staff's, who operate the night (SCRUM-1428).
 */
function refuseUnlessVenueSpeaks(actor: PermissionActor, event: ClaimedVenueEvent): void {
  if (actor.role === "app_admin") return
  if (!ownsFromClaim(actor.orgIds, event)) throw new Refusal("Forbidden")
  if (!ownsFromClaim(actor.editOrgIds, event)) throw new Refusal("Only the venue organisation’s owners and admins can confirm or dispute this.")
}

export interface VenueLinkedEvent {
  id: string
  title: string
  startAt: string
  endAt: string
  status: string
  organiserName: string | null
  linkStatus: string | null
  venueName: string
}

/**
 * Events linked to a venue this org owns.
 *
 * Reads `events.venue_id` rather than grouping by `venue_name` string, so two
 * spellings of one room cannot read as two venues here.
 */
/** One page of linked events. The screen says how many there are. */
const LINKED_EVENTS_PAGE = 200

export async function getLinkedEventsForOwner(): Promise<{
  rows: VenueLinkedEvent[]
  total: number
}> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")

  const actor = await actorFor(session.user)

  /*
   * From the claim on (SCRUM-355, SCRUM-500). A claim gives no view of the
   * venue's past — not its chat, not its attendee list, and not a list of what
   * was held there and by whom either. Any member of the venue's org, whatever
   * their User.role (SCRUM-1246); no claimed venue is an empty list, asked
   * nothing further. An admin sees every linked event.
   */
  const arms = actor.role === "app_admin" ? null : await claimedVenueEventsWhere(actor.orgIds)
  if (arms?.length === 0) return { rows: [], total: 0 }
  const where = {
    deleted_at: null,
    // Events a host linked to the building. A venue day is the building's own.
    ...realEventsWhere,
    venue_id: { not: null },
    ...(arms ? { OR: arms } : {}),
  }

  /*
   * The total, alongside the page.
   *
   * `take: 200` with nothing saying so is a silent cap, and this is the list a
   * venue owner uses to find an event wrongly linked to their building — the
   * one they need to dispute. A cap that hides it is a dispute that never
   * happens.
   */
  const total = await db.events.count({ where })

  const events = await db.events.findMany({
    where,
    orderBy: { start_time: "desc" },
    take: LINKED_EVENTS_PAGE,
    select: {
      id: true,
      title: true,
      start_time: true,
      end_time: true,
      status: true,
      venue_link_status: true,
      venue: { select: { name: true } },
      organizer_org: { select: { display_name: true } },
    },
  })

  const rows = events.map((e) => ({
    id: e.id,
    title: e.title,
    startAt: e.start_time.toISOString(),
    endAt: e.end_time.toISOString(),
    status: e.status,
    organiserName: e.organizer_org?.display_name ?? null,
    linkStatus: e.venue_link_status,
    venueName: e.venue?.name ?? "—",
  }))

  return { rows, total }
}

/**
 * The venue owner says an event is not theirs.
 *
 * Does not detach the event — that is the organiser's or an admin's call. What
 * it does is stop the claim being silent: the link is flagged, the reason is
 * recorded, and it shows up as something to resolve.
 */
export async function disputeVenueLink(eventId: string, reason: string): Promise<void> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")
  const actor = await actorFor(session.user)

  const trimmed = reason.trim()
  if (trimmed.length < MIN_REASON) {
    throw new Refusal("Say why — an admin reads this to decide.")
  }

  const event = await db.events.findUnique({
    // Never a venue day: it is the building's own room, and unlinking one
    // would free its slot and split the room in two.
    where: { id: eventId, deleted_at: null, ...realEventsWhere },
    select: {
      id: true,
      title: true,
      venue_id: true,
      venue_link_status: true,
      start_time: true,
      venue: { select: { owner_org_id: true, claimed_at: true, name: true } },
    },
  })
  if (!event?.venue_id) throw new Refusal("This event is not linked to a venue.")

  // Only the owner of the venue in question, or an admin. An organiser
  // disputing their own link would be unlinking, which is a different action
  // with different consequences. And only from the claim on: an event held
  // before it is not the owner's to flag (SCRUM-500).
  refuseUnlessVenueSpeaks(actor, event)

  if (event.venue_link_status === "disputed") return

  await db.events.update({
    where: { id: eventId },
    data: { venue_link_status: "disputed" },
  })

  auditLog({
    userId: actor.id,
    action: "venue.link_disputed",
    resource: "event",
    resourceId: eventId,
    details: { venueId: event.venue_id, venue: event.venue?.name, reason: trimmed },
  })

  revalidatePath("/dashboard/venues")
  revalidatePath(`/dashboard/events/${eventId}`)
}

/**
 * The venue owner accepts the link.
 *
 * `confirmed` is what makes the auto-link settled, and it can only be set here
 * — never from a request body. `lib/venue-link.ts` explains why: a client that
 * could send it would attach its event to someone else's venue and mark it
 * agreed in one call.
 */
export async function confirmVenueLink(eventId: string): Promise<void> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")
  const actor = await actorFor(session.user)

  const event = await db.events.findUnique({
    // Never a venue day: it is the building's own room, and unlinking one
    // would free its slot and split the room in two.
    where: { id: eventId, deleted_at: null, ...realEventsWhere },
    select: {
      id: true,
      venue_id: true,
      start_time: true,
      venue: { select: { owner_org_id: true, claimed_at: true, name: true } },
    },
  })
  if (!event?.venue_id) throw new Refusal("This event is not linked to a venue.")

  refuseUnlessVenueSpeaks(actor, event)

  await db.events.update({
    where: { id: eventId },
    data: { venue_link_status: "confirmed" },
  })

  auditLog({
    userId: actor.id,
    action: "venue.link_confirmed",
    resource: "event",
    resourceId: eventId,
    details: { venueId: event.venue_id, venue: event.venue?.name },
  })
  revalidatePath("/dashboard/venues")
}

/**
 * Detach an event from its venue.
 *
 * The organiser's side of layer 4, and the one that takes effect immediately:
 * the venue owner loses the chatroom, the attendee count and the feedback the
 * moment this runs. Nobody should have to wait on a review to stop a stranger
 * seeing their attendee list.
 *
 * The venue *name* survives as free text, because the event really was held
 * there — clearing it would punish an organiser for correcting a bad link.
 */
export async function unlinkEventVenue(eventId: string, reason: string): Promise<void> {
  const session = await getAuth()
  if (!session?.user) throw new Refusal("Unauthorized")
  const actor = await actorFor(session.user)

  const trimmed = reason.trim()
  if (trimmed.length < MIN_REASON) {
    throw new Refusal("Give a reason — it is recorded against the venue.")
  }

  const event = await db.events.findUnique({
    // Never a venue day: it is the building's own room, and unlinking one
    // would free its slot and split the room in two.
    where: { id: eventId, deleted_at: null, ...realEventsWhere },
    // Hand-picked, not `eventPermissionSelect` spread: this select needs the
    // venue's name too, and two fragments claiming `venue` is last-wins.
    // `PermissionEvent` makes every column the resolver reads required.
    select: {
      id: true,
      kind: true,
      organizer_org_id: true,
      start_time: true,
      venue_id: true,
      venue_name: true,
      venue: { select: { owner_org_id: true, claimed_at: true, name: true } },
    },
  })
  if (!event?.venue_id) throw new Refusal("This event is not linked to a venue.")

  // Unlinking edits the event: whoever may edit it, not every member (SCRUM-1244).
  if (!eventPermissions(actor, event).canEdit) throw new Refusal("Forbidden")

  await db.events.update({
    where: { id: eventId },
    data: {
      venue_id: null,
      venue_link_status: null,
      // Keep the name. The event was held there; only the link is wrong.
      venue_name: event.venue_name ?? event.venue?.name ?? null,
    },
  })

  auditLog({
    userId: actor.id,
    action: "venue.link_removed",
    resource: "event",
    resourceId: eventId,
    details: { venueId: event.venue_id, venue: event.venue?.name, reason: trimmed },
  })

  revalidatePath("/dashboard/venues")
  revalidatePath(`/dashboard/events/${eventId}`)
}
