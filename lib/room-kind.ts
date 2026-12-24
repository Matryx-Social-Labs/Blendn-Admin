// Relative imports: chat-lifecycle.ts reaches this from server.ts, which plain
// tsc compiles with the @/ alias left verbatim (see the note there).
import type { chat_group_kind, chat_group_status, event_kind, Prisma } from "@prisma/client"
import { db } from "./db"
import {
  chatClosesAt,
  chatWindowState,
  eventHidesRoom,
  eventRoomAdmits,
  leftByChoice,
  mayWriteToRoom,
  roomReadDenial,
  type ChatWindowState,
  type CheckInCounted,
  type ReadDenial,
  type WriteDenial,
} from "./chat-window"
import { operatesEvent } from "./org-membership"
import type { RoomScope } from "./room-handle"
import { REACHABLE } from "./room-people"

/**
 * The door of a room of any kind (plan v2 §7, F8).
 *
 * A room used to have exactly one event, and every rule about who may enter
 * read that event. Now a room has a `kind` and one owner of that kind
 * (`chat_groups_one_owner`, a CHECK in the migration), and "may this person be
 * in here" is the owner's question:
 *
 *   event       `roomReadDenial` / `mayWriteToRoom`, and somebody who checked
 *               in at the event or runs it (`admittedTo`, D-064): a member
 *               row alone is not enough
 *   board_post  the post's author, or an asker the author accepted — not one
 *               in a block with the author either way (the board reads a block
 *               as a withdrawn post); closed with the post, with a hidden
 *               event, and a day after the event ends, with the event's room
 *               (`chatClosesAt`, SCRUM-1026): no writes, and no reads either
 *   crew        a member of the crew now — not suspended, the crew not
 *               dissolved. Real names inside (`namesInRoom`, lib/identity.ts)
 *   blend       one of the people here when it matched (its member rows, a
 *               snapshot) still on their side — a member of that crew, or the
 *               person matched — until the Blend closes (12 h after the
 *               occurrence ends, or when a side dissolves or is hidden), and
 *               never somebody kept apart from anyone on the other side: that
 *               pair is hidden, the room goes on for the rest (D-9)
 *
 * A member row is never enough on its own for a room that is not an event's:
 * it records a pseudonym, a mute, a ban or a leave, and the owner says whether
 * the person still belongs. An unknown kind, or a room whose owner is missing
 * (only possible on a database built without the CHECK), is refused as if the
 * room did not exist.
 *
 * Every door goes through here: the socket join (`canJoinChat`), every
 * delivery into the room (`emitAsSeenBy` re-asks per recipient), the room's
 * HTTP reads and writes, the roster, typing, a message report.
 * `__tests__/chat-join-per-kind.test.ts` pins the switch;
 * `__tests__/chat-group-event-readers.test.ts` keeps every other reader of a
 * room's event to the places that know it is an event room.
 */

/**
 * How long after its occurrence ends a Blend's room stays open for writes (plan
 * v2 §6, "closes 12 h after the event"). The chat sweeper archives it then
 * (`chat-lifecycle`). A board post's room used to close on this too; it closes
 * with its event's room now, a day after the end (SCRUM-1026, one lifecycle
 * for the Lobby, the room and the posts' rooms).
 */
export const OWNER_ROOM_HOURS = 12

export function ownerRoomClosesAt(event: { end_time: Date }): Date {
  return new Date(event.end_time.getTime() + OWNER_ROOM_HOURS * 60 * 60 * 1000)
}

/** Everything the board-post door reads, for these viewers. Every viewer-specific row names its viewer. */
function boardPostSelect(viewerIds: string[]) {
  return {
    select: {
      author_id: true,
      deleted_at: true,
      // start_time beside end_time, as every window read selects them (chat-window-select.test.ts); kind for a venue day's clock.
      event: { select: { status: true, deleted_at: true, start_time: true, end_time: true, kind: true } },
      requests: { where: { from_user_id: { in: viewerIds }, status: "accepted" as const }, select: { from_user_id: true } },
      // A block either way between the author and a viewer (E4).
      author: {
        select: {
          blocked_users: { where: { blocked_id: { in: viewerIds } }, select: { blocked_id: true } },
          blocked_by: { where: { blocker_id: { in: viewerIds } }, select: { blocker_id: true } },
        },
      },
    },
  }
}

