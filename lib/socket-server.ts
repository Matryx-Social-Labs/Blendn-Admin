import { logger } from "./logger"
import { Server as HttpServer, type IncomingMessage } from "http"
import { Server, Socket, type RemoteSocket } from "socket.io"
import { verifyAccessToken, accountBlockReason } from "./mobile-auth"
import { db } from "./db"
import { socketOriginAllowed } from "./socket-origin"
import { logSocketRefusals } from "./socket-refusals"
import { startSponsoredScheduler } from "./sponsored-scheduler"
import { displayNameInConversation, firstName, isPseudonymous } from "./conversation-identity"
import { viewersHiddenFromMany } from "./room-people"
import { idInConversation } from "./conversation-handle"
import { keptApartFrom } from "./conversations"
import { chatJoinDenial, canJoinConversation, canJoinEvent, canJoinEventRoom, mayUseConversation } from "./socket-auth"
import { CHECK_IN_REQUIRED, CHECK_IN_REQUIRED_MESSAGE, liveInVenueDay } from "./chat-window"
import { authenticateDashboardSocket, eventOpsView, opsRoom, type OpsView } from "./socket-ops-auth"
import { readLiveSnapshot, type Held } from "./live-snapshot"
import { hereNowCoalesced, type HereNow } from "./attendee-counts"
import { roomHandle, type RoomScope } from "./room-handle"
import { ownerAdmits, roomOwnerDenial, roomScope, withOwnerDoor } from "./room-kind"
import { readableUrl } from "./tigris"
import { mayEmitTyping } from "./typing-gate"
import { isUuid } from "./api-input"
import { checkInDoorOf } from "./event-door"
import { createEventBudget } from "./socket-budget"
import { namesInRoom, recognisedInRoomBy } from "./identity"
import { forVenue, OPS_INTERVAL_MS, type LiveSnapshot, type VenueLiveSnapshot } from "./live-metrics"
import type { Prisma, user_role } from "@prisma/client"
import type { MutedBy } from "./moderation/types"

/** `error.data.code` on a refused handshake, by the account's state. */
const SOCKET_REFUSAL_CODE = {
  deleted: "ACCOUNT_DELETED",
  suspended: "ACCOUNT_SUSPENDED",
  staff: "ACCOUNT_STAFF",
  under_18: "AGE_RESTRICTED",
} as const

/*
 * The Socket.io instance lives on `globalThis`, not in this module.
 *
 * `server.ts` (ts-node in dev, `dist/server.js` in production) calls
 * `initSocketServer` on its copy of this file. Next.js bundles a SECOND copy of
 * `lib/socket-server.ts` into every route and server-action chunk that imports
 * it — the source map of `.next/server/chunks/` lists the file — and that
 * copy's `io` was null for ever. So every `emit*` below, called from a REST
 * route or a dashboard action, returned at `if (!io)` and delivered nothing:
 * a message posted to a room never reached the phones already in it, a
 * check-in never broadcast, a moderation decision never took the message off
 * anyone's screen. Only socket-to-socket traffic (typing, the ops tick) ever
 * worked, because those handlers run inside the initialising copy.
 *
 * Found by connecting a socket.io client, joining a room, posting through
 * the REST route and receiving nothing — in dev and against the production
 * build alike. Same trick `lib/db.ts` uses for the Prisma client: one process,
 * one `globalThis`, however many module instances.
 */
declare global {
  var __blendnSocketIo: Server<ClientToServerEvents, ServerToClientEvents> | null | undefined
}
const shared = globalThis as typeof globalThis & {
  __blendnSocketIo?: Server<ClientToServerEvents, ServerToClientEvents> | null
  /** When each room above `TYPING_ROOM_CAP` was last told `typing:several`. */
  __blendnTypingSeveralAt?: Map<string, number>
}
function currentIo(): Server<ClientToServerEvents, ServerToClientEvents> | null {
  return shared.__blendnSocketIo ?? null
}

/** The dashboard's own address, beside the host its page is served by. */
const DASHBOARD_ORIGINS = process.env.NEXTAUTH_URL ? [process.env.NEXTAUTH_URL] : []

// The socket server's own list, not middleware.ts's: a page passes by it or by the host it is served from.
export const ALLOWED_ORIGINS = ["https://api.blendn.app", "https://blendn.app", ...DASHBOARD_ORIGINS]

/** The one origin rule, for both transports and both of the library's gates in `initSocketServer`. */
const originAllowed = (req: Pick<IncomingMessage, "headers">) =>
  socketOriginAllowed(req.headers.origin, req.headers.host, ALLOWED_ORIGINS, req.headers["x-forwarded-proto"])

// Socket events
export interface ServerToClientEvents {
  /**
   * A row landed in your notifications bell. The kind only; the app reads the
   * row through `GET /notifications`. Emitted by `lib/push-notifications.ts`
   * to `user:{id}`.
   */
  "notification:new": (data: { kind: string }) => void
  /**
   * Your Go Live at a venue ended, and your sockets have left its rooms (the
   * chat, the roster, the counter). `reason` is the checkout's: `expired` when
   * the window ran out (or the day reset), `event_started` when a real event
   * took the venue over (the push says which), otherwise how you left. To
   * `user:{id}` only.
   */
  "live:ended": (data: { eventId: string; reason: string }) => void
  /**
   * Somebody in one of your DMs showed who they are (or both have now): re-read
   * `GET /conversations/:id`. Content-free: the id you already hold, no name or
   * photo. To the other participant's `user:{id}` room only.
   */
  "private:revealed": (data: { conversationId: string }) => void
  // Event-related
  /**
   * A check-in happened. Deliberately carries no name.
   *
   * This is the room anyone who opened the event can join, so it drives the
   * live counter and nothing else. `userId` stays so a client can recognise
   * its own check-in; the pseudonym moved to `event:room:checkin`.
   *
   * Every `userId` on these payloads is the recipient's own real id or, for
   * anybody else, that person's handle in this event (`lib/room-handle.ts`,
   * SCRUM-371) — `emitAsSeenBy` sends each socket its own copy.
   */
  "event:checkin": (data: {
    eventId: string
    /** Their handle in this room; ABSENT on a friend's copy (D23: a friend knows the handle's pseudonym), and on nobody else's. */
    userId?: string
    checkInTime: string
    /**
     * Distinct people here now (`hereNowFor`: seen within 30 minutes) — goes down on a
     * checkout. Not `checkInCount`, which is "ever attended".
     * Absent only when the count query failed; keep the last one you had.
     */
    hereCount?: number
    /** Still checked in, not seen for 30 minutes: "here earlier" (D-065). Absent with `hereCount`. */
    earlierCount?: number
    /** Deprecated: equals `hereCount` (SCRUM-1573). Absent with it. */
    hereConfirmed?: number
  }) => void
  /** Who arrived, by pseudonym. Only to `event:room:{id}` — checked-in only. Never for an arriver the roster hides (`show_online` off). */
  "event:room:checkin": (data: {
    eventId: string
    userId: string
    userName: string
    /** `userName` is their name, not the pseudonym (SCRUM-1067): the deck card's `revealed`. */
    revealed: boolean
    userImage?: string
    checkInTime: string
    /** As on `event:checkin`. */
    hereCount?: number
    /** As on `event:checkin`. */
    earlierCount?: number
    /** As on `event:checkin`. */
    hereConfirmed?: number
  }) => void
  "event:checkout": (data: {
    eventId: string
    /** As on `event:checkin`: absent on a friend's copy. */
    userId?: string
    checkOutTime: string
    /** As on `event:checkin`. */
    hereCount?: number
    /** As on `event:checkin`. */
    earlierCount?: number
    /** As on `event:checkin`. */
    hereConfirmed?: number
  }) => void
  /**
   * Your board post was taken down by a moderator or the automatic check (SV9).
   * To your own `user:{id}` room only; ids, nothing of the post's words. A
   * `board_post_removed` push and bell row go with it.
   */
  "board:postRemoved": (data: { eventId: string; postId: string }) => void
  /**
   * The event was cancelled. Everyone checked in has been checked out (their
   * check-in is `cancelled`, their presence closed `ended`); the room is empty.
   * One emit to `event:{id}` and `event:room:{id}`, never one per person, and it
   * carries nothing but the id.
   */
  "event:cancelled": (data: { eventId: string }) => void
  /**
   * A mutual like, to each side's `user:{id}` room. `name` is the other person
   * as this recipient sees them — pseudonym unless they revealed. No photo.
   * `otherUserId` is their handle in this event: the same string the roster
   * and the match deck show for them.
   */
  "room:match": (data: {
    eventId: string
    otherUserId: string
    conversationId: string
    name: string
  }) => void
  /**
   * "Your Friends here changed: refetch `GET /events/:id/friends-here`." Content-free
   * (no id, no name) and only to the people it concerns, never to the room.
   */
  "room:friends": (data: { eventId: string }) => void
  /** Somebody in the room waved at you (recorded: `GET /events/:id/waves`). `fromUserId` is their handle here. */
  "room:wave": (data: {
    eventId: string
    fromUserId: string
    fromName: string
  }) => void
  /** A crew here waved at you (recorded: `crewWaves` on the same list). The crew only, never who tapped. */
  "room:crew_wave": (data: { eventId: string; fromCrewId: string; fromName: string }) => void
  "event:interestUpdate": (data: {
    eventId: string
    interested: boolean
    interestCount: number
    userId: string
  }) => void
  /** The going count after an RSVP or a withdrawal (`emitEventRsvpUpdate`). */
  "event:rsvpUpdate": (data: { eventId: string; rsvpCount: number }) => void

  // Chat-related
  "chat:message": (data: {
    chatGroupId: string
    message: {
      id: string
      content: string
      type: string
      /**
       * What kind of thing this is when `type` is busy carrying the media
       * kind. A sponsored send persists `type: "image"` or `"text"` and marks
       * itself with `metadata.sponsored_message_id`; the history serves that
       * metadata, the wire did not — so live, an ad arrived as a text message
       * from "Sponsored" and the client drew it as a peer's bubble (K3.4).
       */
      kind?: "sponsored"
      /** On a sponsored message: its brand's name, when it has one (SCRUM-1072). Absent otherwise; the app then says "Partner". */
      sponsorName?: string
      /** On a `poll` message: the poll to read and vote on (`/events/:eventId/polls/:pollId`). */
      pollId?: string
      userId: string
      userName: string
      userImage?: string
      createdAt: string
      parentId?: string
    }
  }) => void
  "chat:typing": (data: {
    chatGroupId: string
    userId: string
    userName: string
    isTyping: boolean
  }) => void
  /** A room above `TYPING_ROOM_CAP` sockets: somebody is typing. No names, no count, no stop. */
  "typing:several": (data: { chatGroupId: string }) => void
  /*
   * The tally, never who reacted (CHAT.md:119). This still declared the old
   * `{ userId, emoji, action }` shape after the emitter moved to counts; it
   * never failed to typecheck because `io` was an untyped `Server`.
   */
  "chat:reaction": (data: {
    chatGroupId: string
    messageId: string
    tally: { emoji: string; count: number }[]
  }) => void

