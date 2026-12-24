// Relative imports throughout — see lib/conversations.ts. Enforced by
// __tests__/server-import-boundary.test.ts.
import { Prisma, type board_request_status } from "@prisma/client"

import { ageFrom, stripDating } from "./age"
import { preferredPseudonymFor, pseudonymSchemeAt, pseudonymSchemeFor } from "./anonymous-names"
import {
  mayPostToBoard,
  type BoardEntitlement,
  type BoardWriteDenial,
} from "./board"
import { CHAT_WINDOW_HOURS } from "./chat-window"
import { realEventsWhere, venueDaysWhere } from "./event-kind"
import { BOARD } from "./constants"
import { keptApartIn } from "./conversations"
import { db } from "./db"
import { tellAuthorPostTakenDown } from "./board-takedown"
import { closePostRooms } from "./room-close"
import { REACHABLE, strangersApartBetween } from "./room-people"
import { checkContactInfo } from "./moderation/contact-info"
import { checkKeywords } from "./moderation/keyword-filter"
import { checkTextContent, notChecked, type ModerationCheck } from "./moderation/openai-moderation"
import { violatedConstraint } from "./prisma-errors"
import { clipCharacters } from "./utils"

/**
 * The database half of the board's gates.
 *
 * `lib/board.ts` is the rules and is pure. This is what the rules need to be
 * asked, and it lives here rather than in a route because four routes ask the
 * same three questions — the board, the request send, the request list and the
 * decision — and four copies of a gate is how the same gate ends up with four
 * answers. That is the finding this whole audit is about; the board is new
 * enough to not have it yet.
 */

/**
 * A request that is still worth answering.
 *
 * `pending` is not that on its own. A request is an ask about one event, and
 * once the event has ended — or the post it answers has been taken down —
 * there is nothing left to answer. The row stays `pending` for ever anyway,
 * because the only writers of `status` are a human deciding and account
 * deletion: nothing closes a request when its event ends.
 *
 * That matters because of the cap. Counting bare `pending` meant five
 * unanswered asks about events from last year permanently stopped somebody
 * asking again — the cap bounds a spray, and instead it bounded a lifetime.
 *
 * So liveness is **derived, not swept**: the same reason "inside now" is a
 * query and never a counter. There is no job to forget to run, no new enum
 * value, and no status to drift out of agreement with the event.
 *
 * A function rather than a constant: a module-level `new Date()` freezes at
 * import, so the answer would be wrong by however long the process has been up
 * — which on a long-lived server is the whole bug again, quieter.
 */
export function liveRequest(now: Date = new Date()): {
  status: "pending"
  event: { end_time: { gt: Date } }
  post: { deleted_at: null }
} {
  return {
    status: "pending",
    event: { end_time: { gt: now } },
    post: { deleted_at: null },
  }
}

/**
 * Asks whose Lobby has not closed (SCRUM-1026): a venue day's at its reset,
 * any other event's a day after it ends (`chatClosesAt`). After that an ask
 * is in no list, and its words are read by nobody in the app.
 */
export function lobbyNotClosed(now: Date = new Date()) {
  const dayAgo = new Date(now.getTime() - CHAT_WINDOW_HOURS * 60 * 60 * 1000)
  return {
    AND: [
      {
        OR: [
          { event: { ...venueDaysWhere, end_time: { gt: now } } },
          { event: { ...realEventsWhere, end_time: { gt: dayAgo } } },
        ],
      },
    ],
  }
}

/**
 * The same rule as `liveRequest()`, applied to a row already read.
 *
 * Two forms of one rule is a thing this codebase is right to be suspicious of.
 * They are adjacent and pinned against each other by a test that runs both over
 * the same fixtures, because the alternative — a second query per rendered row,
 * or the list route inlining `end_time > now` itself — is the drift this module
 * exists to prevent.
 */
export function isLiveRequest(
  request: {
    status: string
    event: { end_time: Date }
    post: { deleted_at: Date | null }
  },
  now: Date = new Date()
): boolean {
  return (
    request.status === "pending" &&
    request.event.end_time > now &&
    request.post.deleted_at === null
  )
}

