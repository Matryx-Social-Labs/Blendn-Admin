// Relative imports, and nothing from next/server: reached from server.ts (lib/ticket-holds.ts,
// the hold sweeper and the reconcile job). Enforced by __tests__/server-import-boundary.test.ts.
//
// Who may see or take part in an event, from the database alone. The routes' answers for a
// refusal (`eventAccessResponse` and friends) are lib/event-access.ts, which re-exports all of this.
import { mayOpenCity } from "./browse-scope"
import { ageFrom, minAgeRefusal, participationDenial, participationSelect } from "./age"
import { db } from "./db"
import { canJoinEvent } from "./socket-auth"
import { roomReadDenial } from "./chat-window"
import { isUuid } from "./api-input"
import type { chat_group_kind } from "@prisma/client"

/** The same string as the `ORGANISER_SUSPENDED` code in lib/api-response.ts, here so this file needs nothing from next/server. */
export const ORGANISER_SUSPENDED = "ORGANISER_SUSPENDED" as const

/**
 * The host is not suspended (SCRUM-8). A suspended organisation's published
 * events are flipped to `draft`, so every attendee surface already hides
 * them; this fragment is for the public share pages (`lib/share-public.ts`),
 * which read a row by its link rather than by status. An event with no org
 * passes.
 */
export const hostNotSuspended = {
  OR: [{ organizer_org_id: null }, { organizer_org: { status: { not: "suspended" as const } } }],
}

/**
 * May this attendee act on ONE event — open it, RSVP, save it, read its board?
 *
 * Discovery (`GET /events`) applied these rules on its own and the door
 * (`/checkin`) applied the status and age halves — never visibility, until
 * SCRUM-147; every other single-event route applied none. So a draft, a
 * stranger's private event and an 18+ event were all reachable by id — a deep
 * link opened them in full, and a 17-year-old could RSVP, favourite and read
 * the board of a `min_age 18` event while the feed hid it (SCRUM-130). A draft
 * could be RSVP'd to, which SCRUM-13 had closed for the feed only.
 *
 * Two answers, shaped like the two rules they mirror:
 *
 * - `not_found` for a draft or a private event the viewer is not part of —
 *   the same answer discovery gives, so an id is not a way to learn that an
 *   unannounced event exists. `canJoinEvent` is the private-event rule the
 *   socket room already enforces: the organiser, or an RSVP.
 * - `age` for an under-age viewer, with `minAgeRefusal`'s copy, so the client
 *   can say why rather than "not found" — the event is real and they know it.
 *
 * `intent` decides what an UNKNOWN age means. Discovery shows restricted events
 * to an account without an age (OAuth accounts start without one; failing
 * closed would empty their feed), and the door refuses them. `view` keeps the
 * first posture; `participate` keeps the second, because an RSVP, a save or a
 * board read is the beginning of being there.
 */
export type EventAccessDenial =
  | { kind: "not_found"; reason?: typeof ORGANISER_SUSPENDED }
  | { kind: "age"; message: string; unknownAge: boolean }
  | { kind: "unfinished"; message: string }

/*
 * `participate` also asks `participationDenial` (SCRUM-331, SCRUM-1169): not
 * known to be under 18, and finished onboarding or an adult age on file. It is
 * asked before the event's own age rule because it is about the person, not the
 * event, and it holds everywhere.
 */
/**
 * The launch gate for one event: its city is open to this person, or they are
 * inside it right now. Somebody checked in when a city closes keeps the room
 * until their check-in ends; only then does the event read as not found.
 */
export async function mayOpenEvent(userId: string, eventId: string, city: string | null): Promise<boolean> {
  if (await mayOpenCity(userId, city)) return true
  const inside = await db.event_check_ins.count({
    where: { event_id: eventId, user_id: userId, status: "checked_in", expires_at: { gt: new Date() } },
  })
  return inside > 0
}

export async function attendeeEventAccess(
  userId: string,
  eventId: string,
  intent: "view" | "participate"
): Promise<EventAccessDenial | null> {
  const event = await db.events.findUnique({
    where: { id: eventId, deleted_at: null },
    select: { status: true, visibility: true, min_age: true, kind: true, pre_suspension_status: true, organizer_id: true, organizer_org_id: true, city: true },
  })
  /*
   * A venue day is not an event anybody opens, RSVPs to, saves or reads the
   * board of: it is `unlisted`, not `private`, so without this its id passed
   * every rule below. Its one door is Go Live (`POST /venues/:id/live`), and
   * its room's own routes check being live (`liveInVenueDay`, `inRoomWhere`).
   */
  if (!event || event.status === "draft" || event.kind === "venue_day") {
    return { kind: "not_found", ...(await suspensionReasonFor(userId, eventId, event)) }
  }
  if (event.visibility === "private" && !(await canJoinEvent(userId, eventId))) {
    return { kind: "not_found" }
  }
  if (!(await mayOpenEvent(userId, eventId, event.city))) return { kind: "not_found" }
  if (event.min_age == null && intent === "view") return null

  const profile = await db.profiles.findUnique({ where: { id: userId }, select: participationSelect })
  const denial = intent === "participate" ? participationDenial(profile) : null
  if (denial) return denial
  if (event.min_age == null) return null
  // Derived, never the stored column — see `ageFrom` in lib/age.ts.
  const age = ageFrom(profile)
  if (age == null && intent === "view") return null
  const message = minAgeRefusal(age, event.min_age)
  return message ? { kind: "age", message, unknownAge: age == null } : null
}