/*
 * What the board-post door reads (`boardPostSelect`) carries the caller's id on
 * every viewer-specific row, and `roomOwnerDenial` checks them against the id
 * it is asked about: a door built for one person never admits another.
 */
interface BoardPostOwner {
  author_id: string
  deleted_at: Date | null
  event: { status: string; deleted_at: Date | null; end_time: Date; kind?: event_kind }
  /** Accepted asks, by asker (`boardPostSelect`: the caller's only). */
  requests: { from_user_id: string }[]
  author: { blocked_users: { blocked_id: string }[]; blocked_by: { blocker_id: string }[] }
}

/** Everything the crew door reads, for these viewers: their own member rows, if the crew still stands. */
function crewSelect(viewerIds: string[]) {
  return {
    select: {
      dissolved_at: true,
      // An account nobody can reach is on no crew surface (§6 Safety).
      members: {
        where: { user_id: { in: viewerIds }, user: REACHABLE },
        select: { user_id: true },
      },
    },
  }
}

/** The crew behind a room, as its door reads it for one caller. */
export function crewDoor(viewerId: string) {
  return crewSelect([viewerId])
}

interface CrewOwner {
  dissolved_at: Date | null
  /** The caller's member row, if they are in the crew (`crewDoor`). */
  members: { user_id: string }[]
}

/** A block either way between a person and any of these viewers. */
/**
 * Kept apart from any of these viewers: a block either way, or a closed
 * conversation (an unmatch is permanent — C6, lib/crews/blocks.ts).
 */
function blocksWith(viewerIds: string[]) {
  const closed = { closed_at: { not: null } }
  return {
    blocked_users: { where: { blocked_id: { in: viewerIds } }, select: { blocked_id: true } },
    blocked_by: { where: { blocker_id: { in: viewerIds } }, select: { blocker_id: true } },
    conversations_as_user1: { where: { user2_id: { in: viewerIds }, ...closed }, select: { user2_id: true } },
    conversations_as_user2: { where: { user1_id: { in: viewerIds }, ...closed }, select: { user1_id: true } },
  }
}

/**
 * One side's crew, as the Blend door reads it for these viewers: their own
 * member rows, and every member in a block with one of them — the two things
 * the door asks of a side. Never the whole crew.
 */
function blendSideSelect(viewerIds: string[]) {
  return {
    select: {
      dissolved_at: true,
      hidden_at: true,
      members: {
        where: {
          user: { suspended_at: null, deletedAt: null },
          OR: [
            { user_id: { in: viewerIds } },
            {
              user: {
                OR: [
                  { blocked_users: { some: { blocked_id: { in: viewerIds } } } },
                  { blocked_by: { some: { blocker_id: { in: viewerIds } } } },
                  { conversations_as_user1: { some: { user2_id: { in: viewerIds }, closed_at: { not: null } } } },
                  { conversations_as_user2: { some: { user1_id: { in: viewerIds }, closed_at: { not: null } } } },
                ],
              },
            },
          ],
        },
        select: { user_id: true, user: { select: blocksWith(viewerIds) } },
      },
    },
  }
}

/** Everything the Blend door reads, for these viewers. Every viewer-specific row names its viewer. */
function blendSelect(viewerIds: string[]) {
  return {
    select: {
      closes_at: true,
      closed_at: true,
      b_user_id: true,
      // At the occurrence: a check-in there, whenever (attendance outlives presence).
      occurrence: {
        select: {
          // The event whose room names a Blend's people (`namesInRoom`): carried so the chat list need not ask.
          event_id: true,
          check_ins: { where: { user_id: { in: viewerIds }, check_in_time: { not: null } }, select: { user_id: true } },
        },
      },
      a_crew: blendSideSelect(viewerIds),
      b_crew: blendSideSelect(viewerIds),
      b_user: { select: { suspended_at: true, deletedAt: true, ...blocksWith(viewerIds) } },
    },
  }
}