  // Private messaging
  "private:message": (data: {
    conversationId: string
    message: {
      id: string
      conversationId: string
      senderId: string
      sender: { id: string; name: string | null; image: string | null }
      text: string | null
      mediaUrl: string | null
      mediaType: string | null
      isRead: boolean
      createdAt: Date
    }
  }) => void
  "private:typing": (data: {
    conversationId: string
    userId: string
    userName: string
    isTyping: boolean
  }) => void
  "private:read": (data: {
    conversationId: string
    messageIds: string[]
    readBy: string
  }) => void
  /**
   * These messages reached the recipient's app (SCRUM-408): ✓✓ delivered. Sent
   * whatever the recipient's read-receipt setting, as WhatsApp and Signal do;
   * reading stays behind `private:read`.
   */
  "private:delivered": (data: { conversationId: string; messageIds: string[] }) => void

  // Moderation events
  "chat:messageDeleted": (data: { chatGroupId: string; messageId: string; moderation?: boolean; userId?: string }) => void
  "chat:memberBanned": (data: { chatGroupId: string; userId: string; banned: boolean }) => void
  /** `mutedBy` only on the muted member's own copy of a mute (`emitChatMemberMuted`). */
  "chat:memberMuted": (data: { chatGroupId: string; userId: string; muted: boolean; reason?: string; mutedBy?: MutedBy }) => void
  /**
   * Somebody left the room themselves. `userId` is the leaver's handle in this
   * event for everyone else, their own real id on their own sockets — the same
   * rule as every roster payload (SCRUM-371). Drop them from the roster.
   */
  "chat:memberLeft": (data: { chatGroupId: string; userId: string }) => void

  // System events
  // `reasonCode` beside `FORBIDDEN` when the refusal has a remedy: CHECK_IN_REQUIRED on `join:chat` (D-064).
  error: (data: { message: string; code?: string; reasonCode?: string; eventId?: string }) => void
  connected: (data: { userId: string }) => void

  /**
   * Live operations aggregate. Dashboard-only; carries no attendee rows. A venue
   * watching a night it does not run gets the ranged copy (SCRUM-516).
   */
  "ops:snapshot": (data: LiveSnapshot | VenueLiveSnapshot) => void
}

export interface ClientToServerEvents {
  // Join/leave rooms
  "join:event": (eventId: string) => void
  "leave:event": (eventId: string) => void
  /** The roster room. Requires a check-in; carries pseudonyms. */
  "join:event:room": (eventId: string) => void
  "leave:event:room": (eventId: string) => void
  /** Dashboard-only live operations room. */
  "join:eventOps": (eventId: string) => void
  "leave:eventOps": (eventId: string) => void
  "join:chat": (chatGroupId: string) => void
  "leave:chat": (chatGroupId: string) => void
  "join:conversation": (conversationId: string) => void
  "leave:conversation": (conversationId: string) => void

  // Chat actions
  "chat:startTyping": (chatGroupId: string) => void
  "chat:stopTyping": (chatGroupId: string) => void

  // Private messaging actions
  "private:startTyping": (conversationId: string) => void
  "private:stopTyping": (conversationId: string) => void
  "private:markRead": (conversationId: string, messageIds: string[]) => void
  /** The app received these messages (a socket delivery or a push it handled). */
  "private:delivered": (conversationId: string, messageIds: string[]) => void
}

interface SocketData {
  userId: string
  email: string
  /**
   * Which scheme authenticated this socket. Dashboard sockets are the only
   * ones allowed into `:ops` rooms, and attendee sockets must never be —
   * the two carry completely different payloads.
   */
  principal: "mobile" | "dashboard"
  /** Present only for dashboard principals. */
  role?: user_role
}

// Authenticated socket type
export type AuthenticatedSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>

/*
 * The sponsored-message scheduler used to live here, as `setInterval` handles in
 * a `Map`. It is now `lib/sponsored-scheduler.ts`, which keeps the schedule in
 * the database — a timer in process memory lost every campaign on deploy and
 * duplicated every one of them the moment a second container existed.
 */


/*
 * Per-event snapshot broadcasting.
 *
 * A timer runs only while someone is watching that event, and stops itself
 * when the last watcher leaves. The alternative — one global tick over every
 * live event — burns queries for rooms nobody has open, which at 5-second
 * granularity is most of them most of the time.
 */
interface OpsLoop {
  timer: NodeJS.Timeout | undefined
  /** The event, its days and "Meeting tonight", held between ticks and shared with every join (`Held`). */
  held: Held
  /** Marks the loop stopped so an in-flight pass does not schedule a successor. */
  stop: () => void
}

const opsTimers = new Map<string, OpsLoop>()
/** Events a socket may send per window; a reconnect re-joining dozens of rooms is far below it. */
const SOCKET_EVENT_BUDGET = 120
const SOCKET_EVENT_WINDOW_MS = 10_000