type SuspensionCandidate = { status: string; kind: string; pre_suspension_status: string | null; organizer_id: string; organizer_org_id: string | null }

/**
 * `{ reason: ORGANISER_SUSPENDED }` for an event that was live and is hidden
 * because its organisation was suspended, said to the people who have a stake
 * in it; `{}` for everyone else and for every other reason an event is not there.
 *
 * A draft that was published until its organisation was suspended says so; a
 * draft nobody announced does not. Said only to somebody who said they were
 * going (or maybe, or is waitlisted — anything but `not_going`), and the
 * organisation that runs it. A stranger, and somebody who declined, get the
 * plain 404 a hidden event gives: for a private event the reason would also
 * tell a stranger holding the id that it exists. (`canJoinEvent` cannot be the
 * question: it answers no for any draft, and this is one.)
 *
 * The organisation is read from its members directly. `actorFor` leaves a
 * suspended organisation's memberships out, which is the point of suspending
 * it, and so cannot tell us whose event this was.
 *
 * `event` is the row the caller already has, or `undefined` to have it read: the
 * routes that refuse a hidden event for their own reasons (the door, the guest
 * list, the chat, the crews) ask here, on the refusal path only, so every one
 * of them gives the app the same `reasonCode` the event's own page does.
 */
export async function suspensionReasonFor(
  userId: string,
  eventId: string,
  event?: SuspensionCandidate | null
): Promise<{ reason?: typeof ORGANISER_SUSPENDED }> {
  const row =
    event !== undefined
      ? event
      : await db.events.findUnique({
          where: { id: eventId, deleted_at: null },
          select: { status: true, kind: true, pre_suspension_status: true, organizer_id: true, organizer_org_id: true },
        })
  const suspended = row?.status === "draft" && row.kind !== "venue_day" && row.pre_suspension_status !== null
  if (!row || !suspended) return {}
  return (await hasStakeInSuspendedEvent(userId, eventId, row.organizer_id, row.organizer_org_id)) ? { reason: ORGANISER_SUSPENDED } : {}
}

async function hasStakeInSuspendedEvent(userId: string, eventId: string, organizerId: string, orgId: string | null): Promise<boolean> {
  if (organizerId === userId) return true
  const [rsvp, member] = await Promise.all([
    db.event_rsvps.findFirst({ where: { event_id: eventId, user_id: userId, status: { not: "not_going" } }, select: { id: true } }),
    orgId ? db.organisation_members.findFirst({ where: { org_id: orgId, user_id: userId }, select: { user_id: true } }) : null,
  ])
  return rsvp !== null || member !== null
}

/**
 * The same rule for the surfaces that are not about one event — starting a
 * conversation, a message request, a DM, friends (SCRUM-331). The denial, or
 * `null`; `eventAccessResponse` or `messagingRefusalResponse` answers it.
 */
export async function participationRefusal(userId: string): Promise<ReturnType<typeof participationDenial>> {
  const profile = await db.profiles.findUnique({ where: { id: userId }, select: participationSelect })
  return participationDenial(profile)
}

type RefusedRoom = {
  kind: chat_group_kind
  event: ({ id: string } & Parameters<typeof roomReadDenial>[1]) | null
}

/**
 * The event a caller with no member row in this room is sent to, or null
 * (SCRUM-1560). A room opened by its link alone knows no event; refused as
 * "not a member", the app showed a Rejoin that did nothing. So an event's room
 * that is open (not hidden, not closed, not a venue day's) names its event, with
 * `CHECK_IN_REQUIRED`, to exactly the people its event page opens for
 * (`attendeeEventAccess` "view"): they can read the room's id on that page
 * already. Anyone that page refuses gets the answer they got before, which
 * names nothing. Asked on the refusal path only; an admitted caller never pays it.
 */
export async function checkInDoorFor(userId: string, room: RefusedRoom): Promise<string | null> {
  const event = room.kind === "event" ? room.event : null
  if (!event || event.kind === "venue_day" || roomReadDenial(null, event) !== "not_member") return null
  return (await attendeeEventAccess(userId, event.id, "view")) ? null : event.id
}

/**
 * `checkInDoorFor` for a door that has not read the room (the socket join, the
 * rejoin): one statement, then the same rule. `rowNeedsCheckIn`: a caller with a member
 * row and no check-in is named the event without the gate (they already got
 * `CHECK_IN_REQUIRED`); one with any other row gets null, so a ban or a leave
 * keeps its own answer.
 */
export async function checkInDoorOf(userId: string, chatGroupId: string, rowNeedsCheckIn = false): Promise<string | null> {
  if (!isUuid(chatGroupId)) return null
  const room = await db.chat_groups.findUnique({
    where: { id: chatGroupId },
    select: {
      kind: true,
      event: { select: { id: true, kind: true, status: true, deleted_at: true, end_time: true } },
      members: { where: { user_id: userId }, select: { id: true } },
    },
  })
  if (!room) return null
  if (room.members.length > 0) return rowNeedsCheckIn ? (room.event?.id ?? null) : null
  return checkInDoorFor(userId, room)
}