/** The Blend behind a room, as its door reads it for one caller. */
export function blendDoor(viewerId: string) {
  return blendSelect([viewerId])
}

/** The board post behind a room, as its door reads it for one caller. */
export function boardPostDoor(viewerId: string) {
  return boardPostSelect([viewerId])
}

interface Blocks {
  blocked_users: { blocked_id: string }[]
  blocked_by: { blocker_id: string }[]
  conversations_as_user1: { user2_id: string }[]
  conversations_as_user2: { user1_id: string }[]
}
interface BlendSide {
  dissolved_at: Date | null
  hidden_at: Date | null
  members: { user_id: string; user: Blocks }[]
}
interface BlendOwner {
  closes_at: Date
  closed_at: Date | null
  b_user_id: string | null
  occurrence: { check_ins: { user_id: string }[] }
  a_crew: BlendSide
  b_crew: BlendSide | null
  b_user: (Blocks & { suspended_at: Date | null; deletedAt: Date | null }) | null
}

/**
 * The door rows for ONE kind of room, for one caller: `{}` for an event's room,
 * which has no owner to ask. Not all three kinds' doors at once: Prisma 7 runs
 * every `include` level as its own statement even under a null parent, so
 * selecting every kind on every room lookup made an event room 34 statements
 * (6.6 ms locally, against 2.5 ms with the kind read first). A kind added
 * without an arm fails the `never` below at compile time, and a door that was
 * not selected is read by `roomOwnerDenial` as hidden, never as open.
 */
export function ownerDoorFor(kind: chat_group_kind, viewerId: string): Prisma.chat_groupsSelect {
  return doorSelect(kind, [viewerId])
}

function doorSelect(kind: chat_group_kind, viewerIds: string[]): Prisma.chat_groupsSelect {
  switch (kind) {
    case "event":
      return {}
    case "board_post":
      return { board_post: boardPostSelect(viewerIds) }
    case "crew":
      return { crew: crewSelect(viewerIds) }
    case "blend":
      return { blend: blendSelect(viewerIds) }
    default: {
      const unknown: never = kind
      void unknown
      return {}
    }
  }
}

interface OwnerDoors {
  board_post: BoardPostOwner | null
  crew: CrewOwner | null
  blend: BlendOwner | null
}

/**
 * A room the caller already read (with its `kind`), plus the door its kind
 * asks of its owner, for this caller. An event's room costs nothing more; any
 * other pays one read of its own owner's rows. If that read finds no room the
 * door stays unread and `roomOwnerDenial` refuses it.
 */
export async function withOwnerDoor<R extends { kind: chat_group_kind }>(
  chatGroupId: string,
  viewerId: string,
  room: R
): Promise<R & Partial<OwnerDoors>>
export async function withOwnerDoor<R extends { kind: chat_group_kind }>(
  chatGroupId: string,
  viewerId: string,
  room: R | null
): Promise<(R & Partial<OwnerDoors>) | null>
export async function withOwnerDoor<R extends { kind: chat_group_kind }>(
  chatGroupId: string,
  viewerId: string,
  room: R | null
): Promise<(R & Partial<OwnerDoors>) | null> {
  if (!room || room.kind === "event") return room
  const door = (await db.chat_groups.findUnique({
    where: { id: chatGroupId },
    select: ownerDoorFor(room.kind, viewerId),
  })) as Partial<OwnerDoors> | null
  return { ...room, ...door }
}

/**
 * Whether this person may be in this room at all, before anything about their
 * row. An event's room asks `eventRoomAdmits` (D-064): a check-in at the
 * event, read from the `checkInCount` the door's own select carries, or
 * `operatesEvent`, asked only when there is none, so a checked-in guest's door
 * costs nothing more. Any other kind answers true here: its owner decides
 * (`roomOwnerDenial`). Every door passes the answer as `membership.admitted`.
 */
