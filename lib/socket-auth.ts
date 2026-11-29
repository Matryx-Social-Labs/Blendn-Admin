import { db } from "./db"
import { actorFor } from "./org-membership"
import { inRoomWhere } from "./event-kind"
import { checkInCount, type ReadDenial } from "./chat-window"
import { admittedTo, roomReadDenialFor, withOwnerDoor } from "./room-kind"
import { eventPermissionSelect, eventPermissions } from "./rbac"

/**
 * Room-join authorization for Socket.io.
 *
 * These are the rules added in 7f7b673, extracted from the inline handlers in
 * socket-server.ts so they can be unit-tested without standing up a Socket.io
 * server. Semantics are unchanged — see __tests__/socket-auth.test.ts.
 *
 * All three take untrusted client input. The ID columns are `@db.Uuid`, so a
 * malformed ID makes Prisma throw rather than return null; `guardJoin` in
 * socket-server.ts refuses a non-uuid before asking. A rejection that gets here
 * is the database not answering, which `guardJoin` answers as "try again"
 * (SCRUM-1402), never as a grant and never as an escaping rejection.
 */

/**
 * Chat rooms: the same read rule as every HTTP read of the room, for every
 * kind of room — `roomReadDenialFor` in lib/room-kind.ts, which is
 * `roomReadDenial` (lib/chat-window.ts, SCRUM-205) for an event's room and the
 * owner's rule for any other (F8). A member row alone never opens a room: an
 * event's asks for a check-in at it or a host (`admittedTo`, D-064), any other
 * its owner.
 */
// Why `join:chat` is refused (the reason the socket's refusal names), or null: let in.
export async function chatJoinDenial(userId: string, chatGroupId: string): Promise<ReadDenial | null> {
  return (await chatJoinRefusal(userId, chatGroupId))?.denial ?? null
}

/**
 * `chatJoinDenial` with the room's event, which a `check_in_required` refusal names (SCRUM-1560): read with the
 * row, so that refusal costs no second statement. A caller with no row (`hasRow` false) is `not_member`: the
 * join asks `checkInDoorOf` for them.
 */
export async function chatJoinRefusal(
  userId: string,
  chatGroupId: string
): Promise<{ denial: ReadDenial; eventId: string | null; hasRow: boolean } | null> {
  const membership = await db.chat_group_members.findUnique({
    where: {
      chat_group_id_user_id: { chat_group_id: chatGroupId, user_id: userId },
    },
    // A hidden event has no room (SCRUM-8): its organiser's suspension flips
    // it to `draft`, and a draft never legitimately has a joinable chat.
    // The event's `kind` and the row's `last_allowed_at`: a venue day's room
    // takes only the people live in it now (`liveInVenueDay`), so an ended Go
    // Live cannot rejoin. The room's own `kind` and owner: every other door (F8).
    select: {
      status: true,
      left_at: true,
      last_allowed_at: true,
      chat_group: {
        select: {
          kind: true,
          event: { select: { id: true, status: true, deleted_at: true, kind: true, start_time: true, end_time: true, ...checkInCount(userId) } },
        },
      },
    },
  })
  if (!membership) return { denial: "not_member", eventId: null, hasRow: false }
  // The owner's door for this room's kind only; an event's room has none to read.
  const room = await withOwnerDoor(chatGroupId, userId, membership.chat_group)
  const denial = roomReadDenialFor(room, { ...membership, admitted: await admittedTo(userId, room) }, userId)
  return denial && { denial, eventId: room.event?.id ?? null, hasRow: true }
}

/**
 * Private conversations: only the two participants.
 */
export async function canJoinConversation(
  userId: string,
  conversationId: string
): Promise<boolean> {
  const conversation = await db.private_conversations.findUnique({
    where: { id: conversationId },
    select: { user1_id: true, user2_id: true, closed_at: true },
  })
  return mayUseConversation(conversation, userId)
}

/**
 * The rule behind `canJoinConversation`, for a caller that has already read the
 * row (with more columns) and should not read it twice.
 */
export function mayUseConversation(
  conversation: { user1_id: string; user2_id: string; closed_at?: Date | null } | null,
  userId: string
): boolean {
  if (!conversation) return false
  // A closed conversation is not joinable. Without this, typing indicators and
  // read receipts keep flowing between two people after one of them unmatched
  // -- a live channel surviving the thing that was supposed to end it.
  if (conversation.closed_at) return false
  return conversation.user1_id === userId || conversation.user2_id === userId
}

