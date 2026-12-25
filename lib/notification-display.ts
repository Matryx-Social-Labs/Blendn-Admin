import { db } from "@/lib/db"
import { personCard, personSelect } from "@/lib/friends"
import { VISIBLE_TO_AUTHOR } from "@/lib/board-access"
import { getAccessibleMediaUrl } from "@/lib/tigris"
import { UNNAMED } from "@/lib/conversation-identity"
import { blockCounterparties, closedPairKeys } from "@/lib/conversations"
import { admittingBlendRooms } from "@/lib/room-kind"
import { acceptableInviteCrewIds } from "@/lib/crews/views"
import { REACHABLE } from "@/lib/room-people"

/**
 * What a bell row can say for the person reading it, beyond the push's own
 * nameless words (Flow 9 · 9.2, 9.3).
 *
 * The push is nameless on purpose: a lock screen is read by other people. The
 * bell is the reader's own screen, so a row may name and show somebody, but only
 * where the reader may already see them by the rule that screen is built on:
 *
 *   - a friend request: the asker, exactly as `GET /friends/requests` shows them
 *     to the same person, and only while the request is still waiting;
 *   - a match: the other side's room pseudonym, never a name or a photo, and
 *     nothing for an account nobody can reach, whose thread is a 404;
 *   - a crew's or a Blend's emblem: a seed;
 *   - `context`, the counterpart by the name this reader sees it by in the
 *     app at this moment (S-2), and only while they still may: a match's
 *     pseudonym while the conversation is open and nobody blocked anybody;
 *     a Blend's room name ("A × B", as the Banter shows it) while the Blend's
 *     own door admits the reader (`admittingBlendRooms`: open, on its clock, no
 *     side dissolved or hidden, no block across the sides); the crew behind
 *     an invite while the Crews screen would list that invite
 *     (`acceptableInviteCrewIds`: open and not lapsed, the inviter still a
 *     member and a friend, nobody in it kept apart from the reader), or the
 *     reader is a member, and the crew is neither dissolved nor hidden. Otherwise nothing: a crew renamed after
 *     you left is never named to you;
 *   - an event: its cover.
 *
 * Everything is optional and read defensively by the app. A row this cannot
 * resolve (the request is gone, the event deleted) gets nothing, and the app
 * draws the glyph tile for its kind. `open` is answered only for the kinds that
 * ask the reader something.
 *
 * Set-based: one query per kind for the whole page, never one per row.
 */

export type NotificationVisual =
  /** `name` is the one the row's title uses, so the app draws their initial under the photo while it loads (SCRUM-1088). */
  | { type: "photo"; uri: string; name: string }
  /** A named person with no photo: the app draws their initial on their hue, as `personFace` does (#570). */
  | { type: "initial"; name: string }
  | { type: "creature"; pseudonym: string }
  | { type: "emblem"; seed: string }
  | { type: "event"; cover: string | null; badge: EventBadge; cancelled: boolean }

type EventBadge = "clock" | "map-pin" | "megaphone" | "star"

/** The kinds that ask the reader something, and so can be "waiting on you" (`open`). */
export const REQUEST_KINDS = ["friend_request", "crew_invite", "reveal_request", "board_request", "message_request"] as const

export interface RowDecoration {
  display?: { title?: string; context?: string; visual?: NotificationVisual }
  open?: boolean
}

interface Row {
  id: string
  kind: string
  payload: unknown
}

const EVENT_KINDS: Record<string, EventBadge> = {
  event_update: "clock",
  event_changed: "clock",
  announcement: "megaphone",
  waitlist_promoted: "star",
  rating_request: "star",
}

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