export async function admittedTo(
  userId: string,
  room: { kind: chat_group_kind; event: ({ id: string; kind: event_kind } & CheckInCounted) | null }
): Promise<boolean> {
  if (room.kind !== "event") return true
  // An event's room without its event loaded admits nobody (the read and write rules call it hidden).
  if (!room.event) return false
  const checkedIn = room.event._count.check_ins > 0
  if (eventRoomAdmits(room.event, { checkedIn, operates: false })) return true
  return eventRoomAdmits(room.event, { checkedIn, operates: await operatesEvent(userId, room.event.id) })
}

interface RoomOwners<E> {
  kind: chat_group_kind
  event: E | null
  /** Optional, all three: a door that was not read fails closed rather than failing to compile into an open one. */
  board_post?: BoardPostOwner | null
  crew?: CrewOwner | null
  blend?: BlendOwner | null
}

const blocksUser = (b: Blocks, userId: string) =>
  b.blocked_users.some((x) => x.blocked_id === userId) ||
  b.blocked_by.some((x) => x.blocker_id === userId) ||
  b.conversations_as_user1.some((x) => x.user2_id === userId) ||
  b.conversations_as_user2.some((x) => x.user1_id === userId)

const onSide = (side: BlendSide | null, userId: string) =>
  !!side && !side.dissolved_at && side.members.some((m) => m.user_id === userId)

const sideBlocks = (side: BlendSide | null, userId: string) =>
  !!side && side.members.some((m) => m.user_id !== userId && blocksUser(m.user, userId))

/**
 * The Blend door (plan v2 §6). Gone for everyone once it closes — on its clock,
 * whether or not the sweeper has run, or early when a side's crew dissolved or
 * was hidden. For one person: on a side (a member of that crew now, or the
 * matched person), at the occurrence, and kept apart (a block or a closed
 * conversation, C6) from nobody on the other side. A block across the sides
 * hides THAT PAIR — each is refused here — and the room goes on for everyone
 * else (D-9). Who is in it at all is the room's member rows: a snapshot of who
 * was here when it matched (C3), so the routes' "no row, no room" refuses a
 * late arrival before this is asked.
 */
function blendDenial(blend: BlendOwner | null | undefined, userId: string, now: Date = new Date()): "hidden" | "not_member" | null {
  if (!blend || blend.closed_at || blend.closes_at <= now) return "hidden"
  // A side dissolved or hidden by a moderator ends it for everyone, whether or
  // not its close has landed yet (a like racing the close cannot keep it open).
  if ([blend.a_crew, blend.b_crew].some((side) => side?.dissolved_at || side?.hidden_at)) return "hidden"
  const solo = blend.b_user_id === userId && !!blend.b_user && !blend.b_user.suspended_at && !blend.b_user.deletedAt
  const onA = onSide(blend.a_crew, userId)
  const onB = onSide(blend.b_crew, userId) || solo
  if (!onA && !onB) return "not_member"
  if (!blend.occurrence.check_ins.some((c) => c.user_id === userId)) return "not_member"
  const blockedAcross =
    (onA && (sideBlocks(blend.b_crew, userId) || (!!blend.b_user && blend.b_user_id !== userId && blocksUser(blend.b_user, userId)))) ||
    (onB && sideBlocks(blend.a_crew, userId))
  return blockedAcross ? "hidden" : null
}

function crewDenial(crew: CrewOwner | null | undefined, userId: string): "hidden" | "not_member" | null {
  // A dissolved crew's room is archived and gone for everyone (D-15).
  if (!crew || crew.dissolved_at) return "hidden"
  return crew.members.some((m) => m.user_id === userId) ? null : "not_member"
}