/**
 * A decline is never delivered to the asker (product rule).
 *
 * To the person who asked, a declined ask is an unanswered one: `pending`, no
 * decision time, live until it lapses with its event or its post like any
 * other. Three things carry that rule, and they are pinned against each other
 * over real rows in `board-safety.itest.ts`:
 *
 * - `asTheAskerSees` — the row the asker is shown;
 * - `isLiveToTheAsker` — whether that row is still waiting, for a row read;
 * - `outstandingAsk` — the same question as a where clause, for the cap.
 *
 * The cap is the one that gets missed: if a decline freed a slot, somebody at
 * five outstanding who could suddenly ask a sixth has been told one of the five
 * said no.
 *
 * And a block reads as a withdrawn post. Somebody blocked either way (or a
 * closed pair, or somebody the asker reported: `keptApartIn`) vanishes
 * from the asker's board, and their post with it; an ask on it that stayed
 * live, with the post's words, while the post itself was gone, would tell the
 * asker the difference between "they took it down" and "they shut me out". So
 * to the asker it lapses exactly as an ask on a withdrawn post does — no body,
 * not live, and no longer holding a slot.
 */
export function outstandingAsk(now: Date = new Date(), blocked: readonly string[] = []) {
  return {
    ...liveRequest(now),
    status: { in: ["pending", "declined"] as board_request_status[] },
    // A declined ask the asker took back is withdrawn, to them.
    asker_withdrawn_at: null,
    to_user_id: { notIn: [...blocked] },
  }
}

/**
 * An ask the pair's link silenced at ask time (`board_requests.silenced_at`) does
 * not exist for its author: no list, no count, no badge, no push. This is the one
 * `where` every author-facing read of `board_requests` spreads, so a new reader
 * cannot forget it (`board-request-visibility.test.ts` pins that they all do).
 */
export const VISIBLE_TO_AUTHOR = { silenced_at: null } as const

/**
 * The asks a viewer may be told about when only a COUNT is shown (a post's
 * `requestCount`, shown to everybody browsing): from an account that can be
 * reached, the unsilenced ones plus the viewer's OWN asks, silenced or not.
 * Without the first a silenced ask moves the author's (and everyone's) count
 * with nothing to show for it, naming a linked pair; without the second the
 * asker's own count would stay put after they asked, which is the same oracle
 * read from the other side.
 */
export const visibleBoardRequests = (viewerId: string) => ({ from: REACHABLE, OR: [VISIBLE_TO_AUTHOR, { from_user_id: viewerId }] })

/** The row as its asker may see it. Only ever applied to the asker's own rows. */
export function asTheAskerSees<
  T extends { status: board_request_status; decided_at: Date | null; asker_withdrawn_at: Date | null },
>(request: T): T {
  if (request.status !== "declined") return request
  return request.asker_withdrawn_at
    ? { ...request, status: "withdrawn", decided_at: request.asker_withdrawn_at }
    : { ...request, status: "pending", decided_at: null }
}

/** `outstandingAsk`, for a row already read. */
export function isLiveToTheAsker(
  request: {
    status: board_request_status
    decided_at: Date | null
    asker_withdrawn_at: Date | null
    to_user_id: string
    event: { end_time: Date }
    post: { deleted_at: Date | null }
  },
  blocked: ReadonlySet<string>,
  now: Date = new Date()
): boolean {
  return isLiveRequest(asTheAskerSees(request), now) && !blocked.has(request.to_user_id)
}

/** What the viewer has done about this event. Both gates read it. */
export async function entitlementFor(
  eventId: string,
  userId: string
): Promise<BoardEntitlement> {
  const [rsvp, favourite] = await Promise.all([
    db.event_rsvps.findFirst({
      where: { event_id: eventId, user_id: userId },
      select: { status: true },
    }),
    db.event_favorites.findFirst({
      where: { event_id: eventId, user_id: userId },
      select: { id: true },
    }),
  ])
  return {
    rsvp: (rsvp?.status as BoardEntitlement["rsvp"]) ?? null,
    favourited: favourite !== null,
  }
}