export function startOpsBroadcast(eventId: string): void {
  const io = currentIo()
  if (!io || opsTimers.has(eventId)) return

  /*
   * Self-scheduling, not `setInterval`.
   *
   * This was the one loop in the codebase using `setInterval` with an async
   * body -- `lib/presence-sweeper.ts` and `lib/sentiment-sweeper.ts` both
   * schedule the next pass from the end of the current one, and both carry a
   * comment saying a slow pass must not overlap the next.
   *
   * It matters more here than there. `readLiveSnapshot` issues **eight** round
   * trips per pass -- two sequential (the event, then its occurrence) and six
   * held concurrently -- every five seconds per watched event.
   *
   * That count and the indexing were re-measured on 2026-09-10: every one of
   * the six concurrent predicates now has a matching index, so the "three of
   * them unindexed" this comment used to claim is closed. The number is stated
   * because it is the input to the pool arithmetic below, and a stale one sends
   * the next reader to reopen a solved problem. A pass that
   * takes longer than five seconds under load starts the next one on top of
   * it, and each overlapping pass makes the database slower, which makes the
   * next pass longer. The failure is not a slow screen, it is a queue that
   * cannot drain -- and it is on the Socket.io event loop, so chat delivery
   * queues behind it.
   *
   * The `stopped` flag is the re-entrancy guard's other half: `stopOpsBroadcast`
   * can fire while a pass is awaiting, and without it the pass would schedule a
   * successor after the timer was cleared.
   */
  let stopped = false
  // The event and its days, and "Meeting tonight", read once a minute rather than every pass (`Held`).
  const held: Held = {}
  const state: OpsLoop = { timer: undefined, held, stop: () => { stopped = true } }

  const tick = async (): Promise<void> => {
    try {
      // One snapshot per pass, shaped per room: the venue's copy is the host's
      // with its counts rounded, never a second round of queries.
      const views = (["host", "venue"] as const).map((view) => ({ view, room: opsRoom(eventId, view) }))
      const watched = await Promise.all(
        views.map(async (v) => ((await io.in(v.room).fetchSockets()).length > 0 ? v : null))
      )
      const rooms = watched.filter((v) => v !== null)
      if (rooms.length === 0) {
        stopOpsBroadcast(eventId)
        return
      }
      // "Meeting tonight" is the host's alone: a room only a venue watches never reads it.
      const read = await readLiveSnapshot(eventId, held, { social: rooms.some((r) => r.view === "host") })
      if (read) for (const { view, room } of rooms) io.to(room).emit("ops:snapshot", asSeenBy(view, read))
    } catch (error) {
      // A failed pass must not kill the loop or the process — the next one may
      // well succeed, and a dead loop is a silently frozen screen.
      logger.warn("Live snapshot failed", {
        eventId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    if (stopped) return
    state.timer = setTimeout(() => void tick(), OPS_INTERVAL_MS)
    opsTimers.set(eventId, state)
  }

  state.timer = setTimeout(() => void tick(), OPS_INTERVAL_MS)
  opsTimers.set(eventId, state)
}

/** The snapshot a watcher of this view is sent. */
function asSeenBy(view: OpsView, { snapshot, negatives }: { snapshot: LiveSnapshot; negatives: number }): LiveSnapshot | VenueLiveSnapshot {
  return view === "host" ? snapshot : forVenue(snapshot, negatives)
}

export function stopOpsBroadcast(eventId: string): void {
  const loop = opsTimers.get(eventId)
  if (loop) {
    // Both halves: clear the pending timer, and tell any in-flight pass not to
    // schedule a successor when it finishes.
    loop.stop()
    if (loop.timer) clearTimeout(loop.timer)
    opsTimers.delete(eventId)
  }
}

/** Used by tests and by shutdown so a process can exit cleanly. */
/**
 * How many sockets are currently in a chat room.
 *
 * `undefined` when the server has not booted or the adapter cannot answer —
 * never `0`. An empty room and an unanswerable question are different facts,
 * and `lib/room-audience.ts` renders the second by hiding the number rather
 * than showing a zero that reads as "nobody is here".
 */
export async function socketsInChatRoom(chatGroupId: string): Promise<number | undefined> {
  const io = currentIo()
  if (!io) return undefined
  try {
    const sockets = await io.in(`chat:${chatGroupId}`).fetchSockets()
    return sockets.length
  } catch (error) {
    logger.warn("Could not count sockets in room", {
      chatGroupId,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

export function stopAllOpsBroadcasts(): void {
  for (const eventId of Array.from(opsTimers.keys())) stopOpsBroadcast(eventId)
}

/** What a join whose access check could not be answered is told (SCRUM-1402). */
export const JOIN_RETRY_MESSAGE = "Could not join right now. Try again."

/**
 * The access check threw: the database did not answer (a pool wait past 5 s, a
 * statement cancelled at 8 s, #1061). That is not a refusal, so the client is
 * told to try again -- never FORBIDDEN, which a valid, checked-in guest read as
 * "not allowed" in the doors-open burst. No retry here: the client asks again.
 */
function joinCheckFailed(socket: AuthenticatedSocket, room: string, error: unknown): void {
  // An error line reaches Sentry, one issue for the burst: a saturated pool at doors-open must be seen.
  logger.error("Socket join check failed", {
    room,
    userId: socket.data.userId,
    error: error instanceof Error ? error.message : String(error),
  })
  // `ErrorCode.SERVER_ERROR` (lib/api-response.ts), spelled out like FORBIDDEN here.
  socket.emit("error", { message: JOIN_RETRY_MESSAGE, code: "SERVER_ERROR" })
}

/** A join refused with a remedy: the words, the reason beside `FORBIDDEN`, and the event to open (`CHECK_IN_REQUIRED`). */
type JoinRefusal = { message: string; reasonCode: string; eventId: string }

/**
 * Join `room` only if `check` authorizes it, otherwise tell the client.
 *
 * A malformed id is refused before any read. A check that says no is
 * FORBIDDEN; a check that throws is `joinCheckFailed` (try again). Either way
 * the socket stays out of the room.
 */
export async function guardJoin(
  socket: AuthenticatedSocket,
  room: string,
  denyMessage: string,
  // A refusal with its own words: the reason rides beside `FORBIDDEN`, as on the REST twin.
  check: () => Promise<boolean | JoinRefusal>
): Promise<void> {
  // The room name ends in the id the check looks up. A uuid or nothing: an
  // object posted where a string belongs would widen the lookup's filter and the
  // socket would sit in `event:[object Object]` (SCRUM-940).
  if (!isUuid(room.slice(room.lastIndexOf(":") + 1))) {
    socket.emit("error", { message: denyMessage, code: "FORBIDDEN" })
    return
  }
  let allowed: boolean | JoinRefusal
  try {
    allowed = await check()
  } catch (error) {
    // Socket.io does not await listeners: an escaping rejection would take the process down.
    joinCheckFailed(socket, room, error)
    return
  }
  if (allowed !== true) {
    socket.emit("error", allowed ? { ...allowed, code: "FORBIDDEN" } : { message: denyMessage, code: "FORBIDDEN" })
    return
  }
  socket.join(room)
  logger.debug("Socket joined room", { room, userId: socket.data.userId })
}

/** The dashboard's Live tab joins its copy of an event's live operations (`event:<id>:ops:<view>`). */
export async function joinEventOps(socket: AuthenticatedSocket, rawEventId: string): Promise<void> {
  // A uuid or nothing: the id names the room and keys the broadcast loop,
  // so an object or a second spelling would start a loop of its own.
  if (!isUuid(rawEventId) || socket.data.principal !== "dashboard" || !socket.data.role) {
    // An attendee token must never reach ops aggregates, even if the user
    // behind it also happens to hold a dashboard role.
    socket.emit("error", { message: "Not authorized", code: "OPS_FORBIDDEN" })
    return
  }
  const eventId = rawEventId.toLowerCase()
  const principal = {
    userId: socket.data.userId,
    email: socket.data.email,
    role: socket.data.role,
  }
  /*
   * Not `guardJoin`: which room is decided by who is asking. Whoever runs
   * the event and the venue it is held at are sent different copies of the
   * snapshot, to different rooms (SCRUM-516). A refusal carries the code
   * the dashboard hook reads as "denied"; a check that threw is "try again"
   * (`joinCheckFailed`), which the hook reads as "connection lost" and asks
   * again.
   */
  // Out of both first: a socket asking again after its access changed keeps
  // neither copy it had, whatever the answer is now -- or if there is none.
  socket.leave(opsRoom(eventId, "host"))
  socket.leave(opsRoom(eventId, "venue"))
  let view: OpsView | null
  try {
    view = await eventOpsView(principal, eventId)
  } catch (error) {
    joinCheckFailed(socket, `event:${eventId}:ops`, error)
    return
  }
  if (!view) {
    socket.emit("error", { message: "Not authorized to watch this event", code: "OPS_FORBIDDEN" })
    return
  }
  socket.join(opsRoom(eventId, view))
  startOpsBroadcast(eventId)
  // One snapshot now, so the screen is populated on open rather than blank
  // until the first tick -- read through the loop's hold, so a crowd of
  // dashboards opening at once costs one read of "Meeting tonight", not one each.
  const read = await readLiveSnapshot(eventId, opsTimers.get(eventId)?.held, { social: view === "host" }).catch((error: unknown) => {
    // The 5 s tick sends the next one; this says why the screen waited for it.
    logger.warn("Initial ops snapshot failed", { eventId, error: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (read) socket.emit("ops:snapshot", asSeenBy(view, read))
}

async function readTypingMembership(userId: string, chatGroupId: string) {
  return db.chat_group_members.findUnique({
    where: { chat_group_id_user_id: { chat_group_id: chatGroupId, user_id: userId } },
    select: {
      anonymous_name: true,
      status: true,
      last_allowed_at: true,
      chat_group: {
        select: {
          id: true,
          kind: true,
          event_id: true,
          event: { select: { status: true, deleted_at: true, kind: true } },
        },
      },
    },
  })
}

/** Above this many sockets in a room, typing is one nameless `typing:several` (SCRUM-1309). */
export const TYPING_ROOM_CAP = 50
/** At most one `typing:several` per room in this window. */
const TYPING_SEVERAL_MS = 5_000

// On `shared` (`globalThis`), like the server: Next bundles a second copy of this module.
// ponytail: one entry per room that has ever been above the cap in this process, never pruned; prune when there are thousands of those.
const severalSentAt = (shared.__blendnTypingSeveralAt ??= new Map<string, number>())

/**
 * Broadcast a typing indicator to a chat room, under the sender's anonymous name.
 *
 * No-ops for muted or banned members. The join guard can't cover this on its
 * own: a member banned *after* joining stays in the room until they disconnect.
 *
 * The join is the door: a socket not in the room types to nobody and costs no
 * read. The room is named in lower case, as every broadcast names it.
 *
 * Above `TYPING_ROOM_CAP` sockets a start costs no read: per-person typing in a
 * room of thousands is reads and packets enough to take the room down before
 * its messages do. The room hears one `typing:several` every 5 s at most; no
 * names, so no block, mute or naming read is needed (a muted member counts too;
 * a ban takes the socket out of the room), and no stop: the app lets it expire,
 * as it forgets a named typer 3 s after the last `chat:typing`. The size is this
 * process's adapter: right at one replica (DECISIONS 2026-11-25).
 */
export async function emitChatTyping(
  socket: AuthenticatedSocket,
  chatGroupId: string,
  isTyping: boolean
): Promise<void> {
  if (!mayEmitTyping(socket, "chat", chatGroupId, isTyping)) return
  // `mayEmitTyping` let only a uuid through.
  const chatRoom = `chat:${chatGroupId.toLowerCase()}`
  if (!socket.rooms.has(chatRoom)) return
  if ((socket.nsp.adapter.rooms.get(chatRoom)?.size ?? 0) > TYPING_ROOM_CAP) {
    if (!isTyping) return
    const now = Date.now()
    if (now - (severalSentAt.get(chatRoom) ?? -Infinity) < TYPING_SEVERAL_MS) return
    severalSentAt.set(chatRoom, now)
    // Nameless, so the app cannot drop its own: the typist's other devices are left out here.
    socket.to(chatRoom).except(`user:${socket.data.userId}`).volatile.emit("typing:several", { chatGroupId })
    return
  }
  try {
    const membership = await readTypingMembership(socket.data.userId, chatGroupId)
    if (!membership || membership.status !== "active") return
    // The room's door, for every kind: a member row whose owner no longer
    // admits them (a board post's ask that is not accepted) types to nobody.
    // …read for this room's kind alone (`withOwnerDoor`).
    const room = await withOwnerDoor(chatGroupId, socket.data.userId, membership.chat_group)
    if (roomOwnerDenial(room, socket.data.userId)) return
    // A venue day's room is the people live in it: an ended Go Live types into nothing.
    if (room.event && !liveInVenueDay(room.event, membership)) return

    // A block hides the typist from whoever they blocked or were blocked by —
    // the same people `emitChatMessage` leaves out. Typing went to the whole
    // room, so a blocker watched the person they blocked type (SCRUM-338).
    // And from a closed pair, and from whoever reported the typist (`keptApartFrom`).
    const hidden = await keptApartFrom(socket.data.userId)
    // A crew's room calls its members by first name, a Blend's by tonight's
    // pseudonym (`namesInRoom`); an event's by the pseudonym on the row.
    const userName =
      membership.chat_group.kind !== "event"
        ? ((await namesInRoom(membership.chat_group, [socket.data.userId])).get(socket.data.userId) ?? "Someone")
        : membership.anonymous_name || "Someone"
    /*
     * Per recipient, and still not back to the typing socket: `socket.to()`
     * left out the sender's own socket, so this does too. `socket.nsp` is the
     * namespace that socket lives in, which is the right one whichever copy of
     * this module is running.
     */
    await emitAsSeenBy(
      socket.nsp.in(chatRoom).except(hidden.map((id) => `user:${id}`)),
      roomScope(membership.chat_group),
      "chat:typing",
      (idFor) => ({
        chatGroupId,
        userId: idFor(socket.data.userId),
        userName,
        isTyping,
      }),
      socket.id
    )
  } catch (error) {
    // chat_group_id is `@db.Uuid`, and an escaping rejection from this
    // listener would take down the process.
    logger.warn("Typing indicator lookup failed", {
      chatGroupId,
      userId: socket.data.userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** What the DM events need of a conversation to decide how to name somebody. */
const sidesSelect = {
  user1_id: true,
  user2_id: true,
  user1_pseudonym: true,
  user2_pseudonym: true,
  user1_revealed: true,
  user2_revealed: true,
} as const

const otherOf = (c: { user1_id: string; user2_id: string }, userId: string) => (c.user1_id === userId ? c.user2_id : c.user1_id)

/**
 * The conversation's sides if `userId` may use it (`canJoinConversation`'s rule),
 * else null: the gate and the naming read, one statement where they were two.
 */
async function openConversationOf(userId: string, conversationId: string) {
  const conversation = await db.private_conversations.findUnique({
    where: { id: conversationId },
    select: { ...sidesSelect, closed_at: true },
  })
  return mayUseConversation(conversation, userId) ? conversation : null
}

/**
 * Broadcast a typing indicator into a private conversation.
 *
 * `socket.to(room)` broadcasts to a room the sender does not have to be in, so
 * joining is not enough of a gate here — without this participant check any
 * authenticated user who guessed a conversation id could spoof typing state
 * into someone else's DM.
 */
export async function emitPrivateTyping(
  socket: AuthenticatedSocket,
  conversationId: string,
  isTyping: boolean
): Promise<void> {
  if (!mayEmitTyping(socket, "conversation", conversationId, isTyping)) return
  try {
    /*
     * Resolved through the conversation, not read straight off the profile.
     *
     * This emitted `profiles.name` unconditionally, to the other participant,
     * on every keystroke -- so a DM that shows a pseudonym everywhere else
     * would announce the real name the moment somebody started typing. The
     * pseudonym would have survived until the first character.
     *
     * `displayNameInConversation` returns the real name for conversations that
     * were never pseudonymous (accepted message requests) and for anyone who
     * has revealed, so nothing visible changes for existing conversations.
     */
    const [conversation, profile] = await Promise.all([
      openConversationOf(socket.data.userId, conversationId),
      db.profiles.findUnique({
        where: { id: socket.data.userId },
        select: { name: true },
      }),
    ])
    if (!conversation) return

    const typer = socket.data.userId
    const payload = {
      conversationId,
      userId: idInConversation({ ...conversation, id: conversationId }, otherOf(conversation, typer), typer),
      userName: displayNameInConversation(conversation, typer, profile?.name),
      isTyping,
    }
    // A match or board chat: their copy names the typer by the
    // conversation's handle, and goes to them alone, so the typer's own other
    // devices never see a handle where they expect their id.
    if (isPseudonymous(conversation)) {
      socket.nsp.to(`user:${otherOf(conversation, typer)}`).emit("private:typing", payload)
      return
    }
    socket.to(`conversation:${conversationId}`).emit("private:typing", payload)
  } catch (error) {
    logger.warn("Private typing indicator failed", {
      conversationId,
      userId: socket.data.userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Relay a read receipt into a private conversation. Same participant gate as
 * `emitPrivateTyping` — read receipts are only meaningful between the two
 * participants, and must not be forgeable by a third party.
 */
/**
 * How many message ids one read receipt may carry.
 *
 * The list arrives from the client, so without a cap a single socket frame is
 * an unbounded `IN (…)`. Two hundred is far more than a screenful and far less
 * than a query worth worrying about.
 */
export const READ_RECEIPT_BATCH = 200

export async function emitPrivateRead(
  socket: AuthenticatedSocket,
  conversationId: string,
  messageIds: string[]
): Promise<void> {
  try {
    const sides = await openConversationOf(socket.data.userId, conversationId)
    if (!sides) return

    /*
     * Persist, then decide whether to say so. This function did neither.
     *
     * It relayed `private:read` and wrote nothing, so the sender's ✓✓ was a
     * live broadcast that reverted to ✓ on reload — the only writer of
     * `is_read` was a side effect of the messages GET, which fires on a
     * different trigger. Two ways to become read, one of which forgot.
     *
     * Bounded and scoped: ids come from the client, so an unbounded `IN` is an
     * unbounded query, and `sender_id: { not: … }` stops somebody marking
     * their OWN messages read to fake a receipt on the other side.
     */
    const ids = messageIds.slice(0, READ_RECEIPT_BATCH)
    if (ids.length === 0) return

    const theirs = { id: { in: ids }, conversation_id: conversationId, sender_id: { not: socket.data.userId } }
    // The reader's setting is independent of the writes below, so it is read beside them.
    const readerPending = db.profiles.findUnique({
      where: { id: socket.data.userId },
      select: { read_receipts: true },
    })
    readerPending.catch(() => undefined) // awaited below; marked handled in case a write throws first
    // A read counts as delivered (SCRUM-408): the ones not delivered yet, named for the off branch below.
    const undelivered = (
      await db.private_messages.findMany({ where: { ...theirs, delivered_at: null }, select: { id: true } })
    ).map((m) => m.id)
    await db.private_messages.updateMany({ where: { ...theirs, is_read: false }, data: { is_read: true } })
    if (undelivered.length > 0) {
      await db.private_messages.updateMany({ where: { id: { in: undelivered }, delivered_at: null }, data: { delivered_at: new Date() } })
    }

    /*
     * The setting governs disclosure, never the record above. Somebody with
     * read receipts off still clears their own unread badge; they simply do
     * not tell the sender.
     */
    const reader = await readerPending
    if (reader?.read_receipts === false) {
      // Delivery is not private (it goes out whatever the setting): the sender
      // still sees ✓✓ for what this read delivered. With receipts on, the
      // `private:read` below says more than that, so it is not sent twice.
      if (undelivered.length > 0) {
        socket.to(`conversation:${conversationId}`).emit("private:delivered", { conversationId, messageIds: undelivered })
      }
      return
    }

    if (isPseudonymous(sides)) {
      socket.nsp.to(`user:${otherOf(sides, socket.data.userId)}`).emit("private:read", {
        conversationId,
        messageIds: ids,
        readBy: idInConversation({ ...sides, id: conversationId }, otherOf(sides, socket.data.userId), socket.data.userId),
      })
      return
    }
    socket.to(`conversation:${conversationId}`).emit("private:read", {
      conversationId,
      messageIds: ids,
      readBy: socket.data.userId,
    })
  } catch (error) {
    logger.warn("Private read receipt failed", {
      conversationId,
      userId: socket.data.userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * The recipient's app says it has these messages: mark them delivered and tell
 * whoever has the conversation open (SCRUM-408).
 *
 * Only messages sent **to** the acking user, in a conversation they are in, and
 * not yet delivered — so a sender cannot tick their own messages, and an ack
 * repeated on reconnect changes nothing and says nothing.
 */
export async function emitPrivateDelivered(
  socket: Pick<AuthenticatedSocket, "data" | "to">,
  conversationId: string,
  messageIds: string[]
): Promise<void> {
  try {
    if (!Array.isArray(messageIds)) return
    const ids = messageIds.filter((id) => typeof id === "string").slice(0, READ_RECEIPT_BATCH)
    if (ids.length === 0) return
    if (!(await canJoinConversation(socket.data.userId, conversationId))) return
    const fresh = await db.private_messages.findMany({
      where: {
        id: { in: ids },
        conversation_id: conversationId,
        sender_id: { not: socket.data.userId },
        delivered_at: null,
      },
      select: { id: true },
    })
    if (fresh.length === 0) return
    const delivered = fresh.map((m) => m.id)
    await db.private_messages.updateMany({
      where: { id: { in: delivered }, delivered_at: null },
      data: { delivered_at: new Date() },
    })
    socket.to(`conversation:${conversationId}`).emit("private:delivered", { conversationId, messageIds: delivered })
  } catch (error) {
    logger.warn("Private delivery ack failed", {
      conversationId,
      userId: socket.data.userId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/** Delivery a route recorded (a thread or the inbox loaded): tell the conversation. */
export function emitDelivered(conversationId: string, messageIds: string[]): void {
  const io = currentIo()
  if (!io || messageIds.length === 0) return
  io.to(`conversation:${conversationId}`).emit("private:delivered", { conversationId, messageIds })
}

/**
 * A read a route recorded (a thread opened, "Mark all read"): tell the
 * conversation, unless the reader has read receipts off. The record is written
 * either way; the setting governs disclosure only, as in `emitPrivateRead`.
 * Not awaited by the route: a failure is logged and never fails the read.
 * At most `READ_RECEIPT_BATCH` ids per conversation: the caller sends the newest.
 */
export function emitRead(conversationId: string, messageIds: string[], readerId: string): void {
  emitReads(readerId, [[conversationId, messageIds]])
}

/** `emitRead` for many conversations, with one look at the reader's setting. */
export function emitReads(readerId: string, reads: ReadonlyArray<readonly [string, string[]]>): void {
  const toSend = reads.filter(([, ids]) => ids.length > 0)
  const io = currentIo()
  if (!io || toSend.length === 0) return
  db.profiles
    .findUnique({ where: { id: readerId }, select: { read_receipts: true } })
    .then(async (reader) => {
      if (reader?.read_receipts === false) return
      const sides = new Map(
        (
          await db.private_conversations.findMany({
            where: { id: { in: toSend.map(([id]) => id) } },
            select: { id: true, ...sidesSelect },
          })
        ).map((c) => [c.id, c])
      )
      for (const [conversationId, ids] of toSend) {
        const messageIds = ids.slice(0, READ_RECEIPT_BATCH)
        const c = sides.get(conversationId)
        if (c && isPseudonymous(c)) {
          // A pseudonym to the other person: their copy names the reader by the
          // conversation's handle and goes to them alone (see `emitPrivateTyping`).
          io.to(`user:${otherOf(c, readerId)}`).emit("private:read", {
            conversationId,
            messageIds,
            readBy: idInConversation(c, otherOf(c, readerId), readerId),
          })
          continue
        }
        io.to(`conversation:${conversationId}`).emit("private:read", { conversationId, messageIds, readBy: readerId })
      }
    })
    .catch((error: unknown) => {
      logger.warn("Private read receipt failed", {
        userId: readerId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
}

/**
 * Initialize Socket.io server
 */
export function initSocketServer(httpServer: HttpServer): Server {
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
    // The library asks `cors` before it answers any request of either transport, a WebSocket upgrade included, and an
    // error is its 400.
    cors: (req, callback) =>
      originAllowed(req)
        ? callback(null, { origin: true, methods: ["GET", "POST"] })
        : callback(new Error("Not allowed by CORS")),
    // The same question at the handshake, for a library version that does not run `cors` on an upgrade.
    allowRequest: (req, callback) => callback(null, originAllowed(req)),
    pingTimeout: 60000,
    pingInterval: 25000,
  })
  logSocketRefusals(io.engine)

  /*
   * Cross-replica message delivery, opt-in with SOCKET_REDIS_ADAPTER=1.
   *
   * One replica (`.railway/railway.ts`) uses the in-memory adapter, which is
   * correct there. The Redis adapter makes every `fetchSockets` ask Redis how
   * many servers exist first, so with it a Redis restart froze every room emit
   * (SCRUM-1217); REDIS_URL alone, set for the rate limiter, must not attach it.
   *
   * A second replica needs all three of: this flag; sticky sessions, because
   * the client falls back to long-polling; and a single owner for the per-process
   * `opsTimers` loop, or each replica runs every dashboard's snapshot loop.
   */
  const redisUrl = process.env.REDIS_URL
  if (redisUrl && process.env.SOCKET_REDIS_ADAPTER === "1") {
    void (async () => {
      try {
        const { createClient } = await import("redis")
        const { createAdapter } = await import("@socket.io/redis-adapter")
        const pubClient = createClient({ url: redisUrl })
        const subClient = pubClient.duplicate()
        // Without a listener an emitted 'error' is an unhandled exception that takes the process down.
        for (const client of [pubClient, subClient]) {
          client.on("error", (error: unknown) => {
            logger.warn("Socket.io Redis adapter error", {
              error: error instanceof Error ? error.message : String(error),
            })
          })
        }
        await Promise.all([pubClient.connect(), subClient.connect()])
        /*
         * `requestsTimeout` is how long a cross-replica request (`fetchSockets`,
         * `serverSideEmit` acks) waits for every other replica to answer. The
         * default is 5 s: with two or more replicas one slow replica holds every
         * `fetchSockets` for up to 5 s, and when it times out the call rejects
         * and that socket delivery is dropped. 1 s is far above a healthy
         * round trip over the Redis in the same region and bounds both.
         */
        io?.adapter(createAdapter(pubClient, subClient, { requestsTimeout: 1000 }))
        logger.info("Socket.io Redis adapter attached")
      } catch (error) {
        // Falling back to in-memory is correct at one replica and wrong at
        // several, so this is an error rather than a warning even though the
        // process keeps serving.
        logger.error("Socket.io Redis adapter failed to attach", {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  } else {
    logger.info("Socket.io in-memory adapter (one replica; SOCKET_REDIS_ADAPTER is not 1)")
  }

  /*
   * Authentication middleware — two schemes, mobile first.
   *
   * The mobile path is byte-for-byte what it was: every phone in the field
   * depends on this handshake, so a dashboard client must not be able to
   * change how a mobile token is judged. Only when there is no mobile token
   * does the dashboard cookie get a look.
   */
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth.token || socket.handshake.headers.authorization?.replace("Bearer ", "")

      if (token) {
        const decoded = verifyAccessToken(token)
        if (!decoded) {
          return next(new Error("Invalid or expired token"))
        }

        /*
         * A valid token is not enough: it has to still belong to a live
         * account.
         *
         * Suspending revokes refresh tokens, but an access token already in a
         * pocket stays valid for its full fifteen minutes -- and a socket
         * opened with it outlives the token entirely, because nothing
         * re-checks after the handshake. So a suspended person could hold a
         * live realtime connection well past the moment they were stopped.
         *
         * `authenticateDashboardSocket` has re-read this per connection since
         * it shipped; the attendee path was the one left on the claim alone.
         * One primary-key lookup per connection, which is what the dashboard
         * path has been paying all along.
         */
        const account = await db.user.findUnique({
          where: { id: decoded.userId },
          select: { deletedAt: true, suspended_at: true, role: true, mobile_sessions_revoked_at: true, profile: { select: { under_18_since: true } } },
        })
        const blocked = accountBlockReason(account)
        if (blocked) {
          // The reason rides on `data.code` so the phone can say why (Flow 15);
          // the message is the one it always was.
          return next(Object.assign(new Error("Authentication required"), { data: { code: SOCKET_REFUSAL_CODE[blocked] } }))
        }
        // A token from before the phones were signed out (SCRUM-603): the
        // eviction closed its socket, and this keeps it from reconnecting.
        const phonesEnded = account?.mobile_sessions_revoked_at
        if (phonesEnded && decoded.iat * 1000 <= phonesEnded.getTime()) {
          return next(new Error("Authentication required"))
        }

        // Attach user data to socket
        socket.data.userId = decoded.userId
        socket.data.email = decoded.email
        socket.data.principal = "mobile"

        return next()
      }

      // A cookie sign-in comes from the dashboard's own page.
      const { origin, host, cookie, "x-forwarded-proto": forwardedProto } = socket.handshake.headers
      const dashboard = socketOriginAllowed(origin, host, DASHBOARD_ORIGINS, forwardedProto) ? await authenticateDashboardSocket(cookie) : null
      if (!dashboard) {
        return next(new Error("Authentication required"))
      }

      socket.data.userId = dashboard.userId
      socket.data.email = dashboard.email
      socket.data.role = dashboard.role
      socket.data.principal = "dashboard"

      next()
    } catch (error) {
      logger.error("Socket auth error", { error: error instanceof Error ? error.message : String(error) })
      next(new Error("Authentication failed"))
    }
  })

  // Connection handler
  io.on("connection", (socket) => {
    const authSocket = socket as AuthenticatedSocket
    logger.debug("Socket connected", { socketId: authSocket.id, userId: authSocket.data.userId })

    // Send connection confirmation
    authSocket.emit("connected", { userId: authSocket.data.userId })

    // Events past the budget are dropped before any handler (and its queries) runs.
    const withinBudget = createEventBudget(SOCKET_EVENT_BUDGET, SOCKET_EVENT_WINDOW_MS)
    let dropped = 0
    authSocket.use((_packet, next) => {
      if (withinBudget()) return next()
      // Once per socket: the shedding must not become the log flood.
      if (dropped++ === 0) logger.warn("Socket event budget exceeded", { userId: authSocket.data.userId, principal: authSocket.data.principal })
    })

    // Join user's personal room for direct notifications, and the one for
    // this kind of session, so ending one kind closes only those (SCRUM-603).
    authSocket.join([`user:${authSocket.data.userId}`, `user:${authSocket.data.userId}:${authSocket.data.principal}`])

    // Event room handlers
    authSocket.on("join:event", async (eventId) => {
      /*
       * The attendee counter, for phones. It carries the exact count in the
       * room on every arrival and departure; the dashboard never asks for it,
       * and a dashboard cookie in it would hand a venue the number its Live
       * tab gives as a range (SCRUM-516).
       */
      if (authSocket.data.principal === "dashboard") {
        authSocket.emit("error", { message: "Not authorized to join this event", code: "FORBIDDEN" })
        return
      }
      await guardJoin(
        authSocket,
        `event:${eventId}`,
        "Not authorized to join this event",
        () => canJoinEvent(authSocket.data.userId, eventId)
      )
    })

    authSocket.on("leave:event", (eventId) => {
      const room = `event:${eventId}`
      authSocket.leave(room)
      logger.debug("Socket left room", { room, userId: authSocket.data.userId })
    })

    /*
     * The roster room, for people who are actually in the room.
     *
     * Separate from `event:{id}` for the same reason `event:ops:{id}` is: that
     * room is joinable by anyone who opened the event, and it was carrying
     * `{ real userId, pseudonym }` pairs on every check-in. Anyone could sit in
     * every public event's room and harvest the mapping.
     */
    authSocket.on("join:event:room", async (eventId) => {
      await guardJoin(
        authSocket,
        `event:room:${eventId}`,
        "Check in to see who else is here",
        () => canJoinEventRoom(authSocket.data.userId, eventId)
      )
    })

    authSocket.on("leave:event:room", (eventId) => {
      const room = `event:room:${eventId}`
      authSocket.leave(room)
      logger.debug("Socket left room", { room, userId: authSocket.data.userId })
    })

    /*
     * Live operations room. Deliberately separate from `event:{id}` — that room
     * carries attendee-facing traffic including check-in names, and a host must
     * not receive it. This one carries aggregates only.
     */
    authSocket.on("join:eventOps", (rawEventId) => void joinEventOps(authSocket, rawEventId))

    authSocket.on("leave:eventOps", (eventId) => {
      authSocket.leave(opsRoom(eventId, "host"))
      authSocket.leave(opsRoom(eventId, "venue"))
    })

    // Chat room handlers
    authSocket.on("join:chat", async (chatGroupId) => {
      await guardJoin(
        authSocket,
        `chat:${chatGroupId}`,
        "Not authorized to join this chat",
        async () => {
          const refusal = await chatJoinDenial(authSocket.data.userId, chatGroupId)
          if (refusal === null) return true
          /*
           * Told how to get in, with the event, as the REST doors say it: a member row an RSVP wrote with no check-in
           * behind it (D-064), or no row at all from somebody the event page opens for (SCRUM-1560). Refusal path only.
           */
          const eventId =
            refusal.denial === "check_in_required"
              ? refusal.eventId
              : !refusal.hasRow
                ? await checkInDoorOf(authSocket.data.userId, chatGroupId)
                : null
          return eventId ? { message: CHECK_IN_REQUIRED_MESSAGE, reasonCode: CHECK_IN_REQUIRED, eventId } : false
        }
      )
    })

    authSocket.on("leave:chat", (chatGroupId) => {
      const room = `chat:${chatGroupId}`
      authSocket.leave(room)
      logger.debug("Socket left room", { room, userId: authSocket.data.userId })
    })

    // Typing indicators (use anonymous names)
    authSocket.on("chat:startTyping", (chatGroupId) =>
      void emitChatTyping(authSocket, chatGroupId, true)
    )
    authSocket.on("chat:stopTyping", (chatGroupId) =>
      void emitChatTyping(authSocket, chatGroupId, false)
    )

    // Private conversation room handlers
    authSocket.on("join:conversation", async (conversationId) => {
      await guardJoin(
        authSocket,
        `conversation:${conversationId}`,
        "Not authorized to join this conversation",
        () => canJoinConversation(authSocket.data.userId, conversationId)
      )
    })

    authSocket.on("leave:conversation", (conversationId) => {
      const room = `conversation:${conversationId}`
      authSocket.leave(room)
      logger.debug("Socket left room", { room, userId: authSocket.data.userId })
    })

    // Private messaging typing indicators
    authSocket.on("private:startTyping", (conversationId) =>
      void emitPrivateTyping(authSocket, conversationId, true)
    )

    authSocket.on("private:stopTyping", (conversationId) =>
      void emitPrivateTyping(authSocket, conversationId, false)
    )

    authSocket.on("private:delivered", (conversationId, messageIds) =>
      void emitPrivateDelivered(authSocket, conversationId, messageIds)
    )

    authSocket.on("private:markRead", (conversationId, messageIds) =>
      void emitPrivateRead(authSocket, conversationId, messageIds)
    )

    // Disconnect handler
    authSocket.on("disconnect", (reason) => {
      logger.debug("Socket disconnected", { socketId: authSocket.id, userId: authSocket.data.userId, reason })
    })

    // Error handler
    authSocket.on("error", (error) => {
      logger.error("Socket error", { socketId: authSocket.id, error: error instanceof Error ? error.message : String(error) })
    })
  })

  // Load and start all active sponsored message timers
  startSponsoredScheduler()

  /*
   * The three sweepers used to start here. They are `lib/background.ts` now,
   * called from `server.ts`.
   *
   * None of them emits over a socket, so attaching a websocket server was never
   * the right trigger — and the coupling failed silently: serve the app any way
   * that does not call this function and all three stop with no log line, which
   * renders as occupancy climbing for ever and "the event was quiet".
   *
   * The sponsored scheduler stays, because it genuinely does need `io`.
   */
  shared.__blendnSocketIo = io
  logger.info("Socket.io server initialized")
  return io
}

type Payload<E extends keyof ServerToClientEvents> = Parameters<ServerToClientEvents[E]>[0]

/**
 * Send `event` to every socket in `audience`, each copy with the ids its
 * recipient may see: their own real, anybody else's as this event's room
 * handle (SCRUM-371, `lib/room-handle.ts`).
 *
 * The app compares these ids with its own to align its bubbles, spot its own
 * check-in and drop its own typing, so the recipient's own id has to stay
 * real; and everybody else's has to be a handle, or a friend who holds your
 * real id reads which pseudonym is you straight off the wire. One payload no
 * longer suits the whole room, and socket.io has no per-recipient broadcast —
 * so this fetches the room and emits to each socket.
 *
 * `fetchSockets` goes through the adapter, so with Redis it reaches sockets on
 * every instance, as `to()` did. Callers apply `except()` to the audience
 * before it gets here, so the block filter is still the room-name filter it
 * always was. A payload is built once per user and a handle once per person,
 * however many sockets they hold.
 *
 * `typingSocketId`, for a typing tick from that socket: never sent back to it
 * (`socket.to()`'s "not back to the sender"), and sent volatile, so a client
 * that cannot take it now loses it rather than having it queued. A socket on
 * another instance (`RemoteSocket`) has no volatile flag and gets a plain emit.
 *
 * `about`, for a payload that names one person: each copy is also told whether
 * its recipient may recognise that person in this room (`recognisedInRoomBy`,
 * the roster's rule), asked once for everybody the audience holds.
 *
 * ponytail: one `fetchSockets` and one packet per socket per event, where a
 * broadcast was one packet. Fine at one instance and rooms of hundreds; if a
 * public event's counter room grows to thousands, every payload here names one
 * person, so send the handled copy as one broadcast `except` that person's
 * `user:` room and fetch only their own sockets for the real-id copy.
 */
/** Event kinds never change, so one lookup per event is enough. Bounded. */
const eventKinds = new Map<string, string>()

/**
 * Who in this audience may still hear a venue day's room: null for an event
 * (everyone the room let in), else the members whose Go Live is open now.
 *
 * The eviction at a window's end (`evictFromVenueDay`) takes a socket out of
 * the rooms, but it runs when the checkout runs; between the window's end and
 * that moment — a timer that slipped, a sweep still to come, a replica that
 * never heard — a socket still in `chat:<room>` would go on receiving it.
 * Asking here, per emit, makes the window the rule rather than the timer
 * (step 4 review).
 */
async function liveAudienceOf(eventId: string, viewers: string[]): Promise<Set<string> | null> {
  let kind = eventKinds.get(eventId)
  if (!kind) {
    kind = (await db.events.findUnique({ where: { id: eventId }, select: { kind: true } }))?.kind ?? "event"
    if (eventKinds.size > 5_000) eventKinds.clear()
    eventKinds.set(eventId, kind)
  }
  if (kind !== "venue_day") return null
  const rows = await db.chat_group_members.findMany({
    where: {
      chat_group: { event_id: eventId },
      user_id: { in: viewers },
      status: { not: "banned" },
      last_allowed_at: { gt: new Date() },
    },
    select: { user_id: true },
  })
  return new Set(rows.map((r) => r.user_id))
}

async function emitAsSeenBy<E extends keyof ServerToClientEvents>(
  audience: { fetchSockets(): Promise<RemoteSocket<ServerToClientEvents, Partial<SocketData> | undefined>[]> },
  /** The room the handles are minted in: an event id, or a room of another kind (`RoomScope`). */
  scope: RoomScope,
  event: E,
  build: (idFor: (userId: string) => string, recognises: boolean, viewer: string) => Payload<E>,
  typingSocketId?: string,
  about?: string
): Promise<void> {
  let sockets = await audience.fetchSockets()
  let viewers = [...new Set(sockets.map((s) => s.data?.userId).filter((id): id is string => !!id))]
  /*
   * A room that is not an event's asks its owner again on every delivery
   * (E3): a post withdrawn, taken down or blocked between two of its people
   * closes the room for them, and a socket that joined before it closed must
   * not keep hearing it. Whoever the owner no longer admits is left out and
   * taken out of the room. An event's room keeps its own rule: a venue day's
   * is asked per emit too (`liveAudienceOf`), any other's door is the join.
   */
  if (typeof scope !== "string") {
    const admitted = (await ownerAdmits(scope.groupId, viewers)) ?? new Set(viewers)
    for (const s of sockets) if (!admitted.has(s.data?.userId ?? "")) s.leave(`chat:${scope.groupId}`)
    sockets = sockets.filter((s) => admitted.has(s.data?.userId ?? ""))
    viewers = viewers.filter((v) => admitted.has(v))
  }
  const live = typeof scope === "string" ? await liveAudienceOf(scope, viewers) : null
  // Recognition is an event room's rule (the roster's); `about` is only ever an arrival there.
  const recognising =
    about && typeof scope === "string" ? await recognisedInRoomBy(scope, about, viewers) : new Set<string>()
  const handles = new Map<string, string>()
  const handleOf = (userId: string) => {
    let handle = handles.get(userId)
    if (!handle) handles.set(userId, (handle = roomHandle(scope, userId)))
    return handle
  }
  const copies = new Map<string, Payload<E>>()
  for (const recipient of sockets) {
    if (recipient.id === typingSocketId) continue
    // No user on the socket means nobody is "own": every id goes out handled.
    const viewer = recipient.data?.userId ?? ""
    // A venue day's room: only the people live in it now.
    if (live && !live.has(viewer)) continue
    let copy = copies.get(viewer)
    if (!copy) {
      const idFor = (userId: string) => (userId === viewer ? userId : handleOf(userId))
      copies.set(viewer, (copy = build(idFor, recognising.has(viewer), viewer)))
    }
    // A local socket is the real `Socket`, which has `volatile`; a `RemoteSocket` does not.
    const target = typingSocketId && "volatile" in recipient ? (recipient as unknown as Socket).volatile : recipient
    ;(target.emit as (ev: E, payload: Payload<E>) => boolean)(event, copy)
  }
}

/**
 * `emitAsSeenBy` for a chat room, which knows its group and not always its scope.
 *
 * The handle is per room: an event's room by its event (one room per event),
 * a room of another kind by its own id and kind (`roomScope`). A caller that
 * already holds the scope passes it — room delivery, the announcements route,
 * polls and the organiser moderation routes all do — and the rest are looked
 * up here rather than asked for, since a handle minted from the wrong id
 * would be a different person. Never rejects, like the rest of this file's
 * emitters: the write it reports has already committed.
 */
async function toChatRoom<E extends keyof ServerToClientEvents>(
  chatGroupId: string,
  audience: Parameters<typeof emitAsSeenBy<E>>[0],
  event: E,
  build: Parameters<typeof emitAsSeenBy<E>>[3],
  knownScope?: RoomScope
): Promise<void> {
  try {
    let scope = knownScope
    if (!scope) {
      const room = await db.chat_groups.findUnique({ where: { id: chatGroupId }, select: { id: true, kind: true, event_id: true } })
      if (!room) return
      scope = roomScope(room)
    }
    await emitAsSeenBy(audience, scope, event, build)
  } catch (error) {
    logger.error("Room emit failed", {
      chatGroupId,
      event,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Look up the Room's headline number, then send.
 *
 * Inside the emitter rather than at each call site because there are three
 * callers of the checkout half alone — the manual route, check-in's "you
 * cannot be in two rooms" branch, and the presence sweeper, all through
 * `performCheckout` — and `lib/checkout.ts` already explains how three copies
 * of one idea drift. Here, no caller can forget it.
 *
 * Never throws and never rejects. An emitter is called after the write has
 * committed; a failed count must not become a 500 on a check-in that
 * happened, nor an unhandled rejection that takes the process down. If the
 * count fails the event still goes out, WITHOUT `hereCount`, `earlierCount` and `hereConfirmed` — the fact that
 * somebody arrived or left matters more than the number, and a client that
 * keeps its last number is right, where one handed a made-up 0 is not.
 */
function sendWithHereCount(eventId: string, send: (here: HereNow | undefined) => void | Promise<void>): Promise<void> {
  return hereNowCoalesced(eventId)
    .catch((error: unknown) => {
      logger.warn("hereCount lookup failed; emitting without hereCount, earlierCount and hereConfirmed", {
        eventId,
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    })
    .then(send)
    .catch((error: unknown) => {
      logger.error("Room emit failed", {
        eventId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
}

/**
 * `viewersHiddenFromMany`, or null when it could not be read. The caller then
 * names the person to nobody but themself: a bare count fails closed, where a
 * dropped emit would leave every roster a row out and an empty set would name
 * them to the people who must not see them.
 */
function hiddenFromOrNull(userIds: readonly string[], eventId: string): Promise<Map<string, Set<string>> | null> {
  return viewersHiddenFromMany(userIds).catch((error: unknown) => {
    logger.warn("Who the room hides could not be read: sending the bare count", {
      eventId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  })
}

/**
 * Emit an event check-in update to all users in the event room
 */
export function emitEventCheckIn(
  eventId: string,
  userId: string,
  /** Their pseudonym in this room: what everybody who may not recognise them sees. */
  userName: string,
  /**
   * Who they are, for the recipients who may recognise them here — the same
   * people whose roster names them (`visibleInRoom`). Omit to send the
   * pseudonym to everybody.
   */
  identity?: { name: string | null; image: string | null },
  /**
   * False when the REST roster leaves them out ("Show online status" off):
   * then no `event:room:checkin` at all, to anybody — only `event:checkin`,
   * which names nobody, so the count still moves (SCRUM-620).
   */
  listed = true
): Promise<void> {
  const io = currentIo()
  if (!io) return Promise.resolve()

  const checkInTime = new Date().toISOString()

  /*
   * Whoever's roster leaves the arriver out (`viewersHiddenFromMany`: a block
   * either way, a closed pair, whoever reported them, a friend — SCRUM-338,
   * SCRUM-1386) hears NOTHING of them as a stranger: no `event:room:checkin`, and
   * on the counter room's `event:checkin` a copy without the handle — a friend
   * (the owner's rule, 2026-10-22) knows which pseudonym is theirs, so the handle
   * beside a chat line timed to this arrival would name it. The count still
   * moves. An opted-in friend gets `room:friends` instead (Friends here), by real id.
   *
   * The counter room's copy names the arriver (their handle) ONLY to the arriver
   * themself and to a viewer whose roster would show this arrival: the arriver is
   * listed (show-online on), and the viewer's roster does not hide them. For
   * everybody else the copy is the bare count, byte for byte: a
   * handle on the copy of an arriver the roster hides would name that hidden person
   * to the whole room, and a friend's copy lacking it while a show-online-off
   * stranger's has it would tell a friend which of the two arrivals was a friend.
   */
  return hiddenFromOrNull([userId], eventId).then((byUser) => sendWithHereCount(eventId, (here) => {
    // Unread (`null`): fail closed — the count still moves, with no handle and no room copy to anybody else.
    const hiddenFrom = byUser?.get(userId) ?? new Set<string>()
    const shown = (viewer: string) => viewer === userId || (listed && byUser !== null && !hiddenFrom.has(viewer))
    /*
     * Two rooms, because two audiences want different things.
     *
     * `event:{id}` is joinable by anyone who opened the event, and it used to
     * carry this whole payload — so `{ real userId, pseudonym }` went to every
     * stranger watching. It gets the fact that a check-in happened, which is all
     * the live counter ever needed, and `userId` so a client can recognise its
     * own check-in.
     *
     * The name goes only to `event:room:{id}`, which requires a check-in — the
     * same gate as the room's list of people.
     *
     * `hereCount` goes to both: a bare headcount of the room names nobody, and
     * `room-preview` serves the same number to anyone who can open the event.
     */
    return Promise.all([
      emitAsSeenBy(io.in(`event:${eventId}`), eventId, "event:checkin", (idFor, _recognises, viewer) => ({
        eventId,
        ...(shown(viewer) ? { userId: idFor(userId) } : {}),
        checkInTime,
        ...here,
      })),
      /*
       * Per recipient, like the roster this arrival lands on: the real name
       * and photo only for somebody who may recognise the arriver in this room
       * (an opted-in friend, or anyone once they have revealed here), the
       * pseudonym and no photo for everybody else. One pseudonym for the whole
       * room made an opted-in friend arrive as "Cosmic Panda" and turn into
       * their name on the next refresh.
       */
      listed &&
      byUser !== null &&
      emitAsSeenBy(
        io.in(`event:room:${eventId}`).except([...hiddenFrom].map((id) => `user:${id}`)),
        eventId,
        "event:room:checkin",
        (idFor, recognises) => {
          const named = recognises && identity?.name?.trim() ? firstName(identity.name) : undefined
          return {
            eventId,
            userId: idFor(userId),
            userName: named || userName,
            revealed: !!named,
            ...(named && identity?.image ? { userImage: identity.image } : {}),
            checkInTime,
            ...here,
          }
        },
        undefined,
        identity ? userId : undefined
      ),
    ]).then(() => undefined)
  }))
}

/**
 * Emit an event checkout update
 */
export function emitEventCheckOut(eventId: string, userId: string): void {
  emitEventCheckOuts(eventId, [userId])
}

/** How many leavers' copies are built before the event loop is handed back. */
const CHECKOUT_EMIT_YIELD_EVERY = 100

/**
 * A room's departures, told as `emitEventCheckOut` tells one: a checkout each,
 * with the handle only to the leaver and to a viewer whose roster showed them
 * (D23, H1). What is shared is the READING, not the telling -- the client
 * removes one roster row per `event:checkout`, so each leaver still gets their
 * own. Seven reads for the whole room (friends, ended friendships, blocks,
 * closed pairs, reports, show-online, the headcount) and one `fetchSockets`, where one at a time
 * was thirteen statements and a fetch per person, on the Socket.io thread,
 * when an event ended with thousands inside. `hereCount` is the room's count
 * once all of them are out, the same number for each.
 */
export function emitEventCheckOuts(eventId: string, userIds: readonly string[]): void {
  const io = currentIo()
  if (!io || userIds.length === 0) return

  const checkOutTime = new Date().toISOString()
  void Promise.all([
    // Whose roster leaves each leaver out: the arrival's rule (`viewersHiddenFromMany`).
    hiddenFromOrNull(userIds, eventId),
    db.profiles.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, show_online: true } }),
  ])
    .then(([hiddenFromOf, profiles]) => {
      const hidden = new Set(profiles.filter((p) => p.show_online === false).map((p) => p.id))
      // One audience for all of them: the sockets do not change between two leavers of one pass.
      const sockets = io.in(`event:${eventId}`).fetchSockets()
      const audience = { fetchSockets: () => sockets }
      return sendWithHereCount(eventId, async (here) => {
        let told = 0
        for (const userId of userIds) {
          // Unread (`null`): fail closed, as the arrival — a bare count, so no roster keeps a ghost row.
          const hiddenFrom = hiddenFromOf?.get(userId) ?? new Set<string>()
          const shown = (viewer: string) => viewer === userId || (hiddenFromOf !== null && !hidden.has(userId) && !hiddenFrom.has(viewer))
          // One leaver's failure never stops the rest of the room's copies (a ghost on every roster).
          await emitAsSeenBy(audience, eventId, "event:checkout", (idFor, _recognises, viewer) => ({
            eventId,
            ...(shown(viewer) ? { userId: idFor(userId) } : {}),
            checkOutTime,
            ...here,
          })).catch((error: unknown) =>
            logger.warn("Checkout emit failed for one leaver", { eventId, error: error instanceof Error ? error.message : String(error) })
          )
          if (++told % CHECKOUT_EMIT_YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve))
        }
      })
    })
    .catch((error: unknown) => logger.warn("Check-out emit failed", { eventId, error: error instanceof Error ? error.message : String(error) }))
}

/** `room:friends` to these people's own rooms (`user:{id}`): bounded by a person's friends, never by the audience. */
export function emitRoomFriends(userIds: readonly string[], eventId: string): void {
  const io = currentIo()
  if (!io || userIds.length === 0) return
  io.to(userIds.map((id) => `user:${id}`)).emit("room:friends", { eventId })
}

/**
 * An event was cancelled: one emit to the rooms people inside are in, whether
 * there are ten or five thousand (SV7). The push to the same people is
 * `lib/event-cancellation.ts`'.
 */
export function emitEventCancelled(eventId: string): void {
  currentIo()?.to([`event:${eventId}`, `event:room:${eventId}`]).emit("event:cancelled", { eventId })
}

/**
 * A match, told to both people while they are still in the room.
 *
 * `POST /events/:id/waves` answers the person who tapped; the one who waved first gets a
 * push, which says nothing (a lock screen is not an authenticated surface —
 * see `notifyMatch`). This is the in-app half: whoever has the Room open sees
 * the match land without polling.
 *
 * Each side is sent the OTHER person as that person appears to them, resolved
 * by the caller through `displayNameInConversation` — a pseudonym unless they
 * revealed. Never a photo: nothing on this payload is something the recipient
 * has not already earned in the conversation it points at.
 *
 * `user:{id}` rooms, so it crosses instances through the Redis adapter.
 */
export function emitRoomMatch(match: {
  eventId: string
  conversationId: string
  /** Each participant, with the name the OTHER one sees them by. */
  a: { userId: string; name: string }
  b: { userId: string; name: string }
}): void {
  const io = currentIo()
  if (!io) return
  const { eventId, conversationId, a, b } = match
  // Each learns the other as the roster names them in this room: the handle,
  // so the card they matched on and the match that arrives are one person.
  io.to(`user:${a.userId}`).emit("room:match", { eventId, otherUserId: roomHandle(eventId, b.userId), conversationId, name: b.name })
  io.to(`user:${b.userId}`).emit("room:match", { eventId, otherUserId: roomHandle(eventId, a.userId), conversationId, name: a.name })
}

/**
 * A wave: "I see you" across the room, with nothing stored.
 *
 * Ephemeral on purpose. It is not a message and not a like — it opens nothing
 * and leaves no row, so there is nothing to moderate, retain or delete. The
 * route has already checked both are in the room, no block either way, and the
 * pair's ten-minute window; this only delivers.
 *
 * `fromName` is resolved by the route with the roster's rule: the sender's real
 * name only if they revealed in this room, otherwise their pseudonym.
 */
export function emitRoomWave(
  toUserId: string,
  wave: { eventId: string; fromUserId: string; fromName: string }
): void {
  const io = currentIo()
  if (!io) return
  // The recipient is never the sender, so the sender is always a handle here.
  io.to(`user:${toUserId}`).emit("room:wave", { ...wave, fromUserId: roomHandle(wave.eventId, wave.fromUserId) })
}

/**
 * A crew waved at you (crews 5-A, S5): `room:crew_wave`, a new event so a build that reads `room:wave` as a person
 * never draws a crew as one. The crew's id and name only, never who tapped (C7 keeps the crew's side quiet too).
 */
export function emitCrewWave(toUserId: string, wave: { eventId: string; fromCrewId: string; fromName: string }): void {
  currentIo()?.to(`user:${toUserId}`).emit("room:crew_wave", wave)
}

/**
 * The going count after an RSVP changes (SCRUM-1095, ROADMAP Going 4), to the event's counter room as
 * `event:interestUpdate` already goes. A count and nothing else: nobody's id, so no per-recipient shaping.
 */
export function emitEventRsvpUpdate(eventId: string, rsvpCount: number): void {
  currentIo()?.to(`event:${eventId}`).emit("event:rsvpUpdate", { eventId, rsvpCount })
}

/**
 * Emit an interest update for an event
 */
export function emitEventInterestUpdate(
  eventId: string,
  userId: string,
  interested: boolean,
  interestCount: number
): void {
  const io = currentIo()
  if (!io) return

  /*
   * Per recipient: this is the counter room anyone who opened the event may
   * join, and a real id here told any of them who was interested — and, with
   * the id from anywhere else, which pseudonym it would be once inside.
   */
  emitAsSeenBy(io.in(`event:${eventId}`), eventId, "event:interestUpdate", (idFor) => ({
    eventId,
    userId: idFor(userId),
    interested,
    interestCount,
  })).catch((error: unknown) => {
    logger.error("Room emit failed", {
      eventId,
      error: error instanceof Error ? error.message : String(error),
    })
  })
}

/**
 * Evict everyone from a conversation room, because it has ended.
 *
 * `canJoinConversation` refuses closed conversations, but that gates *new*
 * joins only. Anyone already subscribed to `conversation:${id}` keeps their
 * socket in that room until they disconnect, so without this they would go on
 * receiving typing indicators and read receipts from a conversation the other
 * person has left — the exact live channel that leaving is meant to sever.
 *
 * `socketsLeave` is the server-side counterpart to `socket.leave()` and applies
 * across the Redis adapter, so it reaches sockets held by other instances too.
 */
export function closeConversationRoom(conversationId: string): void {
  const io = currentIo()
  if (!io) return
  io.in(`conversation:${conversationId}`).socketsLeave(`conversation:${conversationId}`)
}

/**
 * Sever a suspended person's live connections.
 *
 * Every read gate consults `suspended_at` at the *handshake*, and the room
 * ban refuses a *rejoin* -- but a socket that was already connected and
 * already in `chat:<room>` keeps receiving the room. Driven 2026-09-13: a
 * probe held as the suspended attendee received another person's message
 * 77 seconds after the admin pressed Suspend. `disconnectSockets(true)` closes
 * the underlying connections across the Redis adapter; the client's reconnect
 * then meets the handshake gate and stays out.
 */
export function evictUserSockets(userId: string, only?: "mobile" | "dashboard"): void {
  const io = currentIo()
  if (!io) return
  // Only the dashboard's sockets, or only the phones', when one kind of
  // session ends (Settings, a password change; SCRUM-603).
  if (only) io.in(`user:${userId}:${only}`).disconnectSockets(true)
  else io.in(`user:${userId}`).disconnectSockets(true)
}

/**
 * Out of a venue day's rooms, on every instance (`liveInVenueDay`).
 *
 * The joins are refused once a Go Live ends, but a socket already in
 * `chat:<room>` keeps receiving until it disconnects — the SCRUM-205 shape.
 * Told first, on their own `user:` room, so the app can say why.
 */
export function evictFromVenueDay(eventId: string, chatGroupId: string | null, userId: string, reason: string): void {
  const io = currentIo()
  if (!io) return
  io.to(`user:${userId}`).emit("live:ended", { eventId, reason })
  const rooms = [`event:${eventId}`, `event:room:${eventId}`, ...(chatGroupId ? [`chat:${chatGroupId}`] : [])]
  io.in(`user:${userId}`).socketsLeave(rooms)
}

/**
 * Emit a new chat message to the room, minus anyone who should not receive it.
 *
 * `blocked_users` was consulted **nowhere** in group chat: not when listing
 * history, not here, and not when sending push. So blocking someone removed
 * your ability to DM them and nothing else — walk into their event room and
 * their messages arrived over the socket and lit up your lock screen. In a
 * pseudonymous room you could not even tell which "Cosmic Panda" they were.
 *
 * **Filtered here rather than on the client**, which was the other option and is
 * the wrong one. The block list is on the device, so the client *could* drop the
 * message — but then the platform has still delivered it, and any client bug
 * re-exposes it. A block is a safety promise, not a mute, and the same rule the
 * photo work follows applies: never send what the viewer has not earned.
 *
 * `except()` takes room names, and every socket joins `user:${userId}` on
 * connect, so this reaches sockets held by other instances through the Redis
 * adapter rather than only the one that handled the request.
 */
export function emitChatMessage(
  chatGroupId: string,
  message: {
    id: string
    content: string
    type: string
    kind?: "sponsored"
    sponsorName?: string
    pollId?: string
    userId: string
    userName: string
    userImage?: string
    createdAt: string
    parentId?: string
    /** A system line's own (`lib/room-delivery.ts`), as the history has it. */
    metadata?: Prisma.JsonValue
  },
  excludeUserIds: readonly string[] = [],
  /** The room's handle scope, when the caller has it — saves `toChatRoom` a lookup. */
  scope?: RoomScope
): void {
  const io = currentIo()
  if (!io) return

  void toChatRoom(
    chatGroupId,
    io.in(`chat:${chatGroupId}`).except(excludeUserIds.map((id) => `user:${id}`)),
    "chat:message",
    (idFor) => ({ chatGroupId, message: { ...message, userId: idFor(message.userId) } }),
    scope
  )
}

/**
 * Emit a message reaction update
 */
export function emitChatReaction(
  chatGroupId: string,
  messageId: string,
  tally: Array<{ emoji: string; count: number }>
): void {
  const io = currentIo()
  if (!io) return

  /*
   * Counts, never who.
   *
   * This shipped `userId` to every member of the room, which is exactly what
   * `CHAT.md` says a pseudonymous room must never disclose — and it had no
   * callers, so the leak was latent rather than live. Wiring the write path on
   * top of it would have made it real, in the one payload nobody had reviewed
   * because nothing sent it.
   *
   * The whole tally rather than a delta: two reactions landing in the same tick
   * would otherwise race, and a client that missed one packet would be wrong
   * until it re-fetched. A count is small and idempotent; a delta is neither.
   *
   * `mine` is deliberately absent. It is per-viewer, and each client already
   * knows its own reaction from its own request.
   */
  io.to(`chat:${chatGroupId}`).emit("chat:reaction", {
    chatGroupId,
    messageId,
    tally,
  })
}

/**
 * Emit a message deletion to the chat room
 */
export function emitChatMessageDeleted(chatGroupId: string, messageId: string): void {
  const io = currentIo()
  if (!io) return
  io.to(`chat:${chatGroupId}`).emit("chat:messageDeleted", { chatGroupId, messageId })
}

/**
 * Emit a message hidden event (moderation auto-hide).
 * Includes userId and moderation flag so the client can show a
 * "message removed" placeholder to the sender instead of just deleting it.
 */
export function emitChatMessageHidden(chatGroupId: string, messageId: string, userId: string, scope?: RoomScope): void {
  const io = currentIo()
  if (!io) return
  // The author still sees their own id and draws the placeholder; the rest of
  // the room gets the handle their copy of the message carried.
  void toChatRoom(
    chatGroupId,
    io.in(`chat:${chatGroupId}`),
    "chat:messageDeleted",
    (idFor) => ({ chatGroupId, messageId, moderation: true, userId: idFor(userId) }),
    scope
  )
}

/**
 * Emit a member ban/unban to the chat room
 */
export function emitChatMemberBanned(chatGroupId: string, userId: string, banned: boolean, scope?: RoomScope): void {
  const io = currentIo()
  if (!io) return
  /*
   * And out of the room, on every instance — after the notice, so their own
   * client hears it. `canJoinChat` refuses a banned *rejoin*; a socket already
   * in `chat:<room>` kept every message, reaction and typing tick until it
   * happened to disconnect, so a ban mid-evening stopped the posts and not the
   * reading (SCRUM-205). `evictUserSockets`, scoped to one room: the person
   * keeps the rest of the app.
   *
   * Chained on the notice, which is per recipient now and so asynchronous —
   * leaving first would take the banned person's sockets out of the room
   * before their own copy (with their own real id, so the app knows it is
   * them) was sent. `toChatRoom` never rejects, so the eviction always runs.
   */
  // Their own sockets too: a ban took them out of `chat:<room>`, so an unban
  // sent to the room alone never reached the person it restores (SCRUM-949).
  void toChatRoom(
    chatGroupId,
    io.in([`chat:${chatGroupId}`, `user:${userId}`]),
    "chat:memberBanned",
    (idFor) => ({ chatGroupId, userId: idFor(userId), banned }),
    scope
  ).then(() => {
    if (banned) io.in(`user:${userId}`).socketsLeave(`chat:${chatGroupId}`)
  })
}

/**
 * Somebody left the room by choice: tell the room, then take them out of it.
 *
 * The same order as a ban, for the same reason — their own sockets hear the
 * notice first (with their own id, so every open screen of theirs can close),
 * and only then leave `chat:<room>`, on every instance through the adapter.
 * Without the eviction a socket already in the room would keep receiving it
 * until it disconnected, which is not what leaving means.
 *
 * Nobody in a block with the leaver hears it: they were never shown this
 * person on the roster (SCRUM-338), so a departure would be news of somebody
 * they cannot see. `null` for the exclusions means the blocks could not be
 * read: then nobody is told, and the leaver is still taken out — telling a
 * blocked person is the one outcome that must not happen, and a roster that
 * drops somebody on its next load is harmless.
 */
export function emitChatMemberLeft(
  chatGroupId: string,
  userId: string,
  excludeUserIds: readonly string[] | null,
  scope?: RoomScope
): void {
  const io = currentIo()
  if (!io) return
  if (excludeUserIds === null) {
    io.in(`user:${userId}`).socketsLeave(`chat:${chatGroupId}`)
    return
  }
  void toChatRoom(
    chatGroupId,
    io.in(`chat:${chatGroupId}`).except(excludeUserIds.map((id) => `user:${id}`)),
    "chat:memberLeft",
    (idFor) => ({ chatGroupId, userId: idFor(userId) }),
    scope
  ).then(() => {
    io.in(`user:${userId}`).socketsLeave(`chat:${chatGroupId}`)
  })
}

/**
 * Emit a member mute/unmute to the chat room. `mutedBy` (who muted, as one
 * word) goes on the muted member's own copy of a mute and on no one else's.
 */
export function emitChatMemberMuted(
  chatGroupId: string,
  userId: string,
  muted: boolean,
  reason?: string,
  scope?: RoomScope,
  mutedBy?: MutedBy
): void {
  const io = currentIo()
  if (!io) return
  void toChatRoom(
    chatGroupId,
    io.in(`chat:${chatGroupId}`),
    "chat:memberMuted",
    (idFor, _recognises, viewer) => ({
      chatGroupId,
      userId: idFor(userId),
      muted,
      reason,
      ...(muted && mutedBy && viewer === userId && { mutedBy }),
    }),
    scope
  )
}

/**
 * Emit a private message to conversation participants
 */
export function emitPrivateMessage(
  conversationId: string,
  recipientId: string,
  message: {
    id: string
    conversationId: string
    senderId: string
    sender: { id: string; name: string | null; image: string | null }
    text: string | null
    mediaUrl: string | null
    mediaType: string | null
    isRead: boolean
    createdAt: Date
  },
  /**
   * The same message as the sender's own devices read it, when it differs from
   * the recipient's: the sender is a handle to the recipient until they reveal,
   * and always their real id to themselves. Same object (the default) is one
   * emit to three rooms, as before; different is one emit each, to the two
   * `user:` rooms, since the conversation room holds both people.
   */
  senderCopy: typeof message = message
): void {
  const io = currentIo()
  if (!io) return
  if (senderCopy.senderId !== message.senderId) {
    void (message.mediaUrl ? readableUrl(message.mediaUrl) : Promise.resolve(null)).then((mediaUrl) => {
      io.to(`user:${recipientId}`).emit("private:message", { conversationId, message: { ...message, mediaUrl } })
      io.to(`user:${senderCopy.senderId}`).emit("private:message", { conversationId, message: { ...senderCopy, mediaUrl } })
    })
    return
  }

  /*
   * One emit to three rooms: the conversation (whoever has the chat open), the
   * recipient's own room (the chat list, when it is not open), and the
   * sender's own room, so their other device's chat list moves too (SCRUM-446:
   * it heard nothing until it refetched). socket.io unions the rooms and
   * delivers once per socket. It was two emits, and a recipient with the chat
   * open is in both rooms, so every message arrived twice and the chat list
   * counted it twice (SCRUM-337). The sender's devices ack delivery only for
   * messages that aren't theirs (the app's socket client).
   */
  // The media as a recipient may fetch it: signed when it is private (SCRUM-427). Never rejects.
  void (message.mediaUrl ? readableUrl(message.mediaUrl) : Promise.resolve(null)).then((mediaUrl) => {
    io.to(`conversation:${conversationId}`).to(`user:${recipientId}`).to(`user:${message.senderId}`).emit("private:message", {
      conversationId,
      message: { ...message, mediaUrl },
    })
  })
}