function boardPostDenial(post: BoardPostOwner | null, userId: string): "hidden" | "not_member" | null {
  // A removed post (withdrawn, or taken down by moderation) closes its room,
  // and so does a hidden event, which takes its board with it (SCRUM-8).
  if (!post || post.deleted_at || eventHidesRoom(post.event)) return "hidden"
  const named = [
    ...post.requests.map((r) => r.from_user_id),
    ...post.author.blocked_users.map((b) => b.blocked_id),
    ...post.author.blocked_by.map((b) => b.blocker_id),
  ]
  // Read for somebody else: never let it answer for this caller.
  if (named.some((id) => id !== userId)) return "hidden"
  if (post.author_id === userId) return null
  // The board treats a block as a withdrawn post; the room goes with it, for this pair.
  if (post.author.blocked_users.length > 0 || post.author.blocked_by.length > 0) return "hidden"
  return post.requests.length > 0 ? null : "not_member"
}

/**
 * Whether the room's owner admits this person: the per-kind half of the door,
 * before anything about their member row. `hidden` means the room is not
 * there for them (answer 404); `not_member` that it is, and they are not in
 * it.
 */
export function roomOwnerDenial(
  room: RoomOwners<{ status?: string; deleted_at: Date | null }>,
  userId: string
): "hidden" | "not_member" | null {
  switch (room.kind) {
    case "event":
      return !room.event || eventHidesRoom(room.event) ? "hidden" : null
    case "board_post":
      return boardPostDenial(room.board_post ?? null, userId)
    case "crew":
      return crewDenial(room.crew, userId)
    case "blend":
      return blendDenial(room.blend, userId)
    default: {
      const unknown: never = room.kind
      void unknown
      return "hidden"
    }
  }
}

/**
 * Why somebody may not read a room — its history, roster, socket. One rule for
 * every kind; an event's room is `roomReadDenial`, with `membership.admitted`
 * from `admittedTo`.
 */
export function roomReadDenialFor<E extends Parameters<typeof roomReadDenial>[1]>(
  room: RoomOwners<E>,
  membership: Parameters<typeof roomReadDenial>[0],
  userId: string,
  now: Date = new Date()
): ReadDenial | null {
  if (room.kind === "event") return room.event ? roomReadDenial(membership, room.event, now) : "hidden"
  const owner = roomOwnerDenial(room, userId)
  if (owner) return owner
  // Closed with its event's room, and gone with it (SCRUM-1026): kept server-side only, read by nobody.
  if (room.kind === "board_post" && room.board_post && now >= chatClosesAt(room.board_post.event)) return "hidden"
  if (!membership) return "not_member"
  if (membership.status === "banned") return "banned"
  if (leftByChoice(membership)) return "not_member"
  return null
}

/**
 * Why a member may not write. An event's room is `mayWriteToRoom`, with
 * `membership.admitted` from `admittedTo`. Any other room is open until its owner's clock or a lock or archive
 * closes it, and the owner must still admit the writer.
 *
 * `not_member` is the owner's answer — a member row whose owner no longer
 * admits them — and a route answers it as it answers no member row at all.
 */
export function mayWriteToRoomFor<E extends Parameters<typeof mayWriteToRoom>[1]>(
  room: RoomOwners<E> & { status: chat_group_status },
  membership: Parameters<typeof mayWriteToRoom>[0],
  userId: string,
  now: Date = new Date()
): WriteDenial | { reason: "not_member" } | null {
  if (room.kind === "event") return room.event ? mayWriteToRoom(membership, room.event, room, now) : { reason: "hidden" }
  const owner = roomOwnerDenial(room, userId)
  if (owner === "hidden") return { reason: "hidden" }
  if (owner === "not_member") return { reason: "not_member" }
  if (membership.status === "banned") return { reason: "banned" }
  if (membership.status === "muted") return { reason: "muted" }
  const window = roomWindowFor(room, now)
  if (!window.open) return { reason: window.reason }
  if (membership.status === "left") return { reason: "left" }
  return null
}