/**
 * The **counter** room. Aggregates only — no identity, ever.
 *
 * Public and unlisted events stay open to any authenticated user: the mobile
 * client subscribes as soon as an event detail modal is opened, without
 * requiring a check-in, to drive the live attendee counter. Private events are
 * limited to the organizer and to users who RSVP'd.
 *
 * ## What this room used to carry, and why that was the leak
 *
 * `emitEventCheckIn` broadcast `{ real userId, pseudonym }` in here. Since any
 * authenticated user may join any public event, anyone could sit in every room
 * on the platform and harvest the pseudonym-to-user-id mapping for everybody who
 * checked in — which is precisely the cross-event correlation the pseudonyms
 * exist to prevent, plus a record of which real accounts attended which events.
 *
 * The REST twin of this hole was closed: `GET /events/:id/checkins` answers
 * *"Check in to see who else is here"* with a 403. The socket side kept
 * broadcasting the same information to strangers.
 *
 * The roster now lives in `canJoinEventRoom` below, and this room carries a
 * bare count. That split is not new — `event:ops:{id}` was separated from this
 * room for the same reason, with a comment saying so.
 */
export async function canJoinEvent(userId: string, eventId: string): Promise<boolean> {
  const event = await db.events.findFirst({
    where: { id: eventId, deleted_at: null },
    select: { visibility: true, status: true, ...eventPermissionSelect },
  })
  if (!event) return false
  // A hidden event has no counter either (SCRUM-8) — see `canJoinChat`.
  if (event.status === "draft") return false
  /*
   * A venue day is `unlisted`, which would open its counter to anybody — and
   * the counter carries an exact `hereCount`. Watching it change is how one
   * arrival is read off a number (F14); the public face of a venue is the
   * bucketed count on `GET /venues/:id` (D-19). Its counter is for the people
   * live in it, who see the room anyway.
   */
  if (event.kind === "venue_day") return canJoinEventRoom(userId, eventId)
  if (event.visibility !== "private") return true

  /*
   * Staff access is organisation-shaped, like everywhere else: a colleague at
   * the organisation running the event, or at the venue hosting it, operates
   * it and may watch its counter. Never who created the row (SCRUM-1250), as
   * `visibleEventsWhere`. This function is also what `attendeeEventAccess`
   * asks about a private event, so answering by creator alone would have told
   * the creator's own colleagues "not found" through the mobile API.
   */
  const user = await db.user.findUnique({ where: { id: userId }, select: { role: true } })
  if (user && eventPermissions(await actorFor({ id: userId, role: user.role }), event).canOperate) {
    return true
  }

  // An RSVP only grants access if the user actually intends to attend.
  // `rsvp_status` includes `not_going`, and declining an invite must not hand
  // out a live feed of who else is at a private event.
  const rsvp = await db.event_rsvps.findFirst({
    where: {
      event_id: eventId,
      user_id: userId,
      status: { in: ["going", "maybe"] },
    },
    select: { id: true },
  })
  return rsvp !== null
}

/**
 * The **roster** room. Who is here, by pseudonym.
 *
 * Membership is the same predicate the REST roster uses: you have a check-in
 * row for this event. Not an RSVP and not curiosity — the room is for the
 * people in it, which is the premise the whole product rests on.
 *
 * Checked-out attendees keep their seat deliberately. `GET .../checkins`
 * already draws that line: it lists `status: "checked_in"` while matches select
 * on `check_in_time IS NOT NULL`, because "was here" and "is here" are
 * different questions. Someone who stepped out and is still talking to the room
 * should not have the roster go silent on them.
 */
export async function canJoinEventRoom(userId: string, eventId: string): Promise<boolean> {
  const checkIn = await db.event_check_ins.findFirst({
    // `status` on the event, not the check-in: a hidden event's roster
    // closes with the rest of it (SCRUM-8).
    // any-kind: one room by id, and being checked in is how anybody enters a venue day's.
    // `inRoomWhere`: a venue day's roster is for the people live in it now.
    where: { event_id: eventId, user_id: userId, check_in_time: { not: null }, event: { status: { not: "draft" } }, ...inRoomWhere(userId) },
    select: { id: true },
  })
  return checkIn !== null
}