/**
 * May they put something on this board — a post, or a request?
 *
 * One function for both, deliberately. Posting an offer and asking somebody
 * for a seat are the same commitment from the board's point of view: you are
 * going, we know enough about you to describe you, and you are not spraying.
 * Splitting them would invite the caps to be applied to one and not the other,
 * which is how a cap gets defeated.
 */
export async function boardWriteDenial(
  eventId: string,
  userId: string
): Promise<BoardWriteDenial | null> {
  const [entitlement, profile, interests, outstanding, thisWeek] = await Promise.all([
    entitlementFor(eventId, userId),
    db.profiles.findUnique({
      where: { id: userId },
      select: { name: true, age: true, date_of_birth: true, intent_default: true },
    }),
    db.user_interests.count({ where: { user_id: userId } }),
    keptApartIn(userId).then((blocked) =>
      // The asks the asker's own list shows (`REACHABLE` on the author): one they cannot see cannot hold a place in the cap.
      db.board_requests.count({ where: { from_user_id: userId, to: REACHABLE, ...outstandingAsk(new Date(), blocked) } })
    ),
    db.board_requests.count({
      where: {
        from_user_id: userId,
        created_at: {
          gte: new Date(Date.now() - BOARD.REQUEST_WEEK_DAYS * 24 * 60 * 60 * 1000),
        },
      },
    }),
  ])

  return mayPostToBoard(
    entitlement,
    {
      name: profile?.name ?? null,
      // Derived, never the stored column — see lib/age.ts.
      age: ageFrom(profile ?? null),
      interestCount: interests,
      intentCount: stripDating(profile?.intent_default ?? []).length,
    },
    { outstandingRequests: outstanding, requestsThisWeek: thisWeek }
  )
}

/**
 * Everyone's handle at this event, for the ids asked about.
 *
 * The room's `anonymous_name` where one exists, and `preferredPseudonymFor`
 * where it does not — which before doors is everybody, because the room handle
 * is minted at check-in and the board is what happens before check-in.
 *
 * **It previously fell back to the literal string "Attendee".** That was
 * written for the room, where a missing handle is a bug and degrading to the
 * real name would turn that bug into a disclosure. On the board it is not a
 * bug, it is the ordinary state, so every post before doors rendered as
 * "Attendee" — a wall of one name, on the surface whose entire job is letting
 * people tell each other apart well enough to agree to travel together.
 *
 * Check-in prefers the same handle when it is free, so the name someone
 * answered on the board is the name they carry into the room.
 */
export async function boardPseudonyms(
  eventId: string,
  userIds: readonly string[],
  // Inside a transaction, its client: a second pool connection from inside one
  // can wait on the pool the transaction holds (step 10 review L2).
  client: Pick<Prisma.TransactionClient, "chat_group_members" | "events"> = db
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)]
  if (ids.length === 0) return new Map()

  const members = await client.chat_group_members.findMany({
    where: { chat_group: { event_id: eventId }, user_id: { in: ids } },
    select: { user_id: true, anonymous_name: true },
  })
  const roomName = new Map(
    members
      .filter((m) => m.anonymous_name)
      .map((m) => [m.user_id, m.anonymous_name as string])
  )

  const scheme = await pseudonymSchemeFor(eventId, client)
  return new Map(ids.map((id) => [id, roomName.get(id) ?? preferredPseudonymFor(eventId, id, scheme)]))
}

/**
 * `boardPseudonyms` for several events at once: `userIds` and `createdAt` per
 * event id, one read of the rooms' members for all of them.
 *
 * The board's request list resolved each event on its own: a members read, then
 * a `findUnique` on the event for nothing but its `created_at` (to pick the
 * scheme), in sequence per event. The caller selected `created_at` with its
 * rows, so that lookup is gone; the members read is one `IN` across the events
 * and the users asked about, and a row is used only for the pair that asked
 * (a member at event A is not named at event B). A handle stays per event.
 */