const idOf = (payload: unknown, key: string): string | null => {
  const v = asRecord(payload)[key]
  return typeof v === "string" && v.length > 0 ? v : null
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uuidOf = (payload: unknown, key: string) => {
  const v = idOf(payload, key)
  return v && UUID.test(v) ? v : null
}

/** A named person's face: their photo, else their initial. Never for anybody anonymous (that is a creature). */
const faceOf = (name: string, photo: string | null): NotificationVisual =>
  photo ? { type: "photo", uri: getAccessibleMediaUrl(photo), name } : { type: "initial", name }

/** "Someone from {crew} is here", or "2 from {crew} are here" when the row names more than one (`count`, Flow 9 A). */
function arrivalTitle(crew: string, payload: unknown): string {
  const count = Number(idOf(payload, "count"))
  return Number.isInteger(count) && count > 1 ? `${count} from ${crew} are here` : `Someone from ${crew} is here`
}

const unique = <T>(xs: readonly (T | null)[]): T[] => [...new Set(xs.filter((x): x is T => x !== null))]

/** The decoration of each row by id, for the rows that have one. */
export async function decorateNotifications(viewerId: string, rows: readonly Row[]): Promise<Map<string, RowDecoration>> {
  const out = new Map<string, RowDecoration>()
  const set = (id: string, d: RowDecoration) => out.set(id, { ...out.get(id), ...d })
  const of = (kind: string) => rows.filter((r) => r.kind === kind)

  const friendRows = of("friend_request")
  const crewInviteRows = of("crew_invite")
  const messageRequestRows = of("message_request")
  const boardRows = of("board_request")
  const matchRows = of("match")
  const revealRows = of("reveal_request")
  const blendRows = of("blend")
  const eventRows = rows.filter((r) => r.kind in EVENT_KINDS)

  const crewRows = rows.filter((r) => r.kind === "crew_invite" || r.kind === "crew_here")

  /*
   * Everybody kept apart from the reader (a block either way, or a closed conversation; never a report, which leaves
   * an open Blend and a match as they are, and which the invite's door reads itself): read once for the page and
   * shared by every door below that asks it (an invite's, a Blend's, a match's), never once per door or per row.
   */
  const apart: Promise<ReadonlySet<string>> =
    crewInviteRows.length || blendRows.length || matchRows.length
      ? Promise.all([blockCounterparties(viewerId), closedPairKeys(viewerId)]).then(([b, c]) => new Set([...b, ...c]))
      : Promise.resolve(new Set<string>())

  const [friendRequests, invites, memberships, messageRequests, boardRequests, conversations, events, crews, blendRooms, blocked] = await Promise.all([
    friendRows.length
      ? db.friend_requests.findMany({
          where: {
            id: { in: unique(friendRows.map((r) => uuidOf(r.payload, "requestId"))) },
            recipient_id: viewerId,
            // A request still held for a pseudonymous match is not delivered, so a bell row for it decorates nothing.
            held_at: null,
            dismissed_at: null,
            withdrawn_at: null,
            sender: REACHABLE,
          },
          select: { id: true, sender: { select: personSelect } },
        })
      : [],
    // The Crews screen's door (`acceptableInviteCrewIds`): open, not lapsed, the crew standing, the inviter still a
    // member and your friend, nobody in it kept apart from you. An invite it would not list is neither open nor named.
    acceptableInviteCrewIds(viewerId, unique(crewInviteRows.map((r) => uuidOf(r.payload, "crewId"))), new Date(), apart),
    crewRows.length
      ? db.crew_members.findMany({
          where: { user_id: viewerId, crew_id: { in: unique(crewRows.map((r) => uuidOf(r.payload, "crewId"))) } },
          select: { crew_id: true },
        })
      : [],
    messageRequestRows.length
      ? db.message_requests.findMany({
          where: { id: { in: unique(messageRequestRows.map((r) => uuidOf(r.payload, "requestId"))) }, recipient_id: viewerId, status: "pending", sender: REACHABLE },
          // The sender as `GET /message-requests` shows them to the same person: a message request carries a name by design.
          select: { id: true, sender: { select: { name: true, image: true } } },
        })
      : [],
    boardRows.length
      ? db.board_requests.findMany({
          where: { id: { in: unique(boardRows.map((r) => uuidOf(r.payload, "requestId"))) }, to_user_id: viewerId, ...VISIBLE_TO_AUTHOR, status: "pending", from: REACHABLE },
          select: { id: true },
        })
      : [],
    matchRows.length
      ? db.private_conversations.findMany({
          where: {
            id: { in: unique(matchRows.map((r) => uuidOf(r.payload, "conversationId"))) },
            OR: [{ user1_id: viewerId }, { user2_id: viewerId }],
            user1: REACHABLE,
            user2: REACHABLE,
          },
          select: { id: true, user1_id: true, user2_id: true, user1_pseudonym: true, user2_pseudonym: true, closed_at: true },
        })
      : [],
    eventRows.length
      // any-kind: a bell row names the event it was sent for, and a venue day's push is one the reader already got.
      ? db.events.findMany({
          where: { id: { in: unique(eventRows.map((r) => uuidOf(r.payload, "eventId"))) }, deleted_at: null },
          select: { id: true, cover_image_url: true, status: true },
        })
      : [],
    // The seed the crew's own screens draw its emblem from, so the bell draws the same one.
    crewRows.length
      ? db.crews.findMany({
          where: { id: { in: unique(crewRows.map((r) => uuidOf(r.payload, "crewId"))) } },
          select: { id: true, emblem_seed: true, name: true, dissolved_at: true, hidden_at: true },
        })
      : [],
    // Each Blend's room that admits the reader now, found by the Blend (never by the payload's room id): the room's
    // own door (`blendDenial`: open, on its clock, no side dissolved or hidden, no block across the sides), one read.
    admittingBlendRooms(unique(blendRows.map((r) => uuidOf(r.payload, "blendId"))), viewerId, apart),
    apart,
  ])
  const emblemOf = new Map(crews.map((c) => [c.id, c.emblem_seed]))
  const crewOf = new Map(crews.map((c) => [c.id, c]))
  const invited = invites
  const joined = new Set(memberships.map((m) => m.crew_id))
  // Named only to somebody the Crews screen still shows the invite to, or a member, and only while the crew stands.
  const namesCrew = (crewId: string) => {
    const crew = crewOf.get(crewId)
    return !!crew && !crew.dissolved_at && !crew.hidden_at && (invited.has(crewId) || joined.has(crewId))
  }

  const requestOf = new Map(friendRequests.map((r) => [r.id, r]))
  for (const row of friendRows) {
    const request = requestOf.get(uuidOf(row.payload, "requestId") ?? "")
    if (!request) {
      // Accepted (the row is deleted), dismissed, withdrawn or gone: nothing left to answer.
      set(row.id, { open: false })
      continue
    }
    const person = personCard(request.sender)
    // The whole name, as the approved board draws it (Flow 9 A).
    set(row.id, { open: true, display: { title: `${person.name} wants to be friends`, visual: faceOf(person.name, person.photo) } })
  }

  for (const row of crewInviteRows) {
    const crewId = uuidOf(row.payload, "crewId")
    set(row.id, {
      open: crewId !== null && invited.has(crewId) && !joined.has(crewId),
      ...(crewId &&
        emblemOf.has(crewId) && {
          display: {
            ...(namesCrew(crewId) && { title: `Crew invite: ${crewOf.get(crewId)!.name}`, context: crewOf.get(crewId)!.name }),
            visual: { type: "emblem", seed: emblemOf.get(crewId)! },
          },
        }),
    })
  }
  // A Blend has no emblem of its own, and a crew's would be the wrong one: it carries no visual and the app draws its glyph (SCRUM-861).
  // The stored title is the bare crew name; the row says what happened, to a member of a crew still standing.
  // A crew's plan rides the same kind (`kind: "crew_plan"`) and is not an arrival: it keeps its stored words (SCRUM-1098).
  for (const row of rows.filter((r) => r.kind === "crew_here")) {
    const crewId = uuidOf(row.payload, "crewId") ?? ""
    const seed = emblemOf.get(crewId)
    const crew = crewOf.get(crewId)
    const arrival = asRecord(row.payload).kind !== "crew_plan"
    const titled = arrival && !!crew && !crew.dissolved_at && !crew.hidden_at && joined.has(crewId)
    if (seed || titled)
      set(row.id, {
        display: { ...(titled && { title: arrivalTitle(crew.name, row.payload) }), ...(seed && { visual: { type: "emblem", seed } }) },
      })
  }

  /*
   * A swap request waits on you while they have tapped Swap names and you have
   * not, the conversation is open and they can be reached: "Waiting on you"
   * holds open requests only (SCRUM-859). Your tap closes it, and so does theirs taken back.
   */
  if (revealRows.length) {
    const asked = await db.private_conversations.findMany({
      where: {
        id: { in: unique(revealRows.map((r) => uuidOf(r.payload, "conversationId"))) },
        closed_at: null,
        OR: [{ user1_id: viewerId }, { user2_id: viewerId }],
        user1: REACHABLE,
        user2: REACHABLE,
      },
      select: { id: true, user1_id: true, user1_revealed: true, user2_revealed: true },
    })
    const waiting = new Set(
      asked
        .filter((c) => (c.user1_id === viewerId ? c.user2_revealed && !c.user1_revealed : c.user1_revealed && !c.user2_revealed))
        .map((c) => c.id)
    )
    for (const row of revealRows) set(row.id, { open: waiting.has(uuidOf(row.payload, "conversationId") ?? "") })
  }

  const pendingMessage = new Map(messageRequests.map((m) => [m.id, m]))
  for (const row of messageRequestRows) {
    const request = pendingMessage.get(uuidOf(row.payload, "requestId") ?? "")
    if (!request) {
      set(row.id, { open: false })
      continue
    }
    const name = request.sender.name?.trim() || UNNAMED
    set(row.id, { open: true, display: { title: `${name} wants to message you`, visual: faceOf(name, request.sender.image) } })
  }
  const pendingBoard = new Set(boardRequests.map((m) => m.id))
  for (const row of boardRows) set(row.id, { open: pendingBoard.has(uuidOf(row.payload, "requestId") ?? "") })

  const conversationOf = new Map(conversations.map((c) => [c.id, c]))
  for (const row of matchRows) {
    const c = conversationOf.get(uuidOf(row.payload, "conversationId") ?? "")
    // The other side's pseudonym. Null is a conversation that did not come from a match: no creature to draw.
    const pseudonym = c && (c.user1_id === viewerId ? c.user2_pseudonym : c.user1_pseudonym)
    if (!c || !pseudonym) continue
    // Named while the conversation is still theirs: closed (an unmatch, or a block, which closes it) or blocked names nothing.
    const other = c.user1_id === viewerId ? c.user2_id : c.user1_id
    const named = !c.closed_at && !blocked.has(other)
    set(row.id, { display: { ...(named && { context: pseudonym }), visual: { type: "creature", pseudonym } } })
  }

  const blendRoomOf = new Map(blendRooms.map((r) => [r.blendId, r]))
  for (const row of blendRows) {
    const room = blendRoomOf.get(uuidOf(row.payload, "blendId") ?? "")
    if (room) set(row.id, { display: { ...out.get(row.id)?.display, context: room.name } })
  }

  const eventOf = new Map(events.map((e) => [e.id, e]))
  for (const row of eventRows) {
    const event = eventOf.get(uuidOf(row.payload, "eventId") ?? "")
    if (!event) continue
    const reason = idOf(row.payload, "reason")
    const badge = reason === "venue" ? "map-pin" : EVENT_KINDS[row.kind]
    set(row.id, {
      display: {
        visual: {
          type: "event",
          cover: event.cover_image_url ? getAccessibleMediaUrl(event.cover_image_url) : null,
          badge,
          cancelled: event.status === "cancelled" || reason === "cancelled",
        },
      },
    })
  }

  return out
}