/**
 * Whether the room takes writes now. An event's room has its calendar window
 * (`chatWindowState`). A board post's closes with it, a day after its event
 * ends (`chatClosesAt`) — on the clock, whether or not the sweeper has archived it yet —
 * and before that when locked or archived. A crew's has no clock: it is open
 * until it is locked or archived (a dissolved crew's is). A Blend's closes at
 * its `closes_at` (the occurrence's end + `OWNER_ROOM_HOURS`), or earlier when
 * a side's crew dissolved or was hidden.
 */
export function roomWindowFor<E extends Parameters<typeof chatWindowState>[0]>(
  room: {
    kind: chat_group_kind
    status: chat_group_status
    event: E | null
    board_post?: { event: { end_time: Date; kind?: event_kind } } | null
    blend?: { closes_at: Date; closed_at: Date | null } | null
  },
  now: Date = new Date()
): ChatWindowState {
  if (room.kind === "event") return room.event ? chatWindowState(room.event, room, now) : { open: false, reason: "hidden" }
  if (room.kind === "crew") return room.status === "active" ? { open: true } : { open: false, reason: room.status }
  if (room.kind === "blend") {
    if (!room.blend || room.blend.closed_at) return { open: false, reason: "hidden" }
    if (room.status !== "active") return { open: false, reason: room.status }
    return now >= room.blend.closes_at ? { open: false, reason: "window_closed" } : { open: true }
  }
  if (room.kind !== "board_post" || !room.board_post) return { open: false, reason: "hidden" }
  if (room.status !== "active") return { open: false, reason: room.status }
  if (now >= chatClosesAt(room.board_post.event)) return { open: false, reason: "window_closed" }
  return { open: true }
}

/**
 * Who the owner of a room that is not an event's admits, out of `candidates`
 * — for a delivery (`emitAsSeenBy` re-asks on every fan-out, so a room its
 * owner closed stops reaching people even before anything evicts them) and for
 * the roster. Null for an event's room: its door is the member row, as before.
 *
 * One read, then `roomOwnerDenial` per person on that person's rows, so this
 * cannot disagree with the door.
 */
export async function ownerAdmits(chatGroupId: string, candidates: string[]): Promise<Set<string> | null> {
  // The kind first: an event's room has no owner, and selecting every kind's rows to learn that was 34 statements.
  const found = await db.chat_groups.findUnique({ where: { id: chatGroupId }, select: { kind: true } })
  if (!found) return new Set()
  if (found.kind === "event") return null
  const rows = (await db.chat_groups.findUnique({ where: { id: chatGroupId }, select: doorSelect(found.kind, candidates) })) as Partial<OwnerDoors> | null
  if (!rows) return new Set()
  const room = { kind: found.kind, board_post: rows.board_post ?? null, crew: rows.crew ?? null, blend: rows.blend ?? null }
  if (room.kind === "crew") return new Set(candidates.filter((id) => crewDenial(room.crew, id) === null))
  if (room.kind === "blend") return new Set(candidates.filter((id) => blendDenial(room.blend, id) === null))
  const post = room.board_post
  return new Set(
    candidates.filter(
      (id) =>
        roomOwnerDenial(
          {
            kind: room.kind,
            event: null,
            board_post: post && {
              ...post,
              requests: post.requests.filter((r) => r.from_user_id === id),
              author: {
                blocked_users: post.author.blocked_users.filter((b) => b.blocked_id === id),
                blocked_by: post.author.blocked_by.filter((b) => b.blocker_id === id),
              },
            },
          },
          id
        ) === null
    )
  )
}

/**
 * `ownerAdmits` for many Blend rooms at once — one read however many — for a
 * screen that lists a person's Blends (`blendsOf`): which of `candidates` each
 * room's door lets in now. A room that is not a Blend's admits nobody here.
 */