export async function boardPseudonymsAcross(
  events: ReadonlyMap<string, { createdAt: Date; userIds: ReadonlySet<string> }>
): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>()
  if (events.size === 0) return out
  // Raw, for one statement: Prisma reads a nested `chat_group` select as a second query.
  const members = await db.$queryRaw<{ event_id: string; user_id: string; anonymous_name: string | null }[]>`
    SELECT g.event_id, m.user_id, m.anonymous_name
    FROM chat_group_members m
    JOIN chat_groups g ON g.id = m.chat_group_id
    WHERE g.event_id IN (${Prisma.join([...events.keys()])})
      AND m.user_id IN (${Prisma.join([...new Set([...events.values()].flatMap((e) => [...e.userIds]))])})
  `
  const roomName = new Map(members.filter((m) => m.anonymous_name).map((m) => [`${m.event_id}:${m.user_id}`, m.anonymous_name as string]))
  for (const [eventId, { createdAt, userIds }] of events) {
    const scheme = pseudonymSchemeAt(createdAt)
    out.set(eventId, new Map([...userIds].map((id) => [id, roomName.get(`${eventId}:${id}`) ?? preferredPseudonymFor(eventId, id, scheme)])))
  }
  return out
}

/** What refused board text is told. One sentence for every non-contact refusal, so it teaches nothing about the filter. */
export const BOARD_REFUSAL = "This can’t go in the Lobby."

export interface BoardTextVerdict {
  /** The sentence to refuse with, or null to let it through. */
  refusal: string | null
  /** OpenAI was asked and did not answer in time (or erred), so the pass is provisional. */
  unchecked: boolean
}

/**
 * Whether this text may go on the board, and how sure we are (SCRUM-301).
 *
 * The same checks a room message gets before anyone else can see it: the
 * keyword filter, contact details, then OpenAI within the room's one-second
 * bound. The room stores a hit hidden and counts it toward a mute (a contact
 * detail is not abuse and does not count); the board
 * has no moderation queue, so a hit is refused and never stored. Contact
 * details say which — the fix is the poster's to make.
 *
 * A timeout passes, as in the room, but provisionally: `unchecked` tells the
 * caller to look again without the bound (`hideBoardPostIfFlagged`), which is
 * what the room's `moderateMessage` does after it stores. No key is not
 * `unchecked` — a second look would not have one either.
 */
export async function checkBoardText(text: string): Promise<BoardTextVerdict> {
  if (checkKeywords(text)?.action === "hide") return { refusal: BOARD_REFUSAL, unchecked: false }
  const contact = checkContactInfo(text)
  if (contact) {
    return {
      refusal: `${contact.reason} Everyone in the Lobby goes by a nickname, so contact details can’t go in it.`,
      unchecked: false,
    }
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  const check = await Promise.race([
    checkTextContent(text),
    new Promise<ModerationCheck>((resolve) => {
      timeout = setTimeout(() => resolve(notChecked("timeout")), 1000)
    }),
  ]).finally(() => clearTimeout(timeout))
  if (check.checked) {
    return { refusal: check.result?.action === "hide" ? BOARD_REFUSAL : null, unchecked: false }
  }
  return { refusal: null, unchecked: check.reason !== "no_key" }
}

/**
 * The second look for a post whose first one ran out of time: OpenAI without
 * the bound, and down it comes if it would have been refused. Marked
 * `moderation_status = "hidden"` so it reads differently from a withdrawal.
 */
export async function hideBoardPostIfFlagged(postId: string, body: string): Promise<void> {
  const check = await checkTextContent(body)
  if (!check.checked || check.result?.action !== "hide") return
  // Only a post still up: one its author withdrew meanwhile keeps its own
  // timestamp and reads as a withdrawal, not as something we caught.
  const { count } = await db.board_posts.updateMany({
    where: { id: postId, deleted_at: null },
    data: { deleted_at: new Date(), moderation_status: "hidden", updated_at: new Date() },
  })
  // Down, so its room is closed: out with anyone still in it (E3).
  if (count > 0) {
    await closePostRooms([postId])
    // And its author, who did not take it down themselves (SV9).
    await tellAuthorPostTakenDown(postId)
  }
}

/*
 * Who a board report or block is about (SCRUM-322).
 *
 * The board is pseudonymous, so the client never holds a user id to report or
 * block — it holds the post or the ask it saw. The person is resolved here, on
 * the server, and never returned. Null — answered as not found — for anything
 * the caller could not have seen, so these cannot be used to probe ids.
 *
 * "Could have seen" is deliberately wide, because these are safety actions and
 * must stay reachable after the thing that made them necessary: anybody who
 * was ever this event's audience (an RSVP of any answer — including one later
 * changed to not going — or a save), or who has an ask on the post. Not the
 * board-read gate: that closes at doors and hides blocked authors, and the
 * person most in need of a report is the one who was just blocked, or who
 * found the message after the night began.
 */

/** The author of a post the caller could have seen (see above). */
export async function boardPostAuthorFor(
  viewerId: string,
  eventId: string,
  postId: string
): Promise<string | null> {
  const post = await db.board_posts.findFirst({
    where: { id: postId, event_id: eventId },
    select: { author_id: true },
  })
  if (!post) return null
  // Withdrawn or removed posts stay reportable: the person most motivated to
  // take a post down is the one about to be reported for it.
  const { rsvp, favourited } = await entitlementFor(eventId, viewerId)
  if (rsvp !== null || favourited) return post.author_id
  const asked = await db.board_requests.findFirst({
    where: { post_id: postId, OR: [{ from_user_id: viewerId }, { to_user_id: viewerId, ...VISIBLE_TO_AUTHOR }] },
    select: { id: true },
  })
  return asked ? post.author_id : null
}

/**
 * File a report about a board post or ask.
 *
 * Idempotent per reporter while it is pending — a partial unique in the
 * migration — so a second tap, or a script, is the same report rather than a
 * second row burying everybody else's in a queue that shows the oldest
 * hundred. `excerpt` is the words as they were when reported: the post can be
 * withdrawn and an erased account's ask loses its message before anybody
 * reviews it.
 *
 * A reported post is stamped `moderation_status = "reported"` (if moderation
 * has not already marked it), which is what account erasure reads: it deletes
 * only posts with no status, so evidence under review is retained. Clearing
 * the stamp is the reviewer's (`resolveReport`, on dismiss).
 */
export async function fileBoardReport(input: {
  reporterId: string
  type: "board_post" | "board_request"
  id: string
  reason: string
  description?: string
  excerpt: string | null
}): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      await tx.message_reports.create({
        data: {
          reporter_id: input.reporterId,
          message_id: input.id,
          message_type: input.type,
          reason: input.reason,
          ...(input.description && { description: input.description }),
          ...(input.excerpt && { excerpt: clipCharacters(input.excerpt, 500) }),
        },
      })
      if (input.type === "board_post") {
        await tx.board_posts.updateMany({
          where: { id: input.id, moderation_status: null },
          data: { moderation_status: "reported" },
        })
      }
    })
  } catch (error) {
    if (violatedConstraint(error, "message_reports_one_pending_board")) return
    throw error
  }
}

/** The other person on an ask, if the caller is one of its two people. */
export async function boardRequestCounterpart(
  viewerId: string,
  requestId: string
): Promise<{ userId: string; eventId: string } | null> {
  const r = await db.board_requests.findUnique({
    where: { id: requestId },
    select: { from_user_id: true, to_user_id: true, silenced_at: true, event_id: true },
  })
  if (r?.from_user_id === viewerId) return { userId: r.to_user_id, eventId: r.event_id }
  // An ask silenced at ask time does not exist for its author.
  if (r?.to_user_id === viewerId && !r.silenced_at) return { userId: r.from_user_id, eventId: r.event_id }
  return null
}

/* -------------------------------------------------------------------------- */
/* The post's room                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Accepted askers a post needs before it has a room. One asker and the author
 * already have their conversation (the accept opens it); a room is for the
 * car of three, the table of four — CR-I16, "an offer with 2 accepted → the
 * post's group".
 */