export async function blendAdmitsMany(roomIds: readonly string[], candidates: readonly string[]): Promise<Map<string, Set<string>>> {
  if (roomIds.length === 0 || candidates.length === 0) return new Map()
  const rooms = await db.chat_groups.findMany({
    where: { id: { in: [...roomIds] }, kind: "blend" },
    select: { id: true, blend: blendSelect([...candidates]) },
  })
  return new Map(rooms.map((r) => [r.id, new Set(candidates.filter((id) => blendDenial(r.blend, id) === null))]))
}

/**
 * The rooms of these Blends whose door admits `viewerId` now, with each
 * room's name: the bell's `display.context` for a `blend` row (S-2).
 *
 * The same rule as the room (`blendDenial`), fed by flat set-based reads
 * rather than `blendSelect`'s nested one, which Prisma sends relation by
 * relation (about 25 statements for one Blend on the bell, review M1). The
 * reads: the Blends with their rooms, their crews, the crews' members still
 * here, the reader's check-ins at the occurrences, the solo people. `apart` is
 * everybody kept apart from the reader (a block either way, or a closed
 * conversation: `blocksBetween`'s rule from the reader's side), which the
 * caller reads once for every door on the page.
 */
export async function admittingBlendRooms(
  blendIds: readonly string[],
  viewerId: string,
  apart: ReadonlySet<string> | Promise<ReadonlySet<string>>
): Promise<Array<{ id: string; name: string; blendId: string }>> {
  if (blendIds.length === 0) return []
  const blends = await db.blends.findMany({
    where: { id: { in: [...blendIds] } },
    select: {
      id: true,
      closes_at: true,
      closed_at: true,
      b_user_id: true,
      occurrence_id: true,
      a_crew_id: true,
      b_crew_id: true,
      room: { select: { id: true, name: true } },
    },
  })
  const withRooms = blends.filter((b) => b.room)
  if (withRooms.length === 0) return []
  const crewIds = [...new Set(withRooms.flatMap((b) => [b.a_crew_id, ...(b.b_crew_id ? [b.b_crew_id] : [])]))]
  const soloIds = [...new Set(withRooms.flatMap((b) => (b.b_user_id ? [b.b_user_id] : [])))]
  const [crews, members, checkIns, solos, keptApart] = await Promise.all([
    db.crews.findMany({ where: { id: { in: crewIds } }, select: { id: true, dissolved_at: true, hidden_at: true } }),
    // As `blendSideSelect` reads them: members whose account is still here.
    db.crew_members.findMany({
      where: { crew_id: { in: crewIds }, user: { suspended_at: null, deletedAt: null } },
      select: { crew_id: true, user_id: true },
    }),
    db.event_check_ins.findMany({
      where: { occurrence_id: { in: [...new Set(withRooms.map((b) => b.occurrence_id))] }, user_id: viewerId, check_in_time: { not: null } },
      select: { occurrence_id: true },
    }),
    soloIds.length ? db.user.findMany({ where: { id: { in: soloIds } }, select: { id: true, suspended_at: true, deletedAt: true } }) : [],
    apart,
  ])
  // A person's blocks with the reader, in the shape `blendDenial` reads: one entry when kept apart, none otherwise.
  const blocksOf = (id: string): Blocks => ({
    blocked_users: keptApart.has(id) ? [{ blocked_id: viewerId }] : [],
    blocked_by: [],
    conversations_as_user1: [],
    conversations_as_user2: [],
  })
  const crewOf = new Map(crews.map((c) => [c.id, c]))
  const side = (crewId: string | null): BlendSide | null => {
    const crew = crewId ? crewOf.get(crewId) : undefined
    if (!crew) return null
    const people = members.filter((m) => m.crew_id === crew.id)
    return { dissolved_at: crew.dissolved_at, hidden_at: crew.hidden_at, members: people.map((m) => ({ user_id: m.user_id, user: blocksOf(m.user_id) })) }
  }
  const here = new Set(checkIns.map((c) => c.occurrence_id))
  const soloOf = new Map(solos.map((u) => [u.id, u]))
  return withRooms.flatMap((b) => {
    const a = side(b.a_crew_id)
    if (!a) return []
    const solo = b.b_user_id ? soloOf.get(b.b_user_id) : undefined
    const owner: BlendOwner = {
      closes_at: b.closes_at,
      closed_at: b.closed_at,
      b_user_id: b.b_user_id,
      occurrence: { check_ins: here.has(b.occurrence_id) ? [{ user_id: viewerId }] : [] },
      a_crew: a,
      b_crew: side(b.b_crew_id),
      b_user: solo ? { suspended_at: solo.suspended_at, deletedAt: solo.deletedAt, ...blocksOf(solo.id) } : null,
    }
    return blendDenial(owner, viewerId) === null ? [{ id: b.room!.id, name: b.room!.name, blendId: b.id }] : []
  })
}