export const BOARD_ROOM_MIN_ACCEPTED = 2

/** A post's room is named by what the post offered, cut to a line. */
const ROOM_NAME_MAX = 60

/**
 * Seat everybody a post's room admits — its author and every accepted asker —
 * creating the room on the accept that makes it worth having (step 10,
 * SCRUM-535). Inside the accept's transaction, after the claim, under the
 * post's row lock, so two accepts at once count each other and make one room.
 *
 * **Nobody is seated beside somebody they are kept apart from** (step 10
 * review H2): a block or a report either way, or a closed conversation — an
 * unmatch is permanent (`strangersApartBetween`). In accept
 * order, an asker kept apart from anyone already in the room or seated before
 * them is not seated, silently: their accept still stands and their 1:1
 * conversation still opens, and nothing tells either of them why there is no
 * room. An asker who cannot be reached (`REACHABLE`) is not seated either (L1).
 *
 * The member row is what the room's socket, roster and pseudonym read; the
 * door is still the post (`roomOwnerDenial` in lib/room-kind.ts) — a row never
 * admits anybody the owner does not. A row that already exists is left as it
 * is: somebody who left the room or was banned from it is not put back by the
 * next accept.
 *
 * Pseudonyms are the event room's (`boardPseudonyms`), the names the board
 * already showed them by. One name per room: should two people somehow carry
 * the same one, the later goes unnamed ("Attendee") rather than failing the
 * accept on the room's unique name.
 */
export async function seatBoardRoom(
  tx: Prisma.TransactionClient,
  post: { id: string; event_id: string; author_id: string; body: string }
): Promise<string | null> {
  const accepted = await tx.board_requests.findMany({
    where: { post_id: post.id, status: "accepted", from: REACHABLE },
    select: { from_user_id: true },
    orderBy: [{ decided_at: "asc" }, { id: "asc" }],
  })
  const people = [post.author_id, ...accepted.map((a) => a.from_user_id)]
  const existing = await tx.chat_groups.findUnique({
    where: { board_post_id: post.id },
    select: { id: true, members: { select: { user_id: true, anonymous_name: true } } },
  })
  const inRoom = existing?.members.map((m) => m.user_id) ?? []
  // Everybody seated already is asked about, whoever can be reached: their seat is still theirs.
  const everybody = [...new Set([...people, ...inRoom])]
  // Friends across the seats are kept apart too (the board room is pseudonymous).
  const apart = await strangersApartBetween(people, everybody, tx)

  // In accept order: a seat for each person kept apart from nobody already in.
  const seats: string[] = []
  for (const id of people) {
    if (inRoom.includes(id)) continue
    if ([...inRoom, ...seats].some((other) => apart.has(`${id}|${other}`))) continue
    seats.push(id)
  }
  const askers = [...inRoom, ...seats].filter((id) => id !== post.author_id)
  if (!existing && askers.length < BOARD_ROOM_MIN_ACCEPTED) return null
  if (seats.length === 0) return existing?.id ?? null

  const room =
    existing ??
    (await tx.chat_groups.upsert({
      where: { board_post_id: post.id },
      create: {
        kind: "board_post",
        board_post_id: post.id,
        name: clipCharacters(post.body.replace(/\s+/g, " ").trim(), ROOM_NAME_MAX) || "Lobby",
        status: "active",
      },
      update: {},
      select: { id: true, members: { select: { user_id: true, anonymous_name: true } } },
    }))

  const names = await boardPseudonyms(post.event_id, seats, tx)
  const taken = new Set(room.members.flatMap((m) => (m.anonymous_name ? [m.anonymous_name] : [])))
  for (const userId of seats) {
    const name = names.get(userId)
    const seatName = name && !taken.has(name) ? name : null
    if (seatName) taken.add(seatName)
    await tx.chat_group_members.create({
      data: { chat_group_id: room.id, user_id: userId, status: "active", anonymous_name: seatName },
    })
  }
  return room.id
}