/**
 * Everybody a room that is not an event's admits, for its roster: a board
 * post's author and the accepted askers, a crew's members, a Blend's snapshot
 * of the people here when it matched. Null for an event's room.
 */
export async function ownerRoster(chatGroupId: string): Promise<Set<string> | null> {
  const room = await db.chat_groups.findUnique({
    where: { id: chatGroupId },
    select: {
      kind: true,
      board_post: { select: { author_id: true, requests: { where: { status: "accepted" }, select: { from_user_id: true } } } },
      crew: { select: { members: { select: { user_id: true } } } },
      // A Blend's people are its snapshot: the member rows made at match time (C3).
      members: { select: { user_id: true } },
    },
  })
  if (!room) return new Set()
  if (room.kind === "event") return null
  const candidates = room.board_post
    ? [room.board_post.author_id, ...room.board_post.requests.map((r) => r.from_user_id)]
    : room.kind === "blend"
      ? room.members.map((m) => m.user_id)
      : (room.crew?.members.map((m) => m.user_id) ?? [])
  return candidates.length ? ownerAdmits(chatGroupId, candidates) : new Set()
}

/**
 * This person's ban in an event's room, or null: the reads that are the room's
 * without being its chat — the night's people, the match deck — refuse a
 * banned member exactly as the chat does (`bannedRefusal`, `USER_BANNED`).
 * A check-in alone let them in; the ban stopped their posts and served them
 * the people (security review, SV6). No row is no ban: attendance is the door,
 * and a member row is only made in the room.
 */
export async function eventRoomBan(eventId: string, userId: string): Promise<{ banned_by: string | null } | null> {
  return db.chat_group_members.findFirst({
    where: { user_id: userId, ...HOST_BAN, chat_group: { event_id: eventId } },
    select: { banned_by: true },
  })
}

/**
 * A host's ban: `banned_by` set. A suspension bans every room with `banned_by:
 * null`, and reinstating does not unban (memory: reinstate leaves room bans),
 * so counting those would keep a reinstated person out of the people of every
 * room they were ever in (review M2). The chat keeps its own rule.
 */
const HOST_BAN = { status: "banned" as const, banned_by: { not: null } }

/**
 * A `User` filter for the lists that name a room's people — the roster, the
 * deck, the crews here: not banned by a host from this room (review M3). A
 * banned member listed but answered "not here" everywhere else would give the
 * ban away. `chatGroup` picks the room: `{ event_id }`, or by occurrence.
 */
export function notHostBannedFrom(chatGroup: Prisma.chat_groupsWhereInput) {
  return { chat_group_memberships: { none: { ...HOST_BAN, chat_group: chatGroup } } } satisfies Prisma.UserWhereInput
}

/**
 * The scope a room's handles are minted in (`lib/room-handle.ts`): its event
 * for an event's room, so every handle an installed client holds still
 * resolves; its own id and kind for any other. Throws for an event room with
 * no event, which the CHECK forbids — a handle minted from the wrong id would
 * be a different person, so there is no fallback.
 */
export function roomScope(room: { id: string; kind: chat_group_kind; event_id: string | null }): RoomScope {
  if (room.kind !== "event") return { kind: room.kind, groupId: room.id }
  if (!room.event_id) throw new Error(`Event room ${room.id} has no event`)
  return room.event_id
}
